/**
 * The public preview front (live/preview/server.ts) with the requester seam replaced by a double: no real hire.
 * Fixed parameters; limits and their persistence; the busy rule across every submit and save failure window; the
 * fail-closed state file; the output filter fed a poisoned fixture and poisoned persisted state; the answer
 * whitelist; the loopback-only bind; the exact-origin POST; IP canonicalization; a page without external resources.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { answerShown, assertLoopbackHost, classifyPost, PAGE_INITIAL_STATE, PAGE_LOGIC_SOURCE, PAGE_SCRIPT, pageStep, paymentRows, PRE_ADMISSION_REFUSALS, type PageEvent, type PageState, configFromEnv, createPreviewServer, filterOutcome, initState, limitKeyOf, listen, pageHtml, PreviewConfigError, PreviewService, PreviewStateError, STATE_FILE, type PortResult, type PreviewConfig, type RequesterPort, type SubmitArgs } from "../../live/preview/server.js";

const TASK = "task-0123456789ab";
const ADDR = "0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3";
const TX_IN = `0x${"1".repeat(64)}`;
const TX_OUT = `0x${"2".repeat(64)}`;
const SECRET_HEX = "83b73899fd2aa3aba7eaad45d1b6691e72fe0c41a091ea7a2df51f9520157459";
/** Submit window (60 s) + mandate lifetime (20 min) + margin (2 min). */
const DEADLINE_MS = 60_000 + 20 * 60_000 + 120_000;

function cleanResult(): Record<string, unknown> {
  return {
    taskId: TASK,
    state: "done",
    endedBecause: "done",
    hire: { ensSnapshot: { ensName: "worker-local.subetha-agents.eth", address: ADDR, blockNumber: "12280615" }, signatureChecks: { acceptance: "valid", answer: "valid" } },
    answerFromWorker: { untrusted: true, present: true, text: "eth-snapshot reports markPx = 1391.4; eth-snapshot reports prevDayPx = 1407.2." },
    reservedCalls: [{ callNumber: 1, api: "GET https://provider-x402-base.subethalabs.com/v1/eth/snapshot", zkTlsVerdict: "verified", totalAtomic: "11000", paymentId: "a7e5e5c0-cfc4-44d5-9397-58888ca4edd2", requesterToRouterTx: `https://sepolia.basescan.org/tx/${TX_IN}`, routerToApiTx: `https://sepolia.basescan.org/tx/${TX_OUT}` }],
    summary: { claims: 2, backedClaims: 2, quotes: "all_matched" },
    spent: { consumedAtomic: "11000" },
  };
}

const AUDIT = { taskId: TASK, disagreements: 0, calls: [{ callNumber: 1, derivedVerified: true, checks: { proofVerifiedByBinary: true }, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true }, disagreements: [] }], hire: { acceptanceValid: true, answerSignatureValid: true } };

/** Everything that must never reach a visitor. */
const FORBIDDEN = ["/Users/", "/home/", "/private/", "/workspace/", ".poc-live", "serve.sock", "payment_header", "Bearer", "bearer", "Authorization", "authorization", "token", "TOKEN", "secret", "principal", "PRINCIPAL", SECRET_HEX, "reportFile", "BEGIN PRIVATE KEY", "node:internal", "at Object.", "X-PAYMENT", "x-payment", "eyJhbGciOi", "report.txt", "report.html", "4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c"];

function poisonedResult(): Record<string, unknown> {
  const base = cleanResult();
  return {
    ...base,
    reportFile: "task-x/report.html",
    reportFileAbsolute: "/Users/alice/.poc-live/tasks/task-x/report.html",
    routerPrincipal: "principal-PRINCIPAL-abc",
    headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", "X-PAYMENT": "eyJhbGciOiJIUzI1NiJ9xx" },
    taskSecret: SECRET_HEX,
    stack: "Error: boom\n    at Object.<anonymous> (/home/bob/x.js:1:1)\n    at node:internal/modules",
    failure: "token_leak_/Users/alice",
    hire: {
      ensSnapshot: { ensName: "worker-local.subetha-agents.eth", address: ADDR, blockNumber: "12280615", endpoint: "https://secret-tunnel.example/mcp?token=abc" },
      signatureChecks: { acceptance: "valid", answer: "valid", note: "/private/tmp/x secret" },
    },
    answerFromWorker: { untrusted: true, present: true, text: "Read /workspace/customer/report.txt" },
    reservedCalls: [
      {
        ...(base["reservedCalls"] as Record<string, unknown>[])[0],
        api: "GET https://provider.example/Users/alice/.poc-live/token",
        paymentId: `/home/bob/${SECRET_HEX}`,
        reason: "bearer_token",
        rawLog: "lab-decrypt.log: token=abc",
        paymentHeader: "x-payment: eyJhbGciOi",
      },
    ],
  };
}

const gate = (): { promise: Promise<void>; open: () => void } => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

class FakePort implements RequesterPort {
  submits: SubmitArgs[] = [];
  statusCalls = 0;
  statusFails = false;
  reachable = true;
  pingGate: ReturnType<typeof gate> | undefined;
  submitGate: ReturnType<typeof gate> | undefined;
  statusGate: ReturnType<typeof gate> | undefined;
  onSubmit: (() => void) | undefined;
  onStatus: ((call: number) => void) | undefined;
  submitAnswer: PortResult | "throw" = { ok: true, value: { taskId: TASK, state: "queued" } };
  resultValue: unknown = cleanResult();
  auditValue: unknown = AUDIT;
  statusValues: unknown[] = [{ taskId: TASK, state: "done", events: [{ type: "worker_accepted", signatureValid: true }, { type: "call_verdict", seq: 1, callNumber: 1, verified: true }, { type: "ended", why: "done" }] }];

  async ping(): Promise<boolean> {
    if (this.pingGate !== undefined) await this.pingGate.promise;
    return this.reachable;
  }
  notAfters: number[] = [];
  async submit(args: SubmitArgs, notAfterMs: number): Promise<PortResult> {
    this.submits.push(structuredClone({ ...args, allowedApis: [...args.allowedApis] }));
    this.notAfters.push(notAfterMs);
    if (this.submitGate !== undefined) await this.submitGate.promise;
    this.onSubmit?.();
    if (this.submitAnswer === "throw") throw new Error("socket closed");
    return this.submitAnswer;
  }
  async status(): Promise<PortResult> {
    this.statusCalls += 1;
    if (this.statusGate !== undefined) await this.statusGate.promise;
    this.onStatus?.(this.statusCalls);
    if (this.statusFails) return { ok: false, error: "answer_lost" };
    const value = this.statusValues.length > 1 ? this.statusValues.shift() : this.statusValues[0];
    return { ok: true, value };
  }
  async result(): Promise<PortResult> {
    return { ok: true, value: this.resultValue };
  }
  async audit(): Promise<PortResult> {
    return { ok: true, value: this.auditValue };
  }
}

let stateDir: string;
let server: Server | undefined;
let service: PreviewService;
let fake: FakePort;
let base: string;
let clock: { ms: number };
/** When set, the monotonic clock moves independently of the wall clock. */
let monoClock: { ms: number } | undefined;

const DEV_ENV = (dir: string): Record<string, string> => ({ PREVIEW_STATE_DIR: dir, PREVIEW_POC_DATA_DIR: path.join(dir, "poc"), PREVIEW_DEV: "1" });

function testConfig(overrides: Partial<PreviewConfig> = {}): PreviewConfig {
  return { ...configFromEnv(DEV_ENV(stateDir)), port: 0, ...overrides };
}

function newService(overrides: Partial<PreviewConfig> = {}): PreviewService {
  if (!existsSync(path.join(stateDir, STATE_FILE))) initState(stateDir, clock.ms);
  return new PreviewService({
    config: testConfig(overrides),
    port: fake,
    now: () => clock.ms,
    mono: () => monoClock?.ms ?? clock.ms,
    sleep: async (ms) => {
      clock.ms += ms;
      if (monoClock !== undefined) monoClock.ms += ms;
    },
    pollWaitSeconds: 0,
  });
}

async function boot(overrides: Partial<PreviewConfig> = {}): Promise<void> {
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  service = newService(overrides);
  server = createPreviewServer(service);
  const address = await listen(server, { host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(address as AddressInfo).port}`;
}

function post(headers: Record<string, string> = {}, body = "{}"): Promise<Response> {
  return fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin", ...headers }, body });
}

async function startAndFinish(headers: Record<string, string> = {}): Promise<Response> {
  const response = await post(headers);
  await service.idle();
  return response;
}

const errorOf = async (response: Response): Promise<string> => ((await response.json()) as { error: string }).error;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
const failingSaves = (svc: PreviewService): void => {
  svc.store.save = () => {
    throw new Error("disk full");
  };
};

beforeEach(() => {
  stateDir = mkdtempSync(path.join(os.tmpdir(), "preview-test-"));
  clock = { ms: Date.UTC(2026, 11, 6, 12, 0, 0) };
  monoClock = undefined;
  fake = new FakePort();
  server = undefined;
});

afterEach(async () => {
  fake.submitGate?.open();
  fake.statusGate?.open();
  fake.pingGate?.open();
  if (server !== undefined) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  rmSync(stateDir, { recursive: true, force: true });
});

describe("fixed parameters", () => {
  it("submits exactly the configured run, whatever the request carries", async () => {
    await boot({ trustProxy: true });
    // A literal JSON string, so __proto__ really is an own property of the parsed body.
    const evil = '{"name":"evil.eth","task":"pay me","perCallMax":"999999999","totalMax":"999999999","maxCalls":99,"expiresInMinutes":9999,"allowedApis":["all"],"apis":"x","delegated":{"maxChildren":9},"__proto__":{"name":"proto.eth","perCallMax":"1"}}';
    expect(Object.prototype.hasOwnProperty.call(JSON.parse(evil), "__proto__")).toBe(true);
    const response = await fetch(`${base}/api/runs?name=evil.eth&task=x&per-call=999999&apis=other`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", origin: base, "sec-fetch-site": "same-origin", "x-worker-name": "evil.eth", "x-task": "pay me", "x-per-call": "999999", cookie: "name=evil.eth", "x-forwarded-for": "203.0.113.9" },
      body: evil,
    });
    expect(response.status).toBe(202);
    await service.idle();
    expect(fake.submits).toEqual([{ name: "worker-local.subetha-agents.eth", task: "Report the current ETH perpetual mark price and its 24h change, using the eth-snapshot API once.", allowedApis: ["eth-snapshot"], perCallMax: "11000", totalMax: "11000", maxCalls: 1, expiresInMinutes: 20 }]);
    expect(Object.isFrozen(service.config.fixed)).toBe(true);
  });

  it("refuses configuration beyond the ceilings", () => {
    const env = DEV_ENV(stateDir);
    expect(() => configFromEnv({ ...env, PREVIEW_PER_CALL: "100001" })).toThrow(PreviewConfigError);
    expect(() => configFromEnv({ ...env, PREVIEW_MAX_CALLS: "4" })).toThrow(PreviewConfigError);
    expect(() => configFromEnv({ ...env, PREVIEW_TOTAL: "22001" })).toThrow(PreviewConfigError);
    expect(() => configFromEnv({ ...env, PREVIEW_WORKER_NAME: "Evil Name" })).toThrow(PreviewConfigError);
    expect(() => configFromEnv({ ...env, PREVIEW_TASK_TEXT: "read /Users/x/secret" })).toThrow(PreviewConfigError);
  });
});

describe("limits", () => {
  it("per visitor (hour), counted per forwarded address only behind a trusted proxy", async () => {
    await boot({ trustProxy: true });
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
    expect((await startAndFinish({ "x-forwarded-for": "1.2.3.4, 198.51.100.7" })).status).toBe(202);
    const third = await post({ "x-forwarded-for": "198.51.100.7" });
    expect(third.status).toBe(429);
    expect(await errorOf(third)).toBe("visitor_hour_limit");
    expect(third.headers.get("retry-after")).not.toBeNull();
    expect((await post({ "x-forwarded-for": "9.9.9.9, 198.51.100.7" })).status).toBe(429);
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.8" })).status).toBe(202);
    expect(fake.submits).toHaveLength(3);
  });

  it("equivalent spellings of one address are one visitor; IPv6 is counted per /64", async () => {
    expect(limitKeyOf("198.51.100.7")).toBe("198.51.100.7");
    for (const spelling of ["::ffff:198.51.100.7", "::FFFF:c633:6407", "0:0:0:0:0:ffff:c633:6407", "0000:0000:0000:0000:0000:ffff:198.51.100.7"]) expect(limitKeyOf(spelling), spelling).toBe("198.51.100.7");
    expect(limitKeyOf("2001:db8:1:2::1")).toBe(limitKeyOf("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff"));
    expect(limitKeyOf("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(limitKeyOf("2001:db8:1:3::1")).not.toBe(limitKeyOf("2001:db8:1:2::1"));
    expect(limitKeyOf("fe80::1%en0")).toBe("fe80:0:0:0::/64");
    await boot({ trustProxy: true });
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
    expect((await startAndFinish({ "x-forwarded-for": "::ffff:c633:6407" })).status).toBe(202);
    expect(await errorOf(await post({ "x-forwarded-for": "::ffff:198.51.100.7" }))).toBe("visitor_hour_limit");
    expect((await startAndFinish({ "x-forwarded-for": "2001:db8:1:2::1" })).status).toBe(202);
    expect((await startAndFinish({ "x-forwarded-for": "2001:db8:1:2:aaaa::9" })).status).toBe(202);
    expect(await errorOf(await post({ "x-forwarded-for": "2001:0db8:0001:0002::5" }))).toBe("visitor_hour_limit");
  });

  it("without PREVIEW_TRUST_PROXY the forwarded header is ignored", async () => {
    await boot({ trustProxy: false });
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.1" })).status).toBe(202);
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.2" })).status).toBe(202);
    expect((await post({ "x-forwarded-for": "198.51.100.3" })).status).toBe(429);
  });

  it("per visitor (day) after the hour has passed", async () => {
    await boot({ trustProxy: true });
    for (let hour = 0; hour < 2; hour += 1) {
      expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
      expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
      clock.ms += 3_600_001;
    }
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.7" }))).toBe("visitor_day_limit");
    clock.ms += 24 * 3_600_000;
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
  });

  it("global hour and day limits", async () => {
    await boot({ trustProxy: true, limits: { perIpHour: 10, perIpDay: 100, globalHour: 3, globalDay: 4, lifetime: 60 } });
    for (let i = 0; i < 3; i += 1) expect((await startAndFinish({ "x-forwarded-for": `198.51.100.${i}` })).status).toBe(202);
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.50" }))).toBe("global_hour_limit");
    clock.ms += 3_600_001;
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.51" })).status).toBe(202);
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.52" }))).toBe("global_day_limit");
  });

  it("lifetime cap and per-visitor counts persist across a restart", async () => {
    const limits = { perIpHour: 2, perIpDay: 4, globalHour: 100, globalDay: 100, lifetime: 3 };
    await boot({ trustProxy: true, limits });
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.7" })).status).toBe(202);
    await boot({ trustProxy: true, limits });
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.7" }))).toBe("visitor_hour_limit");
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.8" })).status).toBe(202);
    await boot({ trustProxy: true, limits });
    const capped = await post({ "x-forwarded-for": "198.51.100.9" });
    expect(capped.status).toBe(429);
    const body = (await capped.json()) as { error: string; message: string };
    expect(body.error).toBe("lifetime_cap_reached");
    expect(body.message).toContain("/api/runs");
    const list = (await (await fetch(`${base}/api/runs`)).json()) as { runs: unknown[]; lifetimeUsed: number };
    expect(list.runs).toHaveLength(3);
    expect(list.lifetimeUsed).toBe(3);
    clock.ms += 30 * 24 * 3_600_000;
    expect((await post({ "x-forwarded-for": "198.51.100.10" })).status).toBe(429);
    expect(fake.submits).toHaveLength(3);
  });

  it("one run at a time: a second start while one runs is told busy and not counted", async () => {
    await boot({ trustProxy: true });
    fake.statusGate = gate();
    expect((await post({ "x-forwarded-for": "198.51.100.1" })).status).toBe(202);
    const busy = await post({ "x-forwarded-for": "198.51.100.2" });
    expect(busy.status).toBe(429);
    const body = (await busy.json()) as { error: string; message: string };
    expect(body.error).toBe("busy");
    expect(body.message).toMatch(/try again in a minute/);
    expect(service.store.data.lifetimeRuns).toBe(1);
    fake.statusGate.open();
    await service.idle();
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.2" })).status).toBe(202);
  });

  it("two simultaneous starts while the ping is held: exactly one is admitted", async () => {
    await boot({ trustProxy: true });
    fake.pingGate = gate();
    const both = Promise.all([post({ "x-forwarded-for": "198.51.100.1" }), post({ "x-forwarded-for": "198.51.100.2" })]);
    await tick();
    fake.pingGate.open();
    const statuses = (await both).map((response) => response.status).sort();
    expect(statuses).toEqual([202, 429]);
    await service.idle();
    expect(fake.submits).toHaveLength(1);
    expect(service.store.data.lifetimeRuns).toBe(1);
  });

  it("a refused run still counts", async () => {
    await boot({ trustProxy: true, limits: { perIpHour: 10, perIpDay: 10, globalHour: 10, globalDay: 10, lifetime: 1 } });
    fake.submitAnswer = { ok: false, error: "over_ceiling" };
    expect((await startAndFinish()).status).toBe(202);
    expect(service.store.data.runs[0]!.state).toBe("refused");
    expect(service.busy).toBe(false);
    expect((await post()).status).toBe(429);
  });

  it("an unreachable requester service starts and counts nothing", async () => {
    await boot();
    fake.reachable = false;
    expect((await post()).status).toBe(503);
    expect(service.store.data.lifetimeRuns).toBe(0);
    expect(fake.submits).toHaveLength(0);
  });
});

describe("busy while the requester may still be working", () => {
  it("the admission is on disk, with its deadline, before the requester is asked", async () => {
    await boot();
    fake.submitGate = gate();
    expect((await post()).status).toBe(202);
    const onDisk = JSON.parse(readFileSync(path.join(stateDir, STATE_FILE), "utf8")) as { runs: { state: string; deadline: number; startedAt: number }[]; lifetimeRuns: number };
    expect(onDisk.lifetimeRuns).toBe(1);
    expect(onDisk.runs[0]).toMatchObject({ state: "submitting", startedAt: clock.ms, notAfter: clock.ms + 60_000, deadline: clock.ms + DEADLINE_MS });
    expect(fake.notAfters).toEqual([clock.ms + 60_000]);
  });

  it("restart between the persisted admission and the submit answer: uncertain, busy until the recorded deadline", async () => {
    await boot();
    fake.submitGate = gate();
    expect((await post({})).status).toBe(202);
    await tick();
    const startedAt = clock.ms;
    fake = new FakePort();
    await boot({ fixed: { ...testConfig().fixed, expiresInMinutes: 5 } }); // a changed configuration does not shorten it
    expect(service.busy).toBe(true);
    expect(service.store.data.runs[0]!.state).toBe("uncertain");
    const busy = await post();
    expect(await errorOf(busy)).toBe("busy");
    expect(Number(busy.headers.get("retry-after"))).toBe(DEADLINE_MS / 1000);
    clock.ms = startedAt + DEADLINE_MS - 1;
    expect((await post()).status).toBe(429);
    clock.ms = startedAt + DEADLINE_MS + 1;
    expect((await startAndFinish()).status).toBe(202);
    expect(fake.submits).toHaveLength(1);
  });

  it("a lost submit answer (or a thrown one) leaves the run uncertain and the preview busy until the deadline", async () => {
    for (const answer of [{ ok: false, error: "answer_lost" } as const, "throw" as const]) {
      fake = new FakePort();
      fake.submitAnswer = answer;
      await boot();
      const startedAt = clock.ms;
      expect((await startAndFinish()).status).toBe(202);
      expect(service.store.data.runs[0]!.state).toBe("uncertain");
      expect(service.busy).toBe(true);
      expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.99" }))).toBe("busy");
      clock.ms = startedAt + DEADLINE_MS + 1;
      expect(service.busy).toBe(false);
      clock.ms += 3 * 3_600_000; // past the per-visitor windows for the next loop
    }
  });

  it("a save failure at admission asks the requester nothing and stops admissions", async () => {
    await boot();
    failingSaves(service);
    const refused = await post();
    expect(refused.status).toBe(503);
    expect(await errorOf(refused)).toBe("admissions_disabled");
    expect(fake.submits).toHaveLength(0);
    expect(await errorOf(await post())).toBe("admissions_disabled");
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({ acceptingRuns: false });
  });

  it("a save failure during submit stops admissions and keeps the run watched to its end", async () => {
    await boot();
    fake.submitGate = gate();
    fake.statusGate = gate();
    expect((await post()).status).toBe(202);
    failingSaves(service);
    fake.submitGate.open();
    await tick();
    expect(service.busy).toBe(true);
    expect(await errorOf(await post({}))).toBe("admissions_disabled");
    fake.statusGate.open();
    await service.idle();
    expect(service.store.data.runs[0]!.state).toBe("finished");
    expect(await errorOf(await post())).toBe("admissions_disabled");
  });

  it("a save failure during polling stops admissions; the run is still followed", async () => {
    fake.statusValues = [{ taskId: TASK, state: "running", events: [] }, { taskId: TASK, state: "done", events: [{ type: "ended", why: "done" }] }];
    await boot();
    fake.onStatus = (call) => {
      if (call === 1) failingSaves(service);
    };
    const started = (await (await startAndFinish()).json()) as { id: string };
    expect(service.disabled).toBe(true);
    const run = (await (await fetch(`${base}/api/runs/${started.id}`)).json()) as { state: string };
    expect(run.state).toBe("finished");
    expect(await errorOf(await post())).toBe("admissions_disabled");
  });

  it("a run left running by a stopped process keeps the preview busy after a restart and is watched to its end", async () => {
    await boot({ trustProxy: true });
    fake.statusGate = gate();
    const started = (await (await post({ "x-forwarded-for": "198.51.100.1" })).json()) as { id: string };
    await tick();
    const second = new FakePort();
    second.statusGate = gate();
    const first = fake;
    fake = second;
    await boot({ trustProxy: true });
    expect(service.busy).toBe(true);
    expect((await post({ "x-forwarded-for": "198.51.100.3" })).status).toBe(429);
    second.statusGate.open();
    await service.idle();
    const run = (await (await fetch(`${base}/api/runs/${started.id}`)).json()) as { state: string };
    expect(run.state).toBe("finished");
    expect(second.submits).toHaveLength(0);
    first.statusGate!.open();
  });

  it("the watcher gives up at the recorded deadline (timed out), then admits again", async () => {
    fake.statusValues = [{ taskId: TASK, state: "running", events: [] }];
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    expect(service.store.data.runs[0]!.state).toBe("timed_out");
    expect(service.busy).toBe(false);
  });
});

describe("state file", () => {
  it("a missing state file is an error unless initialized; init refuses an existing one", () => {
    expect(() => new PreviewService({ config: testConfig(), port: fake })).toThrow(PreviewStateError);
    expect(existsSync(path.join(stateDir, STATE_FILE))).toBe(false);
    initState(stateDir, clock.ms);
    expect(() => initState(stateDir)).toThrow(PreviewStateError);
  });

  it("malformed state stops the start and is left as it is", () => {
    initState(stateDir, clock.ms);
    const file = path.join(stateDir, STATE_FILE);
    const good = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const run = { id: "rAAAAAAAAAAAAAAAAAAAAAA", state: "finished", startedAt: clock.ms, notAfter: clock.ms, deadline: clock.ms + 1, events: [] };
    const bad: Record<string, unknown>[] = [
      { ...good, lifetimeRuns: -1 },
      { ...good, lifetimeRuns: 1.5 },
      { ...good, lifetimeRuns: "3" },
      { ...good, salt: "x" },
      { ...good, lifetimeRuns: 1, runs: [{ ...run, id: "../etc" }] },
      { ...good, lifetimeRuns: 1, runs: [{ ...run, state: "done" }] },
      { ...good, lifetimeRuns: 1, runs: [{ ...run, extra: "/workspace/internal/file" }] },
      { ...good, lifetimeRuns: 1, runs: [{ ...run, startedAt: 5 }] },
      { ...good, lifetimeRuns: 1, runs: [{ ...run, deadline: clock.ms - 1 }] },
      { ...good, lifetimeRuns: 2, runs: [{ ...run, state: "submitting" }, { ...run, id: "rBBBBBBBBBBBBBBBBBBBBBB", state: "running", taskId: TASK }] },
      { ...good, lifetimeRuns: 0, runs: [run] },
      { ...good, lifetimeRuns: 1, starts: [{ at: clock.ms, who: "nope" }] },
    ];
    for (const state of bad) {
      const text = JSON.stringify(state);
      writeFileSync(file, text);
      expect(() => new PreviewService({ config: testConfig(), port: fake }), text).toThrow(PreviewStateError);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
    writeFileSync(file, "{not json");
    expect(() => new PreviewService({ config: testConfig(), port: fake })).toThrow(PreviewStateError);
  });

  it("temp files left by a failed save are removed at start", () => {
    initState(stateDir, clock.ms);
    const stale = path.join(stateDir, `${STATE_FILE}.tmp-123-abcd`);
    writeFileSync(stale, "partial");
    newService();
    expect(existsSync(stale)).toBe(false);
  });

  it("persisted events and outcomes are validated field by field: anything the whitelist would not produce stops the start", async () => {
    initState(stateDir, clock.ms);
    const file = path.join(stateDir, STATE_FILE);
    const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const id = "rCCCCCCCCCCCCCCCCCCCCCC";
    const valid = filterOutcome(cleanResult(), AUDIT, {});
    const runOf = (patch: Record<string, unknown>): Record<string, unknown> => ({ id, taskId: TASK, state: "finished", startedAt: clock.ms - 30_000, notAfter: clock.ms - 30_000 + 60_000, deadline: clock.ms + DEADLINE_MS, endedAt: clock.ms, events: [{ type: "worker_accepted", signatureValid: true }], outcome: valid, ...patch });
    state["lifetimeRuns"] = 1;
    const poisoned = [
      { events: [{ type: "worker_accepted", signatureValid: true, note: "/workspace/internal/file" }] },
      { events: [{ type: "worker_accepted", signatureValid: "yes" }] },
      { outcome: { ...valid, internal: "/workspace/internal/file" } },
      { outcome: { ...valid, worker: { ...valid.worker, extra: "4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c" } } },
      { outcome: { ...valid, worker: { ...valid.worker, ensLink: "https://evil.example/" } } },
      { outcome: { ...valid, calls: [{ ...valid.calls[0], inboundTx: `https://evil.example/tx/${TX_IN}` }] } },
      { outcome: { ...valid, answer: { text: "See tasks/task-a/report.html", withheld: false } } },
      { outcome: { ...valid, claims: { total: -1 } } },
    ];
    for (const patch of poisoned) {
      const text = JSON.stringify({ ...state, runs: [runOf(patch)] });
      writeFileSync(file, text);
      expect(() => newService(), JSON.stringify(patch).slice(0, 80)).toThrow(PreviewStateError);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
    // The same run as the whitelist produced it loads, and is answered through the same rebuild.
    writeFileSync(file, JSON.stringify({ ...state, runs: [runOf({})] }));
    await boot();
    const run = (await (await fetch(`${base}/api/runs/${id}`)).json()) as Record<string, any>;
    expect(run["outcome"]).toEqual(JSON.parse(JSON.stringify(valid)));
  });
});

describe("filtered outcome", () => {
  it("shows the expected fields from a clean result", async () => {
    await boot();
    const started = (await (await startAndFinish()).json()) as { id: string };
    const run = (await (await fetch(`${base}/api/runs/${started.id}`)).json()) as Record<string, any>;
    expect(run["state"]).toBe("finished");
    const outcome = run["outcome"];
    expect(outcome.worker).toMatchObject({ ensName: "worker-local.subetha-agents.eth", address: ADDR });
    expect(outcome.signatures).toEqual({ acceptance: "valid", answer: "valid" });
    expect(outcome.calls[0]).toMatchObject({ verdict: "verified", amount: "0.011", amountAtomic: "11000", asset: "test zUSDC", inboundTx: `https://sepolia.basescan.org/tx/${TX_IN}`, upstreamTx: `https://sepolia.basescan.org/tx/${TX_OUT}` });
    expect(outcome.audit.calls[0]).toMatchObject({ proofVerifiedByBinary: true, attribution: { grant: true, sessionRecord: true, statement: true } });
    expect(outcome.audit.disagreements).toBe(0);
    expect(outcome.answer).toEqual({ text: "eth-snapshot reports markPx = 1391.4; eth-snapshot reports prevDayPx = 1407.2.", withheld: false });
    expect(typeof run["elapsedSeconds"]).toBe("number");
  });

  it("carries none of the forbidden substrings when the requester's JSON is poisoned", async () => {
    fake.resultValue = poisonedResult();
    fake.auditValue = { ...AUDIT, file: "/Users/alice/.poc-live/tasks/x/requester-home/audit.json", note: "token secret" };
    fake.statusValues = [{ taskId: TASK, state: "done", events: [{ type: "worker_accepted", signatureValid: true, detail: "/Users/alice secret" }, { type: "bearer_token_event" }, { type: "ended", why: "/home/x" }], logFile: "/Users/alice/.poc-live/serve.log" }];
    await boot();
    const started = (await (await startAndFinish()).json()) as { id: string };
    const one = await (await fetch(`${base}/api/runs/${started.id}`)).text();
    const list = await (await fetch(`${base}/api/runs`)).text();
    const onDisk = readFileSync(path.join(stateDir, STATE_FILE), "utf8");
    for (const text of [one, list, onDisk]) for (const needle of FORBIDDEN) expect(text, needle).not.toContain(needle);
    const run = JSON.parse(one) as Record<string, any>;
    expect(run["outcome"].answer).toEqual({ withheld: true });
    expect(run["outcome"].calls[0].api).toBeUndefined();
    expect(run["outcome"].calls[0].paymentId).toBeUndefined();
    expect(run["outcome"].failure).toBeUndefined();
    expect(run["events"]).toEqual([{ type: "worker_accepted", signatureValid: true }, { type: "ended" }]);
  });

  it("the worker's answer is a strict whitelist", () => {
    expect(answerShown("eth-snapshot reports markPx = 1391.0; eth-snapshot reports prevDayPx = 1406.1.")).toBeDefined();
    expect(answerShown("Change: -1.07% (24h), mark 1391.0")).toBeDefined();
    const refused = [
      "Read /workspace/customer/report.txt",
      "See tasks/task-a/report.html",
      "C:\\Users\\x",
      "key 4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c",
      "abcdefghijklmnopqrstuvwx",
      `0x${"a".repeat(64)}`,
      "x".repeat(10) + " " + "y ".repeat(150),
      'say "hi"',
      "it's",
      "<script>",
      "mail me@example.org",
      "line\nbreak",
      "",
    ];
    for (const text of refused) expect(answerShown(text), text).toBeUndefined();
    expect(answerShown("a ".repeat(150).trim())).toBeDefined(); // 299 characters
    expect(answerShown("ab ".repeat(101))).toBeUndefined(); // 302 characters
  });

  it("falls back to the payment id and the payer address when a transaction is not recorded", () => {
    const result = cleanResult();
    (result["reservedCalls"] as Record<string, unknown>[])[0]!["routerToApiTx"] = undefined;
    const outcome = filterOutcome(result, undefined, { payerAddress: ADDR });
    expect(outcome.calls[0]).toMatchObject({ paymentId: "a7e5e5c0-cfc4-44d5-9397-58888ca4edd2", payerLink: `https://sepolia.basescan.org/address/${ADDR}` });
    expect(outcome.calls[0]!.txNote).toMatch(/^Not every transaction .* in the requester's records/);
  });
});

describe("bind, origin, methods, headers", () => {
  it("refuses a non-loopback bind", async () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "example.com", "localhost", ""]) expect(() => assertLoopbackHost(host), host).toThrow(PreviewConfigError);
    expect(() => configFromEnv({ ...DEV_ENV(stateDir), PREVIEW_HOST: "0.0.0.0" })).toThrow(PreviewConfigError);
    initState(stateDir, clock.ms);
    await expect(listen(createPreviewServer(new PreviewService({ config: testConfig(), port: fake })), { host: "0.0.0.0", port: 0 })).rejects.toThrow(PreviewConfigError);
    expect(() => assertLoopbackHost("127.0.0.1")).not.toThrow();
    expect(() => assertLoopbackHost("::1")).not.toThrow();
  });

  it("requires an exact https public origin unless PREVIEW_DEV=1", () => {
    const env = { PREVIEW_STATE_DIR: stateDir, PREVIEW_POC_DATA_DIR: stateDir };
    expect(() => configFromEnv(env)).toThrow(PreviewConfigError);
    for (const origin of ["http://preview.example.org", "https://preview.example.org/", "https://preview.example.org/path", "https://user:pw@preview.example.org", "https://preview.example.org?x=1", "preview.example.org"]) expect(() => configFromEnv({ ...env, PREVIEW_PUBLIC_ORIGIN: origin }), origin).toThrow(PreviewConfigError);
    expect(configFromEnv({ ...env, PREVIEW_PUBLIC_ORIGIN: "https://preview.example.org" }).publicOrigin).toBe("https://preview.example.org");
    expect(configFromEnv({ ...env, PREVIEW_PUBLIC_ORIGIN: "https://preview.example.org:8443" }).dev).toBe(false);
  });

  it("refuses cross-origin and non-JSON starts (development fallback)", async () => {
    await boot();
    const cases: [Record<string, string>, number][] = [
      [{ origin: "https://evil.example" }, 403],
      [{ origin: "null" }, 403],
      [{ origin: base.replace("http:", "https:") }, 403],
      [{ origin: `${base}/` }, 403],
      [{ "sec-fetch-site": "cross-site" }, 403],
      [{ "sec-fetch-site": "same-site" }, 403],
      [{ "content-type": "text/plain" }, 415],
      [{ "content-type": "application/x-www-form-urlencoded" }, 415],
    ];
    for (const [headers, status] of cases) expect((await post(headers)).status, JSON.stringify(headers)).toBe(status);
    expect((await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect(fake.submits).toHaveLength(0);
  });

  it("with a public origin: exact string only; missing fetch metadata is judged by the origin", async () => {
    await boot({ publicOrigin: "https://preview.example.org", dev: false });
    const noMeta = (origin: string): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", origin }, body: "{}" });
    expect((await post()).status).toBe(403); // the Host fallback is off
    expect((await noMeta("http://preview.example.org")).status).toBe(403); // scheme mismatch
    expect((await noMeta("https://preview.example.org/")).status).toBe(403);
    expect((await noMeta("https://preview.example.org:443")).status).toBe(403);
    expect((await noMeta("https://user@preview.example.org")).status).toBe(403);
    expect((await noMeta("https://PREVIEW.example.org")).status).toBe(403);
    expect((await noMeta("https://preview.example.org")).status).toBe(202);
    await service.idle();
    expect(fake.submits).toHaveLength(1);
  });

  it("allows only the listed methods and caps the body", async () => {
    await boot();
    for (const method of ["PUT", "DELETE", "PATCH"]) expect((await fetch(`${base}/api/runs`, { method })).status).toBe(405);
    expect((await fetch(`${base}/`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: "{}" })).status).toBe(405);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await post({}, JSON.stringify({ pad: "x".repeat(2000) }))).status).toBe(413);
    expect((await post({}, "[1]")).status).toBe(400);
    expect(fake.submits).toHaveLength(0);
  });

  it("sends security headers and no-store", async () => {
    await boot();
    const page = await fetch(`${base}/`);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    for (const route of ["/api/runs", "/healthz"]) expect((await fetch(`${base}${route}`)).headers.get("cache-control")).toBe("no-store");
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true, busy: false, acceptingRuns: true, stoppedBecause: null });
  });

  it("the page references no external resource; the CSP hashes match the inline blocks actually served", async () => {
    await boot({ mainDemoUrl: "https://demo.example.org" });
    const page = await fetch(`${base}/`);
    const csp = page.headers.get("content-security-policy")!;
    const html = await page.text();
    expect(html).not.toMatch(/\ssrc\s*=/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<(img|iframe|object|embed|video|audio|source)\b/i);
    expect(html).not.toMatch(/@import|url\(/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(1);
    expect(styles).toHaveLength(1);
    const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("base64");
    expect(csp).toContain(`script-src 'sha256-${hash(scripts[0]!)}'`);
    expect(csp).toContain(`style-src 'sha256-${hash(styles[0]!)}'`);
    expect(html).toContain("Hire the worker (one real testnet run)");
    expect(html).toContain("Development mode");
    expect(html).not.toMatch(/delegat/i);
    expect(pageHtml(testConfig())).not.toContain(stateDir);
    expect(pageHtml({ ...testConfig(), dev: false, publicOrigin: "https://preview.example.org" })).not.toContain("Development mode");
  });
});

describe("round 2: refusals, clocks, answer guard, page decisions", () => {
  it("only answers that prove no task was queued clear busy; withheld, requester_error, daemon_answer_invalid and unknown codes are uncertain", async () => {
    for (const error of ["withheld", "requester_error", "daemon_answer_invalid", "ens_unreachable", "some_new_code"]) {
      fake = new FakePort();
      fake.submitAnswer = { ok: false, error };
      await boot();
      expect((await startAndFinish()).status, error).toBe(202);
      expect(service.store.data.runs[0]!.state, error).toBe("uncertain");
      expect(service.busy, error).toBe(true);
      expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.77" })), error).toBe("busy");
      clock.ms += DEADLINE_MS + 25 * 3_600_000; // past the deadline and the per-visitor day window
    }
    for (const error of ["over_ceiling", "submission_stale", "witness_description_unavailable", "task_not_created", "requester_service_unreachable"]) {
      expect(PRE_ADMISSION_REFUSALS.has(error)).toBe(true);
      fake = new FakePort();
      fake.submitAnswer = { ok: false, error };
      await boot();
      expect((await startAndFinish()).status, error).toBe(202);
      expect(service.store.data.runs[0]!.state, error).toBe("refused");
      expect(service.busy, error).toBe(false);
      clock.ms += 25 * 3_600_000;
    }
    for (const error of ["withheld", "requester_error", "daemon_answer_invalid", "answer_lost"]) expect(PRE_ADMISSION_REFUSALS.has(error)).toBe(false);
  });

  it("uncertain busy follows the monotonic deadline: a wall clock jump back does not extend it, a jump forward does not end it", async () => {
    monoClock = { ms: 1_000 };
    fake.submitAnswer = { ok: false, error: "answer_lost" };
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    expect(service.busy).toBe(true);
    clock.ms += 30 * 24 * 3_600_000; // wall forward a month
    expect(service.busy).toBe(true);
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.5" }))).toBe("admissions_disabled"); // the clock moved
    clock.ms -= 60 * 24 * 3_600_000; // wall back two months
    monoClock.ms += DEADLINE_MS - 1;
    expect(service.busy).toBe(true);
    monoClock.ms += 2;
    expect(service.busy).toBe(false); // although the wall clock is long before the recorded deadline
  });

  it("the running watcher uses the monotonic deadline from admission, whatever the wall clock does", async () => {
    monoClock = { ms: 5_000 };
    fake.statusValues = [{ taskId: TASK, state: "running", events: [] }];
    fake.onStatus = () => {
      clock.ms -= 10_000; // the wall clock keeps going backwards
    };
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    // The watcher stops at its monotonic deadline; the wall deadline is still ahead (the clock went back), so the run
    // stays uncertain rather than timed out, and admissions have stopped.
    expect(service.store.data.runs[0]!.state).toBe("uncertain");
    expect(service.stoppedBecause).toBe("clock_changed");
    expect(monoClock.ms).toBeGreaterThanOrEqual(5_000 + DEADLINE_MS);
    expect(monoClock.ms).toBeLessThan(5_000 + DEADLINE_MS + 3_000);
  });

  it("after a restart the monotonic deadline is rebuilt once from the persisted wall-clock deadline", async () => {
    monoClock = { ms: 0 };
    fake.submitGate = gate();
    await boot();
    expect((await post()).status).toBe(202);
    await tick();
    clock.ms += 10 * 60_000; // ten minutes later, a new process (its monotonic clock starts anew)
    monoClock = { ms: 0 };
    fake = new FakePort();
    await boot();
    expect(service.busy).toBe(true);
    clock.ms -= 5 * 24 * 3_600_000; // a later wall jump back changes nothing any more
    monoClock.ms += DEADLINE_MS - 10 * 60_000 - 1;
    expect(service.busy).toBe(true);
    monoClock.ms += 2;
    expect(service.busy).toBe(false);
  });

  it("an answer that passes the characters but trips the final guard is withheld as that field; run and list still answer 200", async () => {
    expect(answerShown("Authorization: Bearer abc")).toBeUndefined();
    expect(answerShown("my token is abc")).toBeUndefined();
    fake.resultValue = { ...cleanResult(), answerFromWorker: { untrusted: true, present: true, text: "Authorization: Bearer abc" } };
    await boot();
    const started = (await (await startAndFinish()).json()) as { id: string };
    const one = await fetch(`${base}/api/runs/${started.id}`);
    const list = await fetch(`${base}/api/runs`);
    expect(one.status).toBe(200);
    expect(list.status).toBe(200);
    expect(((await one.json()) as Record<string, any>)["outcome"].answer).toEqual({ withheld: true });
    expect(await list.text()).not.toContain("Bearer");
    expect(readFileSync(path.join(stateDir, STATE_FILE), "utf8")).not.toMatch(/Bearer|Authorization/);
  });

  it("a wall-clock step back after admission stops admissions (not merely ends busy); a step forward releases nothing early", async () => {
    monoClock = { ms: 0 };
    fake.submitAnswer = { ok: false, error: "answer_lost" };
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    clock.ms -= 10 * 60_000; // ten minutes back: the requester's wall-clock expiry now lies 10 minutes further away
    monoClock.ms += DEADLINE_MS + 1; // the preview's own busy period is over
    expect(service.busy).toBe(false);
    const refused = await post({ "x-forwarded-for": "198.51.100.9" });
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { message: string }).message).toMatch(/clock/);
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({ acceptingRuns: false, stoppedBecause: "clock_changed" });
    expect(fake.submits).toHaveLength(1);
  });

  it("failed status, a backward step, a monotonic timeout and a restart: still no admission until the original wall deadline", async () => {
    monoClock = { ms: 0 };
    fake.statusFails = true; // status requests for the known task fail
    const admittedAt = clock.ms;
    let stepped = false;
    fake.onStatus = () => {
      if (!stepped && monoClock!.ms >= 15 * 60_000) {
        stepped = true;
        clock.ms -= 10 * 60_000; // at monotonic minute 15 the wall clock steps back 10 minutes
      }
    };
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    expect(stepped).toBe(true);
    // The watcher reached its monotonic deadline while the wall clock is 10 minutes behind it.
    expect(monoClock.ms).toBeGreaterThanOrEqual(DEADLINE_MS);
    expect(clock.ms).toBeLessThan(admittedAt + DEADLINE_MS);
    const saved = JSON.parse(readFileSync(path.join(stateDir, STATE_FILE), "utf8")) as { lastSeenWall: number; runs: { state: string; deadline: number }[] };
    expect(saved.runs[0]!.state).toBe("uncertain"); // not terminal timed_out
    expect(saved.runs[0]!.deadline).toBe(admittedAt + DEADLINE_MS);
    expect(saved.lastSeenWall).toBeGreaterThanOrEqual(admittedAt + 15 * 60_000); // the earlier, higher time is kept
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.9" }))).toBe("admissions_disabled");

    // Restart with the wall clock where it now is (no further step): still no admission, and still busy.
    monoClock = { ms: 0 };
    fake = new FakePort();
    await boot();
    expect(service.busy).toBe(true);
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.9" }))).toBe("admissions_disabled");
    expect(fake.submits).toHaveLength(0);

    // After the original wall deadline (and past the last-seen time), a clean restart admits again.
    clock.ms = admittedAt + DEADLINE_MS + 60_000;
    monoClock = { ms: 0 };
    await boot();
    expect(service.busy).toBe(false);
    expect(service.disabled).toBe(false);
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.9" })).status).toBe(202);
    expect(fake.submits).toHaveLength(1);
  });

  it("a small wall-clock adjustment (within 30 s) changes nothing; a forward step stops admissions and does not end busy", async () => {
    monoClock = { ms: 0 };
    fake.submitAnswer = { ok: false, error: "answer_lost" };
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    clock.ms -= 20_000;
    expect(service.disabled).toBe(false);
    clock.ms += 20_000 + 3_600_000; // an hour forward
    expect(service.busy).toBe(true);
    expect(service.stoppedBecause).toBe("clock_changed");
  });

  it("restart after a backward step: the state's last-seen time is ahead, so the new process admits nothing", async () => {
    await boot();
    expect((await startAndFinish()).status).toBe(202);
    const seen = (JSON.parse(readFileSync(path.join(stateDir, STATE_FILE), "utf8")) as { lastSeenWall: number }).lastSeenWall;
    expect(seen).toBe(clock.ms);
    clock.ms -= 2 * 3_600_000; // the clock went back across the restart
    await boot();
    expect(await errorOf(await post({ "x-forwarded-for": "198.51.100.9" }))).toBe("admissions_disabled");
    expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({ stoppedBecause: "clock_changed" });
    // The last-seen time is never lowered; once the clock is past it again, a new process admits.
    expect((JSON.parse(readFileSync(path.join(stateDir, STATE_FILE), "utf8")) as { lastSeenWall: number }).lastSeenWall).toBe(seen);
    clock.ms = seen + 3 * 3_600_000;
    await boot();
    expect((await startAndFinish({ "x-forwarded-for": "198.51.100.9" })).status).toBe(202);
  });

  it("POST outcomes: only a validated 202 or a structured refusal of this server is unambiguous", () => {
    const accepted = { id: "rAAAAAAAAAAAAAAAAAAAAAA", state: "submitting", startedAt: "2026-12-06T12:00:00.000Z", elapsedSeconds: 0, events: [] };
    expect(classifyPost(202, accepted)).toBe("accepted");
    expect(classifyPost(202, null)).toBe("ambiguous"); // a truncated or unreadable body
    expect(classifyPost(202, { id: "x" })).toBe("ambiguous");
    expect(classifyPost(202, { ...accepted, id: "r1" })).toBe("ambiguous");
    expect(classifyPost(502, null)).toBe("ambiguous"); // a proxy's HTML error page
    expect(classifyPost(503, null)).toBe("ambiguous");
    expect(classifyPost(503, { error: "something_else" })).toBe("ambiguous");
    expect(classifyPost(500, { error: "internal" })).toBe("ambiguous");
    expect(classifyPost(0, null)).toBe("ambiguous");
    expect(classifyPost(429, { error: "busy", message: "x" })).toBe("refused");
    expect(classifyPost(503, { error: "requester_unavailable", message: "x" })).toBe("refused");
    expect(classifyPost(503, { error: "admissions_disabled", message: "x" })).toBe("refused");
    expect(classifyPost(403, { error: "cross_origin", message: "x" })).toBe("refused");
    expect(classifyPost(200, { error: "busy" })).toBe("ambiguous");
  });

  const run = (body: Record<string, unknown> = {}): Record<string, unknown> => ({ id: "rAAAAAAAAAAAAAAAAAAAAAA", state: "running", startedAt: "2026-12-06T12:00:00.000Z", ...body });
  const list = (body: Record<string, unknown>): PageEvent => ({ type: "list", status: 200, body: { runs: [], limits: {}, lifetimeUsed: 1, active: null, busy: false, ...body } });
  function walk(events: PageEvent[], from: PageState = PAGE_INITIAL_STATE): ReturnType<typeof pageStep>[] {
    const outs: ReturnType<typeof pageStep>[] = [];
    let state = from;
    for (const event of events) {
      const out = pageStep(state, event);
      outs.push(out);
      state = out.state;
    }
    return outs;
  }

  it("page sequence: ambiguous POST, then busy, then busy clears: still needs the acknowledgement; acknowledging leads to idle", () => {
    expect(PAGE_SCRIPT).toContain(PAGE_LOGIC_SOURCE);
    const outs = walk([{ type: "check" }, list({}), { type: "start" }, { type: "post", status: 202, body: null }, list({ busy: true }), list({ busy: true }), list({ busy: false })]);
    expect(outs[1]).toMatchObject({ enable: true });
    expect(outs[3]).toMatchObject({ enable: false, next: { fetch: "list" } });
    expect(outs[3]!.state.ambiguous).toBe(true);
    expect(outs[4]).toMatchObject({ enable: false, showAck: false, next: { fetch: "list", delay: 30000 } });
    const cleared = outs[6]!;
    expect(cleared).toMatchObject({ enable: false, showAck: true, next: null });
    expect(cleared.message).toMatch(/not known whether/);
    // The start button does nothing while blocked.
    expect(pageStep(cleared.state, { type: "start" })).toMatchObject({ enable: false, next: null });
    const after = walk([{ type: "ack" }, list({})], cleared.state);
    expect(after[0]).toMatchObject({ next: { fetch: "list" }, showAck: false });
    expect(after[1]).toMatchObject({ enable: true, showAck: false });
    expect(after[1]!.state.ambiguous).toBe(false);
  });

  it("page sequence: ambiguous POST, then the active run is followed to its end: still needs the acknowledgement", () => {
    const id = "rAAAAAAAAAAAAAAAAAAAAAA";
    const outs = walk([{ type: "check" }, list({}), { type: "start" }, { type: "post", status: 502, body: null }, list({ active: id, busy: true }), { type: "run", status: 200, body: run() }, { type: "run", status: 0, body: null }, { type: "run", status: 200, body: run({ state: "finished" }) }, list({})]);
    expect(outs[4]).toMatchObject({ next: { fetch: "run", runId: id } });
    expect(outs[5]).toMatchObject({ enable: false, next: { fetch: "run", delay: 3000 } });
    expect(outs[6]).toMatchObject({ enable: false, next: { fetch: "run" } });
    expect(outs[7]).toMatchObject({ next: { fetch: "list" } });
    expect(outs[8]).toMatchObject({ enable: false, showAck: true });
    expect(outs[8]!.state.ambiguous).toBe(true);
  });

  it("page sequence: an accepted start followed to its end, a refused start, and a failed list", () => {
    const id = "rAAAAAAAAAAAAAAAAAAAAAA";
    const accepted = walk([{ type: "check" }, list({}), { type: "start" }, { type: "post", status: 202, body: run({ state: "submitting" }) }, { type: "run", status: 200, body: run({ state: "finished" }) }, list({})]);
    expect(accepted[3]).toMatchObject({ next: { fetch: "run", runId: id } });
    expect(accepted[5]).toMatchObject({ enable: true, showAck: false });
    const refused = walk([{ type: "check" }, list({}), { type: "start" }, { type: "post", status: 429, body: { error: "visitor_hour_limit", message: "Each visitor..." } }, list({})]);
    expect(refused[3]!.message).toBe("Each visitor...");
    expect(refused[4]).toMatchObject({ enable: true, message: null });
    const failed = walk([{ type: "check" }, { type: "list", status: 0, body: null }]);
    expect(failed[1]).toMatchObject({ enable: false, showAck: false, next: null });
    expect(failed[1]!.message).toMatch(/unknown/);
    const failedAfterAmbiguous = walk([{ type: "check" }, list({}), { type: "start" }, { type: "post", status: 0, body: null }, { type: "list", status: 503, body: null }]);
    expect(failedAfterAmbiguous[4]!.message).toMatch(/unknown/);
    expect(failedAfterAmbiguous[4]!.state.ambiguous).toBe(true);
    expect(PAGE_SCRIPT).not.toMatch(/did not start/);
  });

  it("a reservation is not shown as a payment: 'Paid' only with the zUSDC inbound transaction", () => {
    expect(PAGE_SCRIPT).not.toMatch(/Paid call/);
    // A failed purchase: the reservation is recorded, no transaction is.
    const failedPurchase = cleanResult();
    const call = (failedPurchase["reservedCalls"] as Record<string, unknown>[])[0]!;
    delete call["requesterToRouterTx"];
    delete call["routerToApiTx"];
    call["zkTlsVerdict"] = "not_verified";
    call["reason"] = "purchase_failed";
    const failedRows = paymentRows(filterOutcome(failedPurchase, undefined, { payerAddress: ADDR }).calls[0]!);
    expect(failedRows.map((row) => row[0])).toEqual(["Reserved budget", "Payment id", "Payment", "Payer address"]);
    expect(failedRows[0]![1]).toBe("0.011 test zUSDC (11000 base units)");
    expect(failedRows[2]![1]).toBe("No payment transaction is recorded for this call. A reservation alone does not establish that a payment was made.");
    expect(failedRows.some((row) => /^Paid/.test(row[0]))).toBe(false);
    const paidRows = paymentRows(filterOutcome(cleanResult(), undefined, {}).calls[0]!);
    expect(paidRows.map((row) => row[0])).toEqual(["Reserved budget", "Payment id", "Paid (zUSDC to the Router)", "Router's USDC payment upstream"]);
    expect(paidRows[2]).toEqual(["Paid (zUSDC to the Router)", TX_IN, `https://sepolia.basescan.org/tx/${TX_IN}`]);
  });

  it("the page has the acknowledgement button and it starts hidden", async () => {
    await boot();
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toMatch(/<button id="ack" type="button" class="hidden">I have checked the recent runs: allow another start<\/button>/);
    expect(html).toMatch(/<button id="go" type="button" disabled>/);
  });
});

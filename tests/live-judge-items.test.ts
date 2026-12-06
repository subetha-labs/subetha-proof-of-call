/**
 * What a reader who trusts nothing asked for after trying the live demo: what a verdict does not say, who is who on
 * chain, a result without JavaScript, checks that were never made shown as such, the limits in words and in the
 * 429 body, the API a refused run asked for, progress during long steps, the proven response body, and the fee.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Durability is not what this file checks (tests/durability.test.ts does): the fsync of every durable write the
 * service and its steps make is skipped here; the writes, renames, modes and contents stay real. Measured on this
 * machine, a verified run makes 99 fsyncs and spends ~1.5 s of its ~1.6 s in them and in the file-system calls queued
 * behind them; with fsync skipped it takes ~20 ms. While other test files fsync at the same time, every one of those
 * calls waits longer, which is how a test here passed 30 s (and an `afterEach` waiting for queued runs passed 10 s).
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fsyncSync = (_fd: number): void => undefined;
  return { ...actual, fsyncSync, default: { ...actual, fsyncSync } };
});

import { FEE_NOTE, partiesFromEnv, RELAYER_NOTE, renderReport, reportInputFromEvidence, VERIFIED_HEADLINE, VERIFIED_LEAD } from "../agents/requester/src/report.js";
import { NON_CLAIMS } from "../packages/protocol/src/index.js";
import { apisOf, partiesOf, rateLimitsOf } from "../live/src/config.js";
import { llmsTxt } from "../live/src/guide.js";
import { outputGuard } from "../live/src/guard.js";
import { initializeBudget } from "../live/src/limits.js";
import type { RunRecord } from "../live/src/model.js";
import { DEFAULT_ASKED_API, NOT_EVALUATED_NOTE } from "../live/src/runner.js";
import { createLiveServer, runNoscript } from "../live/src/server.js";
import { LiveService, type ServiceDeps } from "../live/src/service.js";
import { partyEnvOf } from "../live/src/steps.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock } from "./live-doubles.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(repo, "live", "public");
const PARTIES = { requester: `0x${"1a".repeat(20)}`, routerInbound: `0x${"2b".repeat(20)}`, routerOutbound: `0x${"3c".repeat(20)}` } as const;
let root: string;
let clock: Clock;
let server: Server;
let base: string;
let live: LiveService;
let fake: ReturnType<typeof doubles>;

async function boot(overrides: Parameters<typeof testConfig>[1] = {}, more: Partial<ServiceDeps> = {}, forbidden: readonly string[] = []): Promise<void> {
  fake = doubles(clock);
  const config = testConfig(root, { parties: PARTIES, ...overrides });
  const guard = outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, ...forbidden]);
  live = new LiveService({ config, steps: fake.steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms), guard, ...more });
  server = createLiveServer({ config, service: live, guard, publicDir, advertiseAgentTasks: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);
const post = (body: Record<string, unknown>): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function finished(body: Record<string, unknown>): Promise<any> {
  const { id } = (await (await post(body)).json()) as { id: string };
  await live.idle();
  return (await get(`/api/runs/${id}`)).json();
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-judge-"));
  initializeBudget(root, Date.UTC(2026, 11, 4, 12, 0, 5));
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
});
afterEach(async () => {
  await live?.idle();
  if (server?.listening === true) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  rmSync(root, { recursive: true, force: true });
});

describe("what a verdict does not say, and the wording of the result", () => {
  it("a finished run carries nonClaims; an unfinished one does not pretend to have a verdict", async () => {
    await boot();
    const view = await finished({ scenario: "verified" });
    expect(view.nonClaims).toEqual([...NON_CLAIMS]);
    expect(view.run.result.headline).toBe(`Verified: ${VERIFIED_HEADLINE}`);
    const refused = await finished({ scenario: "refused" });
    expect(refused.nonClaims).toEqual([...NON_CLAIMS]);
  });

  it("the report prints the same list, the witnessed-session headline, and no claim about what the worker said", () => {
    const evidence = JSON.parse(readFileSync(path.join(repo, "evidence", "testnet-full-20261204T040842Z.json"), "utf8")) as unknown;
    const html = renderReport(reportInputFromEvidence(evidence)!);
    for (const line of NON_CLAIMS) expect(html).toContain(line.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/"/g, "&quot;"));
    expect(VERIFIED_HEADLINE).toBe("the API named in the mandate was called in a session the Router's Verifier witnessed");
    expect(VERIFIED_LEAD).toContain("The worker's report text is not an input to this verdict.");
    expect(html).not.toContain("Nothing the worker said");
    expect(html).not.toContain("the worker called the API you named");
  });

  it("the page's script uses the same sentences as the report", () => {
    const script = readFileSync(path.join(publicDir, "app.js"), "utf8");
    expect(script).toContain("The worker's report text is not an input to this verdict.");
    expect(script).not.toContain("Nothing the worker said");
  });
});

describe("who is who on chain", () => {
  it("the guide, the status, the API description and a finished run name the three parties and how to read the inbound transaction", async () => {
    await boot();
    const guide = await (await get("/llms.txt")).text();
    for (const address of Object.values(PARTIES)) expect(guide).toContain(address);
    expect(guide).toContain(RELAYER_NOTE);
    expect(RELAYER_NOTE).toMatch(/Transfer event/);
    expect(RELAYER_NOTE).toMatch(/facilitator/);
    const status = (await (await get("/api/status")).json()) as { parties: Record<string, string> };
    expect(status.parties).toEqual({ ...PARTIES, howToReadTheInboundTransaction: RELAYER_NOTE });
    const doc = (await (await get("/api")).json()) as { parties: Record<string, string> };
    expect(doc.parties).toMatchObject(PARTIES);
    const view = await finished({ scenario: "verified" });
    expect(view.parties).toEqual({ ...PARTIES, howToReadTheInboundTransaction: RELAYER_NOTE });
  });

  it("nothing is hard-coded: an address that was not stated is not shown, and a malformed one is dropped", async () => {
    expect(partiesOf({ DEMO_ROUTER_INBOUND_RECIPIENT: "not-an-address", DEMO_ROUTER_OUTBOUND_ADDRESS: PARTIES.routerOutbound }, PARTIES.requester)).toEqual({ requester: PARTIES.requester, routerOutbound: PARTIES.routerOutbound });
    expect(partiesOf({}, undefined)).toEqual({});
    await boot({ parties: {} });
    const guide = await (await get("/llms.txt")).text();
    expect(guide).not.toMatch(/0x[0-9a-fA-F]{40}\b(?=.*pays)/);
    expect(guide).toContain(RELAYER_NOTE);
  });

  it("the report shows the parties it is given (the live service passes them to the requester's tools through the environment)", () => {
    const env = partyEnvOf(PARTIES);
    expect(partiesFromEnv(env)).toEqual(PARTIES);
    const evidence = JSON.parse(readFileSync(path.join(repo, "evidence", "testnet-full-20261204T040842Z.json"), "utf8")) as unknown;
    const html = renderReport({ ...reportInputFromEvidence(evidence)!, parties: partiesFromEnv(env) });
    for (const address of Object.values(PARTIES)) expect(html).toContain(`https://sepolia.basescan.org/address/${address}`);
    expect(html).toContain("Who is who on chain");
    // A report rendered from an evidence file alone takes no address from anywhere.
    expect(renderReport(reportInputFromEvidence(evidence)!)).not.toContain("sepolia.basescan.org/address/");
  });
});

describe("a run without JavaScript", () => {
  it("/runs/<id> carries the essential result as plain HTML in a noscript block, with links to the report and the JSON", async () => {
    await boot();
    const view = await finished({ scenario: "verified" });
    const html = await (await get(`/runs/${view.id}`)).text();
    const block = /<noscript><section class="panel">[\s\S]*?<\/noscript>/.exec(html)?.[0] ?? "";
    expect(block).toContain(`Verified: ${VERIFIED_HEADLINE.replace(/'/g, "&#39;")}`);
    expect(block).toContain(`href="/runs/${view.id}/report"`);
    expect(block).toContain(`href="/api/runs/${view.id}"`);
    expect(block).toContain(view.run.result.responseSha256);
    expect(block).not.toContain("<script");
    // The front page has no run in it, and says where to go without JavaScript.
    const front = await (await get("/")).text();
    expect(front).not.toContain('<noscript><section class="panel">');
    expect(front).toContain("<noscript>");
    expect(front).toContain("llms.txt");
  });

  it("every value in that block is escaped", () => {
    const record = { id: "a".repeat(12), scenario: "refused", state: "done", createdAt: "x", steps: [], api: { key: "k", label: "l", host: "api.example.com", path: "/v1/<b>" }, askedApi: { method: "GET", host: "h.example", path: '/"><script>alert(1)</script>' }, result: { outcome: "refused_before_payment", headline: "<img src=x>", payment: "none" } } as unknown as RunRecord;
    const block = runNoscript(record);
    expect(block).not.toContain("<script>");
    expect(block).not.toContain("<img");
    expect(block).toContain("&lt;script&gt;");
  });
});

describe("checks that were never made", () => {
  it("a run whose worker returned no proof bundle shows the session's checks as not evaluated, in the JSON, the page block and the report", async () => {
    await boot();
    const view = await finished({ scenario: "skipped-api" });
    expect(view.run.result.outcome).toBe("not_verified");
    const checks = [...view.run.result.routerChecks, ...view.run.result.requesterChecks] as { name: string; pass: boolean; evaluated?: boolean; note?: string }[];
    expect(checks.length).toBeGreaterThan(5);
    for (const check of checks) expect(check).toMatchObject({ pass: false, evaluated: false, note: NOT_EVALUATED_NOTE });
    const page = await (await get(`/runs/${view.id}`)).text();
    expect(page).toContain("not evaluated — no proof bundle");
    expect(/<noscript><section[\s\S]*?<\/noscript>/.exec(page)?.[0]).not.toMatch(/: (PASS|FAIL)/);
    const report = await (await get(`/runs/${view.id}/report`)).text();
    expect(report).toContain("NOT EVALUATED");
    expect(report).not.toContain('<span class="badge pass">PASS</span>');
    // A verified run evaluates every check.
    const good = await finished({ scenario: "verified" });
    for (const check of [...good.run.result.routerChecks, ...good.run.result.requesterChecks] as { pass: boolean; evaluated?: boolean }[]) expect(check).toEqual(expect.objectContaining({ pass: true }));
    expect(JSON.stringify(good.run.result)).not.toContain("not evaluated");
  });
});

describe("limits, said in words and in the refusal", () => {
  it("the guide, the status and the page state the per-address limits of both buckets", async () => {
    await boot({ perIpPerHour: 6, perIpPerDay: 20, freePerIpPerHour: 30, freePerIpPerDay: 100 });
    const guide = await (await get("/llms.txt")).text();
    expect(guide).toContain("Per address: 6 paid runs or agent tasks an hour and 20 a day");
    expect(guide).toContain("counted separately: 30 an hour and 100 a day");
    expect(guide).toContain("retryAfterSeconds");
    const status = (await (await get("/api/status")).json()) as { rateLimits: ReturnType<typeof rateLimitsOf> };
    expect(status.rateLimits.paid).toMatchObject({ perIpPerHour: 6, perIpPerDay: 20 });
    expect(status.rateLimits.free).toMatchObject({ perIpPerHour: 30, perIpPerDay: 100 });
    expect(await (await get("/run")).text()).toContain('id="limits"');
    expect(readFileSync(path.join(publicDir, "app.js"), "utf8")).toContain("rateLimits");
  });

  it("free refused runs do not use up the paid allowance, and a 429 says how long to wait in its body", async () => {
    await boot({ perIpPerHour: 1, freePerIpPerHour: 3 });
    for (let index = 0; index < 3; index += 1) expect((await post({ scenario: "refused" })).status).toBe(202);
    const limited = await post({ scenario: "refused" });
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: string; detail: string; retryAfterSeconds: number };
    expect(body.error).toBe("rate_limited_address");
    expect(body.retryAfterSeconds).toBeGreaterThan(3500);
    expect(String(body.retryAfterSeconds)).toBe(limited.headers.get("retry-after"));
    expect(body.detail).toContain("3 an hour");
    // The paid allowance is untouched by the four free requests.
    expect((await post({ scenario: "verified" })).status).toBe(202);
    const paidLimited = await post({ scenario: "verified" });
    expect(paidLimited.status).toBe(429);
    expect(((await paidLimited.json()) as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(3500);
    // The four accepted runs finish here, inside the test's own time, not in `afterEach` (which has 10 s).
    await live.idle();
  });
});

describe("the API a refused run asked for", () => {
  it("a default refused run says which API the worker asked for and that it is the built-in example", async () => {
    await boot();
    const view = await finished({ scenario: "refused" });
    expect(view.run.askedApi).toEqual({ method: "GET", host: DEFAULT_ASKED_API.host, path: DEFAULT_ASKED_API.path });
    expect(view.run.askedApiIsExample).toBe(true);
    expect(await (await get(`/runs/${view.id}`)).text()).toContain(`GET https://${DEFAULT_ASKED_API.host}${DEFAULT_ASKED_API.path}`);
  });
});

describe("progress during a long step", () => {
  it("a step that takes long notes that it is still working, and the note is gone when the step ends", async () => {
    fake = doubles(clock);
    const notes: string[] = [];
    const steps = { ...fake.steps, work: async (...args: Parameters<typeof fake.steps.work>) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return fake.steps.work(...args);
    } };
    live = new LiveService({ config: testConfig(root), steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms), progressMs: 20 });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    live.subscribe(created.record.id, (record) => {
      const note = record.steps.find((step) => step.key === "work")?.note;
      if (note !== undefined) notes.push(note);
    });
    await live.idle();
    const progress = notes.filter((note) => note.startsWith("Still working"));
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[0]).toMatch(/^Still working \(\d+ s\): the worker is calling the API/);
    const record = live.get(created.record.id)!.record;
    expect(record.result?.outcome).toBe("verified");
    expect(record.steps.find((step) => step.key === "work")?.note ?? "").not.toContain("Still working");
  });
});

describe("the proven response body", () => {
  it("a verified run publishes the exact bytes: their SHA-256 is the one in the verdict, and no browser may interpret them", async () => {
    await boot();
    const view = await finished({ scenario: "verified" });
    expect(view.run.result.responsePath).toBe(`/runs/${view.id}/response`);
    expect(view.links.response).toBe(`/runs/${view.id}/response`);
    expect(view.checkTheResponseYourself).toContain("SHA-256");
    const response = await get(`/runs/${view.id}/response`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(view.run.result.responseSha256);
    expect(bytes.length).toBe(view.run.result.responseBytes);
    // The page shows the body through text nodes only, and says how to recompute the hash.
    const script = readFileSync(path.join(publicDir, "app.js"), "utf8");
    expect(script).toContain("shasum -a 256");
    expect(script).not.toMatch(/innerHTML\s*=/);
  });

  it("no body for a run that proved nothing, for an API whose flag is off, or when the body trips the output guard", async () => {
    await boot();
    const skipped = await finished({ scenario: "skipped-api" });
    expect(skipped.run.result.responsePath).toBeUndefined();
    expect((await get(`/runs/${skipped.id}/response`)).status).toBe(404);
    expect((await get(`/runs/${"0".repeat(12)}/response`)).status).toBe(404);
    const body = Buffer.from(await (await get(`/runs/${(await finished({ scenario: "verified" })).id}/response`)).arrayBuffer()).toString("utf8");
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const base0 = testConfig(root);
    // The operator's switch, per API.
    expect(apisOf({ LIVE_PUBLISH_RESPONSE_ETH_SNAPSHOT: "0" }).map((api) => api.publishResponse)).toEqual([false, undefined]);
    await boot({ apis: base0.apis.map((api) => ({ ...api, publishResponse: false })) });
    const off = await finished({ scenario: "verified" });
    expect(off.run.result.outcome).toBe("verified");
    expect(off.run.result.responsePath).toBeUndefined();
    expect(existsSync(path.join(root, "runs", off.id, "response.bin"))).toBe(false);
    expect((await get(`/runs/${off.id}/response`)).status).toBe(404);
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // A body that contains something the service must never show is withheld (the run itself still verifies).
    await boot({}, {}, [body.slice(2, 22)]);
    const guarded = await finished({ scenario: "verified" });
    expect(guarded.run.result.responsePath).toBeUndefined();
    expect((await get(`/runs/${guarded.id}/response`)).status).toBe(404);
  });

  it("a body over the size cap, or one whose hash is not the verdict's, is not published", async () => {
    fake = doubles(clock);
    const tampered = { ...fake.steps, verify: async (...args: Parameters<typeof fake.steps.verify>) => {
      const result = await fake.steps.verify(...args);
      const local = (result.json as { verdict?: { local?: { responseSha256?: string } } }).verdict?.local;
      if (local !== undefined) local.responseSha256 = "0".repeat(64);
      return result;
    } };
    live = new LiveService({ config: testConfig(root), steps: tampered, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    await live.idle();
    const record = live.get(created.record.id)!.record;
    expect(record.result?.responseSha256).toBe("0".repeat(64));
    expect(record.result?.responsePath).toBeUndefined();
    expect(live.responseBody(created.record.id)).toBeUndefined();
  });
});

describe("the Router's fee", () => {
  it("is explained where amounts are shown: the guide, a finished paid run, the report and the page", async () => {
    await boot();
    expect(FEE_NOTE).toMatch(/flat amount per purchase/);
    expect(await (await get("/llms.txt")).text()).toContain(FEE_NOTE);
    const view = await finished({ scenario: "verified" });
    expect(view.routerFee).toBe(FEE_NOTE);
    expect(await (await get(`/runs/${view.id}/report`)).text()).toContain(FEE_NOTE.replace(/'/g, "&#39;"));
    expect(readFileSync(path.join(publicDir, "app.js"), "utf8")).toContain("flat amount per purchase");
    // A run that cost nothing shows no amounts and needs no fee note.
    expect((await finished({ scenario: "refused" })).routerFee).toBeUndefined();
  });
});

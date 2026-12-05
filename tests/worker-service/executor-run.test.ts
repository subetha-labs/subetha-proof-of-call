/**
 * WK3: the REAL runner (`agents/worker-service/src/runner.ts`) and the grantee attach client, with real processes —
 * the committed gated supervisor and loopback forwarder, the delivery binary's stand-in
 * (`tests/requester-remote/fake-executor.mjs` behind one executable), and a minimal witness double for the grantee
 * attach (`executor-kill-daemon.ts`; the witness's own grantee path, task WS1, is not in this worktree).
 *
 * - Part 1 of WK2's `runnerContract` against the real runner (part 2 belongs to the invalid fake only).
 * - Design 7.3: each durable write before the action it guards; one attach attempt; one proof attempt; K_gate; the
 *   absolute time bound; the response read from `executor/private/secret.json`; the bundle handed to the executor.
 * - Requirement WW-2: one outbound connection, to the allow-listed origin, no redirect followed, nothing sent after
 *   the request head before the `101`, certificate verification not weakened.
 * - WET-10 (double part, real runner): markers of the credential and of the payload — plain and hex-encoded — in
 *   nothing that is retained; the plaintext files gone by name; modes 0700 / 0600; the binary's environment.
 * - Design 7.4: `recover` and `resolveByOperator` are separate paths; the startup order.
 *
 * The run root here is a plain temporary directory (the capped filesystem: `executor-storage.test.ts`,
 * `executor-kill.test.ts`). The clock is injected; waits are for conditions, never for durations.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { attachGrantee } from "../../agents/worker-service/src/attach-client.js";
import { ExecutionStore, unownedQuarantineKey, type ExecutionRecord, type QuarantineRecord } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor, type CallRunner, type RunResult, type RunUpdate } from "../../agents/worker-service/src/executor.js";
import { GRANTEE_REQUEST_VERSION, WORKER_EXECUTOR_THRESHOLDS, type GranteeSessionRequest } from "../../packages/protocol/src/execution-grant.js";
import { sha256Hex, suppliedTextOf } from "../../packages/protocol/src/witness.js";
import { listProcesses } from "../../packages/runtime/src/gated-exec.js";
import { makeTestCert } from "../identity/tls-fixture.js";
import { admitCall, barrier, bedView, Clock, makeBed, plantExecution, removeTempDirs, runnerContract, secretOf, tempDir, type Bed } from "./executor-fakes.js";
import { makeRealHarness, plaintextLeft, standInPayload, startWitnessDouble, type RealHarness, type RealHarnessOptions } from "./executor-kill-daemon.js";

// ---------------------------------------------------------------------------------------------------------------
// WK2's contract, part 1, against the real runner
// ---------------------------------------------------------------------------------------------------------------

runnerContract((env) => makeRealHarness(env), { label: "the real runner, real processes", part2: false });

// ---------------------------------------------------------------------------------------------------------------
// The runner itself
// ---------------------------------------------------------------------------------------------------------------

let clock: Clock;
let harness: RealHarness;
const beds: Bed[] = [];

async function setup(options: RealHarnessOptions = {}): Promise<void> {
  clock = new Clock();
  harness = await makeRealHarness({ clock: clock.now }, options);
}
async function open(previous?: Bed): Promise<Bed> {
  const bed = await makeBed(harness, clock, {}, previous);
  beds.push(bed);
  return bed;
}
afterEach(async () => {
  for (const bed of beds.splice(0)) {
    await bed.executor.idle();
    bed.executor.stop();
    bed.store.close();
  }
  await harness?.close();
  removeTempDirs();
});

/** A call run straight through the runner (no executor): the record is only planted, so nothing but the runner acts. */
async function directCall(bed: Bed, taskId: string): Promise<{ record: ExecutionRecord; call: Parameters<CallRunner["run"]>[0] }> {
  const record = plantExecution(bed, harness, clock, taskId, {}, false);
  return { record, call: await harness.prepareCall(record, clock.nowMs) };
}
const noop = async (): Promise<void> => undefined;
const failure = (result: RunResult): string => (result.outcome === "failed" ? `${result.failure.stage}:${result.failure.reason}` : "bundle");
/** Everything the runner started for a call, confirmed gone and removed: no test leaves a process or a directory. */
async function finish(record: ExecutionRecord): Promise<void> {
  expect(await harness.runner.cleanup({ ...record, supervisors: harness.supervisors().map((entry) => entry.identity) })).toBe("done");
  expect(readdirSync(harness.runDir)).toEqual([]);
}
const tokenBearers = async (): Promise<number> => {
  const tokens = harness.supervisors().map((entry) => entry.identity.token);
  return (await listProcesses()).filter((entry) => tokens.some((token) => entry.command.includes(token))).length;
};

describe("design 7.3: one call through the executor and the real runner", () => {
  it("bundle_ready with a statement; the response is the payload of secret.json; the run directory, the order and every plaintext file are gone; only bundle, statement and record are retained [WET-10]", async () => {
    await setup();
    const bed = await open();
    const input = await admitCall(bed, clock, "t-ok");
    await bed.executor.idle();
    const state = bed.executor.state({ taskId: "t-ok", taskSecret: secretOf("t-ok"), seq: 1 }, bed.views.get("t-ok"));
    expect(state).toMatchObject({ ok: true, state: "bundle_ready", handoverSha256: expect.any(String) });
    if (!("ok" in state) || !state.ok) throw new Error("state");
    expect(state.statement?.text).toContain("outcome: bundle");
    const bundle = Buffer.from(state.bundle!.b64, "base64");
    expect(JSON.parse(bundle.toString("utf8"))).toMatchObject({ version: "fake-bundle-v1" });
    expect(state.statement?.text).toContain(sha256Hex(bundle));

    // The response: `payload_hex` of the binary's own output, hex-decoded — its text for the brain, its raw digest.
    const payload = standInPayload(harness.standIn.marker);
    expect(bed.executor.takeResponse("t-ok", 1)).toEqual({ text: suppliedTextOf(payload), sha256: sha256Hex(payload) });

    // One attach, authenticated by the 7.6 text the double rebuilt; one session start, one proof start.
    expect(harness.witness.seen()).toHaveLength(1);
    expect(harness.witness.seen()[0]).toMatchObject({ paymentId: input.grant.paymentId, authenticated: true, preAnswerBytes: 0 });
    expect(harness.witness.connections()).toBe(1);
    expect(harness.standIn.starts("executor-session")).toHaveLength(1);
    expect(harness.standIn.starts("executor-prove")).toHaveLength(1);

    // Cleanup → done → slot, and nothing of the plaintext anywhere the worker keeps files.
    const found = bed.store.read("t-ok", 1);
    expect(found?.kind === "record" && found.record.cleanup).toBe("done");
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(readdirSync(harness.runDir)).toEqual([]);
    const credentialMarker = `CREDENTIAL-MARKER-${harness.standIn.marker}`;
    const left = plaintextLeft([harness.runDir, bed.execDir], [harness.standIn.marker, credentialMarker]);
    expect(left).toEqual({ named: [], marked: [] });
    expect(readdirSync(bed.execDir).filter((name) => name.startsWith("t-ok-1")).sort()).toEqual(["t-ok-1.bundle", "t-ok-1.json"]);
    // The binary wrote its markers to stdout and stderr: the supervisor discarded both (nothing under the run root or
    // the execution directory has them, checked above), and the executor's log lines are fixed texts.
    expect(bed.logs.join("\n")).not.toContain(harness.standIn.marker);
    expect(await tokenBearers()).toBe(0);
  });

  it("the binary gets the allow-listed environment only, core dumps off, the lab's arguments with the loopback forwarder, and the order file is the canonical bytes the executor checked (0600, in a 0700 directory)", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-env");
    const modes: Record<string, number> = {};
    let orderOnDisk: Buffer | undefined;
    const result = await harness.runner.run(call, async (update) => {
      if (update.at !== "gate_opened") return;
      const run = path.join(harness.runDir, record.runToken);
      const [inner] = readdirSync(run);
      modes["run"] = statSync(run).mode & 0o777;
      modes["inner"] = statSync(path.join(run, inner!)).mode & 0o777;
      modes["order"] = statSync(path.join(run, inner!, "order_final.json")).mode & 0o777;
      orderOnDisk = readFileSync(path.join(run, inner!, "order_final.json"));
      // The directory under the run directory carries the session supervisor's token, and so does the binary's argv.
      expect(inner).toBe(`t-${harness.supervisors()[0]!.identity.token}`);
    });
    expect(result.outcome).toBe("bundle");
    expect(modes).toEqual({ run: 0o700, inner: 0o700, order: 0o600 });
    expect(orderOnDisk?.equals(call.finalOrder)).toBe(true);
    const dumps = harness.standIn.envDumps();
    expect(dumps.map((dump) => dump.command)).toEqual(["executor-session", "executor-prove"]);
    for (const dump of dumps) {
      // macOS adds this one variable inside every process that loads CoreFoundation; the supervisor does not pass it.
      expect(Object.keys(dump.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort()).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
      expect(dump.env["PATH"]).toBe("/usr/bin:/bin");
      expect(dump.coreLimit).toBe("0");
    }
    const sessionArgs = dumps[0]!.argv;
    expect(sessionArgs[0]).toBe("executor-session");
    expect(sessionArgs[sessionArgs.indexOf("--verifier-addr") + 1]).toMatch(/^127\.0\.0\.1:[0-9]+$/);
    expect(sessionArgs.slice(sessionArgs.indexOf("--host"))).toEqual(["--host", "api.example.com", "--port", "443", "--path", "/v1/eth", "--trust", "mozilla", "--timeout-secs", expect.stringMatching(/^[0-9]+$/), "--tls-mode", "proxy"]);
    // The prover runs under its OWN supervisor's token: the directory was renamed before its gate.
    const proveArgs = dumps[1]!.argv;
    expect(proveArgs[0]).toBe("executor-prove");
    expect(proveArgs[proveArgs.indexOf("--executor-dir") + 1]).toContain(`t-${harness.supervisors()[1]!.identity.token}`);
    expect(harness.supervisors()[1]!.identity.token).not.toBe(harness.supervisors()[0]!.identity.token);
    await finish(record);
  });

  it("each durable write precedes the action it guards: nothing reaches the witness before `attach_sent` resolved, the binary does not start before `gate_opened` resolved, the prover not before `prover_started` resolved", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-order");
    const at: Record<string, { connections: number; requests: number; sessions: number; proofs: number; runDir: boolean }> = {};
    const result = await harness.runner.run(call, async (update) => {
      // A full turn of the event loop and a process listing later, the guarded action still has not happened.
      await listProcesses();
      at[update.at] = {
        connections: harness.witness.connections(), requests: harness.witness.seen().length, sessions: harness.standIn.starts("executor-session").length, proofs: harness.standIn.starts("executor-prove").length,
        runDir: existsSync(path.join(harness.runDir, record.runToken)),
      };
    });
    expect(result.outcome).toBe("bundle");
    expect(at["supervisor_started"]).toEqual({ connections: 0, requests: 0, sessions: 0, proofs: 0, runDir: true });
    expect(at["attach_sent"]).toEqual({ connections: 0, requests: 0, sessions: 0, proofs: 0, runDir: true });
    expect(at["attached"]).toEqual({ connections: 1, requests: 1, sessions: 0, proofs: 0, runDir: true });
    expect(at["gate_opened"]).toEqual({ connections: 1, requests: 1, sessions: 0, proofs: 0, runDir: true });
    expect(at["session_done"]).toEqual({ connections: 1, requests: 1, sessions: 1, proofs: 0, runDir: true });
    expect(at["prover_started"]).toEqual({ connections: 1, requests: 1, sessions: 1, proofs: 0, runDir: true });
    expect(harness.standIn.starts("executor-prove")).toHaveLength(1);
    await finish(record);
  });

  it("nothing is sent on the attach socket after the request head until the 101 [WW-2]", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-quiet");
    const release = barrier();
    harness.witness.mode({ kind: "accept", hold: release.promise });
    const arrived = harness.witness.nextRequest();
    const running = harness.runner.run(call, noop);
    const request = await arrived;
    // The request is in; the answer is withheld. Whatever the runner would send now arrives before the answer.
    await listProcesses();
    await new Promise((resolve) => setImmediate(resolve));
    expect(request.preAnswerBytes).toBe(0);
    expect(harness.standIn.starts("executor-session")).toEqual([]);
    release.open();
    expect((await running).outcome).toBe("bundle");
    expect(request.preAnswerBytes).toBe(0);
    // The first bytes on the stream are the binary's, through the forwarder, after the 101.
    expect(request.transcript.startsWith("HELLO ")).toBe(true);
    await finish(record);
  });
});

describe("design 7.3 step 4: ONE attach attempt; anything but a valid 101 ends the call, and the binary never starts", () => {
  const cases: [string, Parameters<RealHarness["witness"]["mode"]>[0], string][] = [
    ["an error code of this purchase's state (409 session_exists)", { kind: "error", code: "session_exists" }, "attach:session_exists"],
    ["429 no_capacity — attempt-neutral for the payer, still not retried by the worker", { kind: "error", code: "no_capacity", retryAfterMs: 1000 }, "attach:no_capacity"],
    ["503 mode_off", { kind: "error", code: "mode_off" }, "attach:mode_off"],
    ["a 101 that carries another nonce", { kind: "bad_nonce" }, "attach:outcome_unknown"],
    ["a connection closed without an answer", { kind: "close" }, "attach:outcome_unknown"],
    ["no answer within the bounded wait", { kind: "hang" }, "attach:outcome_unknown"],
  ];
  it.each(cases)("%s", async (_name, mode, expected) => {
    // Only the case that waits for the timeout shortens it; every other answer has the default 10 s to arrive.
    await setup(mode.kind === "hang" ? { attachTimeoutMs: 400 } : {});
    const bed = await open();
    const { record, call } = await directCall(bed, "t-attach");
    harness.witness.mode(mode);
    const seen: string[] = [];
    const result = await harness.runner.run(call, async (update) => void seen.push(update.at));
    expect(failure(result)).toBe(expected);
    expect(seen).toEqual(["supervisor_started", "attach_sent"]);
    // Exactly one request on exactly one connection; no session, no proof.
    expect(harness.witness.seen()).toHaveLength(1);
    expect(harness.witness.connections()).toBe(1);
    expect(harness.actions().filter((action) => action === "attach_request")).toHaveLength(1);
    expect(harness.standIn.starts("executor-session")).toEqual([]);
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    expect(harness.actions()).not.toContain("gate_open");
    await finish(record);
  });

  it("an unregistered grantee gets the one 404 answer: failed{attach: grant_not_registered}", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-unreg");
    // The double registered the record's digest; the runner now presents another one.
    const result = await harness.runner.run({ ...call, record: { ...record, grantSha256: "9".repeat(64) } }, noop);
    expect(failure(result)).toBe("attach:grant_not_registered");
    expect(harness.witness.seen()).toMatchObject([{ authenticated: false }]);
    expect(harness.standIn.starts("executor-session")).toEqual([]);
    await finish(record);
  });

  it("a 3xx to another host is a failed attach: no second connection anywhere [WW-2, WET-7]", async () => {
    await setup();
    const elsewhere = await startWitnessDouble();
    try {
      const bed = await open();
      const { record, call } = await directCall(bed, "t-redirect");
      elsewhere.register(record.paymentId, { grantee: "0x0000000000000000000000000000000000000001", grantSha256: record.grantSha256 });
      harness.witness.mode({ kind: "redirect", location: `${elsewhere.origin}/v1/verifier-grants/${record.paymentId}/session` });
      const result = await harness.runner.run(call, noop);
      expect(failure(result)).toBe("attach:redirect");
      expect(harness.witness.connections()).toBe(1);
      expect(elsewhere.connections()).toBe(0);
      expect(elsewhere.seen()).toEqual([]);
      expect(harness.standIn.starts("executor-session")).toEqual([]);
      await finish(record);
    } finally {
      await elsewhere.close();
    }
  });

  it("a witness origin that is not on the runner's allow-list is never connected to", async () => {
    await setup({ witnessOrigins: ["https://witness.example.org"] });
    const bed = await open();
    const { record, call } = await directCall(bed, "t-allow");
    const result = await harness.runner.run(call, noop);
    expect(failure(result)).toBe("attach:witness_not_allowed");
    expect(harness.witness.connections()).toBe(0);
    expect(harness.actions()).not.toContain("attach_request");
    await finish(record);
  });
});

describe("the attach client [WW-2]", () => {
  const request: GranteeSessionRequest = { version: GRANTEE_REQUEST_VERSION, paymentId: "pay-1", grantSha256: "a".repeat(64), nonce: "b".repeat(32), expiresAtMs: 1_800_000_060_000, granteeSignature: `0x${"1b".repeat(65)}` };

  it("refuses, before any connection, an origin that is not https on port 443 or a loopback origin", async () => {
    for (const origin of ["http://witness.example.org", "https://witness.example.org:8443", "ftp://127.0.0.1", "https://witness.example.org/path", "not an origin"]) {
      expect(await attachGrantee({ origin, paymentId: "pay-1", request, timeoutMs: 1000 })).toEqual({ ok: false, code: "witness_origin_invalid" });
    }
    // A request for another payment than the path's is never sent either.
    expect(await attachGrantee({ origin: "http://127.0.0.1:9", paymentId: "pay-2", request, timeoutMs: 1000 })).toEqual({ ok: false, code: "request_invalid" });
  });

  it("certificate verification is not weakened: a server whose certificate does not verify gets no request — not even with NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment", async () => {
    const { key, cert } = makeTestCert();
    let requests = 0;
    const server = https.createServer({ key, cert }, (_request, response) => {
      requests += 1;
      response.end();
    });
    server.on("upgrade", (_request, socket) => {
      requests += 1;
      socket.destroy();
    });
    server.on("tlsClientError", () => undefined);
    await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const before = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
    try {
      const origin = `https://localhost:${(server.address() as AddressInfo).port}`;
      expect(await attachGrantee({ origin, paymentId: "pay-1", request, timeoutMs: 5000 })).toEqual({ ok: false, code: "outcome_unknown" });
      expect(requests).toBe(0);
    } finally {
      if (before === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
      else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = before;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("every awaited update guards what follows it: a failed durable write, or the absolute bound passing during it, stops the call there", () => {
  const ORDER = ["supervisor_started", "attach_sent", "attached", "gate_opened", "session_done", "prover_started"] as const;
  /** What must NOT have happened when the call stops at each update. */
  const expectStoppedAt = async (at: (typeof ORDER)[number]): Promise<void> => {
    const index = ORDER.indexOf(at);
    // No connection before `attach_sent` resolved; exactly the one attach afterwards.
    expect(harness.witness.connections()).toBe(index < 2 ? 0 : 1);
    expect(harness.actions().filter((action) => action === "attach_request")).toHaveLength(index < 2 ? 0 : 1);
    // The binary starts only after `gate_opened` resolved; the prover only after `prover_started` resolved.
    expect(harness.standIn.starts("executor-session")).toHaveLength(index < 4 ? 0 : 1);
    expect(harness.actions().filter((action) => action === "gate_open")).toHaveLength(index < 4 ? 0 : 1);
    expect(harness.actions().filter((action) => action === "prover")).toHaveLength(index < 5 ? 0 : 1);
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    expect(harness.actions()).not.toContain("prover_gate_open");
  };

  it.each(ORDER)("`on(%s)` rejects (the durable write failed): failed{storage: record_write_failed}, no further guarded action, and cleanup still confirms and removes everything", async (at) => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, `t-rej-${ORDER.indexOf(at)}`);
    const seen: string[] = [];
    const result = await harness.runner.run(call, async (update) => {
      seen.push(update.at);
      if (update.at === at) throw new Error("write failed");
    });
    expect(failure(result)).toBe("storage:record_write_failed");
    expect(seen).toEqual(ORDER.slice(0, ORDER.indexOf(at) + 1));
    await expectStoppedAt(at);
    // The supervisor whose identity could NOT be recorded is still confirmed gone: cleanup with the record as it is.
    expect(await harness.runner.cleanup(record)).toBe("done");
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(await tokenBearers()).toBe(0);
  });

  it.each(["attach_sent", "gate_opened", "prover_started"] as const)("the durable write of `%s` stalls past deadlineAtMs: failed{timeout: execution_max} and the action it guards is never taken", async (at) => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, `t-stall-${at}`);
    const seen: string[] = [];
    const result = await harness.runner.run(call, async (update) => {
      seen.push(update.at);
      // The write "took" until after the absolute bound.
      if (update.at === at) clock.nowMs = call.deadlineAtMs;
    });
    expect(failure(result)).toBe("timeout:execution_max");
    expect(seen).toEqual(ORDER.slice(0, ORDER.indexOf(at) + 1));
    await expectStoppedAt(at);
    await finish(record);
  });
});

describe("cleanup is durable before it is reported: the run root is synced on every path, the already-absent one included", () => {
  const unownedRecord = (entryName: string): QuarantineRecord => ({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entryName), origin: "unowned", entryName, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: 1 });
  let syncFails = false;
  let syncs = 0;
  const faulty = (): RealHarnessOptions => ({
    syncDirectory: () => {
      syncs += 1;
      return !syncFails;
    },
  });

  it("automatic recovery: the directory is removed but the sync fails → unconfirmed; the RETRY finds it absent and is STILL unconfirmed while the sync fails; cleaned only once the sync succeeds", async () => {
    syncFails = true;
    syncs = 0;
    await setup(faulty());
    const bed = await open();
    const record = plantExecution(bed, harness, clock, "t-sync-rec");
    expect(await harness.runner.recover({ kind: "execution", record, entryPresent: true })).toEqual({ kind: "unconfirmed" });
    expect(existsSync(path.join(harness.runDir, record.runToken))).toBe(false);
    expect(syncs).toBe(1);
    // The entry is absent now; that is not yet a committed removal.
    expect(await harness.runner.recover({ kind: "execution", record, entryPresent: false })).toEqual({ kind: "unconfirmed" });
    expect(await harness.runner.cleanup(record)).toBe("unconfirmed");
    expect(syncs).toBe(3);
    syncFails = false;
    expect(await harness.runner.recover({ kind: "execution", record, entryPresent: false })).toEqual({ kind: "cleaned" });
    expect(syncs).toBe(4);
  });

  it("through the executor: a restart whose removal could not be synced leaves cleanup unconfirmed and the executor off; the next start, syncing, completes it", async () => {
    syncFails = true;
    await setup(faulty());
    let bed = await open();
    plantExecution(bed, harness, clock, "t-sync-exec", { attachSentAtMs: clock.nowMs });
    bed = await open(bed);
    expect(bed.report.enabled).toBe(false);
    const first = bed.store.read("t-sync-exec", 1);
    expect(first?.kind === "record" && first.record.cleanup).toBe("unconfirmed");
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(bed.store.slotHolder()).toEqual({ key: "t-sync-exec-1", kind: "execution" });
    // Still failing: the absent directory does not close the obligation.
    bed = await open(bed);
    const second = bed.store.read("t-sync-exec", 1);
    expect(second?.kind === "record" && second.record.cleanup).toBe("unconfirmed");
    expect(bed.report.enabled).toBe(false);
    syncFails = false;
    bed = await open(bed);
    const third = bed.store.read("t-sync-exec", 1);
    expect(third?.kind === "record" && third.record.cleanup).toBe("done");
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(bed.report.enabled).toBe(true);
  });

  it("operator resolution, unowned entry and execution-origin quarantine alike: removal followed by a failed sync is unconfirmed, the retry on the absent entry is unconfirmed too, and the quarantine record stays until a sync succeeds", async () => {
    syncFails = false;
    await setup(faulty());
    mkdirSync(path.join(harness.runDir, "stray"));
    let bed = await open();
    const key = unownedQuarantineKey("stray");
    expect(bed.store.readQuarantine(key)).toBeDefined();
    syncFails = true;
    expect(await bed.executor.resolve(key)).toBe("unconfirmed");
    expect(existsSync(path.join(harness.runDir, "stray"))).toBe(false);
    expect(bed.store.readQuarantine(key)).toBeDefined();
    expect(await bed.executor.resolve(key)).toBe("unconfirmed");
    expect(await harness.runner.resolveByOperator({ record: unownedRecord("stray"), entryPresent: false, operatorConfirmed: true })).toEqual({ kind: "unconfirmed" });
    expect(bed.store.readQuarantine(key)).toBeDefined();
    expect(bed.executor.enabled()).toBe(false);
    syncFails = false;
    expect(await bed.executor.resolve(key)).toBe("resolved");
    expect(bed.store.readQuarantine(key)).toBeUndefined();
    expect(bed.executor.enabled()).toBe(true);

    // An execution-origin quarantine, through the operator's path.
    const alive = await harness.liveGroup();
    const record = plantExecution(bed, harness, clock, "t-sync-q", { supervisors: [alive], cleanup: "unconfirmed" });
    clock.nowMs = record.recordRetainUntilMs + 1;
    bed.executor.collect();
    expect(bed.store.readQuarantine("t-sync-q-1")).toMatchObject({ origin: "execution", holdsSlot: true });
    await harness.endGroup(alive);
    syncFails = true;
    expect(await bed.executor.resolve("t-sync-q-1")).toBe("unconfirmed");
    expect(existsSync(path.join(harness.runDir, record.runToken))).toBe(false);
    expect(await bed.executor.resolve("t-sync-q-1")).toBe("unconfirmed");
    expect(bed.store.readQuarantine("t-sync-q-1")).toBeDefined();
    expect(bed.store.slotHolder()).toEqual({ key: "t-sync-q-1", kind: "quarantine" });
    syncFails = false;
    expect(await bed.executor.resolve("t-sync-q-1")).toBe("resolved");
    expect(bed.store.readQuarantine("t-sync-q-1")).toBeUndefined();
    expect(bed.store.slotHolder()).toBeUndefined();
    bed = await open(bed);
    expect(bed.report.enabled).toBe(true);
  });
});

describe("design 2 and 7.3 step 5: K_gate, and the absolute time bound", () => {
  it("less than T_gate left when the 101 has arrived: failed{attach: deadline_before_gate}; the gate state is never written and the binary never starts", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-gate");
    const tGate = WORKER_EXECUTOR_THRESHOLDS.tGateMs;
    expect(tGate).toBe(23_000);
    const seen: string[] = [];
    const result = await harness.runner.run(call, async (update) => {
      seen.push(update.at);
      // While `attached` is being made durable the clock passes the point where T_gate is still left of the credential.
      if (update.at === "attached") clock.nowMs = call.deadlines.credentialExpiresAt - tGate + 1;
    });
    expect(failure(result)).toBe("attach:deadline_before_gate");
    expect(seen).toEqual(["supervisor_started", "attach_sent", "attached"]);
    expect(harness.actions()).not.toContain("gate_open");
    expect(harness.standIn.starts("executor-session")).toEqual([]);
    await finish(record);
  });

  it("exactly T_gate left of the grant, the credential and the session deadline: the gate opens", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-gate-ok");
    const tGate = WORKER_EXECUTOR_THRESHOLDS.tGateMs;
    const edge = { ...call, grant: { ...call.grant, expiresAtMs: clock.nowMs + tGate }, deadlines: { credentialExpiresAt: clock.nowMs + tGate, sessionBy: clock.nowMs + tGate } };
    expect((await harness.runner.run(edge, noop)).outcome).toBe("bundle");
    await finish(record);
  });

  it("past deadlineAtMs before anything: failed{timeout: execution_max}, nothing created, nothing started", async () => {
    await setup();
    const bed = await open();
    const { call } = await directCall(bed, "t-late");
    clock.nowMs = call.deadlineAtMs;
    const result = await harness.runner.run(call, noop);
    expect(failure(result)).toBe("timeout:execution_max");
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(harness.actions()).toEqual([]);
  });

  it("the bound is absolute: a session still running at deadlineAtMs is stopped by its own supervisor, the call is failed{timeout}, and no proof is started", async () => {
    // This runner's clock moves with real time (offset to the fixtures' epoch), as the service's does.
    clock = new Clock();
    const offset = clock.nowMs - Date.now();
    const moving = (): number => Date.now() + offset;
    harness = await makeRealHarness({ clock: moving });
    const bed = await open();
    const record = plantExecution(bed, harness, clock, "t-bound", {}, false);
    const call = await harness.prepareCall(record, moving());
    // The binary holds its connection open for a minute; the bound is 5 s away (room for the attach on a loaded machine).
    harness.standIn.control({ session: { holdMs: 60_000 } });
    const deadlineAtMs = moving() + 5_000;
    const seen: string[] = [];
    const result = await harness.runner.run({ ...call, deadlineAtMs }, async (update) => void seen.push(update.at));
    expect(failure(result)).toBe("timeout:execution_max");
    expect(moving()).toBeGreaterThanOrEqual(deadlineAtMs);
    expect(seen).toEqual(["supervisor_started", "attach_sent", "attached", "gate_opened"]);
    expect(harness.standIn.starts("executor-session")).toHaveLength(1);
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    await finish(record);
    expect(await tokenBearers()).toBe(0);
  }, 60_000);
});

describe("design 7.3 steps 5–6: what a successful session and ONE proof attempt are", () => {
  it("a session that exits non-zero: failed{session: session_failed}; no prover is started", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-s1");
    harness.standIn.control({ session: { exit: 1 } });
    const seen: string[] = [];
    expect(failure(await harness.runner.run(call, async (update) => void seen.push(update.at)))).toBe("session:session_failed");
    expect(seen).toEqual(["supervisor_started", "attach_sent", "attached", "gate_opened"]);
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    await finish(record);
  });

  it("a stream the witness ends right after the 101: the session fails; it is not attached again", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-s2");
    harness.witness.mode({ kind: "accept", afterAccept: "close" });
    expect(failure(await harness.runner.run(call, noop))).toBe("session:session_failed");
    expect(harness.witness.seen()).toHaveLength(1);
    expect(harness.standIn.starts("executor-session")).toHaveLength(1);
    await finish(record);
  });

  it("exit 0 without secret.json is not a success: failed{session: session_output_missing}", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-s3");
    harness.standIn.control({ session: { skipSecret: true } });
    expect(failure(await harness.runner.run(call, noop))).toBe("session:session_output_missing");
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    await finish(record);
  });

  it("exit 0 with a descendant that had to be killed is not a success (no `group empty`): failed{session: group_unconfirmed}; cleanup then confirms the group gone", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-s4");
    harness.standIn.control({ session: { childSleepMs: 60_000, childIgnoresTerm: true } });
    expect(failure(await harness.runner.run(call, noop))).toBe("session:group_unconfirmed");
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
    await finish(record);
  });

  it("a failed proof is failed{prove: prove_failed} and is NOT repeated: exactly one start of the prover", async () => {
    await setup();
    const bed = await open();
    harness.standIn.control({ prove: { exit: 1 } });
    await admitCall(bed, clock, "t-p1");
    await bed.executor.idle();
    const found = bed.store.read("t-p1", 1);
    if (found?.kind !== "record") throw new Error("record");
    expect(found.record.state).toBe("failed");
    expect(found.record.failure).toEqual({ stage: "prove", reason: "prove_failed" });
    expect(found.record.statement?.text).toContain("reason: prove:prove_failed");
    expect(harness.standIn.starts("executor-session")).toHaveLength(1);
    expect(harness.standIn.starts("executor-prove")).toHaveLength(1);
    expect(found.record.cleanup).toBe("done");
    expect(plaintextLeft([harness.runDir, bed.execDir], [harness.standIn.marker])).toEqual({ named: [], marked: [] });
  });

  it("a failed proof through the runner alone: one attempt, the failure, nothing retried", async () => {
    await setup();
    const bed = await open();
    const { record, call } = await directCall(bed, "t-p2");
    harness.standIn.control({ prove: { exit: 1 } });
    const seen: string[] = [];
    expect(failure(await harness.runner.run(call, async (update) => void seen.push(update.at)))).toBe("prove:prove_failed");
    expect(seen).toEqual(["supervisor_started", "attach_sent", "attached", "gate_opened", "session_done", "prover_started"]);
    expect(harness.standIn.starts("executor-prove")).toHaveLength(1);
    expect(harness.actions().filter((action) => action === "prover")).toHaveLength(1);
    await finish(record);
  });

  it("a bundle over 256 KiB is refused by the runner before it reaches the executor: failed{prove: bundle_too_large}", async () => {
    // The stand-in's session is the committed one; only its prover writes an oversized (valid JSON) bundle.
    const source = `
import { writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "executor-prove") {
  writeFileSync(path.join(args[args.indexOf("--executor-dir") + 1], "bundle.json"), JSON.stringify({ pad: "x".repeat(300 * 1024) }));
  process.exit(0);
}
await import(${JSON.stringify(new URL("../requester-remote/fake-executor.mjs", import.meta.url).href)});
`;
    await setup({ scriptSource: source });
    const bed = await open();
    const { record, call } = await directCall(bed, "t-p3");
    expect(failure(await harness.runner.run(call, noop))).toBe("prove:bundle_too_large");
    await finish(record);
  });
});

describe("design 7.4: `recover` and `resolveByOperator` are separate paths; nothing is started by either", () => {
  const unowned = (entryName: string): QuarantineRecord => ({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entryName), origin: "unowned", entryName, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: 1 });

  it("automatic recovery never removes an unexpected entry or an unowned quarantine's entry — a directory, a file or a link", async () => {
    await setup();
    mkdirSync(path.join(harness.runDir, "stray"));
    writeFileSync(path.join(harness.runDir, "stray", "inside"), "x");
    writeFileSync(path.join(harness.runDir, "stray-file"), "x");
    const outside = path.join(tempDir("poc-wk3-outside-"), "precious");
    writeFileSync(outside, "keep");
    symlinkSync(outside, path.join(harness.runDir, "stray-link"));
    for (let pass = 0; pass < 2; pass += 1) {
      expect(await harness.runner.recover({ kind: "unexpected_entry", name: "stray", isDirectory: true })).toEqual({ kind: "unconfirmed" });
      expect(await harness.runner.recover({ kind: "unexpected_entry", name: "stray-file", isDirectory: false })).toEqual({ kind: "unconfirmed" });
      for (const name of ["stray", "stray-file", "stray-link"]) expect(await harness.runner.recover({ kind: "quarantine", record: unowned(name), entryPresent: true })).toEqual({ kind: "unconfirmed" });
    }
    expect(readdirSync(harness.runDir).sort()).toEqual(["stray", "stray-file", "stray-link"]);
    expect(readFileSync(path.join(harness.runDir, "stray", "inside"), "utf8")).toBe("x");
    // `listRunRoot`: a symbolic link is never a directory.
    expect(harness.runner.listRunRoot()).toEqual([{ name: "stray", isDirectory: true }, { name: "stray-file", isDirectory: false }, { name: "stray-link", isDirectory: false }]);

    // The operator's path, and only it, removes them — the entry itself: a link is unlinked, never followed.
    expect(await harness.runner.resolveByOperator({ record: unowned("stray"), entryPresent: true, operatorConfirmed: false as unknown as true })).toEqual({ kind: "unconfirmed" });
    expect(existsSync(path.join(harness.runDir, "stray"))).toBe(true);
    for (const name of ["stray", "stray-file", "stray-link"]) expect(await harness.runner.resolveByOperator({ record: unowned(name), entryPresent: true, operatorConfirmed: true })).toEqual({ kind: "cleaned" });
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    // Names that could leave the run root are refused.
    for (const name of ["..", ".", "a/b", ""]) expect(await harness.runner.resolveByOperator({ record: { ...unowned("x"), entryName: name }, entryPresent: true, operatorConfirmed: true })).toEqual({ kind: "unconfirmed" });
    expect(harness.actions()).toEqual([]);
  });

  it("an owned directory is removed only as a real directory: a link under an owned name stays, with its target", async () => {
    await setup();
    const bed = await open();
    const record = plantExecution(bed, harness, clock, "t-link", {}, false);
    const outside = tempDir("poc-wk3-outside-");
    writeFileSync(path.join(outside, "precious"), "keep");
    symlinkSync(outside, path.join(harness.runDir, record.runToken));
    expect(await harness.runner.recover({ kind: "execution", record, entryPresent: true })).toEqual({ kind: "unconfirmed" });
    expect(await harness.runner.cleanup(record)).toBe("unconfirmed");
    expect(lstatSync(path.join(harness.runDir, record.runToken)).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(outside, "precious"), "utf8")).toBe("keep");
  });

  it("recovery of a call a dead instance left starts nothing: no supervisor, no attach, no session, no proof — for every state a record can be in", async () => {
    await setup();
    let bed = await open();
    const gone = await harness.goneGroup();
    const states: Partial<ExecutionRecord>[] = [{}, { attachSentAtMs: clock.nowMs }, { state: "attached", attachSentAtMs: clock.nowMs }, { state: "session_done", attachSentAtMs: clock.nowMs }, { state: "proving", attachSentAtMs: clock.nowMs }];
    const expected = ["not_started", "session_interrupted", "session_interrupted", "prove_interrupted", "prove_interrupted"];
    for (const [index, over] of states.entries()) {
      const taskId = `t-rec-${index}`;
      const record = plantExecution(bed, harness, clock, taskId, { ...over, supervisors: over.state === undefined && over.attachSentAtMs === undefined ? [] : [gone] });
      // What the binary would have left: the response plaintext and the order.
      mkdirSync(path.join(harness.runDir, record.runToken, "t-x", "executor", "private"), { recursive: true });
      writeFileSync(path.join(harness.runDir, record.runToken, "t-x", "executor", "private", "secret.json"), JSON.stringify({ payload_hex: standInPayload(harness.standIn.marker).toString("hex") }));
      writeFileSync(path.join(harness.runDir, record.runToken, "t-x", "order_final.json"), `CREDENTIAL-MARKER-${harness.standIn.marker}`);
      bed = await open(bed);
      const found = bed.store.read(taskId, 1);
      if (found?.kind !== "record") throw new Error("record");
      expect(found.record).toMatchObject({ state: "failed", failure: { stage: "restart", reason: expected[index] }, cleanup: "done" });
      expect(bed.report.enabled).toBe(true);
      expect(plaintextLeft([harness.runDir, bed.execDir], [harness.standIn.marker])).toEqual({ named: [], marked: [] });
    }
    // Nothing was started, connected or run in all of that.
    expect(harness.actions()).toEqual([]);
    expect(harness.witness.connections()).toBe(0);
    expect(harness.standIn.starts("executor-session")).toEqual([]);
    expect(harness.standIn.starts("executor-prove")).toEqual([]);
  });

  it("the binary is hashed NOW: binarySha256 follows the file", async () => {
    await setup();
    expect(await harness.runner.binarySha256()).toBe(harness.standIn.sha256);
    writeFileSync(harness.standIn.file, "#!/bin/sh\nexit 0\n");
    expect(await harness.runner.binarySha256()).toBe(sha256Hex(readFileSync(harness.standIn.file)));
    expect(await harness.runner.binarySha256()).not.toBe(harness.standIn.sha256);
  });
});

describe("WET-9 containment before collection, with the real runner (fake clock)", () => {
  it("an unconfirmed execution taken past both retention bounds, with collector passes and a restart: access has ended, yet the run directory, its plaintext files, the identities and a quarantine record are all still there and counted; the executor stays off; resolution changes nothing while the doubt lasts and completes cleanup once it is gone", async () => {
    await setup();
    let bed = await open();
    // Every supervisor of the call gets a namesake in another process group: its identity cannot be confirmed gone.
    harness.holdRunGroups();
    await admitCall(bed, clock, "t-keep");
    await bed.executor.idle();
    const found = bed.store.read("t-keep", 1);
    if (found?.kind !== "record") throw new Error("record");
    const record = found.record;
    expect(record).toMatchObject({ state: "bundle_ready", cleanup: "unconfirmed" });
    expect(record.supervisors).toHaveLength(2);
    const markers = [harness.standIn.marker, `CREDENTIAL-MARKER-${harness.standIn.marker}`];
    const residue = (): string[] => plaintextLeft([harness.runDir], markers).named.map((file) => path.basename(file)).sort();
    const everything = ["oracle.json", "order_final.json", "secret.json", "session.json"];
    expect(residue()).toEqual(everything);
    const ask = () => bed.executor.state({ taskId: "t-keep", taskSecret: secretOf("t-keep"), seq: 1 }, bed.views.get("t-keep"));
    expect(ask()).toMatchObject({ ok: true, state: "bundle_ready", bundle: { sha256: expect.any(String) } });

    // Past the bundle's bound: answered without the bundle — by the clock, before any collector pass.
    clock.nowMs = record.bundleRetainUntilMs + 1;
    const late = ask();
    expect(late).toMatchObject({ ok: true, state: "bundle_ready" });
    expect((late as { bundle?: unknown }).bundle).toBeUndefined();
    bed.executor.collect();
    expect(residue()).toEqual(everything);
    // Past the record's bound: the execution does not exist for a requester; the obligation does not go away.
    clock.nowMs = record.recordRetainUntilMs + 1;
    expect(ask()).toEqual({ ok: false, reason: "execution_not_found" });
    bed.executor.collect();
    bed.executor.collect();
    expect(bed.store.readQuarantine("t-keep-1")).toMatchObject({ origin: "execution", holdsSlot: true, runToken: record.runToken, supervisors: record.supervisors, cleanup: "unconfirmed" });
    expect(residue()).toEqual(everything);
    const usedWhileQuarantined = bed.store.usedBytes();

    bed = await open(bed);
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("cleanup_unconfirmed");
    expect(bed.store.readQuarantine("t-keep-1")).toMatchObject({ supervisors: record.supervisors });
    expect(residue()).toEqual(everything);
    expect(bed.store.usedBytes()).toBe(usedWhileQuarantined);
    expect(bed.store.slotHolder()).toEqual({ key: "t-keep-1", kind: "quarantine" });

    // The operator's resolution with the processes still there: nothing changes.
    expect(await bed.executor.resolve("t-keep-1")).toBe("unconfirmed");
    expect(residue()).toEqual(everything);
    expect(bed.store.readQuarantine("t-keep-1")).toBeDefined();
    expect(bed.executor.enabled()).toBe(false);
    // With them really gone: cleanup completes, the quarantine is resolved and no longer counted, the executor is ready.
    await harness.releaseRunGroups();
    expect(await bed.executor.resolve("t-keep-1")).toBe("resolved");
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(plaintextLeft([harness.runDir, bed.execDir], markers)).toEqual({ named: [], marked: [] });
    expect(bed.store.readQuarantine("t-keep-1")).toBeUndefined();
    expect(bed.store.usedBytes()).toBeLessThan(usedWhileQuarantined);
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(bed.executor.enabled()).toBe(true);
  });
});

describe("WET-9 startup order: nothing is served and nothing is collected before reconciliation has finished", () => {
  it("while recovery of a left-over call is still running: the executor is not enabled, a reservation is refused, the collector has not run; a second instance on the same directory does not start", async () => {
    await setup();
    const first = await open();
    const gone = await harness.goneGroup();
    plantExecution(first, harness, clock, "t-start", { supervisors: [gone], attachSentAtMs: clock.nowMs, state: "attached" });
    first.executor.stop();
    first.store.close();
    beds.length = 0;

    const store = new ExecutionStore(first.execDir, executorBoundsV1(), clock.now);
    const order: string[] = [];
    const collect = store.collect.bind(store);
    store.collect = () => {
      order.push("collect");
      return collect();
    };
    const asked = barrier();
    const gate = barrier();
    const runner: CallRunner = {
      run: (call, on) => harness.runner.run(call, on),
      cleanup: (record) => harness.runner.cleanup(record),
      recover: async (input) => {
        order.push("recover");
        asked.open();
        await gate.promise;
        const output = await harness.runner.recover(input);
        order.push("recovered");
        return output;
      },
      resolveByOperator: (input) => harness.runner.resolveByOperator(input),
      listRunRoot: () => harness.runner.listRunRoot(),
      binarySha256: () => harness.runner.binarySha256(),
    };
    const executor = new WorkerExecutor({
      store, runner, sign: (text) => first.keys.worker.signText(text), address: first.keys.worker.address,
      config: { on: true, witnessOrigins: [harness.witnessOrigin], deliveryBin: harness.standIn.file, srsDat: harness.standIn.controlFile, deliverySha256: harness.deliverySha256, runDir: harness.runDir, executionDir: first.execDir, storage: "unbounded-local" },
      now: clock.now, taskOf: (taskId) => first.views.get(taskId), collectEveryMs: 0,
    });
    try {
      const starting = executor.startup();
      await asked.promise;
      // Between the steps: reconciliation is in progress.
      expect(executor.enabled()).toBe(false);
      first.views.set("t-new", bedView(first, "t-new", { seq: 1 }));
      expect(executor.reserve({ taskId: "t-new", taskSecret: secretOf("t-new"), seq: 1 }, first.views.get("t-new"))).toEqual({ ok: false, reason: "executor_off" });
      expect(order).toEqual(["recover"]);
      // A second instance: the single-instance lock is held, so it never reaches reconciliation.
      const second = new ExecutionStore(first.execDir, executorBoundsV1(), clock.now);
      expect(() => second.lock()).toThrow(/locked/);
      gate.open();
      expect(await starting).toEqual({ enabled: true, reasons: [] });
      expect(order).toEqual(["recover", "recovered", "collect"]);
      expect(executor.reserve({ taskId: "t-new", taskSecret: secretOf("t-new"), seq: 1 }, first.views.get("t-new"))).toMatchObject({ ok: true });
    } finally {
      executor.stop();
      store.close();
    }
  });
});

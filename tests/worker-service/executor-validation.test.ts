/**
 * WK2: the worker-side executor against the fake runner (specs/worker-executor-design.md 7.1–7.5; tasks 4A).
 *
 * - WET-7: each check of design 7.2 violated → its refusal; the binary never started, no connection opened, no record
 *   and no statement made; hostile target substitution in every form, also after a restart; the order of the checks.
 * - WET-8 (reservation and replay parts): the same reservation on repeat, never renewed; expiry; competing hires;
 *   replay after progress, after the task ended or is gone, after a restart, with the grant long expired, after the
 *   retention period; `handover_conflict`; logical expiry before and after the collector; no second reservation of a
 *   collected seq.
 * - WET-6 (worker side): the pause file and the drain line; the hard switch.
 * - WET-10 on doubles: what the executor writes never holds the order, the payment header or the response.
 * - Startup (7.4): reconciliation whatever the filesystem check says; residue cleaned; unexpected contents quarantined;
 *   an unlistable run root; a second instance.
 * - The reusable runner contract suite, both parts, against the fake.
 *
 * The clock is injected; barriers, not sleeps; throwaway keys only.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handoverSha256, parseExecutionStateOutput, parseReserveExecutionOutput, WORKER_EXECUTOR_THRESHOLDS, type ExecuteCallInput } from "../../packages/protocol/src/execution-grant.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import { ExecutionStore, unownedQuarantineKey, type ExecutionRecord } from "../../agents/worker-service/src/execution-store.js";
import { EXECUTOR_INPUT_INVALID, EXECUTOR_UNAUTHORIZED, executorBoundsV1, startupWithLockRetry, unavailableRunner, WorkerExecutor, type CallRunner, type RunUpdate } from "../../agents/worker-service/src/executor.js";
import {
  admitCall,
  barrier,
  BTC_API,
  Clock,
  DEAD_PID,
  DEFAULT_BUNDLE,
  ETH_API,
  finalOrderFor,
  handOver,
  makeBed,
  makeFakeRunner,
  orderIdOf,
  plantExecution,
  removeTempDirs,
  reserveFor,
  restart,
  runnerContract,
  secretOf,
  T0,
  tempDir,
  viewOf,
  WITNESS_ORIGIN,
  type Bed,
  type BedOptions,
  type FakeHarness,
} from "./executor-fakes.js";

let clock: Clock;
let harness: FakeHarness;
let beds: Bed[] = [];

beforeEach(async () => {
  clock = new Clock();
  harness = await makeFakeRunner({ clock: clock.now });
});
afterEach(async () => {
  for (const bed of beds.splice(0)) {
    await bed.executor.idle();
    bed.executor.stop();
    bed.store.close();
  }
  removeTempDirs();
});

async function open(options: BedOptions = {}, previous?: Bed): Promise<Bed> {
  const bed = previous === undefined ? await makeBed(harness, clock, options) : await restart(harness, clock, previous, options);
  beds.push(bed);
  return bed;
}

const stateOf = (bed: Bed, taskId: string, seq = 1) => bed.executor.state({ taskId, taskSecret: secretOf(taskId), seq }, bed.views.get(taskId));

/** Nothing launched, no connection, no record, no statement, nothing under the run root. */
function expectNothing(bed: Bed, taskId: string, seq = 1): void {
  expect(harness.fake.runs()).toBe(0);
  expect(harness.actions()).toEqual([]);
  expect(bed.store.read(taskId, seq)).toBeUndefined();
  expect(bed.signed).toEqual([]);
  expect(readdirSync(harness.runDir)).toEqual([]);
}

/** Every answer must pass the requester's own reader (the wire contract of WP1). */
function wire(answer: unknown): unknown {
  expect(answer).not.toEqual(EXECUTOR_UNAUTHORIZED);
  expect(parseExecutionStateOutput(JSON.parse(JSON.stringify(answer))).ok).toBe(true);
  return answer;
}

describe("WET-7: each check of design 7.2 → its refusal; nothing launched, connected, recorded or signed", () => {
  it("1. authentication first (coordinator decision): a malformed envelope or any unauthenticated request → the one unknown-task answer; only an authenticated malformed hand-over → handover_invalid", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v1");
    const input = await handOver({ keys: bed.keys, taskId: "v1", seq: 1, reservationId, nowMs: clock.nowMs });
    const view = bed.views.get("v1");
    // Unauthenticated: a malformed envelope, or a wrong secret whatever else is malformed.
    for (const bad of [
      { ...input, seq: 0 },
      { ...input, taskId: "bad id!" },
      { ...input, taskSecret: "short" },
      { ...input, taskSecret: "5".repeat(64), finalOrderB64: "not base64!" },
      { ...input, taskSecret: "5".repeat(64), extra: 1 },
      "a string",
      [input],
      null,
    ]) {
      expect(await bed.executor.execute(bad, view)).toEqual(EXECUTOR_UNAUTHORIZED);
      expect(bed.executor.reserve(bad, view)).toEqual(EXECUTOR_UNAUTHORIZED);
      expect(bed.executor.state(bad, view)).toEqual(EXECUTOR_UNAUTHORIZED);
    }
    // Authenticated: the detailed refusal.
    for (const bad of [{ ...input, extra: 1 }, { ...input, finalOrderB64: "not base64!" }, { ...input, deadlines: { credentialExpiresAt: 1 } }, { ...input, target: { ...input.target, port: 8443 } }]) {
      expect(await bed.executor.execute(bad, view)).toEqual({ ok: false, reason: "handover_invalid" });
    }
    expect(bed.executor.reserve({ taskId: "v1", taskSecret: secretOf("v1"), seq: 1, extra: 1 }, view)).toEqual(EXECUTOR_INPUT_INVALID);
    expect(bed.executor.state({ taskId: "v1", taskSecret: secretOf("v1"), seq: 1, extra: 1 }, view)).toEqual(EXECUTOR_INPUT_INVALID);
    expect(bed.executor.reserve({ taskId: "v1", taskSecret: "5".repeat(64), seq: 1, extra: 1 }, view)).toEqual(EXECUTOR_UNAUTHORIZED);
    expectNothing(bed, "v1");
  });

  it("1b. one authentication path: an unknown task and a wrong secret cause the same store reads and the same comparison", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "w1");
    const input = await handOver({ keys: bed.keys, taskId: "w1", seq: 1, reservationId, nowMs: clock.nowMs });
    const reads: string[] = [];
    const realRead = bed.store.read.bind(bed.store);
    bed.store.read = (taskId: string, seq: number) => {
      reads.push("read");
      return realRead(taskId, seq);
    };
    const trace = async (run: () => unknown): Promise<string[]> => {
      reads.length = 0;
      await run();
      return [...reads];
    };
    const wrongSecret = { ...input, taskSecret: "5".repeat(64) };
    const unknownTask = { ...input, taskId: "nobody", taskSecret: secretOf("nobody") };
    const traces = [
      await trace(() => bed.executor.execute(wrongSecret, bed.views.get("w1"))),
      await trace(() => bed.executor.execute(unknownTask, undefined)),
      await trace(() => bed.executor.reserve(wrongSecret, bed.views.get("w1"))),
      await trace(() => bed.executor.reserve(unknownTask, undefined)),
      await trace(() => bed.executor.state(wrongSecret, bed.views.get("w1"))),
      await trace(() => bed.executor.state(unknownTask, undefined)),
    ];
    for (const one of traces) expect(one).toEqual(["read"]);
  });

  it("2. authentication: a wrong secret, an unknown task, a task not in this mode → the unknown-task answer, before any other rule", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v2");
    const input = await handOver({ keys: bed.keys, taskId: "v2", seq: 1, reservationId, nowMs: clock.nowMs });
    const view = bed.views.get("v2")!;
    expect(await bed.executor.execute({ ...input, taskSecret: "5".repeat(64) }, view)).toEqual(EXECUTOR_UNAUTHORIZED);
    // A grant that does not parse is check 6: authentication still answers first.
    expect(await bed.executor.execute({ ...input, taskSecret: "5".repeat(64), grant: { ...input.grant, extra: 1 } }, view)).toEqual(EXECUTOR_UNAUTHORIZED);
    expect(await bed.executor.execute({ ...input, taskId: "unknown", taskSecret: secretOf("unknown") }, undefined)).toEqual(EXECUTOR_UNAUTHORIZED);
    const { executor: _dropped, ...v1View } = view;
    expect(await bed.executor.execute(input, v1View)).toEqual(EXECUTOR_UNAUTHORIZED);
    expect(bed.executor.reserve({ taskId: "v2", taskSecret: secretOf("v2"), seq: 1 }, v1View)).toEqual(EXECUTOR_UNAUTHORIZED);
    expect(bed.executor.state({ taskId: "v2", taskSecret: "5".repeat(64), seq: 1 }, view)).toEqual(EXECUTOR_UNAUTHORIZED);
    expectNothing(bed, "v2");
  });

  it("3./4. no execution and the task not live → execution_not_found; the executor off → executor_off; seq not the brain's request, or an API the task lacks → seq_not_current", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v4");
    const input = await handOver({ keys: bed.keys, taskId: "v4", seq: 1, reservationId, nowMs: clock.nowMs });
    const view = bed.views.get("v4")!;
    expect(await bed.executor.execute(input, { ...view, live: false })).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bed.executor.execute(input, { ...view, currentRequest: { seq: 2, apiId: "eth-price" } })).toEqual({ ok: false, reason: "seq_not_current" });
    const { currentRequest: _none, ...noRequest } = view;
    expect(await bed.executor.execute(input, noRequest)).toEqual({ ok: false, reason: "seq_not_current" });
    expect(await bed.executor.execute(input, { ...view, currentRequest: { seq: 1, apiId: "not-in-task" } })).toEqual({ ok: false, reason: "seq_not_current" });
    expectNothing(bed, "v4");

    const off = await open({ on: false }, bed);
    off.views.set("v4", view);
    expect(await off.executor.execute(input, view)).toEqual({ ok: false, reason: "executor_off" });
    expect(off.store.read("v4", 1)).toBeUndefined();
  });

  it("5. the reservation: another id → reservation_unknown; expired → reservation_expired", async () => {
    const bed = await open();
    const { reservationId, expiresAtMs } = reserveFor(bed, "v5");
    const view = bed.views.get("v5")!;
    const wrong = await handOver({ keys: bed.keys, taskId: "v5", seq: 1, reservationId: "Z".repeat(32), nowMs: clock.nowMs });
    expect(await bed.executor.execute(wrong, view)).toEqual({ ok: false, reason: "reservation_unknown" });
    clock.nowMs = expiresAtMs;
    const late = await handOver({ keys: bed.keys, taskId: "v5", seq: 1, reservationId, nowMs: clock.nowMs });
    expect(await bed.executor.execute(late, view)).toEqual({ ok: false, reason: "reservation_expired" });
    expectNothing(bed, "v5");
  });

  it("6. the grant: does not parse, another signer, signed for another origin, origin off the allow-list, another grantee", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v6");
    const view = bed.views.get("v6")!;
    const base = { keys: bed.keys, taskId: "v6", seq: 1, reservationId, nowMs: clock.nowMs };
    const input = await handOver(base);
    expect(await bed.executor.execute({ ...input, grant: { ...input.grant, scope: "anything" } }, view)).toEqual({ ok: false, reason: "grant_invalid" });
    expect(await bed.executor.execute(await handOver({ ...base, grantSigner: privateKeyToAccount(generatePrivateKey()) }), view)).toEqual({ ok: false, reason: "grant_signer" });
    // Cross-origin replay: a grant R signed for another witness is not a grant for the acceptance's witness.
    expect(await bed.executor.execute(await handOver({ ...base, grantOrigin: "https://other-witness.example.org" }), view)).toEqual({ ok: false, reason: "grant_signer" });
    expect(await bed.executor.execute(input, { ...view, executor: { ...view.executor!, witnessOrigin: "https://other-witness.example.org" } })).toEqual({ ok: false, reason: "witness_not_allowed" });
    expect(await bed.executor.execute(await handOver({ ...base, grantOverride: { grantee: privateKeyToAccount(generatePrivateKey()).address } }), view)).toEqual({ ok: false, reason: "grant_grantee" });
    expectNothing(bed, "v6");
  });

  it("7. K_admit: the grant's expiry, credentialExpiresAt and sessionBy each at least T_admit (27,000 ms, from the constants) away", async () => {
    expect(WORKER_EXECUTOR_THRESHOLDS.tAdmitMs).toBe(27_000);
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v7");
    const view = bed.views.get("v7")!;
    const now = clock.nowMs;
    const t = WORKER_EXECUTOR_THRESHOLDS.tAdmitMs;
    const base = { keys: bed.keys, taskId: "v7", seq: 1, reservationId, nowMs: now };
    expect(await bed.executor.execute(await handOver({ ...base, grantOverride: { expiresAtMs: now + t - 1 } }), view)).toEqual({ ok: false, reason: "deadline_too_close" });
    expect(await bed.executor.execute(await handOver({ ...base, deadlines: { credentialExpiresAt: now + t - 1, sessionBy: now + 170_000 } }), view)).toEqual({ ok: false, reason: "deadline_too_close" });
    expect(await bed.executor.execute(await handOver({ ...base, deadlines: { credentialExpiresAt: now + 60_000, sessionBy: now + t - 1 } }), view)).toEqual({ ok: false, reason: "deadline_too_close" });
    expectNothing(bed, "v7");
    // Exactly T_admit away is enough.
    const exact = await handOver({ ...base, grantOverride: { expiresAtMs: now + t }, deadlines: { credentialExpiresAt: now + t, sessionBy: now + t } });
    expect(wire(await bed.executor.execute(exact, view))).toMatchObject({ ok: true, state: "admitted" });
  });

  it("8. the order: not already canonical → order_not_canonical; another digest → order_digest; another order id → order_mismatch", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v8");
    const view = bed.views.get("v8")!;
    const base = { keys: bed.keys, taskId: "v8", seq: 1, reservationId, nowMs: clock.nowMs };
    const canonical = finalOrderFor(ETH_API, { orderId: orderIdOf(1) });
    const pretty = Buffer.from(JSON.stringify(JSON.parse(canonical.toString("utf8")), null, 2), "utf8");
    expect(await bed.executor.execute(await handOver({ ...base, order: pretty }), view)).toEqual({ ok: false, reason: "order_not_canonical" });
    expect(await bed.executor.execute(await handOver({ ...base, grantOverride: { finalOrderSha256: "f".repeat(64) } }), view)).toEqual({ ok: false, reason: "order_digest" });
    expect(await bed.executor.execute(await handOver({ ...base, order: canonical, orderId: orderIdOf(1), grantOverride: { orderId: orderIdOf(99) } }), view)).toEqual({ ok: false, reason: "order_mismatch" });
    expectNothing(bed, "v8");
  });

  it("9. [WT-4] hostile target substitution, decided against the ACCEPTED body for the API the brain asked for: every form is target_mismatch", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v9", 1, ETH_API);
    const view = bed.views.get("v9")!;
    const base = { keys: bed.keys, taskId: "v9", seq: 1, reservationId, nowMs: clock.nowMs };
    const evil = { id: "eth-price", host: "evil.example.net", path: "/v1/eth" };
    const cases: ExecuteCallInput[] = [
      // an order for another host (the hand-over's target agreeing with the accepted one)
      await handOver({ ...base, api: evil, target: ETH_API }),
      // another path on the task's host
      await handOver({ ...base, api: { ...ETH_API, path: "/v1/everything" }, target: ETH_API }),
      // `target` differing from a correct order
      await handOver({ ...base, target: { host: ETH_API.host, path: "/v1/other" } }),
      // an order for an API the brain did not ask for at this seq (the task's other API)
      await handOver({ ...base, api: BTC_API }),
      // the order and the hand-over's target agreeing with each other, on a host and a path never accepted
      await handOver({ ...base, api: evil, target: evil }),
      await handOver({ ...base, api: { ...ETH_API, path: "/v2/eth" }, target: { host: ETH_API.host, path: "/v2/eth" } }),
    ];
    for (const input of cases) expect(await bed.executor.execute(input, view)).toEqual({ ok: false, reason: "target_mismatch" });
    expectNothing(bed, "v9");

    // Also after a restart: the accepted body (persisted with the task) is the basis, not anything in the hand-over.
    const after = await open({}, bed);
    for (const input of cases) expect(await after.executor.execute(input, after.views.get("v9"))).toEqual({ ok: false, reason: "target_mismatch" });
    expect(after.store.read("v9", 1)).toBeUndefined();
    expect(harness.fake.runs()).toBe(0);
  });

  it("10. the binary hashed now ≠ the pin committed in the acceptance → binary_pin", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "v10");
    harness.fake.setBinarySha256(sha256Hex("another binary"));
    expect(await bed.executor.execute(await handOver({ keys: bed.keys, taskId: "v10", seq: 1, reservationId, nowMs: clock.nowMs }), bed.views.get("v10"))).toEqual({ ok: false, reason: "binary_pin" });
    expectNothing(bed, "v10");
  });

  it("the order of the checks: the earlier check's code wins", async () => {
    const bed = await open();
    const { reservationId } = reserveFor(bed, "vo");
    const view = bed.views.get("vo")!;
    const base = { keys: bed.keys, taskId: "vo", seq: 1, reservationId, nowMs: clock.nowMs };
    // 5 before 6: a wrong reservation and a foreign signer.
    expect(await bed.executor.execute(await handOver({ ...base, reservationId: "Z".repeat(32), grantSigner: privateKeyToAccount(generatePrivateKey()) }), view)).toEqual({ ok: false, reason: "reservation_unknown" });
    // 5 before 6: a wrong reservation and a grant that does not parse.
    const unparsable = await handOver({ ...base, reservationId: "Z".repeat(32) });
    expect(await bed.executor.execute({ ...unparsable, grant: { ...unparsable.grant, scope: 1 } }, view)).toEqual({ ok: false, reason: "reservation_unknown" });
    // 7 before 8, 8 before 9, 9 before 10.
    harness.fake.setBinarySha256(sha256Hex("another binary"));
    expect(await bed.executor.execute(await handOver({ ...base, grantOverride: { expiresAtMs: clock.nowMs + 1000, finalOrderSha256: "f".repeat(64) } }), view)).toEqual({ ok: false, reason: "deadline_too_close" });
    expect(await bed.executor.execute(await handOver({ ...base, api: { ...ETH_API, host: "evil.example.net" }, grantOverride: { finalOrderSha256: "f".repeat(64) } }), view)).toEqual({ ok: false, reason: "order_digest" });
    expect(await bed.executor.execute(await handOver({ ...base, api: { ...ETH_API, host: "evil.example.net" } }), view)).toEqual({ ok: false, reason: "target_mismatch" });
    expectNothing(bed, "vo");
  });

  it("a valid hand-over is admitted, consumes the reservation, runs to bundle_ready, is cleaned, releases the slot; the statement exists exactly for it", async () => {
    const bed = await open();
    const input = await admitCall(bed, clock, "ok1");
    await bed.executor.idle();
    const state = wire(stateOf(bed, "ok1")) as { state: string; handoverSha256: string; bundle?: { b64: string; sha256: string }; statement?: { text: string; signer: string } };
    expect(state.state).toBe("bundle_ready");
    expect(state.handoverSha256).toBe(handoverSha256(input));
    expect(Buffer.from(state.bundle!.b64, "base64").equals(DEFAULT_BUNDLE)).toBe(true);
    expect(state.statement!.signer).toBe(bed.keys.worker.address);
    expect(state.statement!.text).toContain(`grant sha256: `);
    expect(state.statement!.text).toContain(`bundle sha256: ${sha256Hex(DEFAULT_BUNDLE)}`);
    const record = bed.store.read("ok1", 1);
    expect(record?.kind === "record" && record.record.cleanup).toBe("done");
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(bed.executor.reserve({ taskId: "ok1", taskSecret: secretOf("ok1"), seq: 1 }, bed.views.get("ok1"))).toEqual({ ok: false, reason: "reservation_consumed" });
    // The response is held for the brain, once.
    expect(bed.executor.takeResponse("ok1", 1)).toEqual({ text: '{"price":"3120.55"}', sha256: sha256Hex(Buffer.from('{"price":"3120.55"}')) });
    expect(bed.executor.takeResponse("ok1", 1)).toBeUndefined();
  });

  it("failed calls: an attach refusal ends failed{attach} with a signed failure statement, cleaned, the slot released", async () => {
    const bed = await open();
    harness.nextRun({ kind: "failed", stage: "attach", reason: "grant_not_registered" });
    await admitCall(bed, clock, "f1");
    await bed.executor.idle();
    const state = wire(stateOf(bed, "f1")) as { state: string; failure: unknown; statement: { text: string } };
    expect(state.state).toBe("failed");
    expect(state.failure).toEqual({ stage: "attach", reason: "grant_not_registered" });
    expect(state.statement.text).toContain("reason: attach:grant_not_registered");
    expect(state.statement.text).toContain("bundle sha256: -");
    expect(harness.actions()).not.toContain("gate_open");
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(bed.executor.takeResponse("f1", 1)).toBeUndefined();
  });
});

describe("WET-8: reservation and replay boundaries", () => {
  it("a repeated reserve_execution returns the same id and expiry, never renewed; after expiry reservation_expired; one reservation per seq, ever", async () => {
    const bed = await open();
    const first = reserveFor(bed, "r1");
    expect(first.expiresAtMs).toBe(T0 + executorBoundsV1().reservationMs);
    clock.nowMs += 60_000;
    const again = bed.executor.reserve({ taskId: "r1", taskSecret: secretOf("r1"), seq: 1 }, bed.views.get("r1"));
    expect(again).toEqual({ ok: true, reservationId: first.reservationId, expiresAtMs: first.expiresAtMs });
    expect(parseReserveExecutionOutput(again).ok).toBe(true);
    clock.nowMs = first.expiresAtMs;
    expect(bed.executor.reserve({ taskId: "r1", taskSecret: secretOf("r1"), seq: 1 }, bed.views.get("r1"))).toEqual({ ok: false, reason: "reservation_expired" });
    expect(bed.executor.reserve({ taskId: "r1", taskSecret: secretOf("r1"), seq: 1 }, bed.views.get("r1"))).toEqual({ ok: false, reason: "reservation_expired" });
    // The first hand-over after expiry is refused, nothing launched.
    expect(await bed.executor.execute(await handOver({ keys: bed.keys, taskId: "r1", seq: 1, reservationId: first.reservationId, nowMs: clock.nowMs }), bed.views.get("r1"))).toEqual({ ok: false, reason: "reservation_expired" });
    expect(harness.fake.runs()).toBe(0);
  });

  it("two hires competing: the second gets no_capacity with retryAfterMs until the first is cleaned; then it is granted", async () => {
    const bed = await open();
    const first = reserveFor(bed, "h1");
    bed.views.set("h2", viewOf({ taskId: "h2", requester: bed.keys.requester.address, seq: 1 }));
    const refused = bed.executor.reserve({ taskId: "h2", taskSecret: secretOf("h2"), seq: 1 }, bed.views.get("h2"));
    expect(refused).toEqual({ ok: false, reason: "no_capacity", retryAfterMs: first.expiresAtMs - clock.nowMs });
    expect(parseReserveExecutionOutput(refused).ok).toBe(true);
    // The first call's task ends: its unconsumed reservation is released (7.1), and the second is granted.
    bed.executor.taskEnded("h1");
    expect(bed.executor.reserve({ taskId: "h2", taskSecret: secretOf("h2"), seq: 1 }, bed.views.get("h2"))).toMatchObject({ ok: true });
    // h1's seq is over for good.
    expect(bed.executor.reserve({ taskId: "h1", taskSecret: secretOf("h1"), seq: 1 }, bed.views.get("h1"))).toEqual({ ok: false, reason: "reservation_expired" });
  });

  it("seq_not_current for a seq that is not the brain's published request; the unknown-task answer for a wrong secret", async () => {
    const bed = await open();
    bed.views.set("s1", viewOf({ taskId: "s1", requester: bed.keys.requester.address, seq: 2 }));
    expect(bed.executor.reserve({ taskId: "s1", taskSecret: secretOf("s1"), seq: 1 }, bed.views.get("s1"))).toEqual({ ok: false, reason: "seq_not_current" });
    expect(bed.executor.reserve({ taskId: "s1", taskSecret: secretOf("s1"), seq: 2 }, { ...bed.views.get("s1")!, live: false })).toEqual({ ok: false, reason: "seq_not_current" });
    expect(bed.executor.reserve({ taskId: "s1", taskSecret: "5".repeat(64), seq: 2 }, bed.views.get("s1"))).toEqual(EXECUTOR_UNAUTHORIZED);
    expect(bed.executor.reserve({ taskId: "s1", taskSecret: secretOf("s1"), seq: 2 }, undefined)).toEqual(EXECUTOR_UNAUTHORIZED);
  });

  it("a hand-over accepted just before the reservation's expiry and replayed after it, during the proof → the current state, nothing launched again", async () => {
    const proving = barrier();
    const hold = barrier();
    const bed = await open({
      wrap: (runner) => wrapOn(runner, async (update) => {
        if (update.at === "prover_started") {
          proving.open();
          await hold.promise;
        }
      }),
    });
    const { reservationId, expiresAtMs } = reserveFor(bed, "p1");
    clock.nowMs = expiresAtMs - 1;
    const input = await handOver({ keys: bed.keys, taskId: "p1", seq: 1, reservationId, nowMs: clock.nowMs });
    expect(wire(await bed.executor.execute(input, bed.views.get("p1")))).toMatchObject({ ok: true, state: "admitted" });
    await proving.promise;
    clock.nowMs = expiresAtMs + 10_000;
    expect(wire(await bed.executor.execute(input, bed.views.get("p1")))).toMatchObject({ ok: true, state: "proving", handoverSha256: handoverSha256(input) });
    expect(harness.fake.runs()).toBe(1);
    hold.open();
    await bed.executor.idle();
    expect(wire(await bed.executor.execute(input, bed.views.get("p1")))).toMatchObject({ ok: true, state: "bundle_ready" });
    expect(harness.fake.runs()).toBe(1);
  });

  it("replay after progress: the brain at the next seq, the task completed, the task gone, the grant long expired, a restart → the retained state each time, nothing launched; another hand-over → handover_conflict", async () => {
    let bed = await open();
    const input = await admitCall(bed, clock, "rp");
    await bed.executor.idle();
    const expected = stateOf(bed, "rp");
    const view = bed.views.get("rp")!;
    expect(await bed.executor.execute(input, { ...view, currentRequest: { seq: 2, apiId: "eth-price" } })).toEqual(expected);
    expect(await bed.executor.execute(input, { ...view, live: false })).toEqual(expected);
    expect(await bed.executor.execute(input, undefined)).toEqual(expected);
    clock.nowMs += 3_600_000;
    expect(await bed.executor.execute(input, { ...view, live: false })).toEqual(expected);
    bed = await open({ on: false }, bed);
    expect(await bed.executor.execute(input, { ...view, live: false })).toEqual(expected);
    expect(bed.executor.state({ taskId: "rp", taskSecret: secretOf("rp"), seq: 1 }, undefined)).toEqual(expected);
    expect(harness.fake.runs()).toBe(1);
    expect(await bed.executor.execute({ ...input, deadlines: { ...input.deadlines, sessionBy: input.deadlines.sessionBy + 1 } }, view)).toEqual({ ok: false, reason: "handover_conflict" });
    expect(await bed.executor.execute({ ...input, grant: { ...input.grant, extra: true } }, view)).toEqual({ ok: false, reason: "handover_conflict" });
    // The task gone and the secret wrong: the unknown-task answer, also for a replay.
    expect(await bed.executor.execute({ ...input, taskSecret: "5".repeat(64) }, undefined)).toEqual(EXECUTOR_UNAUTHORIZED);
  });

  it("retention is logical: at bundleRetainUntilMs + 1 ms no bundle; at recordRetainUntilMs + 1 ms execution_not_found — before the collector ran and after; the task gone → the unknown-task answer", async () => {
    const bed = await open();
    const input = await admitCall(bed, clock, "rt");
    await bed.executor.idle();
    const record = bed.store.read("rt", 1);
    if (record?.kind !== "record") throw new Error("record");
    clock.nowMs = record.record.bundleRetainUntilMs + 1;
    const noBundle = wire(stateOf(bed, "rt")) as Record<string, unknown>;
    expect(noBundle["state"]).toBe("bundle_ready");
    expect(noBundle["bundle"]).toBeUndefined();
    expect(noBundle["statement"]).toBeDefined();
    clock.nowMs = record.record.recordRetainUntilMs + 1;
    const view = { ...bed.views.get("rt")!, live: false };
    expect(bed.executor.state({ taskId: "rt", taskSecret: secretOf("rt"), seq: 1 }, view)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bed.executor.execute(input, view)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(bed.executor.state({ taskId: "rt", taskSecret: secretOf("rt"), seq: 1 }, undefined)).toEqual(EXECUTOR_UNAUTHORIZED);
    expect(existsSync(path.join(bed.execDir, "rt-1.json"))).toBe(true);
    bed.executor.collect();
    expect(existsSync(path.join(bed.execDir, "rt-1.json"))).toBe(false);
    expect(bed.executor.state({ taskId: "rt", taskSecret: secretOf("rt"), seq: 1 }, view)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bed.executor.execute(input, view)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bed.executor.execute(input, undefined)).toEqual(EXECUTOR_UNAUTHORIZED);
    // After collection the store alone would grant the seq again; the task-liveness rule refuses it (WK1 carry-over).
    expect(bed.executor.reserve({ taskId: "rt", taskSecret: secretOf("rt"), seq: 1 }, view)).toEqual({ ok: false, reason: "seq_not_current" });
    expect(bed.executor.reserve({ taskId: "rt", taskSecret: secretOf("rt"), seq: 1 }, { ...view, currentRequest: undefined } as never)).toEqual({ ok: false, reason: "seq_not_current" });
    expect(harness.fake.runs()).toBe(1);
  });

  it("the record limit and a storage budget too short for CALL_DATA_RESERVE both answer no_capacity with retryAfterMs (3.5's row)", async () => {
    const limited = await open({ bounds: { maxExecutionRecords: 1 } });
    await admitCall(limited, clock, "lim1");
    await limited.executor.idle();
    limited.views.set("lim2", viewOf({ taskId: "lim2", requester: limited.keys.requester.address, seq: 1 }));
    const atLimit = limited.executor.reserve({ taskId: "lim2", taskSecret: secretOf("lim2"), seq: 1 }, limited.views.get("lim2"));
    expect(atLimit).toMatchObject({ ok: false, reason: "no_capacity" });
    expect(parseReserveExecutionOutput(atLimit).ok).toBe(true);

    harness = await makeFakeRunner({ clock: clock.now });
    // A budget that holds the lock files and one more block, but not the 640 KiB a reservation must keep free.
    const short = await open({ bounds: { execDirBytesMax: executorBoundsV1().callDataReserveBytes + 3 * 4096, callDataReserveBytes: executorBoundsV1().callDataReserveBytes } });
    short.views.set("st1", viewOf({ taskId: "st1", requester: short.keys.requester.address, seq: 1 }));
    const noRoom = short.executor.reserve({ taskId: "st1", taskSecret: secretOf("st1"), seq: 1 }, short.views.get("st1"));
    expect(noRoom).toMatchObject({ ok: false, reason: "no_capacity" });
    expect(parseReserveExecutionOutput(noRoom).ok).toBe(true);
  });

  it("main.ts's placeholder runner (until WK3): the executor is never enabled; reservations and first admissions are executor_off", async () => {
    const bed = await open({ wrap: () => unavailableRunner() });
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("run_root_inaccessible");
    bed.views.set("ph", viewOf({ taskId: "ph", requester: bed.keys.requester.address, seq: 1 }));
    expect(bed.executor.reserve({ taskId: "ph", taskSecret: secretOf("ph"), seq: 1 }, bed.views.get("ph"))).toEqual({ ok: false, reason: "executor_off" });
    const input = await handOver({ keys: bed.keys, taskId: "ph", seq: 1, reservationId: "R".repeat(32), nowMs: clock.nowMs });
    expect(await bed.executor.execute(input, bed.views.get("ph"))).toEqual({ ok: false, reason: "executor_off" });
  });

  it("an answer with no_capacity always carries a retryAfterMs within the wire's bounds (a quarantine-held or storage-short slot included)", async () => {
    const bed = await open();
    const alive = harness.fake.group(true);
    plantExecution(bed, harness, clock, "nc", { supervisors: [alive] });
    bed.views.set("nc2", viewOf({ taskId: "nc2", requester: bed.keys.requester.address, seq: 1 }));
    const answer = bed.executor.reserve({ taskId: "nc2", taskSecret: secretOf("nc2"), seq: 1 }, bed.views.get("nc2"));
    expect(answer).toMatchObject({ ok: false, reason: "no_capacity" });
    expect(parseReserveExecutionOutput(answer).ok).toBe(true);
  });
});

describe("WET-6 (worker side): the pause file and the hard switch", () => {
  it("pause: no new reservation; a granted reservation is honoured and its hand-over runs to its end; the drain line once, exactly when nothing is live", async () => {
    const pauseFile = path.join(tempDir("poc-exec-pause-"), "pause");
    const bed = await open({ pauseFile });
    const granted = reserveFor(bed, "pz");
    writeFileSync(pauseFile, "");
    expect(bed.executor.enabled()).toBe(false);
    expect(bed.executor.health()).toBe("paused");
    bed.views.set("pz2", viewOf({ taskId: "pz2", requester: bed.keys.requester.address, seq: 1 }));
    expect(bed.executor.reserve({ taskId: "pz2", taskSecret: secretOf("pz2"), seq: 1 }, bed.views.get("pz2"))).toEqual({ ok: false, reason: "executor_off" });
    expect(bed.executor.reserve({ taskId: "pz", taskSecret: secretOf("pz"), seq: 1 }, bed.views.get("pz"))).toEqual({ ok: true, ...granted });
    expect(bed.logs.filter((line) => line.includes("drained"))).toEqual([]);
    const input = await handOver({ keys: bed.keys, taskId: "pz", seq: 1, reservationId: granted.reservationId, nowMs: clock.nowMs });
    expect(wire(await bed.executor.execute(input, bed.views.get("pz")))).toMatchObject({ ok: true, state: "admitted" });
    expect(bed.logs.filter((line) => line.includes("drained"))).toEqual([]);
    await bed.executor.idle();
    expect(wire(stateOf(bed, "pz"))).toMatchObject({ state: "bundle_ready" });
    expect(bed.logs.filter((line) => line.includes("drained"))).toHaveLength(1);
    expect(bed.executor.health()).toBe("drained");
    bed.executor.collect();
    expect(bed.executor.health()).toBe("drained");
    expect(bed.logs.filter((line) => line.includes("drained"))).toHaveLength(1);
  });

  it("hard switch: WORKER_EXECUTOR=0 and a restart during an execution → the call failed and cleaned, replays and state still answered, executor_off for new work, a live reservation dropped", async () => {
    let bed = await open();
    // What an instance killed after opening the gate leaves: the record (gate opened), the run directory with the
    // order, and a session group the kill took with it.
    const input = await handOver({ keys: bed.keys, taskId: "hs", seq: 1, reservationId: "R".repeat(32), nowMs: clock.nowMs });
    const gone = harness.fake.group(false);
    plantExecution(bed, harness, clock, "hs", { handoverSha256: handoverSha256(input), supervisors: [gone], attachSentAtMs: clock.nowMs, gateOpenedAtMs: clock.nowMs, state: "attached" });
    bed = await open({ on: false }, bed);
    const after = wire(stateOf(bed, "hs")) as { state: string; failure: unknown };
    expect(after).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" } });
    expect(readdirSync(harness.runDir)).toEqual([]);
    expect(await bed.executor.execute(input, bed.views.get("hs"))).toEqual(after);
    expect(bed.executor.reserve({ taskId: "hs", taskSecret: secretOf("hs"), seq: 1 }, bed.views.get("hs"))).toEqual({ ok: false, reason: "reservation_consumed" });
    bed.views.set("hs2", viewOf({ taskId: "hs2", requester: bed.keys.requester.address, seq: 1 }));
    expect(bed.executor.reserve({ taskId: "hs2", taskSecret: secretOf("hs2"), seq: 1 }, bed.views.get("hs2"))).toEqual({ ok: false, reason: "executor_off" });
    expect(bed.report.reasons).toContain("executor_switched_off");

    // A live reservation does not survive a restart with the switch off.
    let on = await open({}, bed);
    reserveFor(on, "hs3");
    on = await open({ on: false }, on);
    expect(on.store.slotHolder()).toBeUndefined();
    on = await open({}, on);
    expect(on.executor.reserve({ taskId: "hs3", taskSecret: secretOf("hs3"), seq: 1 }, on.views.get("hs3"))).toEqual({ ok: false, reason: "reservation_expired" });
  });
});

describe("startup (design 7.4): reconciliation, containment, readiness", () => {
  it("residue of a pending record on a run root that fails its cap check is still removed; the executor is off for the cap reason only", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    const record = plantExecution(bed, harness, clock, "cap", { supervisors: [gone], state: "session_done", attachSentAtMs: clock.nowMs, gateOpenedAtMs: clock.nowMs });
    bed = await open({ storageOk: false }, bed);
    expect(readdirSync(harness.runDir)).not.toContain(record.runToken);
    expect(bed.report).toEqual({ enabled: false, reasons: ["run_root_not_capped"] });
    expect(wire(stateOf(bed, "cap"))).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "prove_interrupted" } });
  });

  it("a session_done/proving record whose bundle copy is complete becomes bundle_ready with a statement for that copy; no proof is started", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    plantExecution(bed, harness, clock, "bnd", { supervisors: [gone], state: "proving", attachSentAtMs: clock.nowMs });
    bed.store.publishBundle("bnd", 1, DEFAULT_BUNDLE);
    bed = await open({}, bed);
    const state = wire(stateOf(bed, "bnd")) as { state: string; statement: { text: string }; bundle: { sha256: string } };
    expect(state.state).toBe("bundle_ready");
    expect(state.bundle.sha256).toBe(sha256Hex(DEFAULT_BUNDLE));
    expect(state.statement.text).toContain(`bundle sha256: ${sha256Hex(DEFAULT_BUNDLE)}`);
    expect(harness.fake.runs()).toBe(0);
    expect(bed.report.enabled).toBe(true);
  });

  it("the run root cannot be listed: cleanup stays outstanding (nothing marked done), the executor off; the next start cleans it", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    const record = plantExecution(bed, harness, clock, "nl", { supervisors: [gone] });
    bed = await open({ wrap: (runner) => ({ ...unavailableRunner(), binarySha256: () => runner.binarySha256() }) }, bed);
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("run_root_inaccessible");
    const kept = bed.store.read("nl", 1);
    expect(kept?.kind === "record" && kept.record.cleanup).toBe("pending");
    expect(readdirSync(harness.runDir)).toContain(record.runToken);
    bed = await open({}, bed);
    const done = bed.store.read("nl", 1);
    expect(done?.kind === "record" && done.record.cleanup).toBe("done");
    expect(bed.report.enabled).toBe(true);
  });

  it("unexpected contents — a stray file, a directory named by two records — are never deleted: quarantine or unconfirmed, the executor off", async () => {
    let bed = await open();
    writeFileSync(path.join(harness.runDir, "stray-file"), "x");
    const gone = harness.fake.group(false);
    const record = plantExecution(bed, harness, clock, "dup", { supervisors: [gone] });
    // A second record naming the same run directory (written as the store writes it).
    const twin: ExecutionRecord = { ...record, taskId: "dup2", handoverSha256: sha256Hex("twin") };
    writeFileSync(path.join(bed.execDir, "dup2-1.json"), `${JSON.stringify(twin)}\n`, { mode: 0o600 });
    bed.views.set("dup2", viewOf({ taskId: "dup2", requester: bed.keys.requester.address, seq: 1 }));
    bed = await open({}, bed);
    expect(bed.report.enabled).toBe(false);
    expect(existsSync(path.join(harness.runDir, "stray-file"))).toBe(true);
    expect(existsSync(path.join(harness.runDir, record.runToken, "order.json"))).toBe(true);
    expect(bed.store.readQuarantine(unownedQuarantineKey("stray-file"))).toMatchObject({ origin: "unowned", entryName: "stray-file" });
    const one = bed.store.read("dup", 1);
    const two = bed.store.read("dup2", 1);
    expect(one?.kind === "record" && one.record.cleanup).toBe("unconfirmed");
    expect(two?.kind === "record" && two.record.cleanup).toBe("unconfirmed");
  });

  const secondInstance = (bed: Bed, storageCheck?: () => never): WorkerExecutor =>
    new WorkerExecutor({
      store: new ExecutionStore(bed.execDir, executorBoundsV1(), clock.now), runner: harness.runner, sign: async () => "0x", address: bed.keys.worker.address,
      config: { on: true, witnessOrigins: [WITNESS_ORIGIN], deliveryBin: "x", srsDat: "x", deliverySha256: "0".repeat(64), runDir: harness.runDir, executionDir: bed.execDir, storage: "capped" },
      now: clock.now, taskOf: () => undefined, collectEveryMs: 0, ...(storageCheck === undefined ? {} : { storageCheck }),
    });

  it("a second instance does not start: the lock is held (no reconciliation, no tool)", async () => {
    const bed = await open();
    const other = secondInstance(bed);
    await expect(other.startup()).rejects.toThrow(/locked/);
    expect(other.enabled()).toBe(false);
    // Bounded retries, never reconciliation while it is held: still `locked` after the last attempt.
    const waits: number[] = [];
    await expect(startupWithLockRetry(secondInstance(bed), { attempts: 3, firstDelayMs: 10, wait: async (ms) => void waits.push(ms) })).rejects.toThrow(/locked/);
    expect(waits).toEqual([10, 20]);
  });

  it("[WK1 carry-over] a `locked` start is retried with backoff and proceeds once the lock is free; any other start error is thrown at once", async () => {
    const bed = await open();
    const other = secondInstance(bed);
    const waits: number[] = [];
    const report = await startupWithLockRetry(other, {
      firstDelayMs: 5,
      wait: async (ms) => {
        waits.push(ms);
        bed.store.close();
      },
    });
    expect(waits).toEqual([5]);
    expect(report.reasons).not.toContain("store_unreadable");
    other.stop();
    const failing = secondInstance(bed, () => {
      throw new Error("boom");
    });
    const waited: number[] = [];
    // The previous holder is gone (its lock names a dead process): the next start takes the lock, then fails otherwise.
    writeFileSync(path.join(bed.execDir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: hostname() }));
    await expect(startupWithLockRetry(failing, { wait: async (ms) => void waited.push(ms) })).rejects.toThrow("boom");
    expect(waited).toEqual([]);
  });

  it("[review 4] containment does not depend on the statement: with no task view, recovery still runs and removes the residue; the executor stays off until a later start completes the state", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    const replay = await handOver({ keys: bed.keys, taskId: "nos", seq: 1, reservationId: "R".repeat(32), nowMs: clock.nowMs });
    const record = plantExecution(bed, harness, clock, "nos", { handoverSha256: handoverSha256(replay), supervisors: [gone], state: "attached", attachSentAtMs: clock.nowMs });
    const saved = bed.views.get("nos")!;
    bed.views.delete("nos");
    bed = await open({}, bed);
    expect(readdirSync(harness.runDir)).not.toContain(record.runToken);
    const after = bed.store.read("nos", 1);
    expect(after?.kind === "record" && after.record.cleanup).toBe("done");
    expect(after?.kind === "record" && after.record.state).toBe("attached");
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toEqual(expect.arrayContaining(["statement_unavailable", "state_unfinished"]));
    // [review 2-3] Nothing can advance it, so it is not advertised as progressing: state queries and replays get executor_off.
    expect(bed.executor.state({ taskId: "nos", taskSecret: secretOf("nos"), seq: 1 }, saved)).toEqual({ ok: false, reason: "executor_off" });
    expect(bed.executor.state({ taskId: "nos", taskSecret: secretOf("nos"), seq: 1 }, undefined)).toEqual({ ok: false, reason: "executor_off" });
    expect(await bed.executor.execute(replay, saved)).toEqual({ ok: false, reason: "executor_off" });
    expect(harness.fake.runs()).toBe(0);
    bed.views.set("nos", saved);
    bed = await open({}, bed);
    expect(wire(stateOf(bed, "nos"))).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" } });
    expect(bed.report.enabled).toBe(true);
  });

  it("[review 2-1] a `proving` record whose bundle copy cannot be READ (I/O error) is not taken for an absent bundle: latched, contained, no terminal state, executor_off; a later start completes it as bundle_ready", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    const record = plantExecution(bed, harness, clock, "bio", { supervisors: [gone], state: "proving", attachSentAtMs: clock.nowMs });
    bed.store.publishBundle("bio", 1, DEFAULT_BUNDLE);
    bed = await open({ beforeStartup: (store) => {
      store.readBundle = () => {
        throw new Error("EIO");
      };
    } }, bed);
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toEqual(expect.arrayContaining(["store_unreadable", "bundle_unreadable"]));
    // Containment still ran: the run directory is gone, the slot released.
    expect(readdirSync(harness.runDir)).not.toContain(record.runToken);
    expect(bed.store.slotHolder()).toBeUndefined();
    const kept = bed.store.read("bio", 1);
    expect(kept?.kind === "record" && kept.record.state).toBe("proving");
    expect(kept?.kind === "record" && kept.record.failure).toBeUndefined();
    expect(bed.signed).toEqual([]);
    expect(stateOf(bed, "bio")).toEqual({ ok: false, reason: "executor_off" });
    // The disk repaired, a restart: the bundle copy is read and the call recovered as bundle_ready.
    bed = await open({}, bed);
    expect(wire(stateOf(bed, "bio"))).toMatchObject({ state: "bundle_ready", bundle: { sha256: sha256Hex(DEFAULT_BUNDLE) } });
    expect(bed.report.enabled).toBe(true);
  });

  it("[review 4/5] a failure while publishing a recovery result is latched: not ready; the next start completes it", async () => {
    let bed = await open();
    const gone = harness.fake.group(false);
    const record = plantExecution(bed, harness, clock, "pub", { supervisors: [gone] });
    bed = await open({ beforeStartup: (store) => {
      store.crashAt = (point, name) => {
        if (point === "before_write" && name === "pub-1.json") throw new Error("disk");
      };
    } }, bed);
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("store_write_failed");
    expect(readdirSync(harness.runDir)).not.toContain(record.runToken);
    bed.store.crashAt = undefined;
    // Latched: an operator resolution does not re-enable; only a restart's reconciliation.
    expect(await bed.executor.resolve("pub-1")).toBe("resolved");
    expect(bed.executor.enabled()).toBe(false);
    bed = await open({}, bed);
    expect(bed.report.enabled).toBe(true);
  });
});

describe("[review 5] storage faults are latched: executor off, no acceptance, reservation or admission until a restart", () => {
  it("an unreadable retained record observed by execution_state switches the executor off for everything", async () => {
    let bed = await open();
    await admitCall(bed, clock, "ok");
    await bed.executor.idle();
    expect(bed.executor.enabled()).toBe(true);
    writeFileSync(path.join(bed.execDir, "ok-1.json"), "{not json");
    expect(stateOf(bed, "ok")).toEqual({ ok: false, reason: "executor_off" });
    expect(bed.executor.enabled()).toBe(false);
    expect(bed.executor.health()).toBe("off");
    expect(bed.executor.reasons()).toContain("store_unreadable");
    bed.views.set("nx", viewOf({ taskId: "nx", requester: bed.keys.requester.address, seq: 1 }));
    expect(bed.executor.reserve({ taskId: "nx", taskSecret: secretOf("nx"), seq: 1 }, bed.views.get("nx"))).toEqual({ ok: false, reason: "executor_off" });
    expect(await bed.executor.execute(await handOver({ keys: bed.keys, taskId: "nx", seq: 1, reservationId: "R".repeat(32), nowMs: clock.nowMs }), bed.views.get("nx"))).toEqual({ ok: false, reason: "executor_off" });
    // The file repaired: still off in this process (latched); a restart reconciles.
    rmSync(path.join(bed.execDir, "ok-1.json"));
    rmSync(path.join(bed.execDir, "ok-1.bundle"));
    expect(bed.executor.enabled()).toBe(false);
    bed = await open({}, bed);
    expect(bed.report.enabled).toBe(true);
  });

  it("a failing collector pass and a failing bundle read are latched too", async () => {
    const bed = await open();
    await admitCall(bed, clock, "cb");
    await bed.executor.idle();
    writeFileSync(path.join(bed.execDir, "cb-1.bundle"), "tampered");
    expect(stateOf(bed, "cb")).toEqual({ ok: false, reason: "executor_off" });
    expect(bed.executor.enabled()).toBe(false);
    const other = await open();
    const original = other.store.collect.bind(other.store);
    other.store.collect = () => {
      throw new Error("disk");
    };
    other.executor.collect();
    other.store.collect = original;
    expect(other.executor.enabled()).toBe(false);
    expect(other.executor.reasons()).toContain("collector_failed");
  });
});

describe("WET-10 on doubles: the order, the payment header and the response never reach what the executor writes or logs", () => {
  it("records and bundle copies hold digests and states only; the run directory is 0700 and the order 0600 while it exists; logs are fixed lines", async () => {
    const CREDENTIAL = "CREDENTIAL-MARKER-7f3a";
    const PAYLOAD = "PAYLOAD-MARKER-91bc";
    const gate = barrier();
    const reached = barrier();
    const bed = await open({ wrap: (runner) => wrapOn(runner, async (update) => {
      if (update.at === "session_done") {
        reached.open();
        await gate.promise;
      }
    }) });
    harness.nextRun({ kind: "bundle", bundle: DEFAULT_BUNDLE, response: Buffer.from(`{"value":"${PAYLOAD}"}`) });
    const { reservationId } = reserveFor(bed, "mk");
    const input = await handOver({ keys: bed.keys, taskId: "mk", seq: 1, reservationId, nowMs: clock.nowMs, header: CREDENTIAL });
    await bed.executor.execute(input, bed.views.get("mk"));
    await reached.promise;
    const record = bed.store.read("mk", 1);
    if (record?.kind !== "record") throw new Error("record");
    const runDir = path.join(harness.runDir, record.record.runToken);
    expect(statSync(runDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(runDir, "order.json")).mode & 0o777).toBe(0o600);
    gate.open();
    await bed.executor.idle();
    const markers = [CREDENTIAL, Buffer.from(CREDENTIAL).toString("hex"), PAYLOAD, Buffer.from(PAYLOAD).toString("hex"), input.grant.payerSignature, input.finalOrderB64, secretOf("mk")];
    for (const name of readdirSync(bed.execDir)) {
      const file = path.join(bed.execDir, name);
      if (!statSync(file).isFile()) continue;
      const text = readFileSync(file).toString("latin1");
      for (const marker of markers) expect(text.includes(marker), `${name} holds a marker`).toBe(false);
      if (name.endsWith(".json")) expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    for (const line of bed.logs) for (const marker of markers) expect(line.includes(marker)).toBe(false);
    // Nothing of the call is left under the run root.
    expect(readdirSync(harness.runDir)).toEqual([]);
  });
});

/** A runner whose `on` first passes each update to `hook` (a barrier), then to the executor. */
function wrapOn(runner: CallRunner, hook: (update: RunUpdate) => Promise<void>): CallRunner {
  return {
    run: (call, on) => runner.run(call, async (update) => {
      await on(update);
      await hook(update);
    }),
    cleanup: (record) => runner.cleanup(record),
    recover: (input) => runner.recover(input),
    resolveByOperator: (input) => runner.resolveByOperator(input),
    listRunRoot: () => runner.listRunRoot(),
    binarySha256: () => runner.binarySha256(),
  };
}


runnerContract((env) => makeFakeRunner(env));
// Portability (review 6): part 1 again with a harness whose witness origin, binary digest and accepted APIs all differ
// from the fixtures' defaults — every admission in the suite goes through the harness.
runnerContract(
  (env) => makeFakeRunner(env, { witnessOrigin: "https://witness-two.example.net", deliverySha256: sha256Hex("another delivery binary"), apis: [{ id: "news", host: "news.example.net", path: "/v2/top" }] }),
  { label: "another witness origin, binary and API", part2: false },
);

/**
 * Restart recovery (design 5.3), owner lock (4.7), retention (4.7) and crash injection at the store's publication
 * boundaries (AT-5, S side, with doubles).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseGrantView } from "../../packages/protocol/src/execution-grant.js";
import { parseVerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { parseExecutionView } from "../../packages/protocol/src/witness.js";
import { SESSION_RECORD_VERSION } from "../../witness/src/session-store.js";
import { recordKey, RECORD_VERSION, type ExecutionRecord } from "../../witness/src/store.js";
import { grantHarness, newAccount, type FrontHarness } from "./front-harness.js";
import { Harness, MARKER, type Purchase } from "./harness.js";

const harnesses: Harness[] = [];
const fronts: FrontHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.scheduler?.drain();
  for (const h of fronts.splice(0)) await h.cleanup();
});
function fresh(): Harness {
  const h = new Harness();
  harnesses.push(h);
  return h;
}

function record(p: Purchase, state: ExecutionRecord["state"], extra: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    version: RECORD_VERSION,
    paymentId: p.paymentId,
    state,
    idempotencyKey: "a".repeat(32),
    finalOrderSha256: p.finalOrderSha256,
    orderId: p.orderId,
    intentSha256: p.intentSha256,
    sessionBy: Date.now() + 600_000,
    ticket: "old-ticket",
    createdAtMs: Date.now() - 1000,
    ...(state === "admitted" ? {} : { startedAtMs: Date.now() - 500 }),
    ...extra,
  };
}

async function stateOf(h: Harness, p: Purchase): Promise<{ state: string; failure?: unknown }> {
  const answer = await h.get(p);
  const parsed = parseExecutionView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return { state: parsed.value.state, ...(parsed.value.failure === undefined ? {} : { failure: parsed.value.failure }) };
}

/** Runs a real (fake-lab) session for `p` into its execution directory, as a previous instance would have. */
async function sessionLeftBehind(h: Harness, p: Purchase): Promise<string> {
  const dir = path.join(h.runDir, recordKey(p.paymentId));
  expect(h.runner.prepare(dir, p.finalOrder).ok).toBe(true);
  const facts = await h.facts.facts(p.paymentId);
  if (facts === "not_found") throw new Error("no facts");
  expect((await h.runner.session(dir, facts, Date.now())).ok).toBe(true);
  return dir;
}

describe("restart recovery (5.3)", () => {
  it("admitted (crash after publication, before the session): holds its unit, re-queued on the owner's next GET with its credentials, one session", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "admitted"));
    const result = await h.gateway.start();
    expect(result.ok && result.recovered["requeued"]).toBe(1);
    await h.scheduler.drain();
    // No owner credentials yet (never stored): nothing runs, the unit stays held.
    expect(h.runs()).toEqual([]);
    expect(h.scheduler.outstanding).toBe(1);
    // A foreign caller does not release it.
    expect((await h.get(p, { ownerKey: "owner-wrong" })).status).toBe(404);
    expect(h.runs()).toEqual([]);
    expect((await stateOf(h, p)).state).toBe("admitted");
    await h.scheduler.drain();
    expect((await stateOf(h, p)).state).toBe("bundle_ready");
    expect(h.runs("executor-session")).toHaveLength(1);
    expect(h.scheduler.outstanding).toBe(0);
  });

  it("a recovered admitted record whose owner never returns expires at its session deadline and releases its unit", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "admitted", { sessionBy: Date.now() + 60_000 }));
    await h.gateway.start();
    expect(h.scheduler.outstanding).toBe(1);
    h.gateway.expireAwaiting();
    expect(h.store.read(p.paymentId)?.state).toBe("admitted");
    h.offsetMs = 40_000;
    h.gateway.expireAwaiting();
    expect(h.store.read(p.paymentId)?.state).toBe("expired");
    expect(h.scheduler.outstanding).toBe(0);
    expect(h.runs()).toEqual([]);
  });

  it("admitted past its session deadline: expired, no session", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "admitted", { sessionBy: Date.now() + 5_000 }));
    await h.gateway.start();
    expect(await stateOf(h, p)).toEqual({ state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
    expect(h.runs()).toEqual([]);
  });

  it("started (crash right after spawning, or during the session): failed{interrupted}, never re-run", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "started"));
    mkdirSync(path.join(h.runDir, recordKey(p.paymentId), "executor", "private"), { recursive: true });
    writeFileSync(path.join(h.runDir, recordKey(p.paymentId), "executor", "private", "secret.json"), MARKER);
    await h.gateway.start();
    expect(await stateOf(h, p)).toEqual({ state: "failed", failure: { stage: "interrupted", reason: "session_may_have_run" } });
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    // Plaintext of the previous instance is removed.
    expect(readdirSync(h.runDir)).toEqual([]);
  });

  it("session_done / proving with saved session output: re-prove through the scheduler after removing a partial bundle", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    const dir = await sessionLeftBehind(h, p);
    writeFileSync(path.join(dir, "executor", "bundle.json"), '{"partial":');
    h.store.write(record(p, "proving"));
    const result = await h.gateway.start();
    expect(result.ok && result.recovered["reprove"]).toBe(1);
    await h.scheduler.drain();
    expect((await stateOf(h, p)).state).toBe("bundle_ready");
    expect(h.runs("executor-session")).toHaveLength(1);
    expect(h.runs("executor-prove")).toHaveLength(1);
    expect(existsSync(dir)).toBe(false);
    expect(h.leaks()).toEqual([]);
  });

  it("session_done with the bundle already saved (crash after the bundle fsync, before bundle_ready): published, no re-prove", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.writeBundle(p.paymentId, Buffer.from('{"bundle":1}'));
    h.store.write(record(p, "session_done"));
    const result = await h.gateway.start();
    expect(result.ok && result.recovered["published"]).toBe(1);
    expect((await stateOf(h, p)).state).toBe("bundle_ready");
    expect(h.runs()).toEqual([]);
  });

  it("session_done without session output (host reboot cleared the runtime directory): failed{interrupted}", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "session_done"));
    await h.gateway.start();
    expect(await stateOf(h, p)).toEqual({ state: "failed", failure: { stage: "interrupted", reason: "session_output_missing" } });
  });

  it("unpublished records (temp files) and stray execution directories are removed; terminal records kept", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    const done = record(p, "failed", { failure: { stage: "session", reason: "executor_session_failed" }, endedAtMs: Date.now() });
    const { ticket: _t, ...terminal } = done;
    h.store.write(terminal);
    writeFileSync(path.join(h.store.executionsDir, `${"c".repeat(64)}.json.tmp`), "{}");
    mkdirSync(path.join(h.runDir, "f".repeat(64)), { recursive: true });
    const result = await h.gateway.start();
    expect(result.ok && result.recovered["temps"]).toBe(1);
    expect(readdirSync(h.store.executionsDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readdirSync(h.runDir)).toEqual([]);
    expect((await stateOf(h, p)).state).toBe("failed");
  });

  it("crash during record publication (temp written, never renamed): nothing published; R's retry admits it again", async () => {
    const h = fresh();
    await h.started();
    const p = h.purchase();
    h.store.crashAt = (point) => {
      if (point === "record_tmp_written") throw new Error("crash");
    };
    await expect(h.post(p, await h.request(p))).rejects.toThrow();
    // The unit taken at step 11 went back.
    expect(h.scheduler.outstanding).toBe(0);
    h.store.crashAt = undefined;
    // Restart: the temp file goes, GET says execution_not_found, the re-POST admits.
    h.build();
    await h.gateway.start();
    expect((await h.get(p)).status).toBe(404);
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    await h.scheduler.drain();
    expect(h.runs("executor-session")).toHaveLength(1);
  });

  it("containment check fails: admission off, no recovery and no cleanup", async () => {
    const h = fresh();
    h.build();
    const p = h.purchase();
    h.store.write(record(p, "started"));
    writeFileSync(path.join(h.store.executionsDir, `${"c".repeat(64)}.json.tmp`), "{}");
    h.containment = () => ({ ok: false, reason: "cgroup_not_alone" });
    const result = await h.gateway.start();
    expect(result).toEqual({ ok: false, reason: "cgroup_not_alone" });
    expect(h.gateway.admissionOn).toBe(false);
    expect(h.store.read(p.paymentId)?.state).toBe("started");
    expect(readdirSync(h.store.executionsDir).some((name) => name.endsWith(".tmp"))).toBe(true);
    expect(existsSync(h.store.lockFile)).toBe(false);
    const q = h.purchase();
    expect((await h.post(q, await h.request(q))).status).toBe(503);
  });
});

describe("owner lock (4.7)", () => {
  it("a lock of a live owner on the same boot is never taken over", async () => {
    const h = fresh();
    h.build();
    h.store.tryLock({ pid: 999, bootId: "boot-1" });
    h.alive.add(999);
    expect(await h.gateway.start()).toEqual({ ok: false, reason: "owner_lock_held" });
    expect(h.gateway.admissionOn).toBe(false);
  });
  it("a dead owner's lock (or another boot's) is taken over after the containment check", async () => {
    const h = fresh();
    h.build();
    h.store.tryLock({ pid: 999, bootId: "boot-1" });
    expect((await h.gateway.start()).ok).toBe(true);
    expect(h.store.readLock()).toEqual({ pid: 4242, bootId: "boot-1" });
    expect(h.logs.some((line) => line.includes("owner_lock_taken_over"))).toBe(true);

    const g = fresh();
    g.build();
    g.store.tryLock({ pid: 777, bootId: "boot-0" });
    g.alive.add(777);
    expect((await g.gateway.start()).ok).toBe(true);
  });
  it("stop releases the lock", async () => {
    const h = fresh();
    await h.started();
    await h.gateway.stop();
    expect(existsSync(h.store.lockFile)).toBe(false);
  });
});

describe("retention (4.7)", () => {
  it("evicts old bundles to tombstones; the latch and the digest stay; POST still returns the record", async () => {
    const h = fresh();
    await h.started();
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const before = parseExecutionView((await h.get(p)).body);
    expect(before.ok && before.value.bundle?.kept).toBe(true);
    expect(h.gateway.evict()).toBe(0);
    // The gateway's clock moves 8 days on.
    h.offsetMs = 8 * 86_400_000;
    expect(h.gateway.evict()).toBe(1);
    const view = parseExecutionView((await h.get(p)).body);
    expect(view.ok && view.value.bundle).toEqual({ kept: false, sha256: before.ok ? before.value.bundle?.sha256 : "", bytes: expect.any(Number), evictedAtMs: expect.any(Number) });
    expect(h.files(h.store.bundlesDir)).toEqual([]);
    const replay = await h.post(p, await h.request(p));
    expect(replay.status).toBe(200);
    expect(h.runs("executor-session")).toHaveLength(1);
  });
  it("evicts oldest first above the size limit; non-terminal records are never touched", async () => {
    const h = fresh();
    h.config = { retention: { bundleDays: 7, bundleMaxBytes: 1, tombstoneDays: 90 } };
    await h.started();
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const q = h.purchase();
    h.store.write(record(q, "admitted"));
    expect(h.gateway.evict()).toBe(1);
    expect(h.store.read(q.paymentId)?.state).toBe("admitted");
  });
  it("records are never evicted (amended 4.7, `recordsEvicted: false`): 91 days later by the gateway's clock, after a restart and an eviction pass, the terminal session record, the grant record and the execution tombstone are all still served", async () => {
    const h = await grantHarness();
    fronts.push(h);
    // An execution that ends bundle_ready (its bundle is what eviction does remove).
    const e = h.purchase();
    await h.post(e, await h.request(e));
    await h.scheduler.drain();
    const executionFile = path.join(h.store.executionsDir, `${recordKey(e.paymentId)}.json`);
    expect(existsSync(executionFile)).toBe(true);
    // A terminal session record (a payer attach that ended).
    const s = h.bought();
    const endedAtMs = h.now() - 1_000;
    h.sessions.write({ version: SESSION_RECORD_VERSION, paymentId: s.paymentId, nonce: "b".repeat(32), finalOrderSha256: s.finalOrderSha256, state: "closed", createdAtMs: endedAtMs - 2_000, attachedAtMs: endedAtMs - 1_500, endedAtMs, bytes: { toVerifier: 10, fromVerifier: 20 }, end: { reason: "verifier_closed" } });
    // A grant registration (it holds the payer and the grantee addresses).
    const g = h.bought();
    const worker = newAccount();
    const grant = await h.grant(g, worker.address, { expiresAtMs: h.now() + 30_000 });
    expect((await h.register(g, grant)).status).toBe(201);
    const files = [executionFile, h.recordFile(s), h.grantRecordFile(g)];
    const bytes = files.map((file) => readFileSync(file));

    // 91 days on (past `recordMinDays`), then a process restart (its start runs an eviction pass) and another pass.
    h.offsetMs = 91 * 86_400_000;
    const restarted = h.build();
    const result = await restarted.start();
    expect(result.ok).toBe(true);
    expect(restarted.evict()).toBe(0);
    const recordsLeft = files.map((file) => existsSync(file));
    expect(recordsLeft).toEqual([true, true, true]);
    // The bundle went (tombstone); the session and grant records are byte for byte as they were.
    expect(h.files(h.store.bundlesDir)).toEqual([]);
    expect(readFileSync(files[1]!).equals(bytes[1]!)).toBe(true);
    expect(readFileSync(files[2]!).equals(bytes[2]!)).toBe(true);

    const execution = parseExecutionView((await h.get(e)).body);
    expect(execution.ok && execution.value).toMatchObject({ state: "bundle_ready", bundle: { kept: false } });
    const session = await h.view(s);
    expect(session.status).toBe(200);
    expect(parseVerifierSessionView(session.body).ok && session.body).toMatchObject({ state: "closed", endedAtMs });
    const granted = await h.grantView(g);
    expect(granted.status).toBe(200);
    const view = parseGrantView(granted.body);
    expect(view.ok && view.value).toMatchObject({ status: "lapsed", grantee: worker.address });
    // The description says what this test shows.
    expect((restarted.describe().body as Record<string, unknown>)["retention"]).toMatchObject({ recordMinDays: 90, recordsEvicted: false });
  });
});

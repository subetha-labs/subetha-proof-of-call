/**
 * T4a: the local transport keeps today's flow; plan-call's write order, the staging finalize with atomic publication,
 * `finalOrderSha256`, and the resume table of design 6.1 — one test per row and per crash point. A crash is simulated
 * by making the durable write of a chosen line or file throw (the process "dies" there: nothing after it runs).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readLedger, summarize } from "../../agents/requester/src/ledger.js";
import { callDirOf, planCall, resumeCall, type CallRecord } from "../../agents/requester/src/plan-call.js";
import { LocalHandoffTransport, readExecution, readLocalHandoff } from "../../agents/requester/src/transport-local.js";
import { recordUnverified, verifyCall } from "../../agents/requester/src/verify.js";
import { work } from "../../agents/worker/src/work.js";
import { sha256Hex, TASK_VERSION } from "../../packages/protocol/src/index.js";
import { fsHooks, privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { ownerEntryName } from "../../packages/runtime/src/owner-lock.js";
import { sessionRecorded } from "../fakes.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

let world: World;
const realWrite = fsHooks.write.bind(fsHooks);
beforeEach(() => {
  world = newWorld();
  writePrivateJson(path.join(world.handoff, "task.json"), { version: TASK_VERSION, taskId: "task-1", instruction: "Report the ETH reference price", api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

class Crash extends Error {}
/** The next durable write whose bytes contain `marker` throws: the process stops right there. */
function crashOnWrite(marker: string): void {
  let fired = false;
  vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
    if (!fired && Buffer.from(bytes).includes(marker)) {
      fired = true;
      throw new Crash(marker);
    }
    return realWrite(fd, bytes, offset, length);
  });
}
/** The `nth` durable write containing `marker` completes, and the process dies right after it (or, with `before`, instead of it). */
function crashAt(marker: string, options: { nth?: number; after?: boolean } = {}): void {
  let seen = 0;
  let fired = false;
  vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
    if (!fired && Buffer.from(bytes).includes(marker)) {
      seen += 1;
      if (seen === (options.nth ?? 1)) {
        fired = true;
        if (options.after === true) realWrite(fd, bytes, offset, length);
        throw new Crash(marker);
      }
    }
    return realWrite(fd, bytes, offset, length);
  });
}
function noMoreCrashes(): void {
  vi.restoreAllMocks();
}

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "killed" owner is such a process ended with SIGKILL while it holds the lock; a "live" one still runs. Every one
 * is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  const answer = await owner.acquire(lock);
  if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  return owner;
}
async function killedOwner(lock: string): Promise<{ pid: number; entry: string }> {
  const owner = await liveOwner(lock);
  const entry = readdirSync(lock)[0]!;
  await owner.kill();
  expect(readdirSync(lock)).toEqual([entry]);
  return { pid: owner.pid, entry };
}
/**
 * What a REAL kill of the planner leaves, which the simulated crash (an exception) does not: the plan lock, naming a
 * process that no longer exists. The simulated crash released the lock on its way out, so a separate process takes
 * it and is killed with SIGKILL. From here on the test removes NO lock: whatever resumes must take it over.
 */
async function planLockOfAKilledPlanner(): Promise<{ pid: number; entry: string }> {
  return killedOwner(path.join(world.home, "plan.lock"));
}
/** An owner entry whose identity cannot be checked (no boot id): never confirmed dead, whatever its pid. */
function unknownOwner(lock: string, pid: number): string {
  const entry = ownerEntryName({ pid, start: "u", pidns: "u", bootId: "u", machineId: "u", atMs: 1, token: "0123456789abcdef0123456789abcdef" });
  mkdirSync(path.join(lock, entry), { recursive: true });
  return entry;
}
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
});

const deps = () => ({ router: world.router, lab: world.lab, now: world.now, ...(world.transport === undefined ? {} : { transport: world.transport }) });
const plan = () => planCall(deps(), { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const resume = (callNumber = 1) => resumeCall(deps(), { home: world.home, handoffDir: world.handoff, callNumber });
const verify = (callNumber = 1) => verifyCall({ ...deps(), sleep: world.sleep }, { home: world.home, handoffDir: world.handoff, callNumber });
const ledger = () => readLedger(path.join(world.home, "ledger.jsonl"));
const types = () => ledger().map((line) => (line.type === "call_purchase" ? `call_purchase:${line.outcome}` : line.type === "call_execution" ? `call_execution:${line.outcome}` : line.type));
const callDir = (n = 1) => callDirOf(world.home, n);
const callRecord = (n = 1) => JSON.parse(readFileSync(path.join(callDir(n), "call.json"), "utf8")) as CallRecord;
const doWork = (n = 1) => work({ lab: world.lab, now: world.now }, { taskFile: path.join(world.handoff, "task.json"), handoffCallDir: path.join(world.handoff, `call-${n}`), workDir: privateDir(path.join(world.root, "worker")) });

describe("T4a: local transport and plan-call", () => {
  it("writes the hand-over artifacts (fsynced) BEFORE the call_purchase awaiting_session line", async () => {
    const seen: boolean[] = [];
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"outcome":"awaiting_session"')) {
        const dir = callDir();
        seen.push(["payment_header.json", "release.json", "local-handoff.json"].every((name) => existsSync(path.join(dir, name))) && callRecord().deadlines !== undefined);
      }
      return realWrite(fd, bytes, offset, length);
    });
    const planned = await plan();
    expect(planned.ok).toBe(true);
    expect(seen).toEqual([true]);
    expect(readLocalHandoff(callDir())).toEqual({ verifierAddress: "127.0.0.1:41234", deadlines: callRecord().deadlines });
  });

  it("publishes the final order atomically and records finalOrderSha256 over the canonical compact bytes", async () => {
    const planned = await plan();
    expect(planned.ok).toBe(true);
    const labOutput = readFileSync(path.join(callDir(), "order_final.json"));
    // The lab's output is kept as written (pretty) for payer-decrypt; the digest is over the compact form (4.4).
    expect(labOutput.toString("utf8")).toContain("\n");
    expect(callRecord().finalOrderSha256).toBe(sha256Hex(JSON.stringify(JSON.parse(labOutput.toString("utf8")))));
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    const finalizeArgs = world.lab.calls.find((args) => args[0] === "payer-finalize-order")!;
    expect(finalizeArgs[finalizeArgs.indexOf("--out") + 1]).toBe(path.join(callDir(), "order_final.staging.json"));
    expect(readExecution(callDir())).toMatchObject({ transport: "local", lastState: "started" });
    expect(types()).toEqual(["call_reserved", "call_signed", "call_purchase:awaiting_session", "call_handed_over"]);
  });

  it("a final order that does not match the call (another target) is not published; the call is spent", async () => {
    const run = world.lab.run.bind(world.lab);
    world.lab.run = async (args, timeout, log) => {
      const result = await run(args, timeout, log);
      if (args[0] === "payer-finalize-order") {
        const out = args[args.indexOf("--out") + 1]!;
        const order = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
        writeFileSync(out, JSON.stringify({ ...order, target: { host: "api.example.com", port: 443, path: "/v1/other" } }, null, 2));
      }
      return result;
    };
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "finalize", reason: "final_order_mismatch", signed: true });
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(false);
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    expect(summarize(ledger()).consumed).toBe(11_000n);
  });

  it("the local transport collects the worker's result and the verdict carries proofCheck=requester", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error(planned.reason);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, planned.paymentId);
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: true, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true }, deliverable: { present: true, referencesResponse: true } });
  });

  it("the local transport refuses to start without local-handoff.json", async () => {
    const transport = new LocalHandoffTransport({ home: world.home, handoffDir: world.handoff });
    const started = await transport.start(({ taskId: "t", callNumber: 9, orderId: "o", intentSha256: "i", paymentId: "p", api: { method: "GET", host: "h", port: 443, path: "/" }, tls: { mode: "proxy", trust: "mozilla" } } as unknown as CallRecord), { ownerKey: "k", finalOrder: Buffer.alloc(0), idempotencyKey: "0".repeat(32) });
    expect(started).toEqual({ outcome: "refused", reason: "local_handoff_missing" });
  });
});

describe("T4a: resume table (design 6.1), one test per row and crash point", () => {
  it("row 1 — reserved, not signed (crash before call_signed): not_signed (interrupted), reservation stays counted, never signed again", async () => {
    crashOnWrite('"type":"call_signed"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    // The process died holding its plan lock. Nobody removes it: the resume takes it over, because its owner is
    // confirmed dead (specs/requester-crash-recovery.md), and then runs the resume table as it always did.
    await planLockOfAKilledPlanner();
    expect(world.router.counts.purchase).toBe(0);
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(types()).toEqual(["call_reserved", "call_purchase:not_signed"]);
    expect(ledger().at(-1)).toMatchObject({ reason: "interrupted" });
    expect(summarize(ledger()).consumed).toBe(11_000n);
    expect(world.router.counts.purchase).toBe(0);
  });

  // A process crash right after the reservation line was written (the line reached the kernel; appendLedger fsyncs it
  // before returning in a normal run). There is no other durable write between the reservation and the signer.
  it("row 1 boundary — the process dies right after writing the reservation, before signing: never signed, ends not_signed", async () => {
    crashAt('"type":"call_reserved"', { after: true });
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    expect(world.router.counts.sign).toBe(0);
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(types()).toEqual(["call_reserved", "call_purchase:not_signed"]);
    expect(world.router.counts.sign).toBe(0);
    expect(world.router.counts.purchase).toBe(0);
  });

  // Each hand-over artifact is written before the purchase line: a crash at any of them is "signed, outcome unknown".
  for (const [name, marker, nth] of [
    ["payment_header.json", "CANARY-BEARER-PAYMENT-HEADER", 1],
    ["release.json", "phase5-release-v1", 1],
    ["local-handoff.json", '"verifierAddress"', 1],
    ["call.json with deadlines", '"returnBundleBy"', 2],
  ] as const) {
    it(`row 2 crash point — dies writing ${name}: uncertain, never bought again (resume is idempotent)`, async () => {
      crashAt(marker, { nth });
      await expect(plan()).rejects.toBeInstanceOf(Crash);
      noMoreCrashes();
      await planLockOfAKilledPlanner();
      expect(await resume()).toEqual({ action: "ended", reason: "payment_uncertain", recordVerdict: false });
      expect(await resume()).toEqual({ action: "ended", reason: "purchase_uncertain", recordVerdict: false });
      expect(types()).toEqual(["call_reserved", "call_signed", "call_purchase:uncertain"]);
      expect(world.router.counts.purchase).toBe(1);
      expect(world.router.counts.sign).toBe(1);
    });
  }

  it("row 2 — signed, outcome unknown (crash before the purchase line): reads the status, records uncertain, never buys again", async () => {
    crashOnWrite('"outcome":"awaiting_session"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    const statusBefore = world.router.counts.status;
    expect(await resume()).toEqual({ action: "ended", reason: "payment_uncertain", recordVerdict: false });
    expect(world.router.counts.status).toBe(statusBefore + 1);
    expect(ledger().at(-1)).toMatchObject({ type: "call_purchase", outcome: "uncertain", reason: "interrupted:awaiting_session" });
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.sign).toBe(1);
  });

  it("row 3 — confirmed, not finalized (crash in finalize, staging file left): staging removed, finalize re-run locally, published, then executed", async () => {
    const run = world.lab.run.bind(world.lab);
    let crashed = false;
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-finalize-order" && !crashed) {
        crashed = true;
        writeFileSync(args[args.indexOf("--out") + 1]!, "{ partial");
        throw new Crash("finalize");
      }
      return run(args, timeout, log);
    };
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    await planLockOfAKilledPlanner();
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(true);
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(false);
    const outcome = await resume();
    expect(outcome).toEqual({ action: "verify", execution: "started" });
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    expect(callRecord().finalOrderSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(world.router.counts.purchase).toBe(1);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, callRecord().paymentId);
    expect((await verify()).ok).toBe(true);
    expect(ledger().at(-1)).toMatchObject({ type: "call_verdict", verified: true });
  });

  it("crash between publishing order_final.json and recording its digest: the digest is recomputed from the published file", async () => {
    crashOnWrite('"finalOrderSha256"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(true);
    expect(callRecord().finalOrderSha256).toBeUndefined();
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(callRecord().finalOrderSha256).toBe(sha256Hex(JSON.stringify(JSON.parse(readFileSync(path.join(callDir(), "order_final.json"), "utf8")))));
    expect(world.lab.calls.filter((args) => args[0] === "payer-finalize-order")).toHaveLength(1);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, callRecord().paymentId);
    expect((await verify()).ok).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect(ledger().at(-1)).toMatchObject({ type: "call_verdict", verified: true });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign }).toEqual({ purchase: 1, sign: 1 });
  });

  it("row 4 — finalized, no execution.json (crash writing it), deadline ahead: builds, persists and starts the execution", async () => {
    await withGateway(world);
    crashOnWrite('"version": "subetha-exec-record-v1"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    expect(readExecution(callDir())).toBeUndefined();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.posts).toBe(1);
    expect(callRecord().execution?.idempotencyKey).toBe(readExecution(callDir())!.idempotencyKey);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 4 — finalized, no execution.json, session deadline passed: ends not verified (session_deadline_passed), nothing sent", async () => {
    await withGateway(world);
    crashOnWrite('"version": "subetha-exec-record-v1"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    world.clock = callRecord().deadlines!.sessionBy;
    const outcome = await resume();
    expect(outcome).toEqual({ action: "ended", reason: "session_deadline_passed", recordVerdict: true });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "session_deadline_passed" } });
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "decided" });
  });

  it("row 5 — execution.json present, request sent but the answer lost (crash after sending): GET re-finds it; no second POST", async () => {
    await withGateway(world);
    crashOnWrite('"outcome":"started"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    expect(world.gateway!.counts.posts).toBe(1);
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(world.gateway!.counts.posts).toBe(1);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 5 — execution.json present, request never arrived: GET says execution_not_found, the same request is POSTed again", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_before_admit");
    crashOnWrite('"outcome":"unknown"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    const key = readExecution(callDir())!.idempotencyKey;
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.posts).toBe(2);
    expect((world.gateway!.posted[1] as Record<string, unknown>)["idempotencyKey"]).toBe(key);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign, admitted: world.gateway!.counts.admitted, posts: world.gateway!.counts.posts }).toEqual({ purchase: 1, sign: 1, admitted: 1, posts: 2 });
  });

  it("row 5 — request built and signed, process dies before marking it sent: resume GETs first, then POSTs the same request once", async () => {
    await withGateway(world);
    crashAt('"sent": true');
    // A throw inside the transport is treated as ambiguous by plan-call (never as "not sent"); the record shows the
    // request built and signed but not marked sent, which is the state a real crash at this point leaves.
    expect(await plan()).toMatchObject({ ok: true, execution: "unknown" });
    noMoreCrashes();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(readExecution(callDir())!.sent).toBeUndefined();
    const signed = readExecution(callDir())!;
    expect(signed.signature).toMatch(/^0x/);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.gets).toBe(1);
    expect(world.gateway!.counts.posts).toBe(1);
    expect((world.gateway!.posted[0] as Record<string, unknown>)["payerSignature"]).toBe(signed.signature);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 5 — the initial execution record is published, the process dies persisting the signature: resume reads first, then sends once", async () => {
    await withGateway(world);
    crashAt('"signature"');
    expect(await plan()).toMatchObject({ ok: true, execution: "unknown" });
    noMoreCrashes();
    const record = readExecution(callDir())!;
    expect(record.signature).toBeUndefined();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.sequence).toEqual(["GET", "POST"]);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign, admitted: world.gateway!.counts.admitted }).toEqual({ purchase: 1, sign: 1, admitted: 1 });
  });

  it("recordUnverified never decides a call another LIVE verification holds; once that one released, it records", async () => {
    await plan();
    const lock = path.join(callDir(), "verify.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
    expect(readdirSync(lock)).toEqual(entry);
    expect((await owner.release(lock)).result).toBe("released");
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "session_deadline_passed" } });
  });

  it("recordUnverified: a decision lock FILE of an older build blocks as before and is left byte for byte", async () => {
    await plan();
    const lock = path.join(callDir(), "verify.lock");
    writeFileSync(lock, "");
    const before = statSync(lock);
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
    const after = statSync(lock);
    expect(after.isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs });
  });

  it("recordUnverified: an owner whose identity cannot be checked is never taken over, dead pid or not, and is reported once", async () => {
    await plan();
    const lock = path.join(callDir(), "verify.lock");
    const dead = await killedOwner(lock);
    // The same dead pid, but under an entry that carries no boot id: nothing confirms the death.
    rmSync(lock, { recursive: true });
    const entry = unknownOwner(lock, dead.pid);
    const lines: string[] = [];
    for (let asked = 0; asked < 3; asked += 1) {
      expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now, (line) => void lines.push(line))).toEqual({ ok: false, reason: "verification_in_progress" });
    }
    expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
    expect(readdirSync(lock)).toEqual([entry]);
    // Asked three times, reported once (and never as a takeover).
    expect(lines).toEqual([`requester: ${lock} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age ${lines[0]!.match(/lock age (\d+) s/)![1]} s). Nothing was taken over. If no requester is running, remove it by hand.`]);
  });

  it("recordUnverified: the decision lock of a verifier that was killed is taken over, and the ending is recorded once", async () => {
    await plan();
    const lock = path.join(callDir(), "verify.lock");
    const dead = await killedOwner(lock);
    const lines: string[] = [];
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now, (line) => void lines.push(line))).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "session_deadline_passed" } });
    expect(lines).toEqual([expect.stringContaining(`requester: took over ${lock} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    expect(ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(readdirSync(lock)).toEqual(["free"]);
    // Asked again behind a second killed owner: the recorded ending stands; nothing is decided twice.
    await killedOwner(lock);
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "another_reason", world.now, (line) => void lines.push(line))).toEqual({ ok: false, reason: "already_decided" });
    expect(ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(lines.filter((line) => line.includes("took over"))).toHaveLength(2);
  });

  it("row 6 — verdict present: nothing", async () => {
    await withGateway(world);
    await plan();
    await verify();
    const before = { posts: world.gateway!.counts.posts, gets: world.gateway!.counts.gets, status: world.router.counts.status };
    expect(await resume()).toEqual({ action: "decided" });
    expect({ posts: world.gateway!.counts.posts, gets: world.gateway!.counts.gets, status: world.router.counts.status }).toEqual(before);
  });

  it("a damaged directory (awaiting_session without the hand-over artifacts) ends not verified and is reported", async () => {
    await plan();
    rmSync(path.join(callDir(), "local-handoff.json"));
    rmSync(path.join(callDir(), "execution.json"));
    expect(await resume()).toEqual({ action: "ended", reason: "handover_artifacts_missing", recordVerdict: true });
  });

  it("resume never takes over a plan lock held by a LIVE planner; once that one released, it resumes", async () => {
    await plan();
    const lock = path.join(world.home, "plan.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    const before = types();
    expect(await resume()).toEqual({ action: "error", reason: "another_call_is_being_planned" });
    expect(await plan()).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    expect(readdirSync(lock)).toEqual(entry);
    expect(types()).toEqual(before);
    expect((await owner.release(lock)).result).toBe("released");
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
  });

  it("resume never takes over or touches a plan lock FILE of an older build", async () => {
    await plan();
    const lock = path.join(world.home, "plan.lock");
    // The home as an older build left it after a crash: a regular file at the lock's path, never a lock directory.
    rmSync(lock, { recursive: true });
    writeFileSync(lock, "");
    const before = statSync(lock);
    expect(await resume()).toEqual({ action: "error", reason: "another_call_is_being_planned" });
    const after = statSync(lock);
    expect(after.isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs });
    // Removed by hand: the next resume initializes the lock directory and runs.
    rmSync(lock);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("resume never takes over a plan lock whose owner cannot be confirmed gone, and says so once however often it is asked", async () => {
    await plan();
    const lock = path.join(world.home, "plan.lock");
    const dead = await killedOwner(lock);
    rmSync(lock, { recursive: true });
    const entry = unknownOwner(lock, dead.pid);
    const lines: string[] = [];
    const logged = { ...deps(), log: (line: string) => void lines.push(line) };
    for (let asked = 0; asked < 3; asked += 1) {
      expect(await resumeCall(logged, { home: world.home, handoffDir: world.handoff, callNumber: 1 })).toEqual({ action: "error", reason: "another_call_is_being_planned" });
    }
    expect(await planCall(logged, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    expect(readdirSync(lock)).toEqual([entry]);
    expect(lines.filter((line) => line.includes("cannot be confirmed gone"))).toHaveLength(1);
    expect(lines[0]).toContain(`requester: ${lock} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age `);
    expect(lines.some((line) => line.includes("took over"))).toBe(false);
  });
});

describe("CR2: the planner gives up an unreserved call without ever removing its decision lock, and does not plan into a call directory whose decision lock is held", () => {
  const lockOf = (): string => path.join(callDir(), "verify.lock");
  /** Planning died after `call.json` and before the reservation: call 1 is unreserved and its number is used again. */
  async function unreservedCall(): Promise<void> {
    crashOnWrite('"type":"call_reserved"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    expect(existsSync(path.join(callDir(), "call.json"))).toBe(true);
    expect(ledger()).toEqual([]);
  }
  const keygens = (): number => world.lab.calls.filter((args) => args[0] === "payer-keygen").length;

  it("a FREE lock directory (a recorder came for the unreserved call): the next planner's discard removes what it wrote and leaves the lock directory, baton and all", async () => {
    await unreservedCall();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "x", world.now)).toEqual({ ok: false, reason: "call_not_reserved" });
    expect(readdirSync(lockOf())).toEqual(["free"]);
    const made = statSync(lockOf()).ino;
    // The next planner uses call number 1 again and fails at key generation: it gives the call up.
    world.lab.failOn = "payer-keygen";
    expect(await plan()).toEqual({ ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false });
    expect(readdirSync(callDir())).toEqual(["verify.lock"]);
    expect(readdirSync(lockOf())).toEqual(["free"]);
    expect(statSync(lockOf()).ino).toBe(made);
    // ... and at the quote (a later step of the same discard).
    delete world.lab.failOn;
    world.router.privateQuote = async () => ({ ok: false, error: "quote_unavailable" }) as never;
    expect(await plan()).toMatchObject({ ok: false, stage: "quote", signed: false });
    expect(readdirSync(callDir())).toEqual(["verify.lock"]);
    expect(statSync(lockOf()).ino).toBe(made);
    expect(readdirSync(lockOf())).toEqual(["free"]);
  });

  it("twin: without a lock path in it, the given-up call directory is removed as before", async () => {
    world.lab.failOn = "payer-keygen";
    expect(await plan()).toEqual({ ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false });
    expect(existsSync(callDir())).toBe(false);
    delete world.lab.failOn;
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
  });

  it("a lock directory HELD by a live process: the planner does not use that call directory — refused with its busy reason before anything is generated or quoted; nothing there is touched; released, it plans", async () => {
    await unreservedCall();
    const before = readdirSync(callDir()).sort();
    const record = readFileSync(path.join(callDir(), "call.json")).toString("hex");
    const owner = await liveOwner(lockOf());
    const entry = readdirSync(lockOf());
    const counts = { keygen: keygens(), quote: world.router.counts.quote };
    expect(await plan()).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    expect({ keygen: keygens(), quote: world.router.counts.quote }).toEqual(counts);
    expect(readdirSync(lockOf())).toEqual(entry);
    expect(readdirSync(callDir()).sort()).toEqual([...before, "verify.lock"].sort());
    expect(readFileSync(path.join(callDir(), "call.json")).toString("hex")).toBe(record);
    expect(ledger()).toEqual([]);
    expect((await owner.release(lockOf())).result).toBe("released");
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
    expect(readdirSync(lockOf())).toEqual(["free"]);
  });

  it("a lock directory that comes to be held WHILE the planner works on the call: a discard after that leaves the holder's entry exactly as it is", async () => {
    await unreservedCall();
    const other = startLockOwner();
    lockOwners.push(other);
    const ready = await other.ready();
    const entry = ownerEntryName({ pid: ready.pid, ...ready.identity, atMs: Date.now(), token: "0123456789abcdef0123456789abcdef" });
    // The live process's entry appears during key generation (the hook cannot wait: the baton is put under the
    // name of that running process, with the identity it reported), and key generation then fails.
    const run = world.lab.run.bind(world.lab);
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-keygen") {
        mkdirSync(path.join(lockOf(), entry), { recursive: true });
        return { code: 1 } as never;
      }
      return run(args, timeout, log);
    };
    expect(await plan()).toEqual({ ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false });
    expect(readdirSync(callDir())).toEqual(["verify.lock"]);
    expect(readdirSync(lockOf())).toEqual([entry]);
    // While that process lives the call directory is not planned into; once it was killed, it is (its entry stays
    // for whoever decides the call: the planner takes nothing over).
    world.lab.run = run;
    expect(await plan()).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    await other.kill();
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
    expect(readdirSync(lockOf())).toEqual([entry]);
  });

  it("a lock FILE of an older build in the call directory: the planner is refused with its busy reason and the file is byte for byte unchanged; a file that appears while the planner works survives its discard too", async () => {
    await unreservedCall();
    writeFileSync(lockOf(), "");
    const made = statSync(lockOf());
    const state = (): unknown => {
      const now = statSync(lockOf());
      return { file: now.isFile(), ino: now.ino, mtimeMs: now.mtimeMs, size: now.size };
    };
    const expected = { file: true, ino: made.ino, mtimeMs: made.mtimeMs, size: 0 };
    const counts = { keygen: keygens(), quote: world.router.counts.quote };
    const lines: string[] = [];
    for (let asked = 0; asked < 2; asked += 1) {
      expect(await planCall({ ...deps(), log: (line: string) => void lines.push(line) }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    }
    expect({ keygen: keygens(), quote: world.router.counts.quote }).toEqual(counts);
    expect(state()).toEqual(expected);
    // Reported once as an old-format lock.
    expect(lines.filter((line) => line.includes("cannot be confirmed gone"))).toEqual([expect.stringContaining(`requester: ${lockOf()} is held and its owner cannot be confirmed gone (old_format; `)]);
    // Removed by hand: the call is planned.
    rmSync(lockOf());
    // ... and an old file that appears during key generation, which then fails: the discard leaves it.
    const run = world.lab.run.bind(world.lab);
    let late: unknown;
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-keygen") {
        writeFileSync(lockOf(), "old");
        const now = statSync(lockOf());
        late = { file: true, ino: now.ino, mtimeMs: now.mtimeMs, size: 3 };
        return { code: 1 } as never;
      }
      return run(args, timeout, log);
    };
    expect(await plan()).toEqual({ ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false });
    expect(readdirSync(callDir())).toEqual(["verify.lock"]);
    expect(state()).toEqual(late);
    expect(readFileSync(lockOf(), "utf8")).toBe("old");
    world.lab.run = run;
    rmSync(lockOf());
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
  });

  it("with NO logger given to the planner, a decision lock that refuses the call is still reported: once on standard error for each lock entry, however often the planner is refused; the lock is unchanged", async () => {
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
    // Call 2: an old-format file, then an owner that cannot be identified.
    const second = path.join(callDir(2), "verify.lock");
    mkdirSync(callDir(2), { recursive: true });
    writeFileSync(second, "");
    const madeSecond = statSync(second);
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    for (let asked = 0; asked < 3; asked += 1) expect(await plan()).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    const afterRefusals = statSync(second);
    expect({ file: afterRefusals.isFile(), ino: afterRefusals.ino, mtimeMs: afterRefusals.mtimeMs, size: afterRefusals.size }).toEqual({ file: true, ino: madeSecond.ino, mtimeMs: madeSecond.mtimeMs, size: 0 });
    rmSync(second);
    const unknown = unknownOwner(second, 4242);
    for (let asked = 0; asked < 3; asked += 1) expect(await plan()).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    vi.restoreAllMocks();
    expect(stderr.filter((line) => line.includes("cannot be confirmed gone"))).toEqual([
      expect.stringMatching(new RegExp(`^requester: ${second.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")} is held and its owner cannot be confirmed gone \\(old_format; process unknown; lock age \\d+ s\\)\\. Nothing was taken over\\. If no requester is running, remove it by hand\\.\\n$`)),
      expect.stringContaining(`requester: ${second} is held and its owner cannot be confirmed gone (boot_unknown; process 4242; `),
    ]);
    expect(stderr.some((line) => line.includes("took over"))).toBe(false);
    expect(readdirSync(second)).toEqual([unknown]);
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    // Twin: removed by hand, the call is planned.
    rmSync(second, { recursive: true });
    expect(await plan()).toMatchObject({ ok: true, callNumber: 2 });
  });
});

describe("CR2: after a takeover nothing new runs (specs/requester-crash-recovery.md 3.4, CR-6)", () => {
  it("a takeover is reported once, by the resume that made it; the call's record with its deadlines is byte for byte what it was, and the execution request is the same one", async () => {
    await withGateway(world);
    await plan();
    const lock = path.join(world.home, "plan.lock");
    const dead = await killedOwner(lock);
    const files = ["call.json", "order_final.json"].map((name) => path.join(callDir(), name));
    const before = files.map((file) => readFileSync(file).toString("hex"));
    const deadlines = JSON.stringify(callRecord().deadlines);
    const key = readExecution(callDir())!.idempotencyKey;
    const counts = { purchase: world.router.counts.purchase, sign: world.router.counts.sign, quote: world.router.counts.quote, posts: world.gateway!.counts.posts };
    const lines: string[] = [];
    const logged = { ...deps(), log: (line: string) => void lines.push(line) };
    expect(await resumeCall(logged, { home: world.home, handoffDir: world.handoff, callNumber: 1 })).toEqual({ action: "verify", execution: "exists" });
    expect(await resumeCall(logged, { home: world.home, handoffDir: world.handoff, callNumber: 1 })).toEqual({ action: "verify", execution: "exists" });
    expect(lines.filter((line) => line.includes("took over"))).toEqual([expect.stringContaining(`requester: took over ${lock} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    expect(files.map((file) => readFileSync(file).toString("hex"))).toEqual(before);
    expect(JSON.stringify(callRecord().deadlines)).toBe(deadlines);
    expect(readExecution(callDir())!.idempotencyKey).toBe(key);
    // No purchase, signature, quote or execution request was made by the resume behind the takeover.
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign, quote: world.router.counts.quote, posts: world.gateway!.counts.posts }).toEqual(counts);
  });

  it("the resume behind a takeover does exactly what the resume behind a free lock does (same outcome, same ledger, same requests)", async () => {
    const scenario = async (kill: boolean): Promise<unknown> => {
      await withGateway(world);
      crashOnWrite('"outcome":"awaiting_session"');
      await expect(plan()).rejects.toBeInstanceOf(Crash);
      noMoreCrashes();
      if (kill) await planLockOfAKilledPlanner();
      const first = await resume();
      const second = await resume();
      return { first, second, types: types(), last: { ...ledger().at(-1), at: 0, orderId: "", paymentId: "" }, counts: { ...world.router.counts }, posts: world.gateway!.counts.posts };
    };
    const free = await scenario(false);
    await world.cleanup();
    world = newWorld();
    const takenOver = await scenario(true);
    expect(takenOver).toEqual(free);
    expect((takenOver as { counts: { purchase: number } }).counts.purchase).toBe(1);
  });

  it("of two resumes of one call behind a killed planner, one takes the lock over and resumes; the other is refused as for any held lock", async () => {
    await withGateway(world);
    crashOnWrite('"outcome":"awaiting_session"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    const outcomes = await Promise.all([resume(), resume()]);
    expect(outcomes.filter((outcome) => outcome.action === "error")).toEqual([{ action: "error", reason: "another_call_is_being_planned" }]);
    expect(outcomes.filter((outcome) => outcome.action !== "error")).toEqual([{ action: "ended", reason: "payment_uncertain", recordVerdict: false }]);
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.sign).toBe(1);
  });

  it("OQ-2's default: planning again behind a killed planner is not refused — it plans the NEXT call, and the interrupted call's reservation stays counted", async () => {
    crashOnWrite('"type":"call_signed"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    await planLockOfAKilledPlanner();
    expect(summarize(ledger()).consumed).toBe(11_000n);
    const next = await plan();
    expect(next).toMatchObject({ ok: true, callNumber: 2 });
    expect(summarize(ledger()).consumed).toBe(22_000n);
    // One purchase, for call 2; call 1 was never signed and is not bought by this.
    expect(world.router.counts.purchase).toBe(1);
    expect(ledger().filter((line) => line.type === "call_reserved").map((line) => line.callNumber)).toEqual([1, 2]);
  });
});

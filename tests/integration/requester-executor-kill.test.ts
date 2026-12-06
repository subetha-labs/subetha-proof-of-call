/**
 * E1 — RT-8 with REAL process kills (specs/requester-executor-tasks.md, section 5, E1; design 10 RT-8, 5.5).
 *
 * The requester is `requester-executor-kill-daemon.ts`, its own OS process: the real planning, resume and verification
 * with the real transport, forwarder and gated supervisor and the fake executor. The witness (the real gateway with
 * its Verifier front behind a counting relay, and the Verifier double), the Router double and the clock live in THIS
 * process, so what they saw survives the kill. The requester is stopped either at a frozen pause point of
 * `tests/requester-remote/fake-executor.mjs` (after an explicit readiness and liveness check where a binary must be
 * running), or — for the states a pause point does not reach — after planning has left that state durable
 * (`plan_hold`); then it gets SIGKILL and the test waits for the process to be gone. Then the requester is started
 * again, as a restarted requester would be (resume, then verify).
 *
 * Every row of design 5.5's resume table is reached from a real kill (the mapping is in the report and in each test's
 * name). Asserted after each restart: the row's outcome; on the wire, every attach carries the call's nonce, and every
 * attach after the first directly follows a view read the witness answered `404 session_not_found`; the binary's
 * session started at most once; no process of the dead instance alive; retention, right after the recovery and again
 * at the end — no run directory and the plaintext marker (text or hex) in no file under the world's root (the
 * requester's homes, the hand-off directory, the witness's data and run directories) and in none of the requester
 * processes' captured output, except where 5.5 retains it, which is asserted file by file with its digest; spending
 * preserved (one quote, one inbound payment signed, one purchase, one reservation, at most one verdict line).
 *
 * Recovery is AUTOMATIC (specs/requester-crash-recovery.md, CR4, test L-15): the locks name their owner
 * (`packages/runtime/src/owner-lock.ts`), and a lock whose owner the decision table calls dead is taken over by the
 * restarted requester. A real kill inside planning leaves `plan.lock` naming the dead process; a real kill inside
 * verification leaves `verify.lock` naming it. Each is asserted as the kill left it (one owner entry, the dead pid),
 * then the restarted process takes it over — the takeover line is asserted exactly once, from the process whose rename
 * succeeded, and in no other process — and the case's downstream assertions follow unchanged. NO lock path is removed,
 * renamed or written by this file. (Before CR2 these cases were ASSISTED: a person removed the lock file by hand.)
 * A run that cannot be confirmed gone quarantines the home (E-5): asserted, including the plaintext the quarantine
 * retains; the takeover does not lift it.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, SESSION_PAUSE_POINTS, type SessionPausePoint } from "../../agents/requester/src/transport-requester-executor.js";
import { sha256Hex } from "../../packages/protocol/src/index.js";
import { parseOwnerEntry } from "../../packages/runtime/src/owner-lock.js";
import type { TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { attachDiscipline, groupMembers, holdsMarker, MARKER, plaintextFiles, processesUnder, startRpc, startWorld, waitFor, type E1World } from "./requester-executor-harness.js";
import { lockEntries, occurrences, startRequester, takeoverPrefix, type RequesterAction, type RequesterProcess } from "./requester-executor-kill-daemon.js";

const CASE_TIMEOUT_MS = 180_000;

let w: E1World;
let rpc: { readonly origin: string; close(): Promise<void> } | undefined;
let pauseDir: string;
const daemons: Daemon[] = [];

type Daemon = RequesterProcess;

beforeEach(async () => {
  w = await startWorld();
  rpc = await startRpc(w);
  pauseDir = path.join(w.root, "pause");
  mkdirSync(pauseDir);
});

afterEach(async () => {
  const steps: (() => Promise<void>)[] = [
    async () => {
      for (const daemon of daemons.splice(0)) {
        daemon.child.kill("SIGKILL");
        await daemon.exited;
      }
    },
    async () => rpc?.close(),
    async () => w.close(),
  ];
  // In order, each one whatever the earlier ones did; the first failure is reported after all ran.
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  rpc = undefined;
  if (failures.length > 0) throw failures[0];
});

function startDaemon(action: RequesterAction, options: { readonly pauseAt?: SessionPausePoint | TestPausePoint; readonly verdictLine?: boolean } = {}): Daemon {
  const daemon = startRequester({ world: w, rpcOrigin: rpc!.origin, pauseDir, action, ...options });
  daemons.push(daemon);
  return daemon;
}

/** Waits until the requester has reached its pause point (the file the pause writes), failing if it ended first. */
async function paused(daemon: Daemon, name: string): Promise<void> {
  let ended = false;
  void daemon.exited.then(() => (ended = true));
  await waitFor(() => {
    if (ended) throw new Error(`the requester ended before ${name}: ${daemon.output().slice(-3000)}`);
    return existsSync(path.join(pauseDir, `${name}.paused`));
  }, `the pause point ${name}`, 60_000);
}

/** SIGKILL of a process that is alive right before it, and the process is gone. */
async function kill(daemon: Daemon): Promise<void> {
  expect(daemon.ended()).toBe(false);
  expect(alive(daemon.pid)).toBe(true);
  daemon.child.kill("SIGKILL");
  const end = await daemon.exited;
  expect(end.signal).toBe("SIGKILL");
  expect(alive(daemon.pid)).toBe(false);
}

/** A binary of this world with `command` in its arguments is alive right now (checked immediately before a kill). */
async function binaryAlive(command: "executor-session" | "executor-prove"): Promise<boolean> {
  return (await processesUnder(w.root)).some((entry) => entry.command.includes(` ${command} `));
}

const dir = (n = 1): string => callDirOf(w.home, n);
const verdictLines = () => w.ledger().filter((line) => line.type === "call_verdict");
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const runSecret = (runDir: string): string => path.join(dir(), runDir, "executor", "private", "secret.json");

/** Spending after any kill and restart: one quote, one inbound payment signed, one purchase, one reservation, at most one verdict. */
function spendingPreserved(): void {
  expect(w.purchased).toEqual(["pay-1"]);
  expect(w.r.router.counts.sign).toBe(1);
  expect(w.r.router.counts.quote).toBe(1);
  expect(w.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
  expect(verdictLines().length).toBeLessThanOrEqual(1);
  expect(w.starts("executor-session").length).toBeLessThanOrEqual(1);
  expect(w.verifier.accepts).toBeLessThanOrEqual(1);
}

/** The plaintext marker is in none of the requester processes' captured output (stdout and stderr), as text or hex. */
function outputsClean(): void {
  for (const daemon of daemons) expect(holdsMarker(daemon.output(), [MARKER])).toBe(false);
  expect(w.logs.filter((line) => holdsMarker(line, [MARKER]))).toEqual([]);
}

/** Retention after the call is decided: no run directory, no plaintext anywhere; no process of the dead instance. */
async function nothingRetained(deadPids: readonly number[]): Promise<void> {
  expect(w.runDirs()).toEqual([]);
  expect(plaintextFiles(w)).toEqual([]);
  outputsClean();
  // The supervisors and binaries the dead requester started are gone (by the restarted requester's recovery check, or
  // by their own supervisor on the end of its control pipe).
  await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
  for (const pid of deadPids) expect(alive(pid)).toBe(false);
}

const planLock = (): string => path.join(w.home, "plan.lock");
const verifyLock = (n = 1): string => path.join(dir(n), "verify.lock");

/** What a real kill leaves: the lock directory holds exactly one owner entry, naming the killed process, which is gone. */
function heldByDead(lock: string, pid: number): void {
  expect(lstatSync(lock).isDirectory()).toBe(true);
  const names = lockEntries(lock);
  expect(names).toHaveLength(1);
  expect(parseOwnerEntry(names[0]!)?.pid).toBe(pid);
  expect(alive(pid)).toBe(false);
}

/** The specified state of a lock nobody holds: the directory stays, holding the baton `free` (spec 3.1). */
function lockFree(lock: string): void {
  expect(lstatSync(lock).isDirectory()).toBe(true);
  expect(lockEntries(lock)).toEqual(["free"]);
}

/** The takeover of `lock` from `deadPid` is logged exactly once, by `by`; no other requester process of the test took `lock` over. */
function tookOver(by: Daemon, lock: string, deadPid: number): void {
  expect(occurrences(by.output(), takeoverPrefix(lock, deadPid))).toBe(1);
  for (const other of daemons) if (other !== by) expect(occurrences(other.output(), `took over ${lock} `)).toBe(0);
}

/** A process that took nothing over (every lock it met was free, or first used). */
function tookNothingOver(daemon: Daemon): void {
  expect(occurrences(daemon.output(), "took over")).toBe(0);
}

/** Restarted once more after the verdict (5.5's last row): decided, nothing asked of anyone. */
async function decidedOnRestart(): Promise<void> {
  const asked = w.relay.requests.length;
  const again = startDaemon("resume");
  expect((await again.result)["resume"]).toEqual({ action: "decided" });
  expect(w.relay.requests).toHaveLength(asked);
  // The planner lock was given back by the process that took it over: nothing left to take over.
  tookNothingOver(again);
  lockFree(planLock());
}

// ---------------------------------------------------------------------------------------------------------------
// Kills at the frozen points of the session (inside planning)
// ---------------------------------------------------------------------------------------------------------------

interface SessionCase {
  readonly point: SessionPausePoint;
  /** Design 5.5's row the restart resumes from. */
  readonly row: string;
  /** Before the kill: what the records and the witness show (the kill landed where it should). */
  readonly atKill: () => Promise<void> | void;
  readonly verified: boolean;
  readonly reason?: string;
  readonly attaches: number;
  readonly views: number;
  readonly accepts: number;
  readonly sessionStarts: number;
  readonly proveStarts: number;
  readonly control?: () => void;
  /** A readiness signal to wait for after the pause (a binary that must have run when the requester dies). */
  readonly ready?: () => boolean;
  /** Checked immediately before the SIGKILL (a binary that must still be running then). */
  readonly liveAtKill?: () => Promise<boolean>;
}

const SESSION_CASES: readonly SessionCase[] = [
  {
    point: "re_after_prepared",
    row: "prepared",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "prepared", attachAttempts: 0 });
      expect(w.runDirs()).toEqual([]);
      expect(w.relay.count("attach")).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_supervisor_spawned",
    row: "prepared (supervisor spawned, identity not recorded)",
    atKill: async () => {
      expect(w.session()).toMatchObject({ state: "prepared" });
      expect(w.session()?.supervisor).toBeUndefined();
      expect(w.runDirs()).toHaveLength(1);
      expect((await processesUnder(w.root)).length).toBeGreaterThan(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_supervised",
    row: "supervised",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "supervised", attachAttempts: 0 });
      expect(w.session()?.supervisor?.pgid).toBeGreaterThan(1);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_before_attach_sent",
    row: "supervised (signed, latch not written)",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "supervised", attachAttempts: 0 });
      expect(w.relay.count("attach")).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_attach_sent",
    row: "attach_sent, view 404",
    atKill: () => {
      // The latch is durable; the request has not left (the witness saw nothing).
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      expect(w.relay.requests).toEqual([]);
      expect(w.verifier.accepts).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 1,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_attached",
    row: "attached",
    atKill: () => {
      // The witness claimed and accepted; the gate is closed: the binary never ran.
      expect(w.session()).toMatchObject({ state: "attached", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(1);
      expect(w.record("pay-1")?.state).toBe("attached");
      expect(w.starts()).toEqual([]);
    },
    verified: false,
    reason: "execution_failed:session_interrupted",
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 0,
    proveStarts: 0,
  },
  {
    point: "re_after_gate_opened",
    row: "gate_opened (binary running)",
    // The binary started, and it is still running at the kill (it waits for a WELCOME the dead requester cannot relay).
    ready: () => w.starts("executor-session").length === 1,
    liveAtKill: () => binaryAlive("executor-session"),
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "gate_opened", attachAttempts: 1 });
      expect(w.starts("executor-session")).toHaveLength(1);
    },
    verified: false,
    reason: "execution_failed:session_interrupted",
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 0,
  },
  {
    point: "re_after_session_done",
    row: "session_done, output present with the recorded digest",
    atKill: () => {
      const session = w.session()!;
      expect(session.state).toBe("session_done");
      // 5.5's one retained state: the committed session output, with its digest recorded. The plaintext is there.
      expect(w.runDirs()).toHaveLength(1);
      const secret = runSecret(w.runDirs()[0]!);
      expect(sha256Hex(readFileSync(secret))).toBe(session.secretSha256);
      expect(plaintextFiles(w)).toEqual([secret]);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
];

describe("RT-8: the requester killed (SIGKILL) at each frozen point of the session, then restarted", () => {
  it("every frozen pause point of the transport is covered by a case of this file", () => {
    const covered = [...SESSION_CASES.map((c) => c.point), ...PROVE_CASES.map((c) => c.point)];
    expect([...covered].sort()).toEqual([...SESSION_PAUSE_POINTS].sort());
  });

  for (const c of SESSION_CASES) {
    it(
      `${c.point} (5.5 row: ${c.row}): ${c.verified ? "resumed and verified" : `not verified (${c.reason})`}, nothing bought or attached again`,
      async () => {
        c.control?.();
        const first = startDaemon("plan", { pauseAt: c.point });
        await paused(first, c.point);
        if (c.ready !== undefined) await waitFor(c.ready, `readiness at ${c.point}`, 30_000);
        await c.atKill();
        const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
        if (c.liveAtKill !== undefined) expect(await c.liveAtKill()).toBe(true);
        await kill(first);
        expect(w.purchased).toEqual(["pay-1"]);

        // The planner lock names the dead process. Nobody removes it: the restart takes it over (L-15).
        heldByDead(planLock(), first.pid);
        const restarted = startDaemon("resume");
        const second = await restarted.result;
        tookOver(restarted, planLock(), first.pid);
        lockFree(planLock());
        if (c.verified) {
          expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
          expect(second["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, unverifiedReason: null } });
        } else {
          expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
          expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: c.reason } });
        }
        expect(verdictLines()).toHaveLength(1);
        expect(w.relay.count("attach")).toBe(c.attaches);
        expect(w.relay.count("view")).toBe(c.views);
        expect(w.verifier.accepts).toBe(c.accepts);
        expect(w.starts("executor-session")).toHaveLength(c.sessionStarts);
        expect(w.starts("executor-prove")).toHaveLength(c.proveStarts);
        if (c.point === "re_after_attach_sent") {
          expect(w.relay.kinds().filter((kind) => kind === "attach" || kind === "view")).toEqual(["view", "attach"]);
          expect(w.relay.requests.find((request) => request.kind === "view")?.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
          expect(w.session()?.attachAttempts).toBe(2);
        }
        if (c.verified) {
          expect(w.session()).toMatchObject({ state: "bundle_ready" });
          expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
        } else {
          expect(w.session()?.state).toBe("failed:session_interrupted");
          expect(w.r.router.counts.attest).toBe(0);
        }
        expect(w.record("pay-1")?.state).toBe("closed");
        attachDiscipline(w);
        spendingPreserved();
        await nothingRetained(atKill);
        await decidedOnRestart();
        spendingPreserved();
      },
      CASE_TIMEOUT_MS,
    );
  }

  it(
    "gate_opened with plaintext already written by the binary (5.5 row: gate_opened): the uncommitted plaintext is deleted on recovery",
    async () => {
      // The binary writes its session output at once and ends (it does not connect): plaintext exists, uncommitted.
      w.control({ session: { connect: false } });
      const first = startDaemon("plan", { pauseAt: "re_after_gate_opened" });
      await paused(first, "re_after_gate_opened");
      await waitFor(() => w.runDirs().length === 1 && existsSync(runSecret(w.runDirs()[0]!)), "the binary's plaintext", 30_000);
      const secret = runSecret(w.runDirs()[0]!);
      await waitFor(() => plaintextFiles(w).includes(secret), "the complete plaintext file", 30_000);
      expect(plaintextFiles(w)).toEqual([secret]);
      expect(w.session()).toMatchObject({ state: "gate_opened" });
      expect(w.session()?.secretSha256).toBeUndefined();
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      heldByDead(planLock(), first.pid);
      w.control();
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      // Right after the recovery: the plaintext is gone.
      expect(existsSync(secret)).toBe(false);
      expect(w.runDirs()).toEqual([]);
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.starts("executor-session")).toHaveLength(1);
      expect(w.relay.count("attach")).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "after attach_sent, the witness HAS claimed (5.5 row: attach_sent, a view found): never attached again, not verified",
    async () => {
      // The dial is held: the claim is published and the Verifier connected before the requester dies.
      let release!: () => void;
      w.dialHold = new Promise<void>((resolve) => (release = resolve));
      const first = startDaemon("plan");
      await waitFor(() => w.dials.length === 1, "the witness's claim and dial", 60_000);
      expect(w.record("pay-1")?.state).toBe("attaching");
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      release();
      await waitFor(() => w.record("pay-1")?.state === "closed" || w.record("pay-1")?.state === "failed", "the witness's session end", 30_000);
      expect(w.verifier.accepts).toBe(1);

      heldByDead(planLock(), first.pid);
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds().filter((kind) => kind === "attach" || kind === "view")).toEqual(["attach", "view"]);
      expect(w.relay.requests[1]!.view).toMatchObject({ status: 200, body: { paymentId: "pay-1" } });
      expect(w.session()).toMatchObject({ state: "failed:session_interrupted", attachAttempts: 1, lastView: { paymentId: "pay-1" } });
      expect(w.starts()).toEqual([]);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
      await decidedOnRestart();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// The other rows of the resume table, each reached from a real kill
// ---------------------------------------------------------------------------------------------------------------

/** Plans with `plan_hold` (the state is durable, no verdict), checks the planning result, then SIGKILL. */
async function planThenKill(expected: Record<string, unknown>): Promise<number[]> {
  const first = startDaemon("plan_hold");
  expect(await first.planned).toMatchObject(expected);
  // The planner lock was released when planning ended (its directory stays, holding `free`); no verdict exists.
  lockFree(planLock());
  expect(verdictLines()).toEqual([]);
  const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
  await kill(first);
  return atKill;
}

describe("RT-8 / design 5.5: every other row of the resume table, from a real kill", () => {
  it(
    "none (no execution record: killed after the purchase, before the order was final): finalized and started on restart, verified",
    async () => {
      const first = startDaemon("plan", { pauseAt: "after_purchase" });
      await paused(first, "after_purchase");
      expect(w.purchased).toEqual(["pay-1"]);
      expect(existsSync(path.join(dir(), "execution.json"))).toBe(false);
      expect(w.relay.requests).toEqual([]);
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      heldByDead(planLock(), first.pid);
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toMatchObject({ action: "verify" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach"]);
      expect(w.verifier.accepts).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "prepared, but the margins no longer hold at the restart: not verified (credential_lifetime_too_short), nothing sent",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_prepared" });
      await paused(first, "re_after_prepared");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      heldByDead(planLock(), first.pid);
      // 15 s pass: less than 30 s of the credential is left when the session could start again.
      w.r.clock += 15_000;
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:credential_lifetime_too_short" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:credential_lifetime_too_short" } });
      expect(w.relay.requests).toEqual([]);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "attach_sent, and the witness gives no usable view answer at the restart: never attached again, not verified",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      heldByDead(planLock(), first.pid);
      w.relay.viewPlans.push("drop_answer");
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds()).toEqual(["view"]);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "unknown (the attach lost before it arrived, the view read unusable), then the view says 404 at the restart: attached again with the same nonce, verified",
    async () => {
      w.relay.plans.push({ kind: "drop_request" });
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "unknown", attachAttempts: 1 });
      expect(w.runDirs()).toEqual([]);
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view", "attach"]);
      expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 2 });
      expect(w.verifier.accepts).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "unknown (the 101 lost, the view read unusable), and the witness holds the claim at the restart: never attached again, not verified",
    async () => {
      w.relay.plans.push({ kind: "drop_answer" });
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "unknown", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(1);
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view"]);
      expect(w.relay.requests[2]!.view).toMatchObject({ status: 200, body: { paymentId: "pay-1" } });
      expect(w.starts()).toEqual([]);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "refused:mode_off (attempt-neutral; the view read unusable), then the view says 404 at the restart: attached again, verified",
    async () => {
      w.setStage("off");
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "refused:mode_off", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(0);
      w.setStage("on");
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view", "attach"]);
      expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 2 });
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "refused:<terminal code> (purchase_not_executable), undecided at the kill: terminal on restart, nothing sent, not verified",
    async () => {
      w.factsPatch = { status: "attesting" };
      const atKill = await planThenKill({ ok: false, stage: "execution", reason: "execution_refused:purchase_not_executable", signed: true });
      expect(w.session()).toMatchObject({ state: "refused:purchase_not_executable", attachAttempts: 1 });
      w.factsPatch = undefined;
      const sent = w.relay.requests.length;
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:purchase_not_executable" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:purchase_not_executable" } });
      expect(w.relay.requests).toHaveLength(sent);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "failed:* (the session lost mid-stream: executor_session_failed), undecided at the kill: terminal on restart, nothing sent, never run again",
    async () => {
      w.verifier.dropAfterHello = 1;
      const atKill = await planThenKill({ ok: false, stage: "execution", reason: "execution_refused:executor_session_failed", signed: true });
      expect(w.session()).toMatchObject({ state: "failed:executor_session_failed", attachAttempts: 1 });
      // Right after the failure: the uncommitted run directory is already gone.
      expect(w.runDirs()).toEqual([]);
      const sent = w.relay.requests.length;
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:executor_session_failed" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:executor_session_failed" } });
      expect(w.relay.requests).toHaveLength(sent);
      expect(w.verifier.accepts).toBe(1);
      expect(w.starts("executor-session")).toHaveLength(1);
      expect(w.starts("executor-prove")).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "session_done whose output differs from the recorded digest: removed on restart, not verified (session_output_missing), nothing proved",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_session_done" });
      await paused(first, "re_after_session_done");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      const secret = runSecret(w.runDirs()[0]!);
      writeFileSync(secret, "{\"payload_hex\":\"00\"}");
      heldByDead(planLock(), first.pid);
      const restarted = startDaemon("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_output_missing" });
      expect(w.runDirs()).toEqual([]);
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_output_missing" } });
      expect(w.starts("executor-prove")).toEqual([]);
      expect(w.r.router.counts.attest).toBe(0);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Kills while the bundle is proved (inside verification)
// ---------------------------------------------------------------------------------------------------------------

interface ProveCase {
  readonly point: SessionPausePoint;
  readonly row: string;
  readonly atKill: () => void;
  /** After the restart's resume (verification still locked): the committed output retained, or the bundle published. */
  readonly retainedAfterResume: "output" | "bundle";
  /** Prove attempts recorded and prover starts, after recovery. */
  readonly attempts: number;
  readonly proveStarts: number;
  readonly control?: () => void;
  readonly ready?: () => boolean;
  readonly liveAtKill?: () => Promise<boolean>;
}

const PROVE_CASES: readonly ProveCase[] = [
  {
    point: "re_after_prove_supervisor_spawned",
    row: "session_done, output retained",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "session_done" });
      expect(w.session()?.prove).toBeUndefined();
      expect(w.starts("executor-prove")).toEqual([]);
    },
    retainedAfterResume: "output",
    attempts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_prove_identity",
    row: "session_done, output retained",
    atKill: () => {
      const session = w.session()!;
      expect(session).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      // The directory still carries the session's token: not renamed, the gate never opened.
      expect(w.runDirs()).toEqual([`executor-run-${session.runDirToken!}`]);
      expect(session.prove?.supervisor?.token).not.toBe(session.runDirToken);
      expect(JSON.parse(readFileSync(path.join(w.home, PROVE_LOCK_FILE), "utf8"))).toMatchObject({ run: { token: session.prove!.supervisor!.token } });
      expect(w.starts("executor-prove")).toEqual([]);
    },
    retainedAfterResume: "output",
    attempts: 2,
    proveStarts: 1,
  },
  {
    point: "re_during_prove",
    row: "session_done, output retained",
    // The prover is held (it sleeps before writing the bundle); its start is the readiness signal, and it is checked
    // alive immediately before the kill. The supervisor ends it when the requester dies.
    control: () => w.control({ prove: { sleepMs: 60_000 } }),
    ready: () => w.starts("executor-prove").length === 1,
    liveAtKill: () => binaryAlive("executor-prove"),
    atKill: () => {
      const session = w.session()!;
      expect(session).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      expect(w.runDirs()).toEqual([`executor-run-${session.prove!.supervisor!.token}`]);
    },
    retainedAfterResume: "output",
    attempts: 2,
    proveStarts: 2,
  },
  {
    point: "re_after_bundle_rename",
    row: "bundle.local.json present, no digest recorded",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "session_done" });
      expect(w.session()?.bundleSha256).toBeUndefined();
      expect(existsSync(path.join(dir(), LOCAL_BUNDLE_FILE))).toBe(true);
    },
    retainedAfterResume: "bundle",
    attempts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_bundle_ready",
    row: "bundle_ready",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "bundle_ready" });
      expect(w.session()?.bundleSha256).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
      // Killed before its removal: the run directory (with the plaintext) is still there.
      expect(w.runDirs()).toHaveLength(1);
    },
    retainedAfterResume: "bundle",
    attempts: 1,
    proveStarts: 1,
  },
];

describe("RT-8: the requester killed (SIGKILL) while it proves, then restarted", () => {
  for (const c of PROVE_CASES) {
    it(
      `${c.point} (5.5 row: ${c.row}): retention right after recovery; the dead process's verify.lock taken over by the next verification (no lock removed); then verified`,
      async () => {
        c.control?.();
        const first = startDaemon("plan", { pauseAt: c.point });
        await paused(first, c.point);
        if (c.ready !== undefined) await waitFor(c.ready, `readiness at ${c.point}`, 30_000);
        c.atKill();
        const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
        if (c.liveAtKill !== undefined) expect(await c.liveAtKill()).toBe(true);
        await kill(first);
        // Planning had ended (the planner lock is free); verification had the decision lock: it names the dead process.
        lockFree(planLock());
        heldByDead(verifyLock(), first.pid);
        w.control();

        // Restart, the resume alone first: the session's records are recovered. The resume takes no decision lock, so
        // the dead process's verify.lock is as the kill left it; nothing is proved, attested or decided yet.
        const resumer = startDaemon("resume_only");
        const second = await resumer.result;
        expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
        expect(second["verify"]).toBeUndefined();
        tookNothingOver(resumer);
        heldByDead(verifyLock(), first.pid);
        expect(verdictLines()).toEqual([]);
        expect(existsSync(path.join(dir(), "verdict.json"))).toBe(false);
        expect(w.r.router.counts.attest).toBe(0);

        // Retention, right after the recovery and before any later verification could hide a failure.
        await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
        const session = w.session()!;
        if (c.retainedAfterResume === "output") {
          // The committed session output stays (it is still to be proved): one run directory, the recorded digest.
          expect(session.state).toBe("session_done");
          expect(w.runDirs()).toHaveLength(1);
          const secret = runSecret(w.runDirs()[0]!);
          expect(sha256Hex(readFileSync(secret))).toBe(session.secretSha256);
          expect(plaintextFiles(w)).toEqual([secret]);
        } else {
          // Published: the run directory is removed and the bundle's digest is the recorded one.
          expect(session.state).toBe("bundle_ready");
          expect(w.runDirs()).toEqual([]);
          expect(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE)))).toBe(session.bundleSha256);
          expect(plaintextFiles(w)).toEqual([]);
        }

        // Nobody removes the lock: the next verification takes it over, proves (if needed) and verifies.
        const verifier = startDaemon("verify");
        const third = await verifier.result;
        tookOver(verifier, verifyLock(), first.pid);
        lockFree(verifyLock());
        expect(third["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, unverifiedReason: null } });
        expect(w.session()).toMatchObject({ state: "bundle_ready" });
        expect(w.session()?.prove?.attempts ?? 0).toBe(c.attempts);
        expect(w.starts("executor-prove")).toHaveLength(c.proveStarts);
        expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
        expect(w.relay.count("attach")).toBe(1);
        expect(w.verifier.accepts).toBe(1);
        expect(w.starts("executor-session")).toHaveLength(1);
        expect(verdictLines()).toHaveLength(1);
        attachDiscipline(w);
        spendingPreserved();
        await nothingRetained(atKill);
      },
      CASE_TIMEOUT_MS,
    );
  }

  it(
    "the prove bound across a restart: the first attempt killed before its prover ran, the second fails: not verified, the output removed",
    async () => {
      w.control({ prove: { exits: [1] } });
      const first = startDaemon("plan", { pauseAt: "re_after_prove_identity" });
      await paused(first, "re_after_prove_identity");
      expect(w.session()).toMatchObject({ prove: { attempts: 1 } });
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      heldByDead(verifyLock(), first.pid);
      // One restart, as a restarted requester runs it: resume, then verify (which takes the dead verifier's lock over).
      const restarted = startDaemon("resume");
      const third = await restarted.result;
      expect(third["resume"]).toEqual({ action: "verify", execution: "exists" });
      tookOver(restarted, verifyLock(), first.pid);
      lockFree(verifyLock());
      expect(third["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:prove_failed" } });
      expect(w.session()).toMatchObject({ state: "failed:prove_failed", prove: { attempts: 2 } });
      expect(w.starts("executor-prove")).toHaveLength(1);
      expect(w.r.router.counts.attest).toBe(0);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// The verdict file written, its ledger line not (automatic recovery since CR2; before it, assisted)
// ---------------------------------------------------------------------------------------------------------------

describe("RT-8: the requester killed between the verdict file and its ledger line", () => {
  it(
    "the next verification takes the dead process's verify.lock over (no lock removed): the line is completed from the saved evidence, one attest, no new proof, nothing decided anew",
    async () => {
      const first = startDaemon("plan", { verdictLine: true });
      await paused(first, "verdict_line");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      const verdictFile = path.join(dir(), "verdict.json");
      const saved = readFileSync(verdictFile);
      expect(JSON.parse(saved.toString("utf8"))).toMatchObject({ verified: true, unverifiedReason: null });
      expect(verdictLines()).toEqual([]);
      expect(w.r.router.counts.attest).toBe(1);

      // The decision lock names the dead process (planning had ended: the planner lock is free). Nobody removes it.
      heldByDead(verifyLock(), first.pid);
      lockFree(planLock());
      const recoverer = startDaemon("verify");
      const recovered = await recoverer.result;
      tookOver(recoverer, verifyLock(), first.pid);
      lockFree(verifyLock());
      expect(recovered["verify"]).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true, unverifiedReason: null } });
      expect(verdictLines()).toEqual([expect.objectContaining({ verified: true })]);
      expect(readFileSync(verdictFile).equals(saved)).toBe(true);
      expect(w.r.router.counts.attest).toBe(1);
      expect(w.starts("executor-prove")).toHaveLength(1);
      expect(w.relay.count("attach")).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
      await decidedOnRestart();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// A run that cannot be confirmed gone after a kill: the quarantine (E-5), and the plaintext it retains
// ---------------------------------------------------------------------------------------------------------------

describe("RT-8 / E-5: the requester and its prove supervisor killed, a member without the token left in the group", () => {
  it(
    "the restart cannot confirm the group gone: nothing is signalled or deleted, the plaintext stays in the run directory only, no new paid call; removing the marker alone lifts nothing",
    async () => {
      w.control({ prove: { sleepMs: 60_000, childSleepMs: 60_000 } });
      const first = startDaemon("plan", { pauseAt: "re_during_prove" });
      await paused(first, "re_during_prove");
      const identity = w.session()!.prove!.supervisor!;
      // Whatever happens below, the world's cleanup ends this group (its descendant names nothing under the root).
      w.groups.push(identity.pgid);
      await waitFor(async () => (await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token)), "the prover's descendant", 30_000);
      // As an out-of-memory kill of the requester's whole tree might: the supervisor first, then the requester.
      process.kill(identity.pgid, "SIGKILL");
      await waitFor(async () => !(await groupMembers(identity.pgid)).some((entry) => entry.pid === identity.pgid), "the supervisor's end", 30_000);
      const left = await groupMembers(identity.pgid);
      expect(left.some((entry) => entry.command.includes(identity.token))).toBe(true);
      expect(left.some((entry) => !entry.command.includes(identity.token))).toBe(true);
      for (const entry of left) expect(alive(entry.pid)).toBe(true);
      await kill(first);
      w.control();
      lockFree(planLock());
      heldByDead(verifyLock(), first.pid);

      const restarted = startDaemon("resume");
      const second = await restarted.result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:cleanup_unconfirmed" });
      // L-19: the restart took the dead verifier's lock over and the quarantine still holds (asserted below).
      tookOver(restarted, verifyLock(), first.pid);
      expect(second["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_unconfirmed" } });
      expect(w.session()?.state).toBe("failed:cleanup_unconfirmed");
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      for (const entry of left) expect(alive(entry.pid)).toBe(true);
      // The quarantine's one exception to the retention rule, asserted: the plaintext stays, in the run directory only.
      expect(w.runDirs()).toEqual([`executor-run-${identity.token}`]);
      const secret = runSecret(`executor-run-${identity.token}`);
      expect(plaintextFiles(w)).toEqual([secret]);
      outputsClean();

      const quotes = w.r.router.counts.quote;
      expect(await w.plan(w.transport())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
      expect(w.r.router.counts.quote).toBe(quotes);
      expect(w.purchased).toEqual(["pay-1"]);

      // The person ends the leftover processes; removing the marker file alone lifts nothing.
      for (const entry of left) process.kill(entry.pid, "SIGKILL");
      await waitFor(async () => (await groupMembers(identity.pgid)).length === 0, "the leftover group's end", 30_000);
      rmSync(path.join(w.home, CLEANUP_MARKER_FILE));
      expect(await w.plan(w.transport())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      expect(plaintextFiles(w)).toEqual([secret]);
      expect(w.r.router.counts.quote).toBe(quotes);
      spendingPreserved();
    },
    CASE_TIMEOUT_MS,
  );
});

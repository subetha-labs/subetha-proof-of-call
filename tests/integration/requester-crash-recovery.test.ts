/**
 * CR4 — real-kill integration of the lock takeover (specs/requester-crash-recovery.md, section 5, CR4; tests L-16 …
 * L-20 and the negative cases of 5.1 with their positive twins; L-15 is `requester-executor-kill.test.ts`).
 *
 * The requester is `requester-executor-kill-daemon.ts`, its own OS process, with the product's planning, resume and
 * verification and the product's locks (`plan.lock`, `verify.lock`) through the real lock module. A "kill" is a
 * SIGKILL of that process, with a liveness check right before it; the test waits for the process to be gone. The
 * witness (the real gateway behind a counting relay, the Verifier double), the Router double and the clock live in
 * THIS process: every count asserted here (quotes, signatures, purchases by payment id, attach requests and view reads
 * with the witness's own answers, Verifier accepts, binary starts) is kept outside the code under test.
 *
 * Rules kept by this file: no lock path is removed, renamed or written by the test, except the old-format lock FILE
 * cases, which create that file (it is the case) and remove it by hand only as the specified manual path, after the
 * refusal was asserted. Every negative case has its positive twin in the same test. "No re-attach" is shown by the
 * witness's answers seen on the wire (the view read's status and body, and what followed it), not by a count bound.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, type SessionPausePoint } from "../../agents/requester/src/transport-requester-executor.js";
import { MAX_ATTACH_ATTEMPTS, MAX_PROVE_ATTEMPTS, sha256Hex } from "../../packages/protocol/src/index.js";
import { parseOwnerEntry } from "../../packages/runtime/src/owner-lock.js";
import type { TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { attachDiscipline, attachNonce, groupMembers, holdsMarker, MARKER, plaintextFiles, processesUnder, startRpc, startWorld, waitFor, type E1World, type RelayedRequest } from "./requester-executor-harness.js";
import { lockEntries, occurrences, startRequester, takeoverPrefix, type RequesterAction, type RequesterProcess } from "./requester-executor-kill-daemon.js";

const CASE_TIMEOUT_MS = 240_000;

let w: E1World;
let rpc: { readonly origin: string; close(): Promise<void> } | undefined;
let pauseDir: string;
const daemons: RequesterProcess[] = [];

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

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

interface StartOptions {
  readonly pauseAt?: SessionPausePoint | TestPausePoint;
  readonly pauseDir?: string;
  readonly startGate?: string;
  readonly holdAfterTakeover?: string;
}

function start(action: RequesterAction, options: StartOptions = {}): RequesterProcess {
  const daemon = startRequester({ world: w, rpcOrigin: rpc!.origin, pauseDir: options.pauseDir ?? pauseDir, action, ...(options.pauseAt === undefined ? {} : { pauseAt: options.pauseAt }), ...(options.startGate === undefined ? {} : { startGate: options.startGate }), ...(options.holdAfterTakeover === undefined ? {} : { holdAfterTakeover: options.holdAfterTakeover }) });
  daemons.push(daemon);
  return daemon;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits until the requester has reached its pause point, failing if it ended first. */
async function paused(daemon: RequesterProcess, name: string, dir = pauseDir): Promise<void> {
  await waitFor(() => {
    if (daemon.ended()) throw new Error(`the requester ended before ${name}: ${daemon.output().slice(-3000)}`);
    return existsSync(path.join(dir, `${name}.paused`));
  }, `the pause point ${name}`, 60_000);
}

/** SIGKILL of a process that is alive right before it, and the process is gone. */
async function kill(daemon: RequesterProcess): Promise<void> {
  expect(daemon.ended()).toBe(false);
  expect(alive(daemon.pid)).toBe(true);
  daemon.child.kill("SIGKILL");
  const end = await daemon.exited;
  expect(end.signal).toBe("SIGKILL");
  expect(alive(daemon.pid)).toBe(false);
}

/** A binary of this world with `command` in its arguments is alive right now. */
async function binaryAlive(command: "executor-session" | "executor-prove"): Promise<boolean> {
  return (await processesUnder(w.root)).some((entry) => entry.command.includes(` ${command} `));
}

const dir = (n = 1): string => callDirOf(w.home, n);
const planLock = (): string => path.join(w.home, "plan.lock");
const verifyLock = (n = 1): string => path.join(dir(n), "verify.lock");
const verdictLines = () => w.ledger().filter((line) => line.type === "call_verdict");
const callRecord = (n = 1): Record<string, unknown> => JSON.parse(readFileSync(path.join(dir(n), "call.json"), "utf8")) as Record<string, unknown>;

/** The lock directory holds exactly one owner entry, naming `pid`. */
function heldBy(lock: string, pid: number): string {
  expect(lstatSync(lock).isDirectory()).toBe(true);
  const names = lockEntries(lock);
  expect(names).toHaveLength(1);
  expect(parseOwnerEntry(names[0]!)?.pid).toBe(pid);
  return names[0]!;
}

/** What a real kill leaves: one owner entry naming the killed process, which is gone. */
function heldByDead(lock: string, pid: number): void {
  heldBy(lock, pid);
  expect(alive(pid)).toBe(false);
}

function lockFree(lock: string): void {
  expect(lstatSync(lock).isDirectory()).toBe(true);
  expect(lockEntries(lock)).toEqual(["free"]);
}

/** The takeover of `lock` from `deadPid` is logged exactly once, by `by`, and by no other requester process of this test. */
function tookOver(by: RequesterProcess, lock: string, deadPid: number): void {
  expect(occurrences(by.output(), takeoverPrefix(lock, deadPid))).toBe(1);
  for (const other of daemons) if (other !== by) expect(occurrences(other.output(), takeoverPrefix(lock, deadPid))).toBe(0);
}

function tookNothingOver(daemon: RequesterProcess): void {
  expect(occurrences(daemon.output(), "took over")).toBe(0);
}

/** What the test can count outside the code under test, at one instant. */
function counts(): Record<string, number> {
  return {
    requests: w.relay.requests.length,
    quote: w.r.router.counts.quote,
    sign: w.r.router.counts.sign,
    status: w.r.router.counts.status,
    attest: w.r.router.counts.attest,
    purchased: w.purchased.length,
    accepts: w.verifier.accepts,
    starts: w.starts().length,
    ledger: w.ledger().length,
  };
}

/** The relay's requests for this world's purchase that arrived after `from`. */
const requestsSince = (from: number): RelayedRequest[] => w.relay.requests.slice(from).filter((request) => request.kind === "attach" || request.kind === "view");

/** Every `deadlines` value in every JSON record of the call and of the hand-off directory, by file. */
function deadlineRecords(n = 1): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (file: string, value: unknown, at: string): void => {
    if (typeof value !== "object" || value === null) return;
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === "deadlines") out[`${file}#${at}${key}`] = JSON.stringify(inner);
      else visit(file, inner, `${at}${key}.`);
    }
  };
  for (const base of [dir(n), w.r.handoff]) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(base, name);
      if (!lstatSync(file).isFile()) continue;
      try {
        visit(path.relative(w.root, file), JSON.parse(readFileSync(file, "utf8")), "");
      } catch {
        // Not JSON: no deadline in it.
      }
    }
  }
  return out;
}

/** Spending after any kill and restart of call 1: one quote, one signature, one purchase, one reservation, at most one verdict. */
function spendingPreserved(): void {
  expect(w.purchased).toEqual(["pay-1"]);
  expect(w.r.router.counts.sign).toBe(1);
  expect(w.r.router.counts.quote).toBe(1);
  expect(w.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
  expect(verdictLines().length).toBeLessThanOrEqual(1);
  expect(w.starts("executor-session").length).toBeLessThanOrEqual(1);
  expect(w.verifier.accepts).toBeLessThanOrEqual(1);
}

async function nothingRetained(deadPids: readonly number[]): Promise<void> {
  expect(w.runDirs()).toEqual([]);
  expect(plaintextFiles(w)).toEqual([]);
  for (const daemon of daemons) expect(holdsMarker(daemon.output(), [MARKER])).toBe(false);
  await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
  for (const pid of deadPids) expect(alive(pid)).toBe(false);
}

const pidsUnderRoot = async (): Promise<number[]> => (await processesUnder(w.root)).map((entry) => entry.pid);

// ---------------------------------------------------------------------------------------------------------------
// L-16: two restarts at once after a kill at each planning point
// ---------------------------------------------------------------------------------------------------------------

/** Every point inside planning (`planCall`) at which the planner holds `plan.lock`, in the order they are reached. */
const PLANNING_POINTS: readonly (SessionPausePoint | TestPausePoint)[] = [
  "after_call_reserved",
  "after_call_signed",
  "after_purchase_returned",
  "after_purchase",
  "re_after_prepared",
  "re_after_supervisor_spawned",
  "re_after_supervised",
  "re_before_attach_sent",
  "re_after_attach_sent",
  "re_after_attached",
  "re_after_gate_opened",
  "re_after_session_done",
];

/** Whether the point lies after the purchase was sent (the Router double then has exactly one purchase, for pay-1). */
const purchasedAt = (point: string): boolean => !["after_call_reserved", "after_call_signed"].includes(point);

describe("L-16: two restarts at once after a kill at each planning point: exactly one resumes, no second purchase", () => {
  for (const point of PLANNING_POINTS) {
    it(
      `killed at ${point}`,
      async () => {
        const first = start("plan", { pauseAt: point });
        await paused(first, point);
        if (point === "re_after_gate_opened") await waitFor(() => w.starts("executor-session").length === 1, "the session binary's start", 30_000);
        heldBy(planLock(), first.pid);
        const atKill = await pidsUnderRoot();
        await kill(first);
        heldByDead(planLock(), first.pid);
        const bought = [...w.purchased];
        expect(bought).toEqual(purchasedAt(point) ? ["pay-1"] : []);

        // Two restarts, released at the same instant. Whichever takes the dead planner's lock over keeps holding it
        // (KILL_HOLD_AFTER_TAKEOVER) until the other one has answered.
        const gateFile = path.join(w.root, "start-gate");
        const holdDir = path.join(w.root, "hold");
        mkdirSync(holdDir);
        const a = start("resume", { startGate: gateFile, holdAfterTakeover: holdDir });
        const b = start("resume", { startGate: gateFile, holdAfterTakeover: holdDir });
        await waitFor(() => {
          if (a.ended() || b.ended()) throw new Error(`a restart ended before the gate: ${a.output().slice(-2000)} ${b.output().slice(-2000)}`);
          return a.output().includes("ready ") && b.output().includes("ready ");
        }, "both restarts ready", 60_000);
        const before = counts();
        writeFileSync(gateFile, "");
        const held = (): string[] => readdirSync(holdDir).filter((name) => name.endsWith(".held"));
        await waitFor(() => held().length >= 1 && (a.ended() || b.ended()), "one restart holding the lock and the other ended", 60_000);
        expect(held()).toHaveLength(1);
        const winner = held()[0] === `takeover.${a.pid}.held` ? a : b;
        const loser = winner === a ? b : a;
        expect(held()).toEqual([`takeover.${winner.pid}.held`]);

        // The loser: the planner's busy reason, nothing sent, nothing taken over; the winner is alive and holds the lock.
        expect(await loser.result).toEqual({ resume: { action: "error", reason: "another_call_is_being_planned" } });
        tookNothingOver(loser);
        expect(counts()).toEqual(before);
        expect(alive(winner.pid)).toBe(true);
        heldBy(planLock(), winner.pid);

        // The winner goes on: it resumes the dead planner's call; the takeover is logged once, by it.
        writeFileSync(path.join(holdDir, "takeover.go"), "");
        const resumed = await winner.result;
        expect((resumed["resume"] as { action: string }).action).not.toBe("error");
        tookOver(winner, planLock(), first.pid);
        lockFree(planLock());

        // No second purchase for that payment id, nothing signed or quoted again; at most one session and verdict.
        expect(w.purchased).toEqual(bought);
        expect(w.purchased.filter((id) => id === "pay-1").length).toBeLessThanOrEqual(1);
        expect(w.r.router.counts.quote).toBe(1);
        expect(w.r.router.counts.sign).toBe(point === "after_call_reserved" ? 0 : 1);
        expect(w.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
        expect(verdictLines().length).toBeLessThanOrEqual(1);
        expect(w.starts("executor-session").length).toBeLessThanOrEqual(1);
        expect(w.verifier.accepts).toBeLessThanOrEqual(1);
        if (purchasedAt(point)) attachDiscipline(w);
        await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
        for (const pid of atKill) expect(alive(pid)).toBe(false);
        expect(plaintextFiles(w)).toEqual([]);
      },
      CASE_TIMEOUT_MS,
    );
  }
});

// ---------------------------------------------------------------------------------------------------------------
// L-17: kill and restart repeatedly — counters only grow, deadlines never move
// ---------------------------------------------------------------------------------------------------------------

describe("L-17: repeated kills and restarts never reset an attempt counter or extend a deadline", () => {
  it(
    "at attach_sent (no claim), killed three times: attachAttempts 1, 2, 3 and then refused (attach_attempts_exhausted); every view answered 404 and no attach left; deadlines byte-equal",
    async () => {
      const first = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      const deadlines = deadlineRecords();
      expect(Object.keys(deadlines)).toEqual(expect.arrayContaining(["requester/calls/1/call.json#deadlines", "requester/calls/1/local-handoff.json#deadlines"]));
      const attempts: number[] = [1];
      const deadPids: number[] = [];
      let previous = first;
      await kill(first);
      deadPids.push(first.pid);
      for (let round = 2; round <= MAX_ATTACH_ATTEMPTS; round += 1) {
        const roundDir = path.join(w.root, `pause-${round}`);
        mkdirSync(roundDir);
        heldByDead(planLock(), previous.pid);
        const restarted = start("resume", { pauseAt: "re_after_attach_sent", pauseDir: roundDir });
        await paused(restarted, "re_after_attach_sent", roundDir);
        attempts.push(w.session()!.attachAttempts);
        heldBy(planLock(), restarted.pid);
        tookOver(restarted, planLock(), previous.pid);
        expect(deadlineRecords()).toEqual(deadlines);
        await kill(restarted);
        deadPids.push(restarted.pid);
        previous = restarted;
      }
      heldByDead(planLock(), previous.pid);
      const last = start("resume");
      const result = await last.result;
      tookOver(last, planLock(), previous.pid);
      lockFree(planLock());
      attempts.push(w.session()!.attachAttempts);

      // The counter only grew, one per attempt that may have left, and never past the bound.
      expect(attempts).toEqual([1, 2, 3, 3]);
      expect(result["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:attach_attempts_exhausted" });
      expect(result["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:attach_attempts_exhausted" } });
      expect(w.session()).toMatchObject({ state: "refused:attach_attempts_exhausted", attachAttempts: 3 });
      // On the wire: each restart read the view once, the witness answered 404 each time, and the latch was set
      // before any attach left (every kill came before the request): no attach request at all, no claim, no session.
      const seen = requestsSince(0);
      expect(seen.map((request) => request.kind)).toEqual(["view", "view", "view"]);
      for (const request of seen) expect(request.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
      expect(w.relay.count("attach")).toBeLessThanOrEqual(MAX_ATTACH_ATTEMPTS);
      expect(w.relay.count("attach")).toBe(0);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      expect(deadlineRecords()).toEqual(deadlines);
      spendingPreserved();
      await nothingRetained(deadPids);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    `attach requests that LEFT, each lost before the witness (no claim), the requester killed after each, across takeovers: exactly MAX_ATTACH_ATTEMPTS (${MAX_ATTACH_ATTEMPTS}) attaches on the wire, one nonce, attachAttempts cumulative, then attach_attempts_exhausted and no attach after it`,
    async () => {
      // Each round: the relay loses the next attach before it reaches the witness (so no claim exists), and the
      // witness's answer to the view read that follows such a lost attach is held (the test's Router-facts double
      // waits), so that the requester is alive, holding plan.lock, after its attach left. Then it is killed. A view
      // read before any new attach (the restart's own) is answered at once.
      let release: (() => void) | undefined;
      let holdAfter = 0;
      let heldViews = 0;
      const owns = w.facts.owns.bind(w.facts);
      w.facts.owns = async (paymentId, caller) => {
        if (w.relay.count("attach") > holdAfter) {
          heldViews += 1;
          await new Promise<void>((resolve) => (release = resolve));
        }
        return owns(paymentId, caller);
      };
      const nonceOf = (): string => (callRecord()["execution"] as { idempotencyKey: string }).idempotencyKey;
      const attempts: number[] = [];
      const deadPids: number[] = [];
      let previous: RequesterProcess | undefined;
      let deadlines: Record<string, string> | undefined;
      for (let round = 1; round <= MAX_ATTACH_ATTEMPTS; round += 1) {
        holdAfter = w.relay.count("attach");
        const heldBefore = heldViews;
        w.relay.plans.push({ kind: "drop_request" });
        if (previous !== undefined) heldByDead(planLock(), previous.pid);
        const requester = round === 1 ? start("plan") : start("resume");
        await waitFor(() => {
          if (requester.ended()) throw new Error(`the requester ended in round ${round}: ${requester.output().slice(-3000)}`);
          return w.relay.count("attach") === round && heldViews === heldBefore + 1;
        }, `round ${round}: the attach sent and the next view read held`, 60_000);
        expect(w.relay.plans).toEqual([]);
        // The attach left, never reached the witness: no claim. The persisted counter is cumulative.
        expect(w.record("pay-1")).toBeUndefined();
        expect(w.verifier.accepts).toBe(0);
        attempts.push(w.session()!.attachAttempts);
        if (round === 1) deadlines = deadlineRecords();
        else tookOver(requester, planLock(), previous!.pid);
        expect(deadlineRecords()).toEqual(deadlines);
        heldBy(planLock(), requester.pid);
        await kill(requester);
        deadPids.push(requester.pid);
        previous = requester;
        // The held view answer is let go; it reaches nobody (its requester is dead).
        holdAfter = Number.MAX_SAFE_INTEGER;
        release?.();
      }
      heldByDead(planLock(), previous!.pid);
      const last = start("resume");
      const result = await last.result;
      tookOver(last, planLock(), previous!.pid);
      lockFree(planLock());
      attempts.push(w.session()!.attachAttempts);

      expect(attempts).toEqual([1, 2, 3, 3]);
      expect(result["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:attach_attempts_exhausted" });
      expect(result["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:attach_attempts_exhausted" } });
      expect(w.session()).toMatchObject({ state: "refused:attach_attempts_exhausted", attachAttempts: MAX_ATTACH_ATTEMPTS });
      // On the wire: exactly the allowed number of attaches, all with the one nonce; each later one directly after the
      // restart's view read answered 404 session_not_found; the exhausted restart read the view and sent nothing more.
      const seen = requestsSince(0);
      expect(seen.map((request) => request.kind)).toEqual(["attach", "view", "view", "attach", "view", "view", "attach", "view", "view"]);
      expect(w.relay.count("attach")).toBe(MAX_ATTACH_ATTEMPTS);
      for (const request of seen.filter((entry) => entry.kind === "attach")) expect(attachNonce(request)).toBe(nonceOf());
      for (const index of [2, 5, 8]) expect(seen[index]!.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
      expect(seen[seen.length - 1]!.kind).toBe("view");
      attachDiscipline(w);
      expect(w.record("pay-1")).toBeUndefined();
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      expect(deadlineRecords()).toEqual(deadlines);
      spendingPreserved();
      await nothingRetained(deadPids);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "while proving, the prover running at each kill: prove.attempts 1, 2 and then failed:prove_failed; two prover starts in total; deadlines byte-equal",
    async () => {
      w.control({ prove: { sleepMs: 60_000 } });
      const first = start("plan", { pauseAt: "re_during_prove" });
      await paused(first, "re_during_prove");
      await waitFor(() => w.starts("executor-prove").length === 1, "the first prover's start", 30_000);
      const deadlines = deadlineRecords();
      const attempts: number[] = [w.session()!.prove!.attempts];
      expect(await binaryAlive("executor-prove")).toBe(true);
      await kill(first);
      const deadPids = [first.pid];
      heldByDead(verifyLock(), first.pid);

      const roundDir = path.join(w.root, "pause-2");
      mkdirSync(roundDir);
      const second = start("verify", { pauseAt: "re_during_prove", pauseDir: roundDir });
      await paused(second, "re_during_prove", roundDir);
      await waitFor(() => w.starts("executor-prove").length === 2, "the second prover's start", 30_000);
      tookOver(second, verifyLock(), first.pid);
      heldBy(verifyLock(), second.pid);
      attempts.push(w.session()!.prove!.attempts);
      expect(deadlineRecords()).toEqual(deadlines);
      expect(await binaryAlive("executor-prove")).toBe(true);
      await kill(second);
      deadPids.push(second.pid);

      w.control();
      heldByDead(verifyLock(), second.pid);
      const third = start("verify");
      const result = await third.result;
      tookOver(third, verifyLock(), second.pid);
      lockFree(verifyLock());
      attempts.push(w.session()!.prove!.attempts);

      expect(attempts).toEqual([1, 2, 2]);
      expect(result["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:prove_failed" } });
      expect(w.session()).toMatchObject({ state: "failed:prove_failed", prove: { attempts: MAX_PROVE_ATTEMPTS } });
      expect(w.starts("executor-prove").length).toBeLessThanOrEqual(MAX_PROVE_ATTEMPTS);
      expect(w.starts("executor-prove")).toHaveLength(2);
      expect(w.r.router.counts.attest).toBe(0);
      expect(w.relay.count("attach")).toBe(1);
      expect(deadlineRecords()).toEqual(deadlines);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(deadPids);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "past sessionBy at the restart after a kill at attach_sent: not verified, no attach, the counter and the deadlines unchanged",
    async () => {
      const first = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const deadlines = deadlineRecords();
      await kill(first);
      const sessionBy = (callRecord()["deadlines"] as { sessionBy: number }).sessionBy;
      w.r.clock = Math.max(w.r.clock, sessionBy + 1);
      heldByDead(planLock(), first.pid);
      const restarted = start("resume");
      const result = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(result["verify"]).toMatchObject({ ok: true, verdict: { verified: false } });
      expect(w.session()?.attachAttempts).toBe(1);
      expect(w.relay.count("attach")).toBe(0);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      expect(deadlineRecords()).toEqual(deadlines);
      spendingPreserved();
      await nothingRetained([first.pid]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "past returnBundleBy at the restart after a kill while proving: not verified (attest_deadline_passed), nothing proved, the counter and the deadlines unchanged",
    async () => {
      const first = start("plan", { pauseAt: "re_after_prove_identity" });
      await paused(first, "re_after_prove_identity");
      expect(w.session()).toMatchObject({ prove: { attempts: 1 } });
      const deadlines = deadlineRecords();
      await kill(first);
      const returnBundleBy = (callRecord()["deadlines"] as { returnBundleBy: number }).returnBundleBy;
      w.r.clock = Math.max(w.r.clock, returnBundleBy + 1);
      heldByDead(verifyLock(), first.pid);
      const restarted = start("verify");
      const result = await restarted.result;
      tookOver(restarted, verifyLock(), first.pid);
      lockFree(verifyLock());
      expect(result["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:attest_deadline_passed" } });
      expect(w.session()).toMatchObject({ state: "failed:attest_deadline_passed", prove: { attempts: 1 } });
      expect(w.starts("executor-prove")).toEqual([]);
      expect(w.r.router.counts.attest).toBe(0);
      expect(deadlineRecords()).toEqual(deadlines);
      spendingPreserved();
      await nothingRetained([first.pid]);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// L-18: never re-attach without the authoritative no-claim answer
// ---------------------------------------------------------------------------------------------------------------

describe("L-18: killed at attach_sent, the restart attaches again only on the witness's 404 session_not_found", () => {
  it(
    "(i) the witness answers the view with its claim: zero attach requests after the kill, session_interrupted",
    async () => {
      // The claim is published and the Verifier dialed before the requester dies (the dial is held).
      let release!: () => void;
      w.dialHold = new Promise<void>((resolve) => (release = resolve));
      const first = start("plan");
      await waitFor(() => w.dials.length === 1, "the witness's claim and dial", 60_000);
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      const atKill = await pidsUnderRoot();
      await kill(first);
      release();
      await waitFor(() => w.record("pay-1")?.state === "closed" || w.record("pay-1")?.state === "failed", "the witness's session end", 30_000);
      const sentBefore = w.relay.requests.length;
      heldByDead(planLock(), first.pid);

      const restarted = start("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      const after = requestsSince(sentBefore);
      // The witness's answer: 200 with the purchase's session view. What followed it: nothing.
      expect(after.map((request) => request.kind)).toEqual(["view"]);
      expect(after[0]!.view).toMatchObject({ status: 200, body: { paymentId: "pay-1" } });
      expect(w.session()).toMatchObject({ state: "failed:session_interrupted", attachAttempts: 1 });
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "(ii) the witness answers the view 503 (its Router facts unreachable): zero attach requests, session_interrupted",
    async () => {
      const first = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const atKill = await pidsUnderRoot();
      await kill(first);
      expect(w.relay.requests).toEqual([]);
      heldByDead(planLock(), first.pid);
      w.facts.unreachable = true;
      const restarted = start("resume");
      const second = await restarted.result;
      w.facts.unreachable = false;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      const after = requestsSince(0);
      expect(after.map((request) => request.kind)).toEqual(["view"]);
      expect(after[0]!.view).toMatchObject({ status: 503, body: { error: "final_order_unavailable" } });
      expect(w.session()).toMatchObject({ state: "failed:session_interrupted", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "(iii) the witness answers the view 404 session_not_found: exactly one attach, right after that answer, with the nonce recorded before the kill",
    async () => {
      const first = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const nonce = (callRecord()["execution"] as { idempotencyKey: string }).idempotencyKey;
      expect(nonce).toMatch(/^[0-9a-f]{32}$/);
      const atKill = await pidsUnderRoot();
      await kill(first);
      expect(w.relay.requests).toEqual([]);
      heldByDead(planLock(), first.pid);
      const restarted = start("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      const after = requestsSince(0);
      expect(after.map((request) => request.kind)).toEqual(["view", "attach"]);
      expect(after[0]!.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
      expect(attachNonce(after[1]!)).toBe(nonce);
      expect((callRecord()["execution"] as { idempotencyKey: string }).idempotencyKey).toBe(nonce);
      expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 2 });
      expect(w.verifier.accepts).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// L-19: a takeover never bypasses containment or quarantine
// ---------------------------------------------------------------------------------------------------------------

describe("L-19: the requester killed with a process of its session group left without the token", () => {
  it(
    "the restart takes the dead planner's lock over and still ends failed:cleanup_unconfirmed; nothing of the run deleted, nothing signalled; the next paid call refused without a quote; a further restart changes nothing",
    async () => {
      w.control({ session: { holdMs: 60_000, childSleepMs: 60_000 } });
      const first = start("plan", { pauseAt: "re_after_gate_opened" });
      await paused(first, "re_after_gate_opened");
      await waitFor(() => w.starts("executor-session").length === 1, "the session binary's start", 30_000);
      const identity = w.session()!.supervisor!;
      // Whatever happens below, the world's cleanup ends this group.
      w.groups.push(identity.pgid);
      await waitFor(async () => (await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token)), "the binary's descendant", 30_000);
      // As an out-of-memory kill of the requester's tree might: the supervisor first, then the requester.
      expect(alive(identity.pgid)).toBe(true);
      process.kill(identity.pgid, "SIGKILL");
      await waitFor(async () => !(await groupMembers(identity.pgid)).some((entry) => entry.pid === identity.pgid), "the supervisor's end", 30_000);
      const tokenless = (await groupMembers(identity.pgid)).filter((entry) => !entry.command.includes(identity.token));
      expect(tokenless.length).toBeGreaterThan(0);
      heldBy(planLock(), first.pid);
      await kill(first);
      heldByDead(planLock(), first.pid);
      w.control();
      const runDirsAtKill = w.runDirs();
      expect(runDirsAtKill).toEqual([`executor-run-${identity.token}`]);

      const restarted = start("resume");
      const second = await restarted.result;
      tookOver(restarted, planLock(), first.pid);
      lockFree(planLock());
      lockFree(verifyLock());
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:cleanup_unconfirmed" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_unconfirmed" } });
      expect(w.session()?.state).toBe("failed:cleanup_unconfirmed");
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      // Nothing signalled, nothing of the run deleted.
      for (const entry of tokenless) expect(alive(entry.pid)).toBe(true);
      expect(w.runDirs()).toEqual(runDirsAtKill);
      for (const daemon of daemons) expect(holdsMarker(daemon.output(), [MARKER])).toBe(false);

      // The next paid call: refused before a quote.
      const quotes = w.r.router.counts.quote;
      const next = start("plan");
      expect((await next.result)["plan"]).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
      tookNothingOver(next);
      expect(w.r.router.counts.quote).toBe(quotes);
      expect(w.purchased).toEqual(["pay-1"]);

      // A further restart in the quarantined home: as before, nothing deleted, nothing signalled, nothing sent.
      const sent = counts();
      const again = start("resume");
      expect((await again.result)["resume"]).toEqual({ action: "decided" });
      tookNothingOver(again);
      expect(counts()).toEqual(sent);
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      expect(w.runDirs()).toEqual(runDirsAtKill);
      for (const entry of tokenless) expect(alive(entry.pid)).toBe(true);
      spendingPreserved();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// L-20: OQ-2's default — planning again after a kill buys the next call, up to the mandate's bound
// ---------------------------------------------------------------------------------------------------------------

/**
 * Plans, kills the planner right after each purchase (call n bought and reserved, the planner holding `plan.lock`),
 * and plans again, until a planning run is refused. Returns the killed planners and the refusal.
 */
async function planAndKillUntilRefused(): Promise<{ killed: number[]; refusal: Record<string, unknown> }> {
  const killed: number[] = [];
  let previous: RequesterProcess | undefined;
  for (let n = 1; n <= 6; n += 1) {
    const roundDir = path.join(w.root, `pause-${n}`);
    mkdirSync(roundDir);
    if (previous !== undefined) heldByDead(planLock(), previous.pid);
    const planner = start("plan", { pauseAt: "after_purchase", pauseDir: roundDir });
    await waitFor(() => existsSync(path.join(roundDir, "after_purchase.paused")) || planner.ended(), `planning of call ${n}`, 60_000);
    // Each new planner took the killed one's lock over (nobody removed it).
    if (previous !== undefined) tookOver(planner, planLock(), previous.pid);
    if (planner.ended()) return { killed, refusal: (await planner.result)["plan"] as Record<string, unknown> };
    // Call n is bought (a new payment id) and its reservation is in the ledger; the planner dies holding the lock.
    expect(w.purchased).toEqual(Array.from({ length: n }, (_, index) => `pay-${index + 1}`));
    heldBy(planLock(), planner.pid);
    await kill(planner);
    killed.push(planner.pid);
    previous = planner;
  }
  throw new Error("planning was never refused");
}

/** Every interrupted call keeps its reservation and its number; none was decided; none was bought twice. */
function interruptedCallsCounted(calls: number): void {
  const reserved = w.ledger().filter((line) => line.type === "call_reserved");
  expect(reserved.map((line) => ("callNumber" in line ? line.callNumber : -1))).toEqual(Array.from({ length: calls }, (_, index) => index + 1));
  expect(w.purchased).toEqual(Array.from({ length: calls }, (_, index) => `pay-${index + 1}`));
  expect(new Set(w.purchased).size).toBe(w.purchased.length);
  expect(w.r.router.counts.sign).toBe(calls);
  expect(verdictLines()).toEqual([]);
  lockFree(planLock());
}

describe("L-20: OQ-2's default, shown: planning again after a kill during planning buys the NEXT call", () => {
  it(
    "killed after each purchase, planned again (the mandate's call count binds: maxCalls 3, total raised): calls 2 and 3 bought with new payment ids, every reservation counted; the 4th refused before a quote (max_calls_exceeded)",
    async () => {
      // This world's mandate with its total raised, so that the call count is the bound that ends the repetition.
      const mandateFile = path.join(w.home, "mandate.json");
      const mandate = JSON.parse(readFileSync(mandateFile, "utf8")) as Record<string, unknown>;
      expect(mandate["maxCalls"]).toBe(3);
      writeFileSync(mandateFile, JSON.stringify({ ...mandate, totalMax: "1000000" }), { mode: 0o600 });
      const { killed, refusal } = await planAndKillUntilRefused();
      expect(killed).toHaveLength(3);
      expect(refusal).toMatchObject({ ok: false, reason: "max_calls_exceeded", signed: false });
      expect(w.r.router.counts.quote).toBe(3);
      interruptedCallsCounted(3);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "with this world's mandate as written (total 30000, 11000 per call): two calls bought, the third quoted and refused (total_cap_exceeded), nothing signed for it",
    async () => {
      const { killed, refusal } = await planAndKillUntilRefused();
      expect(killed).toHaveLength(2);
      expect(refusal).toMatchObject({ ok: false, reason: "total_cap_exceeded", signed: false });
      expect(w.r.router.counts.quote).toBe(3);
      interruptedCallsCounted(2);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Negative cases, each with its positive twin
// ---------------------------------------------------------------------------------------------------------------

describe("negative cases and their positive twins", () => {
  it(
    "plan.lock of a LIVE planner (paused at attach_sent) is not taken over: another_call_is_being_planned, nothing sent; twin: the same planner killed, the restart takes it over and verifies",
    async () => {
      const first = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const entry = heldBy(planLock(), first.pid);
      const before = counts();
      const restarted = start("resume");
      expect(await restarted.result).toEqual({ resume: { action: "error", reason: "another_call_is_being_planned" } });
      tookNothingOver(restarted);
      expect(restarted.output()).not.toContain("cannot be confirmed gone");
      expect(lockEntries(planLock())).toEqual([entry]);
      expect(alive(first.pid)).toBe(true);
      expect(counts()).toEqual(before);
      expect(verdictLines()).toEqual([]);

      // Twin: killed.
      const atKill = await pidsUnderRoot();
      await kill(first);
      heldByDead(planLock(), first.pid);
      const recovered = start("resume");
      const second = await recovered.result;
      tookOver(recovered, planLock(), first.pid);
      lockFree(planLock());
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds().filter((kind) => kind === "attach" || kind === "view")).toEqual(["view", "attach"]);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "verify.lock of a LIVE verifier (paused at bundle_ready) is not taken over: verification_in_progress, nothing decided; twin: the same verifier killed, the next verification takes it over and verifies",
    async () => {
      const first = start("plan", { pauseAt: "re_after_bundle_ready" });
      await paused(first, "re_after_bundle_ready");
      const entry = heldBy(verifyLock(), first.pid);
      const before = counts();
      const waiting = start("verify");
      expect((await waiting.result)["verify"]).toEqual({ ok: false, reason: "verification_in_progress" });
      tookNothingOver(waiting);
      expect(waiting.output()).not.toContain("cannot be confirmed gone");
      expect(lockEntries(verifyLock())).toEqual([entry]);
      expect(alive(first.pid)).toBe(true);
      expect({ ...counts(), status: before["status"] }).toEqual(before);
      expect(verdictLines()).toEqual([]);
      expect(existsSync(path.join(dir(), "verdict.json"))).toBe(false);

      // Twin: killed.
      const atKill = await pidsUnderRoot();
      await kill(first);
      heldByDead(verifyLock(), first.pid);
      const recovered = start("verify");
      const result = await recovered.result;
      tookOver(recovered, verifyLock(), first.pid);
      lockFree(verifyLock());
      expect(result["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true } });
      expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
      expect(w.starts("executor-prove")).toHaveLength(1);
      expect(verdictLines()).toHaveLength(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "plan.lock as an old-format FILE is never touched: planning refused (another_call_is_being_planned, old_format reported), nothing quoted; removed by hand, planning proceeds; twin: a killed planner's lock directory is taken over",
    async () => {
      // The older build's lock: an empty regular file at the lock's path.
      writeFileSync(planLock(), "", { mode: 0o600 });
      const refused = start("plan");
      expect((await refused.result)["plan"]).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
      expect(refused.output()).toContain(`requester: ${planLock()} is held and its owner cannot be confirmed gone (old_format; process unknown; lock age `);
      tookNothingOver(refused);
      expect(lstatSync(planLock()).isFile()).toBe(true);
      expect(readFileSync(planLock())).toEqual(Buffer.alloc(0));
      expect(w.r.router.counts.quote).toBe(0);
      expect(w.ledger()).toEqual([]);

      // The specified manual path (spec 3.5): a person removes the file while no requester runs.
      rmSync(planLock());
      const planner = start("plan", { pauseAt: "re_after_attach_sent" });
      await paused(planner, "re_after_attach_sent");
      heldBy(planLock(), planner.pid);

      // Twin: that planner killed; its lock directory is taken over by the restart.
      const atKill = await pidsUnderRoot();
      await kill(planner);
      heldByDead(planLock(), planner.pid);
      const recovered = start("resume");
      const second = await recovered.result;
      tookOver(recovered, planLock(), planner.pid);
      lockFree(planLock());
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "verify.lock as an old-format FILE is never touched: verification refused at once (verification_in_progress, old_format reported), nothing decided; removed by hand, the call is verified (twin: the LIVE-verifier case above, killed, takes a dead verifier's lock directory over)",
    async () => {
      // Planned (no decision lock exists yet: verification never started), the planner killed after planning; then
      // the older build's lock file at the decision lock's path.
      const planned = start("plan_hold");
      expect(await planned.planned).toMatchObject({ ok: true });
      const atKill = await pidsUnderRoot();
      await kill(planned);
      lockFree(planLock());
      expect(existsSync(verifyLock())).toBe(false);
      writeFileSync(verifyLock(), "", { mode: 0o600 });
      const before = counts();
      const refused = start("verify");
      expect((await refused.result)["verify"]).toEqual({ ok: false, reason: "verification_in_progress" });
      expect(refused.output()).toContain(`requester: ${verifyLock()} is held and its owner cannot be confirmed gone (old_format; process unknown; lock age `);
      tookNothingOver(refused);
      expect(lstatSync(verifyLock()).isFile()).toBe(true);
      expect(readFileSync(verifyLock())).toEqual(Buffer.alloc(0));
      expect({ ...counts(), status: before["status"] }).toEqual(before);
      expect(verdictLines()).toEqual([]);
      expect(w.starts("executor-prove")).toEqual([]);

      // The specified manual path (spec 3.5): removed by hand while no requester runs; the next verification
      // initializes the lock directory and verifies.
      rmSync(verifyLock());
      const after = start("verify");
      expect((await after.result)["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true } });
      tookNothingOver(after);
      lockFree(verifyLock());
      expect(verdictLines()).toHaveLength(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

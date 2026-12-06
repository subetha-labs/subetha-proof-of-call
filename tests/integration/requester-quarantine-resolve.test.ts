/**
 * CR5 — real kills of `poc quarantine-resolve` (specs/requester-quarantine-resolve.md, test Q-10).
 *
 * THE COMMAND is its own OS process (`requester-quarantine-resolve-daemon.ts`): the toolkit's `main` (system clock),
 * or the function `main` calls with the E1 world's virtual clock (the world's deadlines are virtual). It is paused at
 * the transport's named points (`QUARANTINE_PAUSE_POINTS`, per call `<name>_call_<n>`), checked alive, and killed with
 * SIGKILL. Everything on disk is asserted IMMEDIATELY after the kill, before any further run; then the command is run
 * again in a fresh process and must complete, and its result must equal what an uninterrupted run reaches.
 *
 * THE HOMES are made by the requester of E1 (`requester-executor-kill-daemon.ts`, its own OS process, with the
 * product's planning, resume and verification), against E1's world (`requester-executor-harness.ts`: the real witness
 * gateway behind a counting relay, the Verifier double, the Router double, one virtual clock). Each quarantine is a
 * REAL one: a process group of a session or a prover is left with a member that does not carry the run's token (the
 * group's leader killed by hand, as an out-of-memory kill of the requester's tree might), the requester is killed, and
 * a restarted requester writes the marker and the state itself (`#unconfirmed`), or — for the abandoned prover — the
 * requester's own prove-lock takeover writes the marker. The leftover processes are ended by hand only after the
 * command was shown to answer `unconfirmed` while they live. One shape cannot be produced with a real leftover (see
 * scenario B, call 5) and says so where it is made.
 *
 * TWINS AND COPIES: once a home is prepared and its leftovers are ended, it is copied byte for byte (`cpSync`) into
 * further task homes of the same data directory: one twin, run without any kill, and one home per kill point. The
 * prepared home itself (`task-main`, a symbolic link to the world's home, which the requester processes use) is one of
 * the killed homes and is the one the requester continues in afterwards. Every killed home, after its retry, must be
 * byte-identical to the twin (lock paths and the command's temporary files excepted).
 *
 * Counters live outside the code under test: quotes, signatures and purchases at the Router double, attach requests
 * and view reads at the relay (with the witness's answers), Verifier accepts, binary starts (the fake executor's
 * counter file), attests by payment id. The command's network attempts are counted by a guard in its process.
 *
 * Rules kept: no lock path is removed, renamed or written by this file (copies leave lock paths out) (the only removal of a protected file by hand is
 * the marker in scenario B, the specified "removed by hand" quarantine); every kill is a SIGKILL of a separate process
 * checked alive right before it; nothing is skipped; every spawned process has a hard deadline and is killed in the
 * cleanup.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { readExecution, type SessionProgress } from "../../agents/requester/src/transport-local.js";
import { CLEANUP_MARKER_FILE, CLEANUP_RESOLUTION_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, QUARANTINE_PAUSE_POINTS, resumeSession, SESSION_LOCK_FILE, type SessionPausePoint } from "../../agents/requester/src/transport-requester-executor.js";
import { recordUnverified } from "../../agents/requester/src/verify.js";
import { SESSION_PATH_PREFIX, sha256Hex } from "../../packages/protocol/src/index.js";
import { parseOwnerEntry } from "../../packages/runtime/src/owner-lock.js";
import type { TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { groupMembers, markerFiles, MARKER, processesUnder, startRpc, startWorld, waitFor, type E1World } from "./requester-executor-harness.js";
import { startRequester, type RequesterAction, type RequesterProcess } from "./requester-executor-kill-daemon.js";
import { startResolver, type ResolverProcess } from "./requester-quarantine-resolve-daemon.js";
import { takeoverLine } from "../../packages/toolkit/src/resolve.js";

const CASE_TIMEOUT_MS = 900_000;
const HOOK_TIMEOUT_MS = 180_000;
const MAIN = "task-main";
const RESOLVED = "resolved — nothing of any recorded run of this home is alive; the block is lifted";
const NO_CHANGE = "no protected record was changed";
const LOCKED = "a lock is held: stop the requester first";
const REFUSED = { ok: false, reason: "cleanup_unconfirmed" };

let w: E1World;
let rpc: Rpc | undefined;
let dataDir: string;
let netFile: string;
let pauses = 0;
const daemons: RequesterProcess[] = [];
const resolvers: ResolverProcess[] = [];

interface Rpc {
  readonly origin: string;
  close(): Promise<void>;
}

beforeEach(async () => {
  w = await startWorld();
  // More calls than E1's mandate allows: the homes below hold up to five calls, and one more is planned afterwards.
  const mandateFile = path.join(w.home, "mandate.json");
  const mandate = JSON.parse(readFileSync(mandateFile, "utf8")) as Record<string, unknown>;
  writeFileSync(mandateFile, JSON.stringify({ ...mandate, maxCalls: 8, totalMax: "1000000" }), { mode: 0o600 });
  // The data directory as the toolkit lays it out; the task's home is the world's home (the requester processes use
  // that path), reached through a symbolic link.
  dataDir = path.join(w.root, "poc-data");
  mkdirSync(path.join(dataDir, "tasks", MAIN), { recursive: true, mode: 0o700 });
  symlinkSync(w.home, homeOf(MAIN));
  netFile = path.join(w.root, "network-attempts.txt");
  pauses = 0;
}, HOOK_TIMEOUT_MS);

afterEach(async () => {
  const steps: (() => Promise<void>)[] = [
    async () => {
      for (const proc of [...daemons.splice(0), ...resolvers.splice(0)]) {
        proc.child.kill("SIGKILL");
        await proc.exited;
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
  // The world's own cleanup waits up to 15 s per process group and for the processes under its root (harness bounds);
  // on a loaded machine that exceeds vitest's default hook time. This is a bound on waiting, not a timing assertion.
}, HOOK_TIMEOUT_MS);

// ---------------------------------------------------------------------------------------------------------------
// Helpers: paths and records
// ---------------------------------------------------------------------------------------------------------------

function homeOf(task: string): string {
  return path.join(dataDir, "tasks", task, "requester-home");
}
const callDir = (home: string, n: number): string => callDirOf(home, n);
const sessionOf = (home: string, n: number): SessionProgress | undefined => readExecution(callDir(home, n))?.session;
const runDirsOf = (home: string, n: number): string[] => (existsSync(callDir(home, n)) ? readdirSync(callDir(home, n)).filter((entry) => entry.startsWith("executor-run-")).sort() : []);
const markerOf = (home: string): string => path.join(home, CLEANUP_MARKER_FILE);
const callsOf = (home: string): number[] =>
  existsSync(path.join(home, "calls"))
    ? readdirSync(path.join(home, "calls"))
        .filter((entry) => /^[0-9]+$/.test(entry) && existsSync(path.join(home, "calls", entry, "execution.json")))
        .map(Number)
        .sort((a, b) => a - b)
    : [];
const callRecord = (n: number): Record<string, unknown> => JSON.parse(readFileSync(path.join(callDir(w.home, n), "call.json"), "utf8")) as Record<string, unknown>;
const paymentOf = (n: number): string => String(callRecord(n)["paymentId"]);
const returnBundleBy = (n: number): number => (callRecord(n)["deadlines"] as { returnBundleBy: number }).returnBundleBy;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function freshPauseDir(): string {
  pauses += 1;
  const dir = path.join(w.root, `pause-${pauses}`);
  mkdirSync(dir);
  return dir;
}

/**
 * What is allowed to differ (CR-11), by its place in the home and nowhere else: the lock paths the command takes in
 * the home (the hire's and the planner's lock directory and their first-use entries at the top; a call's decision
 * lock directory and the transport's session lock file and its takeover guard in the call's directory), and the
 * command's own temporary files (the marker's at the top; the resolution record's and a state write's in a call's
 * directory, as `<file>.tmp-<pid>-<ms>`). A name of that form anywhere else — inside a run directory, say — is
 * compared like everything else. `relative` is the path relative to the home.
 */
const TEMP = "\\.tmp-[0-9]+-[0-9]+";
const ALLOWED_TO_DIFFER = new RegExp(
  `^(?:(?:hire|plan)\\.lock(?:\\.init-[0-9a-f]+)?|${CLEANUP_MARKER_FILE.replace(/\./g, "\\.")}${TEMP}|calls/[0-9]+/(?:verify\\.lock(?:\\.init-[0-9a-f]+)?|${SESSION_LOCK_FILE.replace(/\./g, "\\.")}(?:\\.takeover)?|(?:${CLEANUP_RESOLUTION_FILE.replace(/\./g, "\\.")}|execution\\.json)${TEMP}))$`,
);
const allowedToDiffer = (relative: string): boolean => ALLOWED_TO_DIFFER.test(relative.split(path.sep).join("/"));

/** A digest of every file (and the name of every directory) under a home. */
function snapshot(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const key = path.relative(home, file);
      if (allowedToDiffer(key)) continue;
      if (lstatSync(file).isDirectory()) {
        out[key] = "directory";
        walk(file);
      } else out[key] = sha256Hex(readFileSync(file));
    }
  };
  walk(home);
  return out;
}
function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]).sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers: the requester (E1's kill daemon)
// ---------------------------------------------------------------------------------------------------------------

function startDaemon(action: RequesterAction, options: { readonly callNumber?: number; readonly pauseAt?: string; readonly pauseDir?: string } = {}): RequesterProcess {
  const daemon = startRequester({
    world: w,
    rpcOrigin: rpc!.origin,
    action,
    pauseDir: options.pauseDir ?? freshPauseDir(),
    ...(options.callNumber === undefined ? {} : { callNumber: options.callNumber }),
    ...(options.pauseAt === undefined ? {} : { pauseAt: options.pauseAt as SessionPausePoint | TestPausePoint }),
  });
  daemons.push(daemon);
  return daemon;
}

async function pausedAt(proc: { ended(): boolean; output(): string }, name: string, dir: string): Promise<void> {
  await waitFor(() => {
    if (proc.ended()) throw new Error(`the process ended before ${name}: ${proc.output().slice(-3000)}`);
    return existsSync(path.join(dir, `${name}.paused`));
  }, `the pause point ${name}`, 90_000);
}

/** SIGKILL of a process that is alive right before it; the process is gone afterwards. */
async function killProcess(proc: { readonly child: { kill(signal: NodeJS.Signals): boolean }; readonly pid: number; ended(): boolean; readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }): Promise<void> {
  expect(proc.ended()).toBe(false);
  expect(alive(proc.pid)).toBe(true);
  proc.child.kill("SIGKILL");
  const end = await proc.exited;
  expect(end.signal).toBe("SIGKILL");
  expect(alive(proc.pid)).toBe(false);
}

async function groupGone(pgid: number, what: string): Promise<void> {
  await waitFor(async () => (await groupMembers(pgid)).length === 0, what, 30_000);
}

/** The person ends what is left of a group: every member, by hand; then the group is gone. */
async function endByHand(pgid: number): Promise<void> {
  const members = await groupMembers(pgid);
  expect(members.length).toBeGreaterThan(0);
  for (const entry of members) {
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      // Ended meanwhile.
    }
  }
  await groupGone(pgid, `the end of the leftover group ${pgid}`);
}

/**
 * L-19's recipe: call `n` is planned and its session runs with a descendant that does not carry the run's token; the
 * session's supervisor (the group's leader) is killed by hand, then the planner. The call is left at `gate_opened`
 * with a live leftover in its recorded group. Returns that group.
 */
async function sessionLeftover(n: number): Promise<number> {
  w.control({ session: { holdMs: 60_000, childSleepMs: 60_000 } });
  const sessions = w.starts("executor-session").length;
  const dir = freshPauseDir();
  // The call number is the one the plan will create: the kill daemon verifies that call after planning.
  const planner = startDaemon("plan", { callNumber: n, pauseAt: "re_after_gate_opened", pauseDir: dir });
  await pausedAt(planner, "re_after_gate_opened", dir);
  expect(w.purchased).toHaveLength(n);
  await waitFor(() => w.starts("executor-session").length === sessions + 1, "the session binary's start", 30_000);
  const identity = w.session(n)!.supervisor!;
  w.groups.push(identity.pgid);
  await waitFor(async () => (await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token)), "the binary's descendant", 30_000);
  expect(alive(identity.pgid)).toBe(true);
  process.kill(identity.pgid, "SIGKILL");
  await waitFor(async () => !(await groupMembers(identity.pgid)).some((entry) => entry.pid === identity.pgid), "the supervisor's end", 30_000);
  expect((await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token))).toBe(true);
  await killProcess(planner);
  w.control();
  expect(w.session(n)?.state).toBe("gate_opened");
  return identity.pgid;
}

/** A restarted requester resumes call `n`: its recovery check cannot confirm the group gone, so it writes the marker and the state itself. */
async function quarantinedByResume(n: number): Promise<void> {
  const resumer = startDaemon("resume_only", { callNumber: n });
  const out = await resumer.result;
  expect(out["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:cleanup_unconfirmed" });
  expect(w.session(n)?.state).toBe("failed:cleanup_unconfirmed");
  expect(existsSync(markerOf(w.home))).toBe(true);
}

/** Call `n` planned and its session finished; the requester killed before anything is proved (5.5's committed output, attempts and time left). */
async function sessionDone(n: number): Promise<void> {
  const dir = freshPauseDir();
  const planner = startDaemon("plan", { callNumber: n, pauseAt: "re_after_session_done", pauseDir: dir });
  await pausedAt(planner, "re_after_session_done", dir);
  expect(w.purchased).toHaveLength(n);
  await killProcess(planner);
  expect(w.session(n)).toMatchObject({ state: "session_done" });
  expect(w.session(n)?.prove).toBeUndefined();
  expect(runDirsOf(w.home, n)).toEqual([`executor-run-${w.session(n)!.runDirToken!}`]);
}

/** Call `n` planned, its session finished, proved and published; the requester killed before the run directory's removal. */
async function bundleReadyLeft(n: number): Promise<void> {
  const dir = freshPauseDir();
  const planner = startDaemon("plan", { callNumber: n, pauseAt: "re_after_bundle_ready", pauseDir: dir });
  await pausedAt(planner, "re_after_bundle_ready", dir);
  expect(w.purchased).toHaveLength(n);
  await killProcess(planner);
  const session = w.session(n)!;
  expect(session.state).toBe("bundle_ready");
  expect(session.bundleSha256).toBe(sha256Hex(readFileSync(path.join(callDir(w.home, n), LOCAL_BUNDLE_FILE))));
  expect(runDirsOf(w.home, n)).toHaveLength(1);
  await groupGone(session.prove!.supervisor!.pgid, "the prover's group");
}

const verdictLines = (home = w.home) => readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict");

// ---------------------------------------------------------------------------------------------------------------
// Helpers: the command
// ---------------------------------------------------------------------------------------------------------------

function startCommand(task: string, options: { readonly now?: number; readonly pauseAt?: string; readonly pauseDir?: string } = {}): ResolverProcess {
  const proc = startResolver({ dataDir, taskId: task, netFile, ...options });
  resolvers.push(proc);
  return proc;
}

function noNetwork(): void {
  expect(existsSync(netFile) ? readFileSync(netFile, "utf8") : "").toBe("");
}

/**
 * The lock-module locks the command will take in `task`'s home, in its order (the data directory's, the hire's, the
 * planner's, then each call's decision lock), with the kind its takeover line names — read from disk.
 */
function ownerLocks(task: string): { readonly lock: string; readonly kind: string }[] {
  const home = homeOf(task);
  return [
    { lock: path.join(dataDir, "owner.lock"), kind: "the data directory lock" },
    { lock: path.join(home, "hire.lock"), kind: "the hire lock" },
    { lock: path.join(home, "plan.lock"), kind: "the planner lock" },
    ...callsOf(home).map((n) => ({ lock: path.join(callDir(home, n), "verify.lock"), kind: `the decision lock of call ${n}` })),
  ];
}
/** The owner of a lock directory, when it has one (not `free`, not absent). */
function ownerPid(lock: string): number | undefined {
  if (!existsSync(lock)) return undefined;
  const names = readdirSync(lock);
  if (names.length !== 1 || names[0] === "free") return undefined;
  return parseOwnerEntry(names[0]!)?.pid;
}
/** The takeover lines a run must print, from disk BEFORE it starts: one per lock whose owner is dead, up to the first live owner (exit 3 there). */
function takeoversDue(task: string): string[] {
  const out: string[] = [];
  for (const { lock, kind } of ownerLocks(task)) {
    const pid = ownerPid(lock);
    if (pid === undefined) continue;
    if (alive(pid)) break;
    out.push(takeoverLine(kind, pid));
  }
  return out;
}

/**
 * The command, run to its end in a fresh process: its exit code and its outcome lines. It must first print exactly
 * one takeover line per lock-module lock it found owned by a dead process (CR-12; 3.8 as amended in the CR5 review),
 * and no other takeover line; those lines are checked here and returned separately.
 */
async function command(task: string, now?: number): Promise<{ exit: number | null; lines: string[] }> {
  const due = takeoversDue(task);
  const proc = startCommand(task, now === undefined ? {} : { now });
  const end = await proc.exited;
  expect(end.signal, proc.output()).toBeNull();
  const said = /(?:^|\n)exit ([0-9]+)\n/.exec(proc.output());
  expect(said, proc.output()).not.toBeNull();
  expect(end.code).toBe(Number(said![1]));
  noNetwork();
  // Fixed lines only: no path of this world, no token.
  expect(proc.output()).not.toContain(w.root);
  const lines = proc.lines();
  expect(lines.slice(0, due.length), `${task}: the takeover lines`).toEqual(due);
  const rest = lines.slice(due.length);
  expect(rest.filter((line) => line.startsWith("took over")), `${task}: no other takeover line`).toEqual([]);
  lastTakeovers = due;
  return { exit: end.code, lines: rest };
}
let lastTakeovers: string[] = [];

/** The lock directory holds exactly one owner entry, naming `pid`. */
function heldBy(lock: string, pid: number): void {
  expect(lstatSync(lock).isDirectory(), lock).toBe(true);
  const names = readdirSync(lock);
  expect(names, lock).toHaveLength(1);
  expect(parseOwnerEntry(names[0]!)?.pid, lock).toBe(pid);
}
function lockFree(lock: string): void {
  expect(lstatSync(lock).isDirectory(), lock).toBe(true);
  expect(readdirSync(lock), lock).toEqual(["free"]);
}

/** Every lock the command takes (3.1): the data directory's, the hire's, the planner's, and per call the decision lock and the session lock. */
function commandLocksHeldBy(home: string, pid: number): void {
  heldBy(path.join(dataDir, "owner.lock"), pid);
  heldBy(path.join(home, "hire.lock"), pid);
  heldBy(path.join(home, "plan.lock"), pid);
  for (const n of callsOf(home)) {
    heldBy(path.join(callDir(home, n), "verify.lock"), pid);
    expect((JSON.parse(readFileSync(path.join(callDir(home, n), SESSION_LOCK_FILE), "utf8")) as { pid: number }).pid).toBe(pid);
  }
}
/** After a completed run every lock it took is given back: the dead command's were taken over, none was removed by a test. */
function commandLocksReleased(home: string, deadPid: number): void {
  lockFree(path.join(dataDir, "owner.lock"));
  lockFree(path.join(home, "hire.lock"));
  lockFree(path.join(home, "plan.lock"));
  for (const n of callsOf(home)) {
    lockFree(path.join(callDir(home, n), "verify.lock"));
    expect(existsSync(path.join(callDir(home, n), SESSION_LOCK_FILE))).toBe(false);
  }
  expect(alive(deadPid)).toBe(false);
}

// ---------------------------------------------------------------------------------------------------------------
// Scenarios: the steps the command reaches, and what each one publishes
// ---------------------------------------------------------------------------------------------------------------

interface Effect {
  readonly what: string;
  readonly match: (key: string) => boolean;
  /** The step changes at least one such path (it exists to be changed). */
  readonly required: boolean;
}
interface Step {
  /** The pause point, as the command names it. */
  readonly point: string;
  readonly effects: readonly Effect[];
  /** The state this step publishes for a call. */
  readonly state?: readonly [number, string];
  /** The call whose run entries this step removes. */
  readonly removes?: number;
}
interface Scenario {
  readonly name: string;
  readonly steps: readonly Step[];
  /** What C4 changes compared with the prepared home (the marker removed; nothing when it did not exist before). */
  readonly final: readonly Effect[];
  readonly twinLines: readonly string[];
  /** Held-back calls: their state after the command (for the line of a retry that finds them already done). */
  readonly heldBack: ReadonlyMap<number, string>;
  /** Calls whose one committed output is kept: the directory's name. */
  readonly kept: ReadonlyMap<number, string>;
  /** The command's clock (the world's virtual time); the toolkit's own `main` with the system clock when absent. */
  readonly now?: number;
}

const rel = (n: number, name: string): string => path.join("calls", String(n), name);
const resolutionRecord = (n: number): Effect => ({ what: `call ${n}: resolution record`, match: (key) => key === rel(n, CLEANUP_RESOLUTION_FILE), required: true });
const stateWrite = (n: number): Effect => ({ what: `call ${n}: execution.json`, match: (key) => key === rel(n, "execution.json"), required: true });
const runEntries = (n: number, required: boolean, kept?: string): Effect => ({
  what: `call ${n}: run entries`,
  match: (key) => (key.startsWith(rel(n, "executor-run-")) && (kept === undefined || !(key === rel(n, kept) || key.startsWith(`${rel(n, kept)}${path.sep}`)))) || key.startsWith(rel(n, `${LOCAL_BUNDLE_FILE}.tmp`)),
  required,
});
const theMarker: Effect = { what: "the home marker", match: (key) => key === CLEANUP_MARKER_FILE, required: true };

const left = (n: number, state: string): string => `call ${n}: left as it was (${state}); it resumes by the usual rules`;

/** The lines a retry prints after a kill at step `k`: a held-back call whose H had completed is found with nothing left to do. */
function retryLines(sc: Scenario, k: number): string[] {
  return sc.twinLines.map((line) => {
    const n = Number(/^call ([0-9]+):/.exec(line)?.[1] ?? NaN);
    const state = sc.heldBack.get(n);
    if (state === undefined) return line;
    const done = sc.steps.findIndex((step) => step.point === `rq_after_h_call_${n}`);
    return done >= 0 && done <= k ? left(n, state) : line;
  });
}

/** The files of a home that hold the session plaintext marker, relative to the home, scanned under its canonical path. */
function plaintextOf(home: string): string[] {
  const canonical = realpathSync(home);
  return markerFiles([canonical], [MARKER]).map((file) => path.relative(canonical, file)).sort();
}

interface Prepared {
  readonly before: Record<string, string>;
  /** The plaintext files of the prepared home (relative). */
  readonly plaintext: readonly string[];
  readonly states: ReadonlyMap<number, string>;
  readonly runDirs: ReadonlyMap<number, readonly string[]>;
  readonly bundles: ReadonlyMap<number, { readonly sha256: string; readonly ino: number }>;
}

function prepared(home: string): Prepared {
  const states = new Map<number, string>();
  const runDirs = new Map<number, readonly string[]>();
  const bundles = new Map<number, { sha256: string; ino: number }>();
  for (const n of callsOf(home)) {
    states.set(n, sessionOf(home, n)?.state ?? "none");
    runDirs.set(n, runDirsOf(home, n));
    const bundle = path.join(callDir(home, n), LOCAL_BUNDLE_FILE);
    if (existsSync(bundle)) bundles.set(n, { sha256: sha256Hex(readFileSync(bundle)), ino: statSync(bundle).ino });
  }
  return { before: snapshot(home), plaintext: plaintextOf(home), states, runDirs, bundles };
}

/** Exactly the paths the steps publish changed (and every path a step exists to change did change). */
function expectChanges(label: string, before: Record<string, string>, after: Record<string, string>, effects: readonly Effect[], requireMarker: boolean): void {
  const keys = changed(before, after);
  expect(
    keys.filter((key) => !effects.some((effect) => effect.match(key))),
    `${label}: paths changed that no step up to here publishes`,
  ).toEqual([]);
  for (const effect of effects) {
    if (!effect.required || (effect === theMarker && !requireMarker)) continue;
    expect(keys.some((key) => effect.match(key)), `${label}: ${effect.what} was not changed`).toBe(true);
  }
}

/** The inode of each published bundle of a home (`undefined`: not there). */
function bundleInodes(home: string, ready: Prepared): Map<number, number | undefined> {
  return new Map([...ready.bundles.keys()].map((n) => {
    const file = path.join(callDir(home, n), LOCAL_BUNDLE_FILE);
    return [n, existsSync(file) ? statSync(file).ino : undefined];
  }));
}

/** The published bundles are where they were: byte for byte, and the very same file (never replaced). */
function bundlesKept(label: string, home: string, ready: Prepared, inodes: Map<number, number | undefined>): void {
  for (const [n, bundle] of ready.bundles) {
    const file = path.join(callDir(home, n), LOCAL_BUNDLE_FILE);
    expect(existsSync(file), `${label}: call ${n}'s published bundle`).toBe(true);
    expect(sha256Hex(readFileSync(file)), `${label}: call ${n}'s published bundle`).toBe(bundle.sha256);
    expect(statSync(file).ino, `${label}: call ${n}'s published bundle is the same file`).toBe(inodes.get(n));
  }
}

/**
 * The command killed at step `k` of `sc` in `task`'s home, then run again in a fresh process. `twin` is the twin's
 * final snapshot. Everything listed in Q-10 is asserted right after the kill, then after the retry.
 */
async function killAndRetry(sc: Scenario, task: string, k: number, ready: Prepared, twin: Record<string, string>): Promise<void> {
  const home = homeOf(task);
  const step = sc.steps[k]!;
  const label = `${sc.name}, killed at ${step.point} (${task})`;
  const inodes = bundleInodes(home, ready);
  const dir = freshPauseDir();
  const proc = startCommand(task, { pauseAt: step.point, pauseDir: dir, ...(sc.now === undefined ? {} : { now: sc.now }) });
  await pausedAt(proc, step.point, dir);
  await killProcess(proc);
  noNetwork();

  // ---- Immediately after the kill, before anything else runs. ----
  const atKill = snapshot(home);
  // Which protected records changed: exactly those the steps up to this one publish.
  expectChanges(label, ready.before, atKill, sc.steps.slice(0, k + 1).flatMap((done) => done.effects), true);
  // The block stands: the marker exists and the home refuses a new paid call.
  expect(existsSync(markerOf(home)), `${label}: the marker`).toBe(true);
  expect(await w.transport(home).reserve(), label).toEqual(REFUSED);
  // Each call's state is the one the steps up to here give it.
  for (const n of callsOf(home)) {
    const published = sc.steps.slice(0, k + 1).filter((done) => done.state?.[0] === n).at(-1)?.state?.[1];
    expect(sessionOf(home, n)?.state ?? "none", `${label}: call ${n}'s state`).toBe(published ?? ready.states.get(n));
  }
  // Retention at this instant: a call's run entries are gone once its step removed them; the one committed output of
  // a call that may still be proved is kept byte for byte (checked by the diff above); plaintext only where run
  // directories are still allowed to be, and those exist only while the marker blocks the home.
  const allowedDirs: string[] = [];
  for (const n of callsOf(home)) {
    const removedAt = sc.steps.findIndex((done) => done.removes === n);
    const kept = sc.kept.get(n);
    const expected = removedAt >= 0 && removedAt <= k ? (kept === undefined ? [] : [kept]) : [...(ready.runDirs.get(n) ?? [])];
    expect(runDirsOf(home, n), `${label}: call ${n}'s run directories`).toEqual(expected);
    for (const name of expected) allowedDirs.push(path.join("calls", String(n), name));
  }
  // The plaintext scan runs over the CANONICAL home (the main task's home is a symbolic link, which the scan does not
  // follow): exactly the prepared plaintext files that lie in a run directory still allowed now, and no other.
  const within = (file: string): boolean => allowedDirs.some((allowed) => file.startsWith(`${allowed}${path.sep}`));
  expect(plaintextOf(home), `${label}: the plaintext files`).toEqual(ready.plaintext.filter(within));
  for (const [n, kept] of sc.kept) expect(plaintextOf(home).some((file) => file.startsWith(`${path.join("calls", String(n), kept)}${path.sep}`)), `${label}: call ${n}'s kept output holds its plaintext`).toBe(true);
  // No published bundle was removed or rewritten.
  bundlesKept(label, home, ready, inodes);
  // The dead command's locks: every one names it.
  commandLocksHeldBy(home, proc.pid);
  // Resolution records published so far, to compare after the retry.
  const records = new Map<number, { bytes: Buffer; ino: number }>();
  for (const n of callsOf(home)) {
    const file = path.join(callDir(home, n), CLEANUP_RESOLUTION_FILE);
    if (existsSync(file)) records.set(n, { bytes: readFileSync(file), ino: statSync(file).ino });
  }

  // ---- The command again, in a fresh process: it takes the dead command's locks over and completes. ----
  const again = await command(task, sc.now);
  expect(again, label).toEqual({ exit: 0, lines: [RESOLVED, ...retryLines(sc, k).slice(1)] });
  // Exactly one takeover line per lock-module lock the dead command held — the data directory's, the hire's, the
  // planner's and every call's decision lock — each naming the dead command; none for the session locks.
  expect(lastTakeovers, label).toEqual(ownerLocks(task).map(({ kind }) => takeoverLine(kind, proc.pid)));
  commandLocksReleased(home, proc.pid);
  // A later run finds nothing to take over: no takeover line (`command` checks it), nothing to resolve (the homes of
  // the data directory still quarantined — other copies of this matrix — are listed after that line).
  expect(takeoversDue(task), label).toEqual([]);
  const later = await command(task, sc.now);
  expect(lastTakeovers, label).toEqual([]);
  expect(later.exit, label).toBe(4);
  expect(later.lines[0], label).toBe("nothing to resolve");
  for (const line of later.lines.slice(1)) expect(line, label).toMatch(/^quarantined: task-[a-z0-9-]+$/);
  // A resolution record is never replaced: the same file, byte for byte.
  for (const [n, record] of records) {
    const file = path.join(callDir(home, n), CLEANUP_RESOLUTION_FILE);
    expect(readFileSync(file).equals(record.bytes), `${label}: call ${n}'s resolution record`).toBe(true);
    expect(statSync(file).ino, `${label}: call ${n}'s resolution record`).toBe(record.ino);
  }
  bundlesKept(label, home, ready, inodes);
  expect(existsSync(markerOf(home)), `${label}: the marker after the retry`).toBe(false);
  expect(await w.transport(home).reserve(), label).toEqual({ ok: true });
  // The state an uninterrupted run reaches, byte for byte.
  expect(snapshot(home), `${label}: the final state equals the twin's`).toEqual(twin);
}

/**
 * Copies the prepared home (byte for byte) into another task of the data directory — without its lock paths, so that
 * this file creates no lock path anywhere: the command makes them at first use (lock maintenance), and every lock it
 * holds when it is killed is its own. `prove.lock` is copied: it is read by the preflight, never taken.
 */
function copyHome(task: string): void {
  mkdirSync(path.join(dataDir, "tasks", task), { recursive: true, mode: 0o700 });
  cpSync(w.home, homeOf(task), { recursive: true, filter: (source) => !allowedToDiffer(path.relative(w.home, source)) });
}

interface Matrix {
  readonly sc: Scenario;
  readonly twinTask: string;
  readonly kills: readonly { readonly point: string; readonly task: string }[];
}

/**
 * The homes of one scenario's matrix, copied from the prepared home BEFORE any command runs: the twin, and one home
 * per kill point (`main`: the prepared home itself, killed last).
 */
function copies(sc: Scenario, ready: Prepared, kills: readonly { readonly point: string; readonly main?: boolean }[]): Matrix {
  const slug = (point: string): string => point.replace(/^rq_/, "").replace(/_/g, "-");
  const twinTask = `task-${sc.name}-twin`;
  copyHome(twinTask);
  const plan = kills.map((kill) => ({ point: kill.point, task: kill.main === true ? MAIN : `task-${sc.name}-${slug(kill.point)}` }));
  for (const kill of plan) if (kill.task !== MAIN) copyHome(kill.task);
  for (const task of [twinTask, ...plan.map((kill) => kill.task)]) expect(snapshot(homeOf(task)), task).toEqual(ready.before);
  return { sc, twinTask, kills: [...plan.filter((kill) => kill.task !== MAIN), ...plan.filter((kill) => kill.task === MAIN)] };
}

/** The matrix of one scenario: the twin runs without a kill; each listed step is killed in its own home. Returns the twin's final snapshot. */
async function matrix(m: Matrix, ready: Prepared): Promise<Record<string, string>> {
  const { sc, twinTask } = m;
  const plan = m.kills;
  const twinRun = await command(twinTask, sc.now);
  expect(twinRun, `${sc.name}: the twin`).toEqual({ exit: 0, lines: sc.twinLines });
  const twin = snapshot(homeOf(twinTask));
  expectChanges(`${sc.name}: the twin`, ready.before, twin, [...sc.steps.flatMap((step) => step.effects), ...sc.final], sc.final.includes(theMarker));
  expect(existsSync(markerOf(homeOf(twinTask)))).toBe(false);
  for (const kill of plan) {
    const k = sc.steps.findIndex((step) => step.point === kill.point);
    expect(k, kill.point).toBeGreaterThanOrEqual(0);
    await killAndRetry(sc, kill.task, k, ready, twin);
  }
  return twin;
}

/** What the relay and the Router double saw of the calls given: attach requests and view reads, purchases. */
function wire(calls: readonly number[]): Record<string, unknown> {
  const of = (n: number) => w.relay.requests.filter((request) => (request.kind === "attach" || request.kind === "view") && request.line.includes(`${SESSION_PATH_PREFIX}${paymentOf(n)} `)).map((request) => request.kind);
  return Object.fromEntries(calls.map((n) => [n, { requests: of(n), purchases: w.purchased.filter((id) => id === paymentOf(n)).length }]));
}
function totals(): { quote: number; sign: number; purchased: number; accepts: number; sessions: number; proves: number; attest: number } {
  return { quote: w.r.router.counts.quote, sign: w.r.router.counts.sign, purchased: w.purchased.length, accepts: w.verifier.accepts, sessions: w.starts("executor-session").length, proves: w.starts("executor-prove").length, attest: w.r.router.counts.attest };
}

/** After the resolution: the requester plans a NEW call normally — one quote, one signature, one purchase, one session, verified. */
async function newCallPlanned(n: number): Promise<void> {
  const was = totals();
  const known = [...w.purchased];
  const planner = startDaemon("plan", { callNumber: n });
  const out = await planner.result;
  expect(out["plan"]).toMatchObject({ ok: true });
  expect(out["verify"]).toMatchObject({ ok: true, verdict: { verified: true, unverifiedReason: null } });
  expect(w.purchased).toHaveLength(known.length + 1);
  expect(known).not.toContain(w.purchased.at(-1));
  expect(w.purchased.at(-1)).toBe(paymentOf(n));
  expect(totals()).toEqual({ ...was, quote: was.quote + 1, sign: was.sign + 1, purchased: was.purchased + 1, accepts: was.accepts + 1, sessions: was.sessions + 1, proves: was.proves + 1, attest: was.attest + 1 });
  expect(w.relay.requests.filter((request) => request.kind === "attach" && request.line.includes(`${SESSION_PATH_PREFIX}${paymentOf(n)} `))).toHaveLength(1);
  expect(w.session(n)?.state).toBe("bundle_ready");
  expect(runDirsOf(w.home, n)).toEqual([]);
}

/** Nothing of this world is alive any more (every leftover was ended by hand; every requester and command ended). */
async function nothingAlive(): Promise<void> {
  await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of this world", 30_000);
}

// ---------------------------------------------------------------------------------------------------------------
// The pause points exist as named
// ---------------------------------------------------------------------------------------------------------------

describe("Q-10: the pause points this file kills at are the transport's", () => {
  it("every point used below is one of QUARANTINE_PAUSE_POINTS (per call: <name>_call_<n>)", () => {
    const used = ["re_after_cleanup_marker", "rq_after_c0", "rq_after_c1_call_1", "rq_after_c2_call_1", "rq_after_c3_call_1", "rq_h_after_state_call_1", "rq_after_h_call_1", "rq_before_c4"];
    for (const point of used) expect(QUARANTINE_PAUSE_POINTS.some((name) => point === name || point.startsWith(`${name}_call_`)), point).toBe(true);
    expect([...QUARANTINE_PAUSE_POINTS].sort()).toEqual(["re_after_cleanup_marker", "rq_after_c0", "rq_after_c1", "rq_after_c2", "rq_after_c3", "rq_after_h", "rq_before_c4", "rq_h_after_state"]);
  });

  it("the network guard of the command's process sees and refuses every way out (its positive twin: \"nothing recorded\" below means nothing was attempted)", async () => {
    const probe = startResolver({ dataDir, taskId: MAIN, netFile, probe: true });
    resolvers.push(probe);
    const end = await probe.exited;
    expect(end.code, probe.output()).toBe(0);
    const families = ["fetch", "WebSocket", "net.connect", "net.createConnection", "net.Socket.connect", "tls.connect", "http.request", "http.get", "https.request", "https.get", "http2.connect", "dgram.createSocket", "dns.lookup", "dns.resolveMx", "dns.Resolver.resolveNs", "dns.promises.lookup", "dns.promises.resolveMx", "dns.promises.Resolver.resolveNs"];
    expect(probe.lines()).toEqual([...families.map((family) => `${family}: refused`), "dns unguarded: none"]);
    // One record per attempt, each naming the guard that refused it.
    expect(readFileSync(netFile, "utf8").split("\n").filter((line) => line.length > 0)).toEqual(families);
    rmSync(netFile);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A: two closing calls and a call that can still prove
// ---------------------------------------------------------------------------------------------------------------

describe("Q-10 A: two calls that ended unconfirmed (real leftovers) and a held-back call that can still prove", () => {
  it(
    "killed after C0, after C1/C2/C3 of each closing call, after H, before C4 (and, past the attest deadline, between H's state and its removal): blocked at every instant, exactly the step's records changed, the committed output kept; a fresh run takes the locks over and reaches the twin's state; then the call proves and verifies and a NEW call is planned normally",
    async () => {
      rpc = await startRpc(w);
      // Calls 1 and 2: a session group left with a member without the token; call 3: committed output, nothing proved.
      const leftovers = [await sessionLeftover(1), await sessionLeftover(2)];
      await sessionDone(3);
      // Restarted requesters resume calls 1 and 2: each writes the marker and its call's state itself.
      await quarantinedByResume(1);
      await quarantinedByResume(2);
      expect(w.session(3)?.state).toBe("session_done");
      expect(verdictLines()).toEqual([]);
      const now = w.r.clock;
      expect(now).toBeLessThan(returnBundleBy(3));

      // A quarantine made by a real leftover process stays unconfirmed while it lives: nothing is changed.
      const untouched = snapshot(w.home);
      expect(await command(MAIN, now)).toEqual({ exit: 1, lines: [`unconfirmed — process group ${leftovers[0]} could not be confirmed gone; ${NO_CHANGE}`] });
      expect(snapshot(w.home)).toEqual(untouched);
      for (const pgid of leftovers) expect((await groupMembers(pgid)).length).toBeGreaterThan(0);
      // The person ends the leftovers by hand.
      for (const pgid of leftovers) await endByHand(pgid);
      await nothingAlive();

      const ready = prepared(w.home);
      const keptDir = runDirsOf(w.home, 3)[0]!;
      // The scan is not vacuous: the retained output of call 3 holds the plaintext marker (found through the canonical
      // path of the main task's home, which is a symbolic link).
      expect(ready.plaintext.some((file) => file.startsWith(`${path.join("calls", "3", keptDir)}${path.sep}`))).toBe(true);
      expect(plaintextOf(homeOf(MAIN))).toEqual(ready.plaintext);
      expect(ready.runDirs.get(1)!.length).toBeGreaterThan(0);
      expect(ready.runDirs.get(2)!.length).toBeGreaterThan(0);
      const closing = (n: number): Step[] => [
        { point: `rq_after_c1_call_${n}`, effects: [resolutionRecord(n)] },
        { point: `rq_after_c2_call_${n}`, effects: [runEntries(n, true)], removes: n },
        { point: `rq_after_c3_call_${n}`, effects: [stateWrite(n)], state: [n, "failed:cleanup_resolved"] },
      ];
      const scenario: Scenario = {
        name: "a",
        now,
        steps: [{ point: "rq_after_c0", effects: [] }, ...closing(1), ...closing(2), { point: "rq_after_h_call_3", effects: [runEntries(3, false, keptDir)] }, { point: "rq_before_c4", effects: [] }],
        final: [theMarker],
        twinLines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)", left(3, "session_done")],
        heldBack: new Map([[3, "session_done"]]),
        kept: new Map([[3, keptDir]]),
      };
      // The same prepared home with the clock at call 3's attest deadline: H publishes the state FIRST, then removes.
      const expired: Scenario = {
        ...scenario,
        name: "a-expired",
        now: returnBundleBy(3),
        steps: [
          ...scenario.steps.slice(0, 7),
          { point: "rq_h_after_state_call_3", effects: [stateWrite(3)], state: [3, "failed:attest_deadline_passed"] },
          { point: "rq_after_h_call_3", effects: [runEntries(3, true)], removes: 3 },
          { point: "rq_before_c4", effects: [] },
        ],
        twinLines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)", "call 3: output no longer allowed was removed (failed:attest_deadline_passed)"],
        heldBack: new Map([[3, "failed:attest_deadline_passed"]]),
        kept: new Map(),
      };
      const atDeadline = copies(expired, ready, [{ point: "rq_h_after_state_call_3" }, { point: "rq_after_h_call_3" }]);
      const inTime = copies(scenario, ready, [
        { point: "rq_after_c0" },
        { point: "rq_after_c1_call_1" },
        { point: "rq_after_c2_call_1" },
        { point: "rq_after_c3_call_1", main: true },
        { point: "rq_after_c1_call_2" },
        { point: "rq_after_c2_call_2" },
        { point: "rq_after_c3_call_2" },
        { point: "rq_after_h_call_3" },
        { point: "rq_before_c4" },
      ]);
      await matrix(atDeadline, ready);
      const twin = await matrix(inTime, ready);
      // The twin: the closed calls hold no run directory; the call that can still prove has exactly its output.
      expect(twin[path.join("calls", "3", keptDir)]).toBe("directory");
      expect(Object.keys(twin).filter((key) => /^calls\/[12]\/executor-run-/.test(key))).toEqual([]);

      // ---- After the resolution: the requester continues by 5.5. ----
      expect(await command(MAIN, now)).toEqual({ exit: 4, lines: ["nothing to resolve"] });
      const closedBefore = wire([1, 2]);
      const was = totals();
      // Call 3 proves and verifies, with the output the command kept.
      const resumer = startDaemon("resume", { callNumber: 3 });
      const resumed = await resumer.result;
      expect(resumed["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(resumed["verify"]).toMatchObject({ ok: true, verdict: { verified: true, unverifiedReason: null } });
      expect(w.session(3)).toMatchObject({ state: "bundle_ready", prove: { attempts: 1 } });
      expect(totals()).toEqual({ ...was, proves: was.proves + 1, attest: was.attest + 1 });
      // The closed calls get their not-verified verdicts; nothing is sent, started, attached or proved for them.
      for (const n of [1, 2]) {
        const verifier = startDaemon("verify", { callNumber: n });
        const out = await verifier.result;
        expect(out["verify"]).toMatchObject({ ok: true, verdict: { verified: false } });
        expect(String((out["verify"] as { verdict: { unverifiedReason: string } }).verdict.unverifiedReason)).toContain("cleanup_resolved");
      }
      expect(totals()).toEqual({ ...was, proves: was.proves + 1, attest: was.attest + 1 });
      await newCallPlanned(4);
      expect(wire([1, 2])).toEqual(closedBefore);
      for (const n of [1, 2]) expect(w.r.router.attested.has(paymentOf(n))).toBe(false);
      expect(w.purchased.slice(0, 3)).toEqual([paymentOf(1), paymentOf(2), paymentOf(3)]);
      await nothingAlive();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// B: a quarantine with no marker; held-back calls past their attempts, decided, and published; a closing call whose
// published bundle matches its recorded digest
// ---------------------------------------------------------------------------------------------------------------

describe("Q-10 B: no marker (removed by hand); held back: attempts exhausted, decided, published; closing: one without a bundle, one with a bundle matching its recorded digest", () => {
  it(
    "killed at every step from C0 (the marker made first) through both closings, both H state writes and removals, the published call's H, and before C4: blocked at every instant, no published bundle removed or rewritten, the state before the removal; a fresh run reaches the twin's state; then the restored call verifies and a NEW call is planned normally",
    async () => {
      rpc = await startRpc(w);
      // Call 1: two prove attempts, each killed after its counter and identity are durable (the prover never ran).
      let dir = freshPauseDir();
      let proc = startDaemon("plan", { callNumber: 1, pauseAt: "re_after_prove_identity", pauseDir: dir });
      await pausedAt(proc, "re_after_prove_identity", dir);
      expect(w.session(1)).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      let prover = w.session(1)!.prove!.supervisor!.pgid;
      await killProcess(proc);
      await groupGone(prover, "the first gated prover's end");
      dir = freshPauseDir();
      proc = startDaemon("verify", { callNumber: 1, pauseAt: "re_after_prove_identity", pauseDir: dir });
      await pausedAt(proc, "re_after_prove_identity", dir);
      expect(w.session(1)).toMatchObject({ state: "session_done", prove: { attempts: 2 } });
      prover = w.session(1)!.prove!.supervisor!.pgid;
      await killProcess(proc);
      await groupGone(prover, "the second gated prover's end");
      expect(w.starts("executor-prove")).toEqual([]);
      // Call 2: committed output, attempts and time left (decided below, after the last requester run: a planning
      // requester's sweep would clean a decided call).
      await sessionDone(2);
      // Call 3: proved and published; the requester killed before the run directory's removal.
      await bundleReadyLeft(3);
      // Call 4: a session group left with a member without the token (a real leftover).
      const leftover = await sessionLeftover(4);
      // Call 5: proved and published, like call 3.
      await bundleReadyLeft(5);
      // A restarted requester quarantines call 4 itself (marker, then state).
      await quarantinedByResume(4);
      // Call 5 into the quarantine at `bundle_ready`: the product's resume (`resumeSession`, the real transport, in this
      // process) with ONE injection, the recovery check's answer "ambiguous". A real leftover cannot produce this
      // shape: a prover that leaves a member behind never publishes (its supervisor does not confirm the group empty),
      // and the session's own end check quarantines before any proof. The state is overwritten; the bundle and its
      // recorded digest stay (finding 1 of the specification: `#unconfirmed` overwrites also `bundle_ready`).
      const published5 = w.session(5)!.bundleSha256;
      expect(await resumeSession(w.home, 5, w.transport(w.home, { confirmGone: async () => "ambiguous" }))).toBe("cleanup_unconfirmed");
      expect(w.session(5)).toMatchObject({ state: "failed:cleanup_unconfirmed", bundleSha256: published5 });
      expect(sha256Hex(readFileSync(path.join(callDir(w.home, 5), LOCAL_BUNDLE_FILE)))).toBe(published5);
      // Call 2 DECIDED: a requester recorded its verdict (the product's own `recordUnverified`, in this process) and
      // died before any cleanup. No pause point lies between a verdict line and its cleanup, so this is a step of the
      // preparation not made by a killed requester process.
      expect(w.session(2)?.state).toBe("session_done");
      expect(runDirsOf(w.home, 2)).toHaveLength(1);
      expect(recordUnverified({ home: w.home, callNumber: 2 }, "worker_gone", w.r.now)).toMatchObject({ ok: true });
      expect(verdictLines().map((line) => ("callNumber" in line ? line.callNumber : -1))).toEqual([2]);
      expect(w.session(2)?.state).toBe("session_done");
      // The marker removed by hand: the quarantine now exists only as call states — and still blocks.
      rmSync(markerOf(w.home));
      expect(await w.transport(w.home).reserve()).toEqual(REFUSED);
      expect(existsSync(markerOf(w.home))).toBe(false);
      const now = w.r.clock;
      expect(now).toBeLessThan(returnBundleBy(2));

      // While the leftover lives: unconfirmed, and nothing changed — in particular no marker was written.
      const untouched = snapshot(w.home);
      expect(await command(MAIN, now)).toEqual({ exit: 1, lines: [`unconfirmed — process group ${leftover} could not be confirmed gone; ${NO_CHANGE}`] });
      expect(snapshot(w.home)).toEqual(untouched);
      await endByHand(leftover);
      await nothingAlive();

      const ready = prepared(w.home);
      expect([...ready.bundles.keys()]).toEqual([3, 5]);
      // The scan is not vacuous: the committed outputs of calls 1 and 2 hold the plaintext marker.
      for (const n of [1, 2]) expect(ready.plaintext.some((file) => file.startsWith(`${path.join("calls", String(n), "executor-run-")}`)), `call ${n}`).toBe(true);
      expect(plaintextOf(homeOf(MAIN))).toEqual(ready.plaintext);
      for (const n of [1, 2, 3, 4, 5]) expect(ready.runDirs.get(n)!.length, `call ${n}`).toBeGreaterThan(0);
      const closing = (n: number, destination: string): Step[] => [
        { point: `rq_after_c1_call_${n}`, effects: [resolutionRecord(n)] },
        { point: `rq_after_c2_call_${n}`, effects: [runEntries(n, true)], removes: n },
        { point: `rq_after_c3_call_${n}`, effects: [stateWrite(n)], state: [n, destination] },
      ];
      const scenario: Scenario = {
        name: "b",
        now,
        steps: [
          // C0: the quarantine had no marker; it is written FIRST, before any other change (CR-15).
          { point: "rq_after_c0", effects: [theMarker] },
          ...closing(4, "failed:cleanup_resolved"),
          ...closing(5, "bundle_ready"),
          { point: "rq_h_after_state_call_1", effects: [stateWrite(1)], state: [1, "failed:prove_failed"] },
          { point: "rq_after_h_call_1", effects: [runEntries(1, true)], removes: 1 },
          { point: "rq_h_after_state_call_2", effects: [stateWrite(2)], state: [2, "failed:call_decided"] },
          { point: "rq_after_h_call_2", effects: [runEntries(2, true)], removes: 2 },
          { point: "rq_after_h_call_3", effects: [runEntries(3, true)], removes: 3 },
          { point: "rq_before_c4", effects: [] },
        ],
        // The marker did not exist before and does not afterwards.
        final: [],
        twinLines: [
          RESOLVED,
          "call 1: output no longer allowed was removed (failed:prove_failed)",
          "call 2: output no longer allowed was removed (failed:call_decided)",
          "call 3: output no longer allowed was removed (bundle_ready)",
          "call 4: closed (failed:cleanup_resolved)",
          "call 5: closed (bundle_ready)",
        ],
        heldBack: new Map([
          [1, "failed:prove_failed"],
          [2, "failed:call_decided"],
          [3, "bundle_ready"],
        ]),
        kept: new Map(),
      };
      const twin = await matrix(
        copies(scenario, ready, [
          ...scenario.steps.map((step) => ({ point: step.point })).filter((kill) => kill.point !== "rq_after_c2_call_5"),
          { point: "rq_after_c2_call_5", main: true },
        ]),
        ready,
      );
      // The twin: the closing call with the matching bundle is `bundle_ready` again; its resolution record names it.
      const record5 = JSON.parse(readFileSync(path.join(homeOf("task-b-twin"), "calls", "5", CLEANUP_RESOLUTION_FILE), "utf8")) as Record<string, unknown>;
      expect(record5).toMatchObject({ source: "failed:cleanup_unconfirmed", destination: "bundle_ready", bundle: { present: true, sha256: published5, classification: "matches_recorded_digest" } });
      expect(Object.keys(twin).filter((key) => key.includes("executor-run-"))).toEqual([]);

      // ---- After the resolution: the requester continues by 5.5. ----
      expect(await command(MAIN, now)).toEqual({ exit: 4, lines: ["nothing to resolve"] });
      const closedBefore = wire([4, 5]);
      const was = totals();
      // The restored call is verified by the existing path with the bundle it had: an attest, no new proof.
      const verifier = startDaemon("verify", { callNumber: 5 });
      expect((await verifier.result)["verify"]).toMatchObject({ ok: true, verdict: { verified: true, unverifiedReason: null } });
      expect(w.r.router.attested.get(paymentOf(5))).toBe(published5);
      // The closed call without a bundle gets its not-verified verdict; nothing is sent for it.
      const closer = startDaemon("verify", { callNumber: 4 });
      const closed = (await closer.result)["verify"] as { ok: boolean; verdict: { verified: boolean; unverifiedReason: string } };
      expect(closed).toMatchObject({ ok: true, verdict: { verified: false } });
      expect(closed.verdict.unverifiedReason).toContain("cleanup_resolved");
      expect(totals()).toEqual({ ...was, attest: was.attest + 1 });
      await newCallPlanned(6);
      expect(wire([4, 5])).toEqual(closedBefore);
      expect(w.r.router.attested.has(paymentOf(4))).toBe(false);
      await nothingAlive();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// C: the requester killed between the marker and the state (`re_after_cleanup_marker`)
// ---------------------------------------------------------------------------------------------------------------

describe("Q-10 C: the requester killed between writing the marker and writing the call's state", () => {
  it(
    "while that requester is alive the command answers 3 and changes nothing; killed, the marker names a call still at gate_opened; with the leftover alive 1; ended by hand, the command (the toolkit's own main) killed after C0, after H and before C4 each completes on a fresh run, the call left with no run directory at once; the restarted requester ends the call by 5.5 and plans a NEW call normally",
    async () => {
      rpc = await startRpc(w);
      const leftover = await sessionLeftover(1);
      const dir = freshPauseDir();
      const writer = startDaemon("resume_only", { callNumber: 1, pauseAt: "re_after_cleanup_marker", pauseDir: dir });
      await pausedAt(writer, "re_after_cleanup_marker", dir);
      expect(existsSync(markerOf(w.home))).toBe(true);
      expect(w.session(1)?.state).toBe("gate_opened");
      // The command while a requester process is alive (it holds the call's locks): 3, nothing changed.
      const live = snapshot(w.home);
      expect(await command(MAIN)).toEqual({ exit: 3, lines: [LOCKED] });
      expect(snapshot(w.home)).toEqual(live);
      await killProcess(writer);
      // Immediately after that kill: the marker stands, the call is in its earlier state with its run directory.
      expect(snapshot(w.home)).toEqual(live);
      expect(JSON.parse(readFileSync(markerOf(w.home), "utf8"))).toMatchObject({ callNumber: 1 });
      expect(w.session(1)?.state).toBe("gate_opened");
      expect(runDirsOf(w.home, 1)).toHaveLength(1);
      expect(await w.transport(w.home).reserve()).toEqual(REFUSED);
      // The leftover alive: unconfirmed (the dead writer's locks are taken over first), nothing changed.
      expect(await command(MAIN)).toEqual({ exit: 1, lines: [`unconfirmed — process group ${leftover} could not be confirmed gone; ${NO_CHANGE}`] });
      expect(snapshot(w.home)).toEqual(live);
      await endByHand(leftover);
      await nothingAlive();

      const ready = prepared(w.home);
      const scenario: Scenario = {
        name: "c",
        steps: [
          { point: "rq_after_c0", effects: [] },
          { point: "rq_after_h_call_1", effects: [runEntries(1, true)], removes: 1 },
          { point: "rq_before_c4", effects: [] },
        ],
        final: [theMarker],
        twinLines: [RESOLVED, "call 1: output no longer allowed was removed (gate_opened)"],
        heldBack: new Map([[1, "gate_opened"]]),
        kept: new Map(),
      };
      await matrix(copies(scenario, ready, [{ point: "rq_after_c0" }, { point: "rq_after_h_call_1", main: true }, { point: "rq_before_c4" }]), ready);

      // ---- After the resolution: the restarted requester continues by 5.5 (gate_opened: never run again). ----
      expect(await command(MAIN)).toEqual({ exit: 4, lines: ["nothing to resolve"] });
      const before = wire([1]);
      const was = totals();
      const resumer = startDaemon("resume", { callNumber: 1 });
      const resumed = await resumer.result;
      expect(resumed["verify"]).toMatchObject({ ok: true, verdict: { verified: false } });
      expect(String((resumed["verify"] as { verdict: { unverifiedReason: string } }).verdict.unverifiedReason)).toContain("session_interrupted");
      expect(w.session(1)?.state).toBe("failed:session_interrupted");
      expect(totals()).toEqual(was);
      expect(wire([1])).toEqual(before);
      await newCallPlanned(2);
      expect(wire([1])).toEqual(before);
      await nothingAlive();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// D: the abandoned prover — the marker written by a prove-lock takeover, no call state changed
// ---------------------------------------------------------------------------------------------------------------

/**
 * The Router double and the clock over loopback HTTP, as `startRpc` of the harness serves them, with one addition:
 * while `hold` is set, a `sleep` is never answered (the requester waits there until it is killed). It is the readiness
 * signal of scenario D: the requester has reached its first pause in the verification loop, after its collection.
 */
async function startHoldingRpc(world: E1World): Promise<Rpc & { hold: boolean; held: number }> {
  const router = world.r.router as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
  const pending: ServerResponse[] = [];
  const state = { hold: false, held: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const op = (req.url ?? "/").slice(1);
        const args = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") as Record<string, unknown> | null;
        let body: { clock: number; value?: unknown; thrown?: string };
        try {
          let value: unknown = null;
          if (op === "sleep") {
            if (state.hold) {
              state.held += 1;
              pending.push(res);
              return;
            }
            world.r.clock += Math.max(Number(args?.["ms"] ?? 0), 1);
          } else if (op === "router/status") value = await router["status"]!(String(args?.["paymentId"]), String(args?.["ownerKey"]));
          else if (["router/privateQuote", "router/privatePurchase", "router/privateAttest", "router/privateRecord", "router/signInbound"].includes(op)) value = await router[op.slice("router/".length)]!(args);
          else if (op !== "clock") throw new Error(`unknown rpc ${op}`);
          body = { clock: world.r.clock, value };
        } catch (error) {
          body = { clock: world.r.clock, thrown: error instanceof Error ? error.message : String(error) };
        }
        const bytes = Buffer.from(JSON.stringify(body));
        res.writeHead(200, { "content-type": "application/json", "content-length": String(bytes.length) });
        res.end(bytes);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    get hold() {
      return state.hold;
    },
    set hold(value: boolean) {
      state.hold = value;
    },
    get held() {
      return state.held;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of pending.splice(0)) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("Q-10 D: the abandoned prover (the marker written by the next prove-lock takeover; no state changed)", () => {
  it(
    "the prover's call keeps exactly its committed output immediately after every kill (after C0, after each H, before C4) and after the fresh run; the twin agrees; both calls then prove and verify, and a NEW call is planned normally",
    async () => {
      const holding = await startHoldingRpc(w);
      rpc = holding;
      await sessionDone(1);
      // Call 2: its prover runs with a descendant that does not carry the token; the prover's leader is killed by
      // hand, then the requester. The home's prove lock names the dead process and its run.
      w.control({ prove: { sleepMs: 60_000, childSleepMs: 60_000 } });
      const dir = freshPauseDir();
      const proving = startDaemon("plan", { callNumber: 2, pauseAt: "re_during_prove", pauseDir: dir });
      await pausedAt(proving, "re_during_prove", dir);
      await waitFor(() => w.starts("executor-prove").length === 1, "the prover's start", 30_000);
      const identity = w.session(2)!.prove!.supervisor!;
      w.groups.push(identity.pgid);
      await waitFor(async () => (await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token)), "the prover's descendant", 30_000);
      expect(alive(identity.pgid)).toBe(true);
      process.kill(identity.pgid, "SIGKILL");
      await waitFor(async () => !(await groupMembers(identity.pgid)).some((entry) => entry.pid === identity.pgid), "the prove supervisor's end", 30_000);
      await killProcess(proving);
      w.control();
      expect(JSON.parse(readFileSync(path.join(w.home, PROVE_LOCK_FILE), "utf8"))).toMatchObject({ pid: proving.pid, callNumber: 2, run: { pgid: identity.pgid, token: identity.token } });
      expect(w.session(2)).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      expect(existsSync(markerOf(w.home))).toBe(false);

      // Another requester verifies call 1: its takeover of the prove lock finds the dead owner's run not confirmed
      // gone, writes the marker for call 2 and changes no state. It is killed while it waits to ask again.
      holding.hold = true;
      const verifier = startDaemon("verify", { callNumber: 1 });
      await waitFor(() => {
        if (verifier.ended()) throw new Error(`the verifier ended: ${verifier.output().slice(-3000)}`);
        return holding.held > 0 && existsSync(markerOf(w.home));
      }, "the marker of the abandoned prover's call", 60_000);
      expect(JSON.parse(readFileSync(markerOf(w.home), "utf8"))).toMatchObject({ callNumber: 2 });
      expect(w.session(1)?.state).toBe("session_done");
      expect(w.session(1)?.prove).toBeUndefined();
      expect(w.session(2)).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      expect(verdictLines()).toEqual([]);
      await killProcess(verifier);
      holding.hold = false;
      const now = w.r.clock;
      for (const n of [1, 2]) expect(now).toBeLessThan(returnBundleBy(n));

      const untouched = snapshot(w.home);
      expect(await command(MAIN, now)).toEqual({ exit: 1, lines: [`unconfirmed — process group ${identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
      expect(snapshot(w.home)).toEqual(untouched);
      await endByHand(identity.pgid);
      await nothingAlive();

      const ready = prepared(w.home);
      const kept1 = ready.runDirs.get(1)![0]!;
      const kept2 = ready.runDirs.get(2)![0]!;
      expect(ready.runDirs.get(1)).toEqual([kept1]);
      expect(ready.runDirs.get(2)).toEqual([kept2]);
      expect(kept2).toBe(`executor-run-${identity.token}`);
      // The scan is not vacuous: both retained outputs hold the plaintext marker.
      for (const [n, kept] of [
        [1, kept1],
        [2, kept2],
      ] as const)
        expect(ready.plaintext.some((file) => file.startsWith(`${path.join("calls", String(n), kept)}${path.sep}`)), `call ${n}`).toBe(true);
      expect(plaintextOf(homeOf(MAIN))).toEqual(ready.plaintext);
      const scenario: Scenario = {
        name: "d",
        now,
        steps: [
          { point: "rq_after_c0", effects: [] },
          { point: "rq_after_h_call_1", effects: [runEntries(1, false, kept1)] },
          { point: "rq_after_h_call_2", effects: [runEntries(2, false, kept2)] },
          { point: "rq_before_c4", effects: [] },
        ],
        final: [theMarker],
        twinLines: [RESOLVED, left(1, "session_done"), left(2, "session_done")],
        heldBack: new Map([
          [1, "session_done"],
          [2, "session_done"],
        ]),
        kept: new Map([
          [1, kept1],
          [2, kept2],
        ]),
      };
      await matrix(copies(scenario, ready, [{ point: "rq_after_c0" }, { point: "rq_after_h_call_1" }, { point: "rq_after_h_call_2", main: true }, { point: "rq_before_c4" }]), ready);
      expect(sessionOf(w.home, 2)).toMatchObject({ state: "session_done", prove: { attempts: 1 } });

      // ---- After the resolution: both calls prove and verify with the output the command kept. ----
      expect(await command(MAIN, now)).toEqual({ exit: 4, lines: ["nothing to resolve"] });
      const before = wire([1, 2]);
      const was = totals();
      for (const n of [1, 2]) {
        const proc = startDaemon("verify", { callNumber: n });
        expect((await proc.result)["verify"]).toMatchObject({ ok: true, verdict: { verified: true, unverifiedReason: null } });
        expect(w.session(n)?.state).toBe("bundle_ready");
      }
      expect(w.session(2)?.prove?.attempts).toBe(2);
      expect(totals()).toEqual({ ...was, proves: was.proves + 2, attest: was.attest + 2 });
      expect(wire([1, 2])).toEqual(before);
      await newCallPlanned(3);
      expect(wire([1, 2])).toEqual(before);
      await nothingAlive();
    },
    CASE_TIMEOUT_MS,
  );
});

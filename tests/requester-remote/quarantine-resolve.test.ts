/**
 * CR3: `poc quarantine-resolve` (specs/requester-quarantine-resolve.md), tests Q-1 … Q-9.
 *
 * Every case runs the command itself (`runQuarantineResolve`: the real lock module, the real transport, and — unless
 * a case says otherwise — the real recovery check and the real process list) on a data directory laid out as the
 * toolkit lays it out. The calls are real paid, finalized calls made by `planCall` against the Router and lab
 * doubles; their session states are then set as the transport would have left them.
 *
 * Failures at an exact step are injected in-process through the seams (`fsHooks`, `quarantineSeams`): an error thrown
 * at a step of the command stops it there, and the command does nothing further to any record (it has no undo), so
 * what is on disk afterwards is what a death at that step leaves — except the locks, which a real death leaves
 * behind and a fresh process takes over. Real kills of the command are task CR5 (Q-10), not this file.
 *
 * "Byte-identical" compares a digest of every file under the data directory before and after; lock directories, lock
 * files and temporary files are left out (the specification allows them to differ).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { auditTask } from "../../agents/requester/src/audit.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf, loadCall, planCall, QUARANTINE_MESSAGE, resumeCall, sessionPhase } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution, updateExecution, type RequesterTransport, type SessionProgress } from "../../agents/requester/src/transport-local.js";
import {
  CLEANUP_MARKER_FILE,
  CLEANUP_RESOLUTION_FILE,
  homeQuarantined,
  LOCAL_BUNDLE_FILE,
  presentMarkerClaim,
  PROVE_LOCK_FILE,
  QUARANTINE_PAUSE_POINTS,
  quarantineSeams,
  RequesterExecutorTransport,
  resumeSession,
  SESSION_LOCK_FILE,
  SESSION_PAUSE_POINTS,
  type MarkerClaim,
  type RequesterExecutorOptions,
} from "../../agents/requester/src/transport-requester-executor.js";
import { recordUnverified, verifyCall } from "../../agents/requester/src/verify.js";
import { parseMandate, sha256Hex } from "../../packages/protocol/src/index.js";
import { fsHooks, privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { newSupervisorToken, readBootId, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";
import { acquire, holds, type HeldLock } from "../../packages/runtime/src/owner-lock.js";
import { main, parseArgs, USAGE } from "../../packages/toolkit/src/cli.js";
import { CONFIG_VERSION } from "../../packages/toolkit/src/config.js";
import { quarantinedHomes, resolutionOutput, runQuarantineResolve, takeoverLine } from "../../packages/toolkit/src/resolve.js";
import { sessionRecorded } from "../fakes.js";
import { mandateDoc } from "../helpers.js";
import { startFrontDouble, type FrontDouble } from "./front-double.js";
import { newWorld, TARGET, type World } from "./world.js";

const FAKE = fileURLToPath(new URL("./fake-executor.mjs", import.meta.url));
const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const TASK = "task-q1";
const RESOLVED = "resolved — nothing of any recorded run of this home is alive; the block is lifted";
const INCOMPLETE = "incomplete — records were changed and the command did not finish; run it again";
const STANDS = "the block stands (the marker exists)";
const NO_CHANGE = "no protected record was changed";

let world: World;
let front: FrontDouble;
let dataDir: string;
let home: string;
let controlFile: string;
let counterFile: string;
let gone: SupervisorIdentity;
let children: ChildProcess[];
let requests: number;
let supervisors: number;
const realWrite = fsHooks.write;
const realFsyncDir = fsHooks.fsyncDir;
const realSeams = { link: quarantineSeams.link, unlink: quarantineSeams.unlink, rmdir: quarantineSeams.rmdir };

beforeEach(async () => {
  world = newWorld();
  front = await startFrontDouble();
  front.now = world.now;
  dataDir = privateDir(path.join(world.root, "data"));
  home = homeOf(TASK);
  makeHome(home);
  controlFile = path.join(world.root, "fake-control.json");
  counterFile = path.join(world.root, "fake-counter.txt");
  writeFileSync(controlFile, JSON.stringify({ counterFile, marker: "PLAINTEXT-MARKER" }));
  writePrivateJson(path.join(dataDir, "config.json"), {
    version: CONFIG_VERSION,
    witnessOrigin: front.origin,
    routerUrl: front.origin,
    fundingKeyFile: path.join(world.root, "funding.key"),
    payerAddress: world.payer,
    routerAccessFile: path.join(world.root, "access.json"),
    deliveryBin: process.execPath,
    deliverySha256: "0".repeat(64),
    srsFile: controlFile,
    witness: { routerRecipient: world.payer, executorVersion: "x", catalogueVersion: "x", seenAtMs: 1 },
  });
  // One identity of a run that is certainly gone (its group number is not in use), shared by a fixture's calls.
  gone = { pgid: 2_000_000_000, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: 1 };
  children = [];
  requests = 0;
  supervisors = 0;
  // What the real Router does when the session completes (for the one case that runs a real session).
  const status = world.router.status.bind(world.router);
  world.router.status = async (paymentId, ownerKey) => {
    if (front.counts.accepts > 0) sessionRecorded(world.router, paymentId);
    return status(paymentId, ownerKey);
  };
});
afterEach(async () => {
  fsHooks.write = realWrite;
  fsHooks.fsyncDir = realFsyncDir;
  Object.assign(quarantineSeams, realSeams);
  delete quarantineSeams.step;
  delete quarantineSeams.afterReserveRead;
  // Nothing a case started may outlive it.
  for (const child of children) {
    for (const target of [-(child.pid ?? 0), child.pid ?? 0]) {
      if (target === 0) continue;
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone, or not a group leader.
      }
    }
  }
  await front.close();
  await world.cleanup();
});

// ---------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------

function homeOf(task: string): string {
  return path.join(dataDir, "tasks", task, "requester-home");
}
function makeHome(dir: string): void {
  privateDir(dir);
  const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000, maxCalls: 16, totalMax: "190000" }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJson(path.join(dir, "mandate.json"), mandate.value);
}
const dirOf = (n: number, of = home): string => callDirOf(of, n);
const session = (n: number, of = home): SessionProgress | undefined => readExecution(dirOf(n, of))?.session;
const stateOf = (n: number): string | undefined => session(n)?.state;
const entries = (n: number, prefix: string): string[] => readdirSync(dirOf(n)).filter((entry) => entry.startsWith(prefix)).sort();
const runDirs = (n: number): string[] => entries(n, "executor-run-");
const marker = (of = home): string => path.join(of, CLEANUP_MARKER_FILE);
const bundleFile = (n: number): string => path.join(dirOf(n), LOCAL_BUNDLE_FILE);
const resolutionFile = (n: number): string => path.join(dirOf(n), CLEANUP_RESOLUTION_FILE);
const resolution = (n: number): Record<string, unknown> => JSON.parse(readFileSync(resolutionFile(n), "utf8")) as Record<string, unknown>;
const verdictLines = (): unknown[] => readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= until) throw new Error("the awaited condition did not come");
    await sleep(25);
  }
}

function options(overrides: Partial<RequesterExecutorOptions> = {}, of = home): RequesterExecutorOptions {
  return {
    home: of,
    witnessOrigin: front.origin,
    access: { principalId: "witness-judge", token: "witness-token" },
    signText: (text) => signPersonalWithKey(world.fundingKey, text),
    delivery: { file: process.execPath, prefixArgs: [FAKE], srsFile: controlFile },
    preflight: async () => ({ ok: true }),
    now: world.now,
    killGraceMs: 300,
    answerTimeoutMs: 5000,
    ...overrides,
  };
}
const transportFor = (overrides: Partial<RequesterExecutorOptions> = {}, of = home): RequesterExecutorTransport => new RequesterExecutorTransport(options(overrides, of));
/** A transport that counts and refuses every request and every process start: for "nothing is sent, nothing is started". */
const inert = (overrides: Partial<RequesterExecutorOptions> = {}): RequesterExecutorTransport =>
  transportFor({
    request: (() => {
      requests += 1;
      throw new Error("no request is expected");
    }) as unknown as NonNullable<RequesterExecutorOptions["request"]>,
    supervisor: async () => {
      supervisors += 1;
      throw new Error("no process is expected");
    },
    ...overrides,
  });
const holding = (): RequesterTransport => ({ kind: "requester-executor", witnessOrigin: front.origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) });
const plan = (transport: RequesterTransport, of = home) => planCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: of, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
/** `count` paid, finalized calls of this transport kind whose sessions were never touched. */
async function paid(count: number, of = home): Promise<void> {
  for (let n = 0; n < count; n += 1) expect(await plan(holding(), of)).toMatchObject({ ok: true, execution: "unknown" });
}
function setSession(n: number, patch: Partial<SessionProgress>, of = home): void {
  const current = readExecution(dirOf(n, of))!.session ?? { state: "prepared" as const, attachAttempts: 0 };
  updateExecution(dirOf(n, of), { session: { ...current, ...patch } }, world.now);
}
/** A run directory as an attempt leaves it; `secret`: with the session's committed output. Returns its token. */
function runDir(n: number, secret?: string): string {
  const token = newSupervisorToken();
  const dir = path.join(dirOf(n), `executor-run-${token}`);
  mkdirSync(path.join(dir, "executor", "private"), { recursive: true });
  writeFileSync(path.join(dir, "order_final.json"), "{}");
  writeFileSync(path.join(dir, "executor", "private", "secret.json"), secret ?? "{\"stray\":true}");
  return token;
}
/** `session_done` with exactly the committed output of 5.5's fifth row. */
function committed(n: number, attempts?: number): string {
  const secret = `{"payload_hex":"${Buffer.from(`secret-of-call-${n}`).toString("hex")}"}`;
  const token = runDir(n, secret);
  setSession(n, { state: "session_done", attachAttempts: 1, supervisor: gone, runDirToken: token, secretSha256: sha256Hex(secret), ...(attempts === undefined ? {} : { prove: { attempts } }) });
  return token;
}
/** A call that ended `failed:cleanup_unconfirmed`, with the identity it recorded. */
function unconfirmed(n: number, patch: Partial<SessionProgress> = {}): void {
  setSession(n, { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone, ...patch });
}
function writeMarker(callNumber: number, of = home): void {
  writeFileSync(marker(of), `${JSON.stringify({ version: "subetha-cleanup-unconfirmed-v1", callNumber, at: new Date(world.now()).toISOString() }, null, 2)}\n`);
}
const returnBundleBy = (n: number): number => loadCall(home, n)!.call.deadlines!.returnBundleBy;

const LOCKS = new Set(["owner.lock", "hire.lock", "plan.lock", "verify.lock", SESSION_LOCK_FILE]);
/** A digest of every file (and the name of every directory) under `root`, without lock paths and temporary files. */
function snapshot(root = dataDir): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (LOCKS.has(name) || [...LOCKS].some((lock) => name.startsWith(`${lock}.`)) || name.includes(".tmp-")) continue;
      const file = path.join(dir, name);
      const key = path.relative(root, file);
      if (lstatSync(file).isDirectory()) {
        out[key] = "directory";
        walk(file);
      } else out[key] = sha256Hex(readFileSync(file));
    }
  };
  walk(root);
  return out;
}
/** The paths whose content differs between two snapshots (added, removed or changed). */
function changed(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]).sort();
}

interface Ran {
  readonly exit: number;
  readonly lines: string[];
}
/** The command, as `poc quarantine-resolve <task>` runs it; `transport` replaces members of the transport's options. */
async function run(transport: Partial<RequesterExecutorOptions> = {}, task = TASK, child?: string): Promise<Ran> {
  const lines: string[] = [];
  const exit = await runQuarantineResolve(dataDir, task, child, (line) => void lines.push(line), { transport: { now: world.now, ...transport } });
  return { exit, lines };
}
const reserve = (of = home) => transportFor({}, of).reserve();
const REFUSED = { ok: false, reason: "cleanup_unconfirmed" };

/** A live process in its own group, with a hard end; `args` go on its command line. */
function sleeper(args: string[] = []): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", ...args], { detached: true, stdio: "ignore" });
  children.push(child);
  return child;
}
/** The identity of a recorded run whose group is alive and does not carry the token: the recovery check cannot confirm it gone. */
async function liveIdentity(): Promise<{ identity: SupervisorIdentity; child: ChildProcess }> {
  const child = sleeper();
  await waitFor(() => child.pid !== undefined);
  return { identity: { pgid: child.pid!, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() }, child };
}
async function kill(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  for (const target of [-(child.pid ?? 0), child.pid ?? 0]) {
    try {
      if (target !== 0) process.kill(target, "SIGKILL");
    } catch {
      // Not a group leader, or already gone.
    }
  }
  if (child.exitCode === null && child.signalCode === null) await exited;
}
/** A separate process with the repository's modules; `script` gets the repository path as its first argument. */
function tsxChild(script: string, args: string[], env: Record<string, string> = {}): { child: ChildProcess; line: (text: string) => Promise<void> } {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, REPO, ...args], { cwd: REPO, stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...env } });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
  return { child, line: (text) => waitFor(() => out.split("\n").includes(text), 60_000) };
}
/** A live process that holds one lock of the lock module. */
const LOCK_HOLDER = `
const [repo, lockPath] = process.argv.slice(1);
const { acquire } = await import(repo + "/packages/runtime/src/owner-lock.ts");
process.stdout.write(acquire(lockPath, { log: () => undefined }).status + "\\n");
setTimeout(() => {}, 120000);
`;
/**
 * A requester process that runs the real `verifyCall` of one call. Its recovery check cannot confirm the call's
 * recorded run gone, so the transport quarantines the home: marker first, then the state (where the process pauses).
 * The Router and the lab are never reached on that path (they refuse if they were).
 */
const UNSURE_VERIFIER = `
const [repo, home, handoff, origin, callNumber] = process.argv.slice(1);
const { RequesterExecutorTransport } = await import(repo + "/agents/requester/src/transport-requester-executor.ts");
const { verifyCall } = await import(repo + "/agents/requester/src/verify.ts");
const transport = new RequesterExecutorTransport({
  home, witnessOrigin: origin, access: { principalId: "p", token: "t" }, signText: async () => { throw new Error("nothing is signed"); },
  delivery: { file: process.execPath, srsFile: home }, preflight: async () => ({ ok: true }), now: () => Number(process.env.TEST_NOW),
  confirmGone: async () => "ambiguous",
});
const refuse = new Proxy({}, { get: () => () => { throw new Error("not reached"); } });
process.stdout.write("ready\\n");
const result = await verifyCall({ router: refuse, lab: refuse, now: () => Number(process.env.TEST_NOW), sleep: async () => undefined, log: () => undefined, transport }, { home, handoffDir: handoff, callNumber: Number(callNumber) });
process.stdout.write("returned " + JSON.stringify(result) + "\\n");
`;

// ---------------------------------------------------------------------------------------------------------------
// Q-1: one meaning per exit code, from actual changes
// ---------------------------------------------------------------------------------------------------------------

describe("Q-1: each exit code has one meaning, taken from what was actually changed", () => {
  it("0: resolved — the call is closed, its run output removed, the marker removed last; then 4", async () => {
    await paid(1);
    unconfirmed(1);
    const stray = runDir(1);
    writeFileSync(`${bundleFile(1)}.tmp`, "partial");
    writeMarker(1);
    expect(await reserve()).toEqual(REFUSED);
    const before = snapshot();

    const ran = await run();
    expect(ran).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    expect(existsSync(marker())).toBe(false);
    expect(stateOf(1)).toBe("failed:cleanup_resolved");
    expect(readExecution(dirOf(1))!.lastState).toBe("failed:cleanup_resolved");
    expect(runDirs(1)).toEqual([]);
    expect(entries(1, LOCAL_BUNDLE_FILE)).toEqual([]);
    // The resolution record: what was checked (no token), from where to where, and the bundle (absent).
    expect(resolution(1)).toEqual({
      version: "subetha-cleanup-resolution-v1",
      callNumber: 1,
      idempotencyKey: readExecution(dirOf(1))!.idempotencyKey,
      at: new Date(world.now()).toISOString(),
      source: "failed:cleanup_unconfirmed",
      destination: "failed:cleanup_resolved",
      checked: [{ pgid: gone.pgid, bootId: gone.bootId, startedAtMs: gone.startedAtMs }],
      bundle: { present: false },
    });
    expect(readFileSync(resolutionFile(1), "utf8")).not.toContain(gone.token);
    // Exactly these paths differ; everything else under the data directory is byte-identical.
    const call = path.relative(dataDir, dirOf(1));
    expect(changed(before, snapshot()).filter((key) => !key.startsWith(path.join(call, `executor-run-${stray}`)))).toEqual(
      [path.join(call, `${LOCAL_BUNDLE_FILE}.tmp`), path.join(call, CLEANUP_RESOLUTION_FILE), path.join(call, "execution.json"), path.relative(dataDir, marker())].sort(),
    );
    // The home is open again, and the data directory got no budget file from the command.
    expect(await reserve()).toEqual({ ok: true });
    expect(readdirSync(dataDir).sort()).toEqual(["config.json", "owner.lock", "tasks"]);
    // Again: nothing to resolve, nothing changed.
    const after = snapshot();
    expect(await run()).toEqual({ exit: 4, lines: ["nothing to resolve"] });
    expect(snapshot()).toEqual(after);
  });

  it("1: unconfirmed — a recorded group cannot be confirmed gone: nothing is changed; once it can, 0", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const before = snapshot();
    const asked: SupervisorIdentity[] = [];
    const ran = await run({ confirmGone: async (identity) => (asked.push(identity), "ambiguous") });
    expect(ran).toEqual({ exit: 1, lines: [`unconfirmed — process group ${gone.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(asked).toEqual([gone]);
    expect(snapshot()).toEqual(before);
    expect(await reserve()).toEqual(REFUSED);
    // The positive twin: the same home, the real check.
    expect((await run()).exit).toBe(0);
  });

  it("2: invalid usage or a missing data directory or home — nothing is created, not even a lock or a budget file", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const before = snapshot();
    const listing = (): string[][] => [readdirSync(dataDir).sort(), readdirSync(home).sort(), readdirSync(dirOf(1)).sort()];
    const had = listing();
    // The data directory has not been used by a requester service: no lock of it exists, and none may appear.
    expect(had[0]).toEqual(["config.json", "tasks"]);
    for (const [task, child] of [[undefined, undefined], ["not-a-task", undefined], [TASK, "not-a-child"], ["task-absent", undefined], [TASK, `c-${"0".repeat(32)}`]] as const) {
      const lines: string[] = [];
      expect(await runQuarantineResolve(dataDir, task, child, (line) => void lines.push(line))).toBe(2);
      expect(lines.join("\n")).not.toContain(world.root);
    }
    // A data directory that does not exist, and an empty one (no configuration).
    const absent = path.join(world.root, "no-such-data");
    expect(await runQuarantineResolve(absent, TASK, undefined, () => undefined)).toBe(2);
    expect(existsSync(absent)).toBe(false);
    const empty = privateDir(path.join(world.root, "empty-data"));
    expect(await runQuarantineResolve(empty, TASK, undefined, () => undefined)).toBe(2);
    expect(readdirSync(empty)).toEqual([]);
    expect(listing()).toEqual(had);
    expect(snapshot()).toEqual(before);
    // The usage line names the quarantined homes; the positive twin of all of these is the first test.
    const lines: string[] = [];
    await runQuarantineResolve(dataDir, undefined, undefined, (line) => void lines.push(line));
    expect(lines).toEqual(["usage: poc quarantine-resolve <taskId> [--child <childId>] [--data-dir <dir>]   (the requester stopped)", `quarantined: ${TASK}`]);
  });

  it("4: nothing to resolve — an open home is left alone, and the quarantined homes of the data directory are listed", async () => {
    await paid(1);
    setSession(1, { state: "attached", attachAttempts: 1, supervisor: gone });
    const kept = runDir(1);
    // Another task's home and a sub-worker's home are quarantined.
    const other = homeOf("task-other");
    makeHome(other);
    writeMarker(1, other);
    const child = `c-${"a".repeat(32)}`;
    const childHome = path.join(home, "children", child);
    makeHome(childHome);
    writeMarker(1, childHome);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 4, lines: ["nothing to resolve", "quarantined: task-other", `quarantined: ${TASK} --child ${child}`] });
    // Not quarantined: the held-back call keeps even the run directory a resume would remove.
    expect(runDirs(1)).toEqual([`executor-run-${kept}`]);
    expect(snapshot()).toEqual(before);
    expect(quarantinedHomes(dataDir)).toEqual(["task-other", `${TASK} --child ${child}`]);
  });

  it("a home recorded in another mode: 4 only without quarantine evidence; with a marker or an unconfirmed session it is contradictory — 1, and never \"nothing to resolve\"", async () => {
    const task = "task-witness";
    const witnessHome = homeOf(task);
    makeHome(witnessHome);
    writePrivateJson(path.join(witnessHome, "mode.json"), { version: "subetha-task-mode-v1", mode: "witness-executor" });
    writePrivateJson(path.join(privateDir(callDirOf(witnessHome, 1)), "execution.json"), { version: "subetha-exec-record-v1", transport: "witness", witnessOrigin: front.origin, idempotencyKey: "a".repeat(32), lastState: "started", updatedAt: "x" });
    // No evidence: nothing to resolve. Only the home-level locks were taken; no per-call lock was made in it.
    expect(await run({}, task)).toEqual({ exit: 4, lines: ["nothing to resolve"] });
    expect(readdirSync(witnessHome).sort()).toEqual(["calls", "hire.lock", "mandate.json", "mode.json", "plan.lock"]);
    expect(readdirSync(callDirOf(witnessHome, 1))).toEqual(["execution.json"]);
    // A marker in that home: the listing calls it quarantined, and the command no longer says "nothing".
    const contradiction = { exit: 1, lines: [`blocked — this home is recorded in another execution mode and yet holds a quarantine marker or a call that ended unconfirmed; ${NO_CHANGE}`] };
    writeMarker(1, witnessHome);
    const marked = snapshot();
    expect(quarantinedHomes(dataDir)).toEqual([task]);
    expect(await run({}, task)).toEqual(contradiction);
    expect(snapshot()).toEqual(marked);
    // The same for an unconfirmed session without a marker.
    rmSync(marker(witnessHome));
    writePrivateJson(path.join(callDirOf(witnessHome, 1), "execution.json"), { version: "subetha-exec-record-v1", transport: "requester-executor", witnessOrigin: front.origin, idempotencyKey: "a".repeat(32), lastState: "failed:cleanup_unconfirmed", updatedAt: "x", session: { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone } });
    const unconfirmedThere = snapshot();
    expect(quarantinedHomes(dataDir)).toEqual([task]);
    expect(await run({}, task)).toEqual(contradiction);
    expect(snapshot()).toEqual(unconfirmedThere);
    expect(readdirSync(callDirOf(witnessHome, 1))).toEqual(["execution.json"]);
    // The twin: the same evidence in a home recorded in THIS mode is resolved.
    writePrivateJson(path.join(witnessHome, "mode.json"), { version: "subetha-task-mode-v1", mode: "requester-executor" });
    expect(await run({}, task)).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
  });

  it("the sub-worker's home is resolved with --child, and only that home", async () => {
    const child = `c-${"b".repeat(32)}`;
    const childHome = path.join(home, "children", child);
    makeHome(childHome);
    await paid(1, childHome);
    setSession(1, { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone }, childHome);
    writeMarker(1, childHome);
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    expect((await run({}, TASK, child)).exit).toBe(0);
    expect(existsSync(marker(childHome))).toBe(false);
    expect(session(1, childHome)?.state).toBe("failed:cleanup_resolved");
    // The root's own quarantine stands.
    expect(existsSync(marker())).toBe(true);
    expect(stateOf(1)).toBe("failed:cleanup_unconfirmed");
  });

  it("C0 fails before its rename: 1, nothing changed, no temporary file left; C0's home fsync fails: 5, the marker is there", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    // A quarantine without a marker: the state alone.
    expect(existsSync(marker())).toBe(false);
    const before = snapshot();
    fsHooks.write = (fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes("subetha-cleanup-unconfirmed-v1")) throw new Error("disk error");
      return realWrite(fd, bytes, offset, length);
    };
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — writing the home marker failed; ${NO_CHANGE}`] });
    fsHooks.write = realWrite;
    expect(snapshot()).toEqual(before);
    expect(readdirSync(home).filter((name) => name.startsWith(CLEANUP_MARKER_FILE))).toEqual([]);
    expect(await reserve()).toEqual(REFUSED);

    // The rename succeeded, the home's fsync did not: one protected record changed, and the output says which.
    fsHooks.fsyncDir = (dir) => {
      if (dir === home && existsSync(marker())) throw new Error("fsync error");
      realFsyncDir(dir);
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "the marker was written; its durability is not confirmed. Nothing else was changed", "writing the home marker did not finish", STANDS] });
    fsHooks.fsyncDir = realFsyncDir;
    expect(changed(before, snapshot())).toEqual([path.relative(dataDir, marker())]);
    expect(JSON.parse(readFileSync(marker(), "utf8"))).toMatchObject({ version: "subetha-cleanup-unconfirmed-v1", callNumber: 1 });
    expect((await run()).exit).toBe(0);
  });

  it("C1 fails before the link: as the first change 1; after an earlier change 5 and \"no resolution record was published\"", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const before = snapshot();
    quarantineSeams.link = () => {
      throw new Error("link error");
    };
    // The marker exists, so C0 changes nothing: the failed C1 is the first step that would have.
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — publishing the resolution record of call 1 failed; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(entries(1, CLEANUP_RESOLUTION_FILE)).toEqual([]);
    // The same failure in the temp file's write.
    quarantineSeams.link = realSeams.link;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes("subetha-cleanup-resolution-v1")) throw new Error("disk error");
      return realWrite(fd, bytes, offset, length);
    };
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — publishing the resolution record of call 1 failed; ${NO_CHANGE}`] });
    fsHooks.write = realWrite;
    expect(snapshot()).toEqual(before);
    expect(entries(1, CLEANUP_RESOLUTION_FILE)).toEqual([]);

    // Without a marker C0 writes one first: now the same failure comes after a change.
    rmSync(marker());
    const unmarked = snapshot();
    quarantineSeams.link = () => {
      throw new Error("link error");
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "the marker was written", "call 1: no resolution record was published for this call", "publishing the resolution record of call 1 did not finish", STANDS] });
    expect(changed(unmarked, snapshot())).toEqual([path.relative(dataDir, marker())]);
    expect(entries(1, CLEANUP_RESOLUTION_FILE)).toEqual([]);
    quarantineSeams.link = realSeams.link;
    expect((await run()).exit).toBe(0);
  });

  it("C2 fails part-way: 5 with the count; a C2 that removed nothing before it failed is 1", async () => {
    await paid(2);
    unconfirmed(1);
    for (const name of [newSupervisorToken(), newSupervisorToken()]) mkdirSync(path.join(dirOf(1), `executor-run-${name}`));
    writeMarker(1);
    let removals = 0;
    quarantineSeams.rmdir = (dir) => {
      removals += 1;
      if (removals === 2) throw new Error("rmdir error");
      realSeams.rmdir(dir);
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "call 1: resolution record published", "call 1: 1 of 2 run entries removed", "removing the run entries of call 1 did not finish", STANDS] });
    expect(runDirs(1)).toHaveLength(1);
    expect(stateOf(1)).toBe("failed:cleanup_unconfirmed");
    expect(existsSync(marker())).toBe(true);
    expect(await reserve()).toEqual(REFUSED);

    // The next run finds the record (interrupted after C1). Its first removal fails: this run changed nothing.
    const before = snapshot();
    const first = readFileSync(resolutionFile(1));
    quarantineSeams.rmdir = () => {
      throw new Error("rmdir error");
    };
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — removing the run entries of call 1 failed; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);

    // A directory with files: one file goes, the next unlink fails — a change, counted, though no entry is complete.
    quarantineSeams.rmdir = realSeams.rmdir;
    writeFileSync(path.join(dirOf(1), runDirs(1)[0]!, "a"), "a");
    writeFileSync(path.join(dirOf(1), runDirs(1)[0]!, "b"), "b");
    let unlinks = 0;
    quarantineSeams.unlink = (file) => {
      unlinks += 1;
      if (unlinks === 2) throw new Error("unlink error");
      realSeams.unlink(file);
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "call 1: 0 of 1 run entries removed; the next one was partly removed", "removing the run entries of call 1 did not finish", STANDS] });
    expect(readdirSync(path.join(dirOf(1), runDirs(1)[0]!))).toHaveLength(1);
    quarantineSeams.unlink = realSeams.unlink;
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: left as it was (none); it resumes by the usual rules"] });
    // The first resolution record was never rewritten.
    expect(readFileSync(resolutionFile(1)).equals(first)).toBe(true);
  });

  it("C4: the unlink fails — the marker exists (5 after changes, 1 when nothing else was needed)", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    quarantineSeams.unlink = (file) => {
      if (path.basename(file) === CLEANUP_MARKER_FILE) throw new Error("unlink error");
      realSeams.unlink(file);
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "call 1: resolution record published", "call 1: state failed:cleanup_resolved published", "removing the home marker did not finish", STANDS] });
    expect(existsSync(marker())).toBe(true);
    expect(await reserve()).toEqual(REFUSED);
    // Again: every call is done, only the marker is left, and its unlink fails again: this run changed nothing.
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — removing the home marker failed; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(existsSync(marker())).toBe(true);
    quarantineSeams.unlink = realSeams.unlink;
    // A marker with nothing left to do is removed by C4 alone.
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    expect(changed(before, snapshot())).toEqual([path.relative(dataDir, marker())]);
  });

  it("C4: the unlink succeeds and the fsync fails — 5, and the output says the marker was removed, never that it stands", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    fsHooks.fsyncDir = (dir) => {
      if (dir === home && !existsSync(marker())) throw new Error("fsync error");
      realFsyncDir(dir);
    };
    const ran = await run();
    expect(ran).toEqual({
      exit: 5,
      lines: [INCOMPLETE, "call 1: resolution record published", "call 1: state failed:cleanup_resolved published", "every call is resolved; the marker was removed and its removal is not confirmed durable", "removing the home marker did not finish", "the marker was removed; its removal is not confirmed durable"],
    });
    expect(ran.lines).not.toContain(STANDS);
    expect(existsSync(marker())).toBe(false);
    fsHooks.fsyncDir = realFsyncDir;
    // Every call is resolved, so an open home is correct; the next run has nothing to do.
    expect(await run()).toEqual({ exit: 4, lines: ["nothing to resolve"] });
  });

  it("the answers' texts and exit codes are fixed", () => {
    expect(resolutionOutput({ outcome: "locked" })).toEqual({ exit: 3, lines: ["a lock is held: stop the requester first"] });
    expect(resolutionOutput({ outcome: "nothing" })).toEqual({ exit: 4, lines: ["nothing to resolve"] });
    expect(resolutionOutput({ outcome: "unconfirmed", pgid: 77 })).toEqual({ exit: 1, lines: [`unconfirmed — process group 77 could not be confirmed gone; ${NO_CHANGE}`] });
    expect(resolutionOutput({ outcome: "blocked", reason: "x" })).toEqual({ exit: 1, lines: [`blocked — x; ${NO_CHANGE}`] });
    expect(resolutionOutput({ outcome: "incomplete", changes: ["a"], marker: "exists" })).toEqual({ exit: 5, lines: [INCOMPLETE, "a", STANDS] });
    expect(resolutionOutput({ outcome: "incomplete", changes: [], marker: "removed_unconfirmed" }).lines.at(-1)).toBe("the marker was removed; its removal is not confirmed durable");
    expect(
      resolutionOutput({
        outcome: "resolved",
        calls: [
          { callNumber: 1, kind: "closed", state: "bundle_ready" },
          { callNumber: 2, kind: "left", state: "attached" },
          { callNumber: 3, kind: "removed", state: "failed:prove_failed" },
        ],
      }),
    ).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (bundle_ready)", "call 2: left as it was (attached); it resumes by the usual rules", "call 3: output no longer allowed was removed (failed:prove_failed)"] });
    // The command line: one task id, `--child`, `--data-dir`, and no option that could skip the check.
    expect(parseArgs(["quarantine-resolve", TASK, "--child", `c-${"0".repeat(32)}`, "--data-dir", "/x"])).toMatchObject({ ok: true, command: "quarantine-resolve", positional: [TASK] });
    for (const option of ["--force", "--yes", "--override", "--skip-check"]) expect(parseArgs(["quarantine-resolve", TASK, option]).ok).toBe(false);
    expect(parseArgs(["quarantine-resolve", TASK, "extra"]).ok).toBe(false);
    expect(USAGE).toContain("poc quarantine-resolve <taskId> [--child <childId>] [--data-dir <dir>]");
    expect(QUARANTINE_MESSAGE).toContain("poc quarantine-resolve <taskId>");
    // The new pause points are apart from the frozen list of the session's.
    expect(SESSION_PAUSE_POINTS).toHaveLength(13);
    expect(QUARANTINE_PAUSE_POINTS.filter((name) => (SESSION_PAUSE_POINTS as readonly string[]).includes(name))).toEqual([]);
  });

  it("`poc quarantine-resolve` through the command line: the exit code is the command's", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stdout.write);
    try {
      expect(await main(["quarantine-resolve", "task-absent", "--data-dir", dataDir], {})).toBe(2);
      expect(await main(["quarantine-resolve", TASK, "--data-dir", dataDir], {})).toBe(0);
      expect(await main(["quarantine-resolve", TASK, "--data-dir", dataDir], {})).toBe(4);
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain(`${RESOLVED}\ncall 1: closed (failed:cleanup_resolved)\n`);
    expect(written.join("")).not.toContain(world.root);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q-2, Q-4: the whole-home preflight
// ---------------------------------------------------------------------------------------------------------------

describe("Q-2: nothing is changed before EVERY recorded identity of the home is confirmed gone", () => {
  it("two unconfirmed calls, the second still ambiguous: 1, and the first is untouched", async () => {
    await paid(2);
    const second: SupervisorIdentity = { ...gone, pgid: gone.pgid - 1, token: newSupervisorToken() };
    unconfirmed(1);
    runDir(1);
    unconfirmed(2, { supervisor: second });
    runDir(2);
    writeMarker(1);
    const before = snapshot();
    const asked: string[] = [];
    const ran = await run({ confirmGone: async (identity) => (asked.push(identity.token), identity.token === second.token ? "ambiguous" : "empty") });
    expect(ran).toEqual({ exit: 1, lines: [`unconfirmed — process group ${second.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(asked).toEqual([gone.token, second.token]);
    expect(snapshot()).toEqual(before);
    expect(entries(1, CLEANUP_RESOLUTION_FILE)).toEqual([]);
    expect((await run()).exit).toBe(0);
  });

  it("a held-back call with a live recorded group (the real check): 1, the group is not signalled; ended by hand: 0", async () => {
    await paid(2);
    const live = await liveIdentity();
    unconfirmed(1);
    runDir(1);
    // Call 2 was only held back; its recorded session group is alive, and also its prove group is recorded.
    setSession(2, { state: "session_done", attachAttempts: 1, supervisor: gone, runDirToken: newSupervisorToken(), secretSha256: "1".repeat(64), prove: { attempts: 1, supervisor: live.identity } });
    runDir(2);
    writeMarker(1);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    // A member without the token is never signalled.
    expect(live.child.exitCode).toBeNull();
    expect(live.child.signalCode).toBeNull();
    await kill(live.child);
    expect((await run()).exit).toBe(0);
    expect(runDirs(1)).toEqual([]);
    expect(runDirs(2)).toEqual([]);
  });

  it("a live process with a run directory of this home in its arguments and no recorded identity: 1; ended: 0", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const before = snapshot();
    // Nothing records this run: neither a directory nor an identity. Only the process list shows it.
    const child = sleeper([path.join(dirOf(1), `executor-run-${newSupervisorToken()}`, "executor")]);
    await waitFor(() => child.pid !== undefined);
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${child.pid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(child.exitCode).toBeNull();
    await kill(child);
    // A run directory that exists is found by its name alone, however the process spells the path to it.
    const named = runDir(1);
    const other = sleeper([`somewhere/else/executor-run-${named}/executor`]);
    await waitFor(() => other.pid !== undefined);
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${other.pid} could not be confirmed gone; ${NO_CHANGE}`] });
    await kill(other);
    // A process list that cannot be read counts as "shows one".
    const failing = await run({
      listProcesses: async () => {
        throw new Error("ps failed");
      },
    });
    expect(failing).toEqual({ exit: 1, lines: [`blocked — the process list cannot be read, so a run without a recorded identity cannot be excluded; ${NO_CHANGE}`] });
    expect(existsSync(marker())).toBe(true);
    // A run directory of ANOTHER home in some process's arguments does not stand in the way.
    const foreign = sleeper([path.join(homeOf("task-other"), "calls", "1", `executor-run-${newSupervisorToken()}`)]);
    await waitFor(() => foreign.pid !== undefined);
    expect((await run()).exit).toBe(0);
  });
});

describe("Q-4: the run a dead prove-lock owner named", () => {
  it("joins the preflight: alive 1, gone resolved; the command never takes or removes prove.lock", async () => {
    await paid(1);
    // The abandoned prover's call: `session_done`, the marker names it, and its state was never changed.
    setSession(1, { state: "session_done", attachAttempts: 1, supervisor: gone, runDirToken: newSupervisorToken(), secretSha256: "1".repeat(64) });
    writeMarker(1);
    // A process that is certainly gone owned the prove lock and named a run that is still alive.
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    const live = await liveIdentity();
    const lock = path.join(home, PROVE_LOCK_FILE);
    writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: dead.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1, run: live.identity })}\n`);
    const lockBytes = readFileSync(lock);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    await kill(live.child);
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: left as it was (session_done); it resumes by the usual rules"] });
    expect(readFileSync(lock).equals(lockBytes)).toBe(true);
    expect(existsSync(`${lock}.takeover`)).toBe(false);
    expect(stateOf(1)).toBe("session_done");
  });

  it("a prove lock whose owner is alive: 3; one that names an unreadable run: 1", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const lock = path.join(home, PROVE_LOCK_FILE);
    const owner = sleeper();
    await waitFor(() => owner.pid !== undefined);
    writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: owner.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1 })}\n`);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 3, lines: ["a lock is held: stop the requester first"] });
    expect(snapshot()).toEqual(before);
    await kill(owner);
    // Its owner is gone, but what it says it started cannot be read: nothing can be checked.
    writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: owner.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1, run: { pgid: "x" } })}\n`);
    const unreadable = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — the prove lock of a process that is gone names a run that cannot be read; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(unreadable);
    // The positive twin: the same dead owner without a run.
    writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: owner.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1 })}\n`);
    expect((await run()).exit).toBe(0);
    expect(existsSync(lock)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q-3: classification (3.3) and retention (3.5), row by row, checked immediately after the command
// ---------------------------------------------------------------------------------------------------------------

describe("Q-3: every row of the retention table, asserted right after the command and with no resume", () => {
  it("held-back calls keep their state and exactly what 5.5 keeps; only a call that may no longer be proved is ended", async () => {
    await paid(14);
    const view = { version: "view", state: "attaching" };
    // 1: the marker's own call in an earlier state (the writer died between the marker and the state).
    setSession(1, { state: "attached", attachAttempts: 1, supervisor: gone });
    runDir(1);
    // 2: never sent. 3: sent, outcome unknown — its view and counter stay.
    setSession(2, { state: "prepared", attachAttempts: 0 });
    runDir(2);
    setSession(3, { state: "attach_sent", attachAttempts: 2, supervisor: gone, lastView: view });
    runDir(3);
    // 4: the committed output, attempts and time left. A stray directory and a partial bundle beside it.
    const kept = committed(4, 1);
    runDir(4);
    writeFileSync(`${bundleFile(4)}.tmp`, "partial");
    const keptDir = path.join(dirOf(4), `executor-run-${kept}`);
    const keptBefore = snapshot(keptDir);
    // 5: the same, attempts exhausted.
    committed(5, 2);
    writeFileSync(`${bundleFile(5)}.tmp`, "partial");
    // 6: `session_done`, the output's digest differs. 7: the output is missing.
    committed(6, 0);
    setSession(6, { secretSha256: "0".repeat(64) });
    writeFileSync(`${bundleFile(6)}.tmp-x`, "partial");
    setSession(7, { state: "session_done", attachAttempts: 1, supervisor: gone, runDirToken: newSupervisorToken(), secretSha256: "1".repeat(64) });
    writeFileSync(`${bundleFile(7)}.tmp`, "partial");
    // 8: the bundle was renamed into place, its digest not recorded yet.
    committed(8, 1);
    writeFileSync(bundleFile(8), "{\"bundle\":8}");
    writeFileSync(`${bundleFile(8)}.tmp`, "partial");
    // 9: published.
    setSession(9, { state: "bundle_ready", attachAttempts: 1, supervisor: gone, bundleSha256: sha256Hex("{\"bundle\":9}") });
    writeFileSync(bundleFile(9), "{\"bundle\":9}");
    runDir(9);
    // 10, 11: terminal.
    setSession(10, { state: "refused:unauthorized", attachAttempts: 1, supervisor: gone });
    runDir(10);
    setSession(11, { state: "failed:session_interrupted", attachAttempts: 1, supervisor: gone });
    runDir(11);
    // 12: DECIDED (its verdict is in the ledger), with committed output, attempts and time left.
    committed(12, 0);
    expect(recordUnverified({ home, callNumber: 12 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    // 13: committed output and a verdict FILE without its ledger line: not decided.
    // 14: DECIDED and never sent, with no run entry at all: its state is ended, and nothing is removed.
    setSession(14, { state: "prepared", attachAttempts: 0 });
    expect(recordUnverified({ home, callNumber: 14 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    const undecided = committed(13, 0);
    writeFileSync(path.join(dirOf(13), "verdict.json"), "{}");
    writeMarker(1);
    const before = snapshot();
    const sessions = new Map<number, SessionProgress | undefined>();
    for (let n = 1; n <= 14; n += 1) sessions.set(n, session(n));

    const ran = await run();
    expect(ran).toEqual({
      exit: 0,
      lines: [
        RESOLVED,
        "call 1: output no longer allowed was removed (attached)",
        "call 2: output no longer allowed was removed (prepared)",
        "call 3: output no longer allowed was removed (attach_sent)",
        "call 4: output no longer allowed was removed (session_done)",
        "call 5: output no longer allowed was removed (failed:prove_failed)",
        "call 6: output no longer allowed was removed (session_done)",
        "call 7: output no longer allowed was removed (session_done)",
        "call 8: output no longer allowed was removed (session_done)",
        "call 9: output no longer allowed was removed (bundle_ready)",
        "call 10: output no longer allowed was removed (refused:unauthorized)",
        "call 11: output no longer allowed was removed (failed:session_interrupted)",
        "call 12: output no longer allowed was removed (failed:call_decided)",
        "call 13: left as it was (session_done); it resumes by the usual rules",
        // A state was published and nothing was removed: the line says exactly that, not "was removed".
        "call 14: ended (failed:call_decided); it had no output to remove",
      ],
    });
    expect(existsSync(marker())).toBe(false);
    // No run directory is left, except the one committed output of a call that may still be proved (4 and 13).
    for (const n of [1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12]) expect(runDirs(n)).toEqual([]);
    expect(runDirs(4)).toEqual([`executor-run-${kept}`]);
    expect(snapshot(keptDir)).toEqual(keptBefore);
    expect(runDirs(13)).toEqual([`executor-run-${undecided}`]);
    // No partial bundle anywhere; the published bundles are byte-identical.
    for (let n = 1; n <= 14; n += 1) expect(entries(n, `${LOCAL_BUNDLE_FILE}.tmp`)).toEqual([]);
    expect(readFileSync(bundleFile(8), "utf8")).toBe("{\"bundle\":8}");
    expect(readFileSync(bundleFile(9), "utf8")).toBe("{\"bundle\":9}");
    // Every state is the one it was, except the two the table names; nothing but the state changed in a record.
    for (let n = 1; n <= 14; n += 1) {
      const was = sessions.get(n)!;
      const expected = n === 5 ? "failed:prove_failed" : n === 12 || n === 14 ? "failed:call_decided" : was.state;
      expect(session(n)).toEqual({ ...was, state: expected });
    }
    expect(session(3)).toMatchObject({ lastView: view, attachAttempts: 2 });
    expect(session(4)?.prove).toEqual({ attempts: 1 });
    // No resolution record for a call that was only held back, and nothing else was touched.
    for (let n = 1; n <= 14; n += 1) expect(existsSync(resolutionFile(n))).toBe(false);
    const allowed = (key: string): boolean => /\/executor-run-[0-9a-f]{32}(\/|$)/.test(key) || key.includes(`${LOCAL_BUNDLE_FILE}.tmp`) || key === path.relative(dataDir, marker()) || [5, 12, 14].some((n) => key === path.relative(dataDir, path.join(dirOf(n), "execution.json")));
    expect(changed(before, snapshot()).filter((key) => !allowed(key))).toEqual([]);

    // What the existing code then does with them (not needed for the retention above):
    // 8 is promoted by the existing recovery, from the bundle that was kept.
    expect(await resumeSession(home, 8, inert())).toBe("verify");
    expect(session(8)).toMatchObject({ state: "bundle_ready", bundleSha256: sha256Hex("{\"bundle\":8}") });
    // 1 ends `session_interrupted` by the existing table; nothing is sent or started for it.
    expect(await resumeSession(home, 1, inert())).toEqual({ ended: "session_interrupted" });
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
  }, 120_000);

  it("session_done with committed output past the attest deadline: ended `attest_deadline_passed`, output gone; before it: kept", async () => {
    await paid(2);
    const first = committed(1, 0);
    committed(2, 2);
    writeFileSync(`${bundleFile(1)}.tmp`, "partial");
    writeMarker(1);
    const deadline = returnBundleBy(1);
    const before = snapshot();
    // One millisecond before the deadline the output is kept (attempts left); call 2 is exhausted either way.
    expect(await run({ now: () => deadline - 1 })).toEqual({ exit: 0, lines: [RESOLVED, "call 1: output no longer allowed was removed (session_done)", "call 2: output no longer allowed was removed (failed:prove_failed)"] });
    expect(runDirs(1)).toEqual([`executor-run-${first}`]);
    expect(stateOf(1)).toBe("session_done");
    // The same home quarantined again, at the deadline: the output goes and the state says why. Attempts exhausted
    // takes precedence over the deadline, as in the transport's own prove step.
    writeMarker(1);
    setSession(2, { state: "session_done" });
    committed(2, 2);
    expect(await run({ now: () => deadline })).toEqual({ exit: 0, lines: [RESOLVED, "call 1: output no longer allowed was removed (failed:attest_deadline_passed)", "call 2: output no longer allowed was removed (failed:prove_failed)"] });
    expect(runDirs(1)).toEqual([]);
    expect(runDirs(2)).toEqual([]);
    expect(stateOf(1)).toBe("failed:attest_deadline_passed");
    // The deadlines themselves, the ledger and the call records are byte-identical throughout.
    expect(changed(before, snapshot()).filter((key) => !key.includes("executor-run-") && !key.endsWith("execution.json") && !key.includes(".tmp"))).toEqual([path.relative(dataDir, marker())]);
  });

  it("a decided call is judged by its verdict, not by its state: output gone and the state terminal at once", async () => {
    await paid(4);
    committed(1, 0);
    setSession(2, { state: "attached", attachAttempts: 1, supervisor: gone });
    runDir(2);
    committed(3, 0);
    setSession(4, { state: "bundle_ready", attachAttempts: 1, supervisor: gone, bundleSha256: sha256Hex("{\"bundle\":4}") });
    writeFileSync(bundleFile(4), "{\"bundle\":4}");
    runDir(4);
    for (const n of [1, 2, 3, 4]) expect(recordUnverified({ home, callNumber: n }, "worker_gone", world.now)).toMatchObject({ ok: true });
    writeMarker(2);
    const ledger = readFileSync(path.join(home, "ledger.jsonl"));
    const verdicts = [1, 2, 3, 4].map((n) => readFileSync(path.join(dirOf(n), "verdict.json")));
    expect(await run()).toEqual({
      exit: 0,
      lines: [RESOLVED, "call 1: output no longer allowed was removed (failed:call_decided)", "call 2: output no longer allowed was removed (failed:session_interrupted)", "call 3: output no longer allowed was removed (failed:call_decided)", "call 4: output no longer allowed was removed (bundle_ready)"],
    });
    for (const n of [1, 2, 3, 4]) expect(runDirs(n)).toEqual([]);
    // The published bundle of a decided call is left to the existing sweep's own rule: not touched here.
    expect(readFileSync(bundleFile(4), "utf8")).toBe("{\"bundle\":4}");
    expect(readFileSync(path.join(home, "ledger.jsonl")).equals(ledger)).toBe(true);
    [1, 2, 3, 4].forEach((n, index) => expect(readFileSync(path.join(dirOf(n), "verdict.json")).equals(verdicts[index]!)).toBe(true));
    // Past the attest deadline a decided `session_done` call ends with that reason (the cleanup method's own rule).
    setSession(1, { state: "session_done" });
    committed(1, 0);
    writeMarker(1);
    expect((await run({ now: () => returnBundleBy(1) })).lines[1]).toBe("call 1: output no longer allowed was removed (failed:attest_deadline_passed)");
    // The twin: the same state and output WITHOUT a verdict keeps its output and its state (first test, call 13).
  });

  it("interrupted (in this process, at the step) between H's state write and its removal, exhausted and expired: never `session_done` without output; the next run removes the rest", async () => {
    for (const kind of ["exhausted", "expired"] as const) {
      const n = kind === "exhausted" ? 1 : 2;
      await paid(1);
      const token = committed(n, kind === "exhausted" ? 2 : 0);
      writeFileSync(`${bundleFile(n)}.tmp`, "partial");
      writeMarker(n);
      const now = kind === "exhausted" ? world.now : () => returnBundleBy(n);
      const state = kind === "exhausted" ? "failed:prove_failed" : "failed:attest_deadline_passed";
      quarantineSeams.step = (name) => {
        if (name === `rq_h_after_state_call_${n}`) throw new Error("the command died here");
      };
      const others = kind === "exhausted" ? [] : ["call 1: left as it was (failed:prove_failed); it resumes by the usual rules"];
      expect(await run({ now })).toEqual({ exit: 5, lines: [INCOMPLETE, `call ${n}: state ${state} published`, `applying the retention rule to call ${n} did not finish`, STANDS] });
      // The state that explains the removal is durable; the output is still there; the home is still blocked.
      expect(stateOf(n)).toBe(state);
      expect(runDirs(n)).toEqual([`executor-run-${token}`]);
      expect(existsSync(marker())).toBe(true);
      expect(await reserve()).toEqual(REFUSED);
      delete quarantineSeams.step;
      // The next run finds a `failed:*` call (the table's last row) and removes its directories.
      expect(await run({ now })).toEqual({ exit: 0, lines: [RESOLVED, ...others, `call ${n}: output no longer allowed was removed (${state})`] });
      expect(runDirs(n)).toEqual([]);
      expect(entries(n, `${LOCAL_BUNDLE_FILE}.tmp`)).toEqual([]);
      expect(stateOf(n)).toBe(state);
    }
  });

  it("evidence missing or malformed: 1 before anything is changed", async () => {
    await paid(2);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const good = snapshot();
    const execution = path.join(dirOf(2), "execution.json");
    const record = readFileSync(execution);
    const cases: [string, () => void, () => void, string][] = [
      ["the marker does not parse", () => writeFileSync(marker(), "{"), () => writeMarker(1), "the home marker cannot be read or names no call"],
      ["the marker names no call", () => writeFileSync(marker(), "{}"), () => writeMarker(1), "the home marker cannot be read or names no call"],
      ["the marker's call has no execution record", () => writeMarker(9), () => writeMarker(1), "the home marker names call 9, which has no readable execution record"],
      ["an execution record of the home is malformed", () => writeFileSync(execution, "{"), () => writeFileSync(execution, record), "the execution record of call 2 cannot be read"],
      ["a recorded identity is malformed", () => setSession(2, { state: "attached", supervisor: { pgid: "x" } as unknown as SupervisorIdentity }), () => writeFileSync(execution, record), "a recorded process identity of call 2 cannot be read"],
    ];
    for (const [name, damage, repair, reason] of cases) {
      damage();
      const before = snapshot();
      expect(await run(), name).toEqual({ exit: 1, lines: [`blocked — ${reason}; ${NO_CHANGE}`] });
      expect(snapshot(), name).toEqual(before);
      repair();
    }
    // A call that ended unconfirmed and records no identity: nothing can be checked.
    const one = path.join(dirOf(1), "execution.json");
    const withIdentity = readFileSync(one);
    updateExecution(dirOf(1), { session: { state: "failed:cleanup_unconfirmed", attachAttempts: 1 } }, world.now);
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — call 1 ended unconfirmed and records no process identity, so nothing can be checked; ${NO_CHANGE}`] });
    writeFileSync(one, withIdentity);
    // A held-back `session_done` call whose call record (its deadline) cannot be read.
    setSession(2, { state: "session_done", attachAttempts: 1, supervisor: gone, runDirToken: newSupervisorToken(), secretSha256: "1".repeat(64) });
    const callFile = path.join(dirOf(2), "call.json");
    const call = readFileSync(callFile);
    writeFileSync(callFile, "{");
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — the call record of call 2 cannot be read; ${NO_CHANGE}`] });
    writeFileSync(callFile, call);
    // A damaged ledger: who is decided cannot be known.
    const ledger = readFileSync(path.join(home, "ledger.jsonl"));
    writeFileSync(path.join(home, "ledger.jsonl"), Buffer.concat([ledger, Buffer.from("{not json\n")]));
    const damaged = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — a record of this home cannot be read; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(damaged);
    writeFileSync(path.join(home, "ledger.jsonl"), ledger);
    writeFileSync(execution, record);
    // The positive twin: with every record as it was, the same home resolves.
    expect(snapshot()).toEqual(good);
    expect((await run()).exit).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q-5: the block lasts through the commit; retries
// ---------------------------------------------------------------------------------------------------------------

describe("Q-5: from the first change to the last the home is blocked, and a fresh run completes", () => {
  const STEPS = ["rq_after_c0", "rq_after_c1_call_1", "rq_after_c2_call_1", "rq_after_c3_call_1", "rq_after_c1_call_2", "rq_after_c2_call_2", "rq_after_c3_call_2", "rq_h_after_state_call_3", "rq_after_h_call_3", "rq_before_c4"];

  it("a quarantine with NO marker (state only), the command interrupted in this process after each step (a simulation; real kills are CR5): the marker exists, reserve is refused, and the next run exits 0", async () => {
    let round = 0;
    for (const step of STEPS) {
      round += 1;
      const task = `task-r${round}`;
      home = homeOf(task);
      makeHome(home);
      await paid(3);
      unconfirmed(1);
      runDir(1);
      unconfirmed(2);
      runDir(2);
      committed(3, 2);
      expect(existsSync(marker()), step).toBe(false);
      const reached: string[] = [];
      quarantineSeams.step = (name) => {
        reached.push(name);
        if (name === step) throw new Error("the command died here");
      };
      const ran = await run({}, task);
      // The first change was C0's marker, so every one of these is `incomplete`, and the block stands.
      expect(ran.exit, step).toBe(5);
      expect(ran.lines.slice(0, 2), step).toEqual([INCOMPLETE, "the marker was written"]);
      expect(ran.lines.at(-1), step).toBe(STANDS);
      expect(reached.at(-1), step).toBe(step);
      expect(reached, step).toEqual(STEPS.slice(0, STEPS.indexOf(step) + 1));
      expect(JSON.parse(readFileSync(marker(), "utf8")), step).toMatchObject({ callNumber: 1 });
      expect(await reserve(), step).toEqual(REFUSED);
      // Also after the last C3, when no call is in `failed:cleanup_unconfirmed` any more: the marker is the block.
      if (STEPS.indexOf(step) >= STEPS.indexOf("rq_after_c3_call_2")) expect([stateOf(1), stateOf(2)], step).toEqual(["failed:cleanup_resolved", "failed:cleanup_resolved"]);
      // A record with its call still in the source state is an interrupted run, not a contradiction.
      if (step === "rq_after_c1_call_1" || step === "rq_after_c2_call_1") expect([existsSync(resolutionFile(1)), stateOf(1)], step).toEqual([true, "failed:cleanup_unconfirmed"]);
      const records = [1, 2].map((n) => (existsSync(resolutionFile(n)) ? readFileSync(resolutionFile(n)) : undefined));
      delete quarantineSeams.step;
      world.clock += 5_000;

      // (When the first run had already finished H, the second finds nothing of call 3 left to remove.)
      const third = STEPS.indexOf(step) >= STEPS.indexOf("rq_after_h_call_3") ? "call 3: left as it was (failed:prove_failed); it resumes by the usual rules" : "call 3: output no longer allowed was removed (failed:prove_failed)";
      expect(await run({}, task), step).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)", third] });
      expect(stateOf(3), step).toBe("failed:prove_failed");
      expect(existsSync(marker()), step).toBe(false);
      expect([1, 2, 3].map((n) => runDirs(n)), step).toEqual([[], [], []]);
      expect(await reserve(), step).toEqual({ ok: true });
      // The first resolution record of a call is never rewritten (the clock has moved on meanwhile).
      records.forEach((bytes, index) => {
        if (bytes !== undefined) expect(readFileSync(resolutionFile(index + 1)).equals(bytes), step).toBe(true);
      });
      expect((await run({}, task)).exit, step).toBe(4);
    }
  }, 240_000);

  it("a resolution record that is invalid or contradictory gives 1 wherever it is met, and is never replaced", async () => {
    await paid(2);
    unconfirmed(1);
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    setSession(1, { bundleSha256: sha256Hex("{\"bundle\":1}") });
    unconfirmed(2);
    writeMarker(1);
    // Stop after C1 of call 1: a valid record, the call still in its source state.
    quarantineSeams.step = (name) => {
      if (name === "rq_after_c1_call_1") throw new Error("the command died here");
    };
    expect((await run()).exit).toBe(5);
    delete quarantineSeams.step;
    const valid = readFileSync(resolutionFile(1));
    expect(resolution(1)).toMatchObject({ destination: "bundle_ready", bundle: { present: true, sha256: sha256Hex("{\"bundle\":1}"), length: 12, classification: "matches_recorded_digest" } });
    const parsed = resolution(1);
    const blocked = async (name: string, reason: string): Promise<void> => {
      const before = snapshot();
      expect(await run(), name).toEqual({ exit: 1, lines: [`blocked — the resolution record of call 1 ${reason}; ${NO_CHANGE}`] });
      expect(snapshot(), name).toEqual(before);
    };
    const withRecord = async (name: string, record: unknown, reason: string): Promise<void> => {
      writeFileSync(resolutionFile(1), typeof record === "string" ? record : JSON.stringify(record));
      await blocked(name, reason);
    };
    await withRecord("does not parse", "{", "does not parse");
    await withRecord("another version", { ...parsed, version: "x" }, "does not parse");
    await withRecord("another call", { ...parsed, callNumber: 2 }, "names another call");
    await withRecord("another idempotency key", { ...parsed, idempotencyKey: "0".repeat(32) }, "names another idempotency key");
    await withRecord("another source", { ...parsed, source: "session_done" }, "has another source state");
    await withRecord("another destination", { ...parsed, destination: "session_done" }, "has another destination state");
    await withRecord("a destination its bundle entry does not give", { ...parsed, destination: "failed:cleanup_resolved" }, "names a destination its bundle entry does not give");
    writeFileSync(resolutionFile(1), valid);
    // The valid record, the call in a third state.
    setSession(1, { state: "attached" });
    await blocked("a third state", "names states the call is not in");
    setSession(1, { state: "failed:cleanup_unconfirmed" });
    // The valid record, the bundle no longer the file it names (changed, then removed).
    writeFileSync(bundleFile(1), "{\"bundle\":X}");
    await blocked("the bundle changed", "names a bundle that is no longer the file");
    rmSync(bundleFile(1));
    await blocked("the bundle is gone", "names a bundle that is no longer the file");
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    expect(readFileSync(resolutionFile(1)).equals(valid)).toBe(true);
    // The positive twin: everything as the interrupted run left it resolves, following the record.
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (bundle_ready)", "call 2: closed (failed:cleanup_resolved)"] });
    expect(readFileSync(resolutionFile(1)).equals(valid)).toBe(true);
    // A call already in its destination state: quarantined again later, the old record still holds for it.
    writeMarker(2);
    writeFileSync(bundleFile(1), "{\"bundle\":X}");
    await blocked("done, and the bundle changed", "names a bundle that is no longer the file");
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (bundle_ready)", "call 2: closed (failed:cleanup_resolved)"] });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q-6, Q-7: bundles and evidence
// ---------------------------------------------------------------------------------------------------------------

describe("Q-6: a published bundle is never removed or rewritten, and decides the state only with its recorded digest", () => {
  it("matching digest: bundle_ready; no digest, another digest, empty: failed:cleanup_resolved — every file byte-identical", async () => {
    await paid(5);
    const bytes = (n: number): string => `{"bundle":${n}}`;
    unconfirmed(1, { bundleSha256: sha256Hex(bytes(1)) });
    unconfirmed(2);
    unconfirmed(3, { bundleSha256: sha256Hex("something else") });
    unconfirmed(4, { bundleSha256: sha256Hex("") });
    unconfirmed(5);
    for (const n of [1, 2, 3]) writeFileSync(bundleFile(n), bytes(n));
    writeFileSync(bundleFile(4), "");
    for (const n of [1, 2, 3, 4, 5]) {
      writeFileSync(`${bundleFile(n)}.tmp`, "partial");
      runDir(n);
    }
    writeMarker(1);
    const digests = [1, 2, 3, 4].map((n) => session(n)?.bundleSha256);
    expect(await run()).toEqual({
      exit: 0,
      lines: [RESOLVED, "call 1: closed (bundle_ready)", "call 2: closed (failed:cleanup_resolved)", "call 3: closed (failed:cleanup_resolved)", "call 4: closed (failed:cleanup_resolved)", "call 5: closed (failed:cleanup_resolved)"],
    });
    expect([1, 2, 3, 4, 5].map(stateOf)).toEqual(["bundle_ready", "failed:cleanup_resolved", "failed:cleanup_resolved", "failed:cleanup_resolved", "failed:cleanup_resolved"]);
    for (const n of [1, 2, 3]) expect(readFileSync(bundleFile(n), "utf8")).toBe(bytes(n));
    expect(readFileSync(bundleFile(4), "utf8")).toBe("");
    expect(existsSync(bundleFile(5))).toBe(false);
    expect([1, 2, 3, 4].map((n) => session(n)?.bundleSha256)).toEqual(digests);
    // Only the partial output was removed.
    for (const n of [1, 2, 3, 4, 5]) {
      expect(entries(n, `${LOCAL_BUNDLE_FILE}.tmp`)).toEqual([]);
      expect(runDirs(n)).toEqual([]);
    }
    expect([1, 2, 3, 4, 5].map((n) => (resolution(n)["bundle"] as { classification?: string; present: boolean }).classification)).toEqual(["matches_recorded_digest", "no_recorded_digest", "digest_differs", "empty", undefined]);
    expect(resolution(2)["bundle"]).toEqual({ present: true, sha256: sha256Hex(bytes(2)), length: bytes(2).length, classification: "no_recorded_digest" });

    // Later: such a call is decided, and the decided-call cleanup keeps the bundle its resolution record names.
    for (const n of [1, 2, 3, 4, 5]) expect(recordUnverified({ home, callNumber: n }, "execution_failed:cleanup_resolved", world.now)).toMatchObject({ ok: true });
    const cleaner = inert();
    for (const n of [2, 3, 4]) {
      expect(await cleaner.cleanupDecided(loadCall(home, n)!.call)).toBe("nothing");
      expect(stateOf(n)).toBe("failed:cleanup_resolved");
    }
    for (const n of [2, 3]) expect(readFileSync(bundleFile(n), "utf8")).toBe(bytes(n));
    expect(readFileSync(bundleFile(4), "utf8")).toBe("");
    // Retention only: nothing was proved, attested, sent or started because of it, and collecting it gives no bundle.
    expect(await cleaner.collect(loadCall(home, 2)!.call, { ownerKey: loadCall(home, 2)!.ownerKey })).toEqual({ earlyReason: "execution_failed", detail: "cleanup_resolved" });
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
    expect(world.router.attested.size).toBe(0);

    // The negative twins of that one rule. A bundle NO valid record names is removed, as before:
    //  - the record names other bytes (the file was changed afterwards);
    writeFileSync(bundleFile(3), "changed afterwards");
    expect(await cleaner.cleanupDecided(loadCall(home, 3)!.call)).toBe("cleaned");
    expect(existsSync(bundleFile(3))).toBe(false);
    //  - a decided, failed call with a bundle and no resolution record at all.
    writeFileSync(bundleFile(5), bytes(5));
    rmSync(resolutionFile(5));
    setSession(5, { state: "failed:session_output_missing" });
    expect(await cleaner.cleanupDecided(loadCall(home, 5)!.call)).toBe("cleaned");
    expect(existsSync(bundleFile(5))).toBe(false);
  });

  it("a bundle that cannot be read in full: 1 and nothing changed; 0 once it is readable", async () => {
    await paid(2);
    unconfirmed(1);
    runDir(1);
    unconfirmed(2);
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    writeMarker(1);
    const before = snapshot();
    const refusal = { exit: 1, lines: [`blocked — the published bundle of call 1 cannot be read in full, so nothing can be recorded or checked about it; ${NO_CHANGE}`] };
    // No read permission.
    chmodSync(bundleFile(1), 0o000);
    try {
      expect(await run()).toEqual(refusal);
    } finally {
      chmodSync(bundleFile(1), 0o600);
    }
    expect(snapshot()).toEqual(before);
    expect(entries(2, CLEANUP_RESOLUTION_FILE)).toEqual([]);
    // Larger than the bound (256 KiB), and not a regular file.
    writeFileSync(bundleFile(1), Buffer.alloc(256 * 1024 + 1, 0x20));
    const large = snapshot();
    expect(await run()).toEqual(refusal);
    expect(snapshot()).toEqual(large);
    rmSync(bundleFile(1));
    mkdirSync(bundleFile(1));
    expect(await run()).toEqual(refusal);
    rmSync(bundleFile(1), { recursive: true });
    // Exactly at the bound it is readable.
    writeFileSync(bundleFile(1), Buffer.alloc(256 * 1024, 0x20));
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)"] });
    expect(readFileSync(bundleFile(1)).length).toBe(256 * 1024);
  });
});

describe("Q-7: evidence is preserved", () => {
  it("verdict, ledger, claim view, payment and hand-over artifacts, counters and deadlines are byte-identical after a resolution", async () => {
    await paid(3);
    const view = { version: "view", paymentId: "p", state: "closed" };
    unconfirmed(1, { attachAttempts: 3, prove: { attempts: 2, supervisor: gone }, lastView: view, endedReason: "x", attachSentAtMs: 5, attachedAtMs: 6, gateOpenedAtMs: 7 });
    runDir(1);
    // The call was decided while quarantined: its verdict and ledger line exist.
    expect(recordUnverified({ home, callNumber: 1 }, "execution_failed:cleanup_unconfirmed", world.now)).toMatchObject({ ok: true });
    setSession(2, { state: "attach_sent", attachAttempts: 2, supervisor: gone, lastView: view });
    committed(3, 1);
    writeMarker(1);
    const before = snapshot();
    const records = [1, 2, 3].map((n) => readExecution(dirOf(n))!);
    expect((await run()).exit).toBe(0);
    const after = snapshot();
    // Only: the marker, call 1's run directory, its resolution record and its execution record.
    const call = path.relative(dataDir, dirOf(1));
    expect(changed(before, after).filter((key) => !key.startsWith(path.join(call, "executor-run-")))).toEqual([path.join(call, CLEANUP_RESOLUTION_FILE), path.join(call, "execution.json"), path.relative(dataDir, marker())].sort());
    // In that execution record only the state changed (with its mirror and the write time).
    const now = readExecution(dirOf(1))!;
    expect({ ...now, session: { ...now.session, state: "x" }, lastState: "x", updatedAt: "x" }).toEqual({ ...records[0]!, session: { ...records[0]!.session, state: "x" }, lastState: "x", updatedAt: "x" });
    expect(now.session).toMatchObject({ state: "failed:cleanup_resolved", attachAttempts: 3, prove: { attempts: 2, supervisor: gone }, lastView: view, attachSentAtMs: 5, attachedAtMs: 6, gateOpenedAtMs: 7 });
    expect(readExecution(dirOf(2))).toEqual(records[1]);
    expect(readExecution(dirOf(3))).toEqual(records[2]);
    // Named one by one, for the records the rule lists.
    for (const name of ["ledger.jsonl", "mandate.json"]) expect(after[path.relative(dataDir, path.join(home, name))]).toBe(before[path.relative(dataDir, path.join(home, name))]);
    for (const name of ["call.json", "verdict.json", "owner.json", "intent.json", "order_final.json"]) {
      const key = path.join(call, name);
      expect(before[key], name).toBeDefined();
      expect(after[key], name).toBe(before[key]);
    }
    expect(verdictLines()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q-8: readers of the new state string
// ---------------------------------------------------------------------------------------------------------------

describe("Q-8: every reader of a session state handles `failed:cleanup_resolved`", () => {
  beforeEach(async () => {
    await paid(1);
    unconfirmed(1);
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    writeMarker(1);
    expect((await run()).exit).toBe(0);
    expect(stateOf(1)).toBe("failed:cleanup_resolved");
  });

  it("readExecution / updateExecution: read and written unchanged", () => {
    const record = readExecution(dirOf(1))!;
    expect(record.session?.state).toBe("failed:cleanup_resolved");
    updateExecution(dirOf(1), { recovered: true }, world.now);
    expect(readExecution(dirOf(1))).toMatchObject({ recovered: true, lastState: "failed:cleanup_resolved", session: record.session });
  });

  it("the quarantine read: not a quarantine — with the marker gone the home is open, for reserve and for a new paid call", async () => {
    expect(homeQuarantined(home)).toBe(false);
    expect(await reserve()).toEqual({ ok: true });
    expect(await plan(holding())).toMatchObject({ ok: true });
    expect(existsSync(marker())).toBe(false);
    // The twin: the state it replaced does quarantine the home.
    setSession(1, { state: "failed:cleanup_unconfirmed" });
    expect(homeQuarantined(home)).toBe(true);
    expect(await reserve()).toEqual(REFUSED);
  });

  it("cleanupDecided: terminal; the state is unchanged and the bundle its resolution record names is kept", async () => {
    runDir(1);
    expect(recordUnverified({ home, callNumber: 1 }, "execution_failed:cleanup_resolved", world.now)).toMatchObject({ ok: true });
    expect(await inert().cleanupDecided(loadCall(home, 1)!.call)).toBe("cleaned");
    expect(stateOf(1)).toBe("failed:cleanup_resolved");
    expect(runDirs(1)).toEqual([]);
    expect(readFileSync(bundleFile(1), "utf8")).toBe("{\"bundle\":1}");
    expect(await inert().cleanupDecided(loadCall(home, 1)!.call)).toBe("nothing");
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
  });

  it("the resume table: `{ ended: cleanup_resolved }`; nothing is sent, nothing is started, and a new process-check answer does not re-open it", async () => {
    expect(await resumeSession(home, 1, inert())).toEqual({ ended: "cleanup_resolved" });
    expect(await inert().start(loadCall(home, 1)!.call, { ownerKey: loadCall(home, 1)!.ownerKey, finalOrder: Buffer.from(readFileSync(path.join(dirOf(1), "order_final.json"))), idempotencyKey: readExecution(dirOf(1))!.idempotencyKey })).toMatchObject({ outcome: "refused" });
    expect(stateOf(1)).toBe("failed:cleanup_resolved");
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
    expect(front.requests).toEqual([]);
  });

  it("sessionPhase and the resume of the call: ended, and treated as this call's own ending", async () => {
    expect(sessionPhase(dirOf(1), loadCall(home, 1)!.call.deadlines!)).toEqual({ phase: "ended", until: 0, state: "failed:cleanup_resolved" });
    const logged: string[] = [];
    const resumed = await resumeCall({ router: world.router, lab: world.lab, now: world.now, log: (line) => void logged.push(line), transport: inert() }, { home, handoffDir: world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:cleanup_resolved" });
    // Not the quarantine's hold-back: the quarantine text is not logged for it.
    expect(logged.filter((line) => line.includes(QUARANTINE_MESSAGE))).toEqual([]);
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
  });

  it("verification: not pending — one not-verified verdict with that reason; then that verdict, unchanged", async () => {
    const slept: number[] = [];
    const verify = () => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: async (ms) => void slept.push(ms), transport: inert() }, { home, handoffDir: world.handoff, callNumber: 1 });
    const first = await verify();
    expect(first).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_resolved" } });
    expect(slept).toEqual([]);
    expect(verdictLines()).toHaveLength(1);
    expect(verdictLines()[0]).toMatchObject({ verified: false, unverifiedReason: "execution_failed:cleanup_resolved" });
    const saved = readFileSync(path.join(dirOf(1), "verdict.json"));
    const second = await verify();
    expect(second).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_resolved" } });
    expect(readFileSync(path.join(dirOf(1), "verdict.json")).equals(saved)).toBe(true);
    expect(verdictLines()).toHaveLength(1);
    // The bundle the record names is still there, and nothing was attested for it.
    expect(readFileSync(bundleFile(1), "utf8")).toBe("{\"bundle\":1}");
    expect(world.router.attested.size).toBe(0);
    expect({ requests, supervisors }).toEqual({ requests: 0, supervisors: 0 });
  });

  it("the audit: not derived as verified", async () => {
    await verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport: inert() }, { home, handoffDir: world.handoff, callNumber: 1 });
    const audited = await auditTask({ lab: world.lab }, { home });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    // The saved verdict, the ledger and the audit's own derivation agree: not verified. The bundle the resolution
    // record names is there, and the audit does not take it for a published one (its session record is not `bundle_ready`).
    expect(audited.report.calls[0]).toMatchObject({ callNumber: 1, savedVerified: false, ledgerVerified: false, derivedVerified: false, checks: { sessionRecordIsThisCall: false, bundleMatchesLocalSession: false }, disagreements: [] });
    expect(readFileSync(bundleFile(1), "utf8")).toBe("{\"bundle\":1}");
  });
});

describe("Q-3, Q-8 with a real session, a real proof and a real verdict", () => {
  it("the abandoned prover's call keeps exactly its committed output and is then proved and verified; quarantined again at `bundle_ready`, it is restored and audits as before", async () => {
    const groups: number[] = [];
    const real = (overrides: Partial<RequesterExecutorOptions> = {}): RequesterExecutorTransport => transportFor(overrides);
    try {
      // A real session through the front double: `session_done` with the binary's own committed output.
      expect(await plan(real())).toMatchObject({ ok: true, execution: "started" });
      const done = session(1)!;
      expect(done.state).toBe("session_done");
      groups.push(done.supervisor!.pgid);
      // The abandoned prover: one attempt counted, its (dead) owner's prove lock names its run, and the next prover
      // in this home wrote the marker for that call without changing any call's state.
      setSession(1, { prove: { attempts: 1, supervisor: gone } });
      const lock = path.join(home, PROVE_LOCK_FILE);
      const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
      writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: dead.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1, run: gone })}\n`);
      writeMarker(1);
      const output = path.join(dirOf(1), `executor-run-${done.runDirToken!}`);
      const outputBefore = snapshot(output);
      expect(Object.keys(outputBefore).some((key) => key.endsWith("secret.json"))).toBe(true);
      expect(await reserve()).toEqual(REFUSED);

      expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: left as it was (session_done); it resumes by the usual rules"] });
      // Immediately afterwards, with no resume: exactly the committed output, byte-identical; the counter unchanged.
      expect(runDirs(1)).toEqual([path.basename(output)]);
      expect(snapshot(output)).toEqual(outputBefore);
      expect(session(1)).toEqual({ ...done, prove: { attempts: 1, supervisor: gone } });

      // A later verification proves (the one attempt that is left) and ends verified.
      const verify = () => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport: real() }, { home, handoffDir: world.handoff, callNumber: 1 });
      const verified = await verify();
      expect(verified).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(session(1)).toMatchObject({ state: "bundle_ready", prove: { attempts: 2 } });
      expect(readFileSync(counterFile, "utf8").split("\n").filter((line) => line.startsWith("executor-prove "))).toHaveLength(1);
      const audit = async (): Promise<string> => {
        const audited = await auditTask({ lab: world.lab }, { home });
        if (!audited.ok) throw new Error(audited.reason);
        return JSON.stringify({ calls: audited.report.calls, disagreements: audited.report.disagreements });
      };
      const auditBefore = await audit();
      // (This fixture has no task verdict; the audit's one disagreement is that, before and after alike.)
      expect(JSON.parse(auditBefore)).toMatchObject({ calls: [{ callNumber: 1, savedVerified: true, ledgerVerified: true, derivedVerified: true, disagreements: [] }] });

      // Quarantined again, now at `bundle_ready`: the transport overwrites the state whatever it was.
      expect(await real({ confirmGone: async () => "ambiguous" }).cleanupDecided(loadCall(home, 1)!.call)).toBe("cleanup_unconfirmed");
      expect(stateOf(1)).toBe("failed:cleanup_unconfirmed");
      expect(existsSync(marker())).toBe(true);
      expect(JSON.parse(await audit())).toMatchObject({ calls: [{ savedVerified: true, derivedVerified: false }] });
      const bundle = readFileSync(bundleFile(1));
      const verdict = readFileSync(path.join(dirOf(1), "verdict.json"));
      const ledger = readFileSync(path.join(home, "ledger.jsonl"));
      const digest = session(1)!.bundleSha256;

      expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (bundle_ready)"] });
      expect(session(1)).toMatchObject({ state: "bundle_ready", bundleSha256: digest, prove: { attempts: 2 } });
      expect(readFileSync(bundleFile(1)).equals(bundle)).toBe(true);
      expect(readFileSync(path.join(dirOf(1), "verdict.json")).equals(verdict)).toBe(true);
      expect(readFileSync(path.join(home, "ledger.jsonl")).equals(ledger)).toBe(true);
      // The audit is what it was before the quarantine, and the saved verdict is returned as it is.
      expect(await audit()).toBe(auditBefore);
      const again = await verify();
      expect(again).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(readFileSync(path.join(dirOf(1), "verdict.json")).equals(verdict)).toBe(true);
      expect(verdictLines()).toHaveLength(1);
      expect(readFileSync(counterFile, "utf8").split("\n").filter((line) => line.startsWith("executor-prove "))).toHaveLength(1);
      expect(world.router.counts.purchase).toBe(1);
    } finally {
      for (const pgid of groups) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Q-9: every quarantine writer excluded, and the marker's ownership enforced
// ---------------------------------------------------------------------------------------------------------------

describe("Q-9: every writer of a quarantine is excluded by a lock the command holds", () => {
  it("each lock held by a live process: 3, nothing changed and no takeover line; that process killed: the next run takes its lock over and says so once (kind and pid, no path); a free lock: no line; the home resolved", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const before = snapshot();
    const LOCKED_LINE = "a lock is held: stop the requester first";
    // The four locks of the lock module, each held by a separate live process; each run also finds the lock of the
    // holder killed after the previous run, takes it over and prints exactly one line for it (CR-12; 3.8 amended in
    // the CR5 review), with the kind of the lock it asked for and the killed holder's pid.
    const locks: [string, string][] = [
      [path.join(dataDir, "owner.lock"), "the data directory lock"],
      [path.join(home, "hire.lock"), "the hire lock"],
      [path.join(home, "plan.lock"), "the planner lock"],
      [path.join(dirOf(1), "verify.lock"), "the decision lock of call 1"],
    ];
    let previous: { kind: string; pid: number } | undefined;
    for (const [lock, kind] of locks) {
      const holder = tsxChild(LOCK_HOLDER, [lock]);
      await holder.line("held");
      const ran = await run();
      expect(ran, lock).toEqual({ exit: 3, lines: [...(previous === undefined ? [] : [takeoverLine(previous.kind, previous.pid)]), LOCKED_LINE] });
      for (const line of ran.lines) expect(line, lock).not.toContain(dataDir);
      expect(snapshot(), lock).toEqual(before);
      await kill(holder.child);
      previous = { kind, pid: holder.child.pid! };
    }
    const locked = { exit: 3, lines: [LOCKED_LINE] };
    // The transport's own session lock, named by a live process. The killed decision-lock holder's lock is taken
    // over first and reported once; the session lock (the C1 scheme) is not a lock of the lock module.
    const owner = sleeper();
    await waitFor(() => owner.pid !== undefined);
    const sessionLock = path.join(dirOf(1), SESSION_LOCK_FILE);
    writeFileSync(sessionLock, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: owner.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken() })}\n`);
    expect(await run()).toEqual({ exit: 3, lines: [takeoverLine(previous!.kind, previous!.pid), LOCKED_LINE] });
    expect(snapshot()).toEqual(before);
    // Again: every lock of the module is free now — no takeover line.
    expect(await run()).toEqual(locked);
    expect(snapshot()).toEqual(before);
    // The same locks held by THIS process (a requester in the same process): also 3.
    await kill(owner);
    const mine = acquire(path.join(home, "plan.lock"), { log: () => undefined });
    expect(mine.status).toBe("held");
    expect(await run()).toEqual(locked);
    expect(snapshot()).toEqual(before);
    if (mine.status === "held") mine.lock.release();
    // Every holder is gone: each lock is taken over (or free) and the command resolves — the positive twin.
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    // The command released everything it took.
    for (const lock of [path.join(dataDir, "owner.lock"), path.join(home, "hire.lock"), path.join(home, "plan.lock"), path.join(dirOf(1), "verify.lock")]) expect(readdirSync(lock), lock).toEqual(["free"]);
    expect(existsSync(sessionLock)).toBe(false);
  }, 120_000);

  it("a printer that fails on the takeover line leaves no lock of the command held — for the planner's lock and for a call's decision lock", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const before = snapshot();
    const locks = [path.join(dataDir, "owner.lock"), path.join(home, "hire.lock"), path.join(home, "plan.lock"), path.join(dirOf(1), "verify.lock")];
    const sessionLock = path.join(dirOf(1), SESSION_LOCK_FILE);
    const failing = (seen: string[]) => (line: string): void => {
      seen.push(line);
      if (line.startsWith("took over")) throw new Error("the printer failed");
    };
    for (const [lock, kind] of [
      [path.join(home, "plan.lock"), "the planner lock"],
      [path.join(dirOf(1), "verify.lock"), "the decision lock of call 1"],
    ] as const) {
      // A lock left by a separate process that was killed holding it.
      const holder = tsxChild(LOCK_HOLDER, [lock]);
      await holder.line("held");
      await kill(holder.child);
      const seen: string[] = [];
      // The failure surfaces (thrown, or the command's exit 3), and nothing protected was changed.
      const outcome = await runQuarantineResolve(dataDir, TASK, undefined, failing(seen), { transport: { now: world.now } }).then(
        (exit) => ({ exit }),
        (error: unknown) => ({ thrown: error instanceof Error ? error.message : String(error) }),
      );
      expect(seen[0], kind).toBe(takeoverLine(kind, holder.child.pid!));
      expect(outcome, kind).toEqual(kind === "the planner lock" ? { thrown: "the printer failed" } : { exit: 3 });
      expect(snapshot(), kind).toEqual(before);
      // Every lock the command acquired — the one it took over included — is given back: free, held by nobody.
      for (const each of locks) if (existsSync(each)) expect(readdirSync(each), `${kind}: ${each}`).toEqual(["free"]);
      expect(readdirSync(lock), kind).toEqual(["free"]);
      expect(existsSync(sessionLock), kind).toBe(false);
    }
    // A following run takes every lock without a takeover line and resolves the home.
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
  }, 120_000);

  it("the locks are tried in the specified order, held until the answer is printed, and all released", async () => {
    // A home that no planner of this process has touched, so that every lock directory is the command's own doing.
    const task = "task-order";
    home = homeOf(task);
    makeHome(home);
    for (const n of [1, 2]) {
      writePrivateJson(path.join(privateDir(dirOf(n)), "execution.json"), { version: "subetha-exec-record-v1", transport: "requester-executor", witnessOrigin: front.origin, idempotencyKey: String(n).repeat(32), lastState: "failed:cleanup_unconfirmed", updatedAt: "x", session: { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone } });
    }
    writeMarker(1);
    const lockOf = { owner: path.join(dataDir, "owner.lock"), hire: path.join(home, "hire.lock"), plan: path.join(home, "plan.lock"), verify1: path.join(dirOf(1), "verify.lock"), session1: path.join(dirOf(1), SESSION_LOCK_FILE), verify2: path.join(dirOf(2), "verify.lock"), session2: path.join(dirOf(2), SESSION_LOCK_FILE) };
    const order = ["owner", "hire", "plan", "verify1", "session1", "verify2", "session2"] as const;
    const made = (): string[] => order.filter((name) => existsSync(lockOf[name]));
    const locked = { exit: 3, lines: ["a lock is held: stop the requester first"] };
    const take = (file: string): HeldLock => {
      const taken = acquire(file, { log: () => undefined });
      if (taken.status !== "held") throw new Error("not held");
      return taken.lock;
    };
    const foreignSession = (file: string): void => writeFileSync(file, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: process.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken() })}\n`);
    // Each lock in turn is held by somebody else: the command stops there, and nothing after it was even tried.
    let held = take(lockOf.owner);
    expect(await run({}, task)).toEqual(locked);
    expect(made()).toEqual(["owner"]);
    held.release();
    held = take(lockOf.hire);
    expect(await run({}, task)).toEqual(locked);
    expect(made()).toEqual(["owner", "hire"]);
    held.release();
    held = take(lockOf.plan);
    expect(await run({}, task)).toEqual(locked);
    expect(made()).toEqual(["owner", "hire", "plan"]);
    held.release();
    held = take(lockOf.verify1);
    expect(await run({}, task)).toEqual(locked);
    expect(made()).toEqual(["owner", "hire", "plan", "verify1"]);
    held.release();
    foreignSession(lockOf.session1);
    expect(await run({}, task)).toEqual(locked);
    expect(made()).toEqual(["owner", "hire", "plan", "verify1", "session1"]);
    rmSync(lockOf.session1);
    held = take(lockOf.verify2);
    expect(await run({}, task)).toEqual(locked);
    // Call 1's session lock was taken and given back before call 2's decision lock was tried.
    expect(made()).toEqual(["owner", "hire", "plan", "verify1", "verify2"]);
    held.release();
    foreignSession(lockOf.session2);
    expect(await run({}, task)).toEqual(locked);
    rmSync(lockOf.session2);
    expect(existsSync(marker())).toBe(true);
    for (const n of [1, 2]) expect(stateOf(n)).toBe("failed:cleanup_unconfirmed");

    // Nothing is held: resolved. When the answer is printed, every lock is still held by this process.
    const atPrint: Record<string, boolean>[] = [];
    const lines: string[] = [];
    const exit = await runQuarantineResolve(dataDir, task, undefined, (line) => {
      lines.push(line);
      atPrint.push({ ...Object.fromEntries((["owner", "hire", "plan", "verify1", "verify2"] as const).map((name) => [name, holds(lockOf[name])])), session1: existsSync(lockOf.session1), session2: existsSync(lockOf.session2) });
    });
    expect({ exit, lines }).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)"] });
    expect(atPrint).toHaveLength(3);
    for (const seen of atPrint) expect(seen).toEqual({ owner: true, hire: true, plan: true, verify1: true, verify2: true, session1: true, session2: true });
    // Afterwards everything is released: the module's locks hold their free baton, the session locks are gone.
    for (const name of ["owner", "hire", "plan", "verify1", "verify2"] as const) {
      expect(holds(lockOf[name]), name).toBe(false);
      expect(readdirSync(lockOf[name]), name).toEqual(["free"]);
    }
    expect([existsSync(lockOf.session1), existsSync(lockOf.session2)]).toEqual([false, false]);
  });

  it("the marker's removal checks its claim at the unlink: plan.lock lost before C4 — the marker stays", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const planLock = path.join(home, "plan.lock");
    let entry = "";
    let stolen = "";
    quarantineSeams.step = (name) => {
      if (name !== "rq_before_c4") return;
      // Somebody else's entry is in the lock directory now: this process no longer holds plan.lock.
      entry = readdirSync(planLock)[0]!;
      stolen = entry.replace(/[0-9a-f]{32}$/, newSupervisorToken());
      rmSync(path.join(planLock, entry), { recursive: true });
      mkdirSync(path.join(planLock, stolen));
    };
    expect(await run()).toEqual({ exit: 5, lines: [INCOMPLETE, "call 1: resolution record published", "call 1: state failed:cleanup_resolved published", "removing the home marker did not finish", STANDS] });
    expect(entry).toMatch(/^owner\./);
    expect(existsSync(marker())).toBe(true);
    expect(await reserve()).toEqual(REFUSED);
    // The lock is given back by hand (the test took it away); the twin: with the lock held to the end, the marker goes.
    delete quarantineSeams.step;
    rmSync(path.join(planLock, stolen), { recursive: true });
    mkdirSync(path.join(planLock, "free"));
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    expect(existsSync(marker())).toBe(false);
  });

  it("a real concurrent verifyCall of ANOTHER call, paused between writing the marker and that call's state: 3, marker kept; that process killed: the marker-only case, lifted only once that call's group is gone", async () => {
    await paid(2);
    // Call 1 ended unconfirmed and the home is quarantined by its state alone (no marker yet). Call 2 is another
    // call, whose recorded run is alive; a separate requester process verifies it right now.
    unconfirmed(1);
    runDir(1);
    const live = await liveIdentity();
    setSession(2, { state: "attached", attachAttempts: 1, supervisor: live.identity });
    const kept = runDir(2);
    expect(existsSync(marker())).toBe(false);
    const pauseDir = privateDir(path.join(world.root, "pause"));
    const verifier = tsxChild(UNSURE_VERIFIER, [home, world.handoff, front.origin, "2"], { NODE_ENV: "test", POC_TEST_PAUSE_AT: "re_after_cleanup_marker", POC_TEST_PAUSE_DIR: pauseDir, TEST_NOW: String(world.clock) });
    await verifier.line("ready");
    await waitFor(() => existsSync(path.join(pauseDir, "re_after_cleanup_marker.paused")), 60_000);
    // It wrote the marker for call 2; call 2's state is still the earlier one; it holds call 2's decision lock and
    // session lock, and none of call 1's.
    expect(JSON.parse(readFileSync(marker(), "utf8"))).toMatchObject({ callNumber: 2 });
    expect(stateOf(2)).toBe("attached");
    expect(JSON.parse(readFileSync(path.join(dirOf(2), SESSION_LOCK_FILE), "utf8"))).toMatchObject({ pid: verifier.child.pid });
    expect(readdirSync(path.join(dirOf(2), "verify.lock"))).toEqual([expect.stringMatching(new RegExp(`^owner\\.${verifier.child.pid}\\.`))]);
    expect(existsSync(path.join(dirOf(1), SESSION_LOCK_FILE))).toBe(false);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 3, lines: ["a lock is held: stop the requester first"] });
    expect(snapshot()).toEqual(before);
    expect(stateOf(1)).toBe("failed:cleanup_unconfirmed");

    // The verifier is killed there (SIGKILL): its locks are taken over, and call 2 is the marker's call in an
    // earlier state. Its recorded group is still alive: nothing is changed, the marker stays.
    await kill(verifier.child);
    // The dead verifier's decision lock of call 2 is taken over and reported once (its session lock, the C1 scheme,
    // is taken over silently).
    expect(await run()).toEqual({ exit: 1, lines: [takeoverLine("the decision lock of call 2", verifier.child.pid!), `unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(existsSync(marker())).toBe(true);
    expect(runDirs(2)).toEqual([`executor-run-${kept}`]);
    // The leftover group is ended by hand; only now is the marker removed. Call 2 keeps its state; call 1 is closed.
    await kill(live.child);
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: output no longer allowed was removed (attached)"] });
    expect(existsSync(marker())).toBe(false);
    expect(stateOf(2)).toBe("attached");
    expect(runDirs(2)).toEqual([]);
    expect(verdictLines()).toEqual([]);
  }, 120_000);

  it("reserve() without plan.lock in a quarantined home: refused, and it writes no marker — also when the command resolves the home meanwhile", async () => {
    await paid(1);
    unconfirmed(1);
    expect(existsSync(marker())).toBe(false);
    expect(await reserve()).toEqual(REFUSED);
    expect(existsSync(marker())).toBe(false);
    // Removing the marker by hand lifts nothing: the state still blocks, for reserve and for a new paid call.
    writeMarker(1);
    rmSync(marker());
    expect(await reserve()).toEqual(REFUSED);
    const quotes = world.router.counts.quote;
    expect(await plan(transportFor())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed" });
    expect(world.router.counts.quote).toBe(quotes);
    // The planner holds plan.lock when it calls reserve: there the missing marker IS repaired.
    expect(JSON.parse(readFileSync(marker(), "utf8"))).toMatchObject({ callNumber: 1 });
    rmSync(marker());

    // A direct reserve() paused after its read; the command resolves the home; the reserve continues.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let paused!: () => void;
    const reached = new Promise<void>((resolve) => (paused = resolve));
    quarantineSeams.afterReserveRead = async () => {
      paused();
      await gate;
    };
    const stale = reserve();
    await reached;
    delete quarantineSeams.afterReserveRead;
    expect((await run()).exit).toBe(0);
    expect(existsSync(marker())).toBe(false);
    release();
    // Its answer is what it read; it published nothing, stale or not, and the home is open.
    expect(await stale).toEqual(REFUSED);
    expect(existsSync(marker())).toBe(false);
    expect(await reserve()).toEqual({ ok: true });
  });

  it("reserve() under plan.lock repairs a missing marker; with the lock released after its read it writes nothing", async () => {
    await paid(1);
    unconfirmed(1);
    const planLock = path.join(home, "plan.lock");
    const take = (): HeldLock => {
      const taken = acquire(planLock, { log: () => undefined });
      if (taken.status !== "held") throw new Error("plan.lock not held");
      return taken.lock;
    };
    const held = take();
    expect(await reserve()).toEqual(REFUSED);
    expect(JSON.parse(readFileSync(marker(), "utf8"))).toMatchObject({ version: "subetha-cleanup-unconfirmed-v1", callNumber: 1 });
    held.release();
    rmSync(marker());
    // The lock is held when reserve reads, and released before it would write.
    const again = take();
    quarantineSeams.afterReserveRead = () => void again.release();
    expect(await reserve()).toEqual(REFUSED);
    expect(existsSync(marker())).toBe(false);
  });

  it("stale and foreign claims write nothing; the same claims, held, write", async () => {
    await paid(2);
    const otherHome = homeOf("task-other");
    makeHome(otherHome);
    await paid(1, otherHome);
    const present = (transport: RequesterExecutorTransport, claim: MarkerClaim) => presentMarkerClaim(transport, 1, claim);
    const noMarker = (): void => {
      expect(existsSync(marker())).toBe(false);
      expect(existsSync(marker(otherHome))).toBe(false);
    };
    const foreign = transportFor({}, otherHome);
    const sibling = transportFor();

    // { session: n }: only while THIS instance holds the session lock of call n of ITS home.
    const seen: Record<string, string> = {};
    setSession(1, { state: "attached", attachAttempts: 1, supervisor: gone });
    const holder = transportFor({
      confirmGone: async () => {
        // Inside `cleanupDecided`: this instance holds calls/1/session.lock of its own home, and nothing else.
        seen["another call of the same home"] = present(holder, { session: 2 });
        seen["a transport of another home, for its own call 1"] = present(foreign, { session: 1 });
        seen["another instance of the same home"] = present(sibling, { session: 1 });
        noMarker();
        seen["held"] = present(holder, { session: 1 });
        rmSync(marker());
        // The lock file no longer carries this acquisition's token (somebody replaced it).
        const lock = path.join(dirOf(1), SESSION_LOCK_FILE);
        const body = readFileSync(lock, "utf8");
        writeFileSync(lock, body.replace(/"token":"[0-9a-f]+"/, `"token":"${newSupervisorToken()}"`));
        seen["the lock file lost"] = present(holder, { session: 1 });
        writeFileSync(lock, body);
        return "empty";
      },
    });
    expect(present(holder, { session: 1 })).toBe("refused");
    expect(await holder.cleanupDecided(loadCall(home, 1)!.call)).toBe("cleaned");
    expect(seen).toEqual({ "another call of the same home": "refused", "a transport of another home, for its own call 1": "refused", "another instance of the same home": "refused", held: "written", "the lock file lost": "refused" });
    // After the lock was released (the table's entry is gone, the lock file too).
    expect(present(holder, { session: 1 })).toBe("refused");
    noMarker();

    // { plan }: only while this process holds plan.lock of the transport's own home, checked at the write.
    const planLock = path.join(home, "plan.lock");
    expect(holds(planLock)).toBe(false);
    expect(present(sibling, { plan: true })).toBe("refused");
    const taken = acquire(planLock, { log: () => undefined });
    if (taken.status !== "held") throw new Error("plan.lock not held");
    expect(holds(planLock)).toBe(true);
    expect(present(foreign, { plan: true })).toBe("refused");
    noMarker();
    expect(present(sibling, { plan: true })).toBe("written");
    rmSync(marker());
    // `holds` was true a moment ago; the lock is released; the claim is checked again at the write.
    taken.lock.release();
    expect(holds(planLock)).toBe(false);
    expect(present(sibling, { plan: true })).toBe("refused");
    noMarker();
    // A plan.lock that another process holds is not this process's.
    const elsewhere = tsxChild(LOCK_HOLDER, [planLock]);
    await elsewhere.line("held");
    expect(holds(planLock)).toBe(false);
    expect(present(sibling, { plan: true })).toBe("refused");
    await kill(elsewhere.child);

    // No claim, and things that are not a claim.
    for (const claim of [undefined, null, {}, { plan: false }, { plan: "true" }, { session: "1" }, { plan: true, session: 1 }, true, "plan"]) expect(present(sibling, claim as unknown as MarkerClaim), JSON.stringify(claim)).toBe("refused");
    noMarker();
    // A refused write blocks the home in this process (it could not publish the block): fail closed.
    expect(await reserve()).toEqual(REFUSED);
  }, 60_000);

  it("holds(): true only for an unreleased acquisition of this process at this very path, read when asked", () => {
    const lock = path.join(world.root, "some.lock");
    expect(holds(lock)).toBe(false);
    expect(existsSync(lock)).toBe(false);
    const taken = acquire(lock, { log: () => undefined });
    if (taken.status !== "held") throw new Error("not held");
    expect(holds(lock)).toBe(true);
    expect(holds(path.join(world.root, "other.lock"))).toBe(false);
    // The directory's one entry is replaced by another owner's: read now, not remembered.
    const stolen = path.join(lock, taken.lock.entry.replace(/[0-9a-f]{32}$/, newSupervisorToken()));
    const fs = { mine: path.join(lock, taken.lock.entry), stolen };
    rmSync(fs.mine, { recursive: true });
    mkdirSync(fs.stolen);
    expect(holds(lock)).toBe(false);
    rmSync(fs.stolen, { recursive: true });
    mkdirSync(fs.mine);
    expect(holds(lock)).toBe(true);
    expect(taken.lock.release()).toBe("released");
    expect(holds(lock)).toBe(false);
    expect(readdirSync(lock)).toEqual(["free"]);
    // `holds` created, renamed and removed nothing.
    expect(readdirSync(world.root).filter((name) => name.startsWith("other.lock"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Counterexamples of review round 1
// ---------------------------------------------------------------------------------------------------------------

describe("the preflight asks every distinct complete identity (Q-2)", () => {
  it("two records that share a token but name different groups are two identities: the live one is found; the very same identity is asked once", async () => {
    await paid(2);
    const live = await liveIdentity();
    // Call 1 records a group that does not exist; call 2 the SAME token with a live group that does not carry it.
    unconfirmed(1);
    setSession(2, { state: "attached", attachAttempts: 1, supervisor: { ...gone, pgid: live.identity.pgid } });
    runDir(2);
    writeMarker(1);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(live.child.exitCode).toBeNull();
    // Each of the four members makes another identity (asked separately); the identical one is asked once.
    await kill(live.child);
    setSession(1, { prove: { attempts: 1, supervisor: { ...gone, startedAtMs: 2 } } });
    setSession(2, { supervisor: gone, prove: { attempts: 0, supervisor: { ...gone, bootId: "00000000-0000-4000-8000-000000000000" } } });
    const asked: SupervisorIdentity[] = [];
    expect((await run({ confirmGone: async (identity) => (asked.push(identity), "empty") })).exit).toBe(0);
    expect(asked).toEqual([gone, { ...gone, startedAtMs: 2 }, { ...gone, bootId: "00000000-0000-4000-8000-000000000000" }]);
  });

  it("the run a dead prove-lock owner named is asked even when it shares its token with a call's identity", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    const live = await liveIdentity();
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    writeFileSync(path.join(home, PROVE_LOCK_FILE), `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: dead.pid, bootId: gone.bootId, processStartedAtMs: 1, token: newSupervisorToken(), callNumber: 1, run: { ...gone, pgid: live.identity.pgid } })}\n`);
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    await kill(live.child);
    expect((await run()).exit).toBe(0);
  });
});

describe("the marker is durable before anything depends on it (CR-15), also when it already existed", () => {
  it("an existing marker: the home is fsynced before the first protected change; if that fails, nothing is changed", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const before = snapshot();
    // The command holds call 1's session lock from before it reads until it exits: a sync of the home while that
    // lock exists is the command's own (the lock module syncs the home earlier, when it takes the home's locks).
    const sessionLock = path.join(dirOf(1), SESSION_LOCK_FILE);
    const seen: { record: boolean; state: string | undefined; runDirs: number }[] = [];
    let fail = true;
    fsHooks.fsyncDir = (dir) => {
      if (dir === home && existsSync(sessionLock) && existsSync(marker())) {
        seen.push({ record: existsSync(resolutionFile(1)), state: stateOf(1), runDirs: runDirs(1).length });
        if (fail) throw new Error("fsync error");
      }
      realFsyncDir(dir);
    };
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — confirming the durability of the home marker failed; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    expect(seen).toEqual([{ record: false, state: "failed:cleanup_unconfirmed", runDirs: 1 }]);
    // The twin: the sync succeeds — and it came before the record, the removal and the state.
    fail = false;
    expect((await run()).exit).toBe(0);
    expect(seen[1]).toEqual({ record: false, state: "failed:cleanup_unconfirmed", runDirs: 1 });
  });
});

describe("the marker's claim is checked again immediately before the rename that publishes it (CR-16)", () => {
  it("plan.lock released, or the session lock replaced, during the temp-file write: nothing is published and no temp file is left", async () => {
    await paid(1);
    const sibling = transportFor();
    const planLock = path.join(home, "plan.lock");
    const writingMarker = (bytes: Uint8Array): boolean => Buffer.from(bytes).includes("subetha-cleanup-unconfirmed-v1");
    const leftovers = (): string[] => readdirSync(home).filter((name) => name.startsWith(CLEANUP_MARKER_FILE));
    // { plan }: held when the write begins, released while the temp file is written.
    let taken = acquire(planLock, { log: () => undefined });
    if (taken.status !== "held") throw new Error("plan.lock not held");
    const first = taken.lock;
    let during = 0;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (writingMarker(bytes)) {
        during += 1;
        first.release();
      }
      return realWrite(fd, bytes, offset, length);
    };
    expect(presentMarkerClaim(sibling, 1, { plan: true })).toBe("refused");
    expect(during).toBe(1);
    expect(leftovers()).toEqual([]);
    // The twin: the lock held through the write.
    fsHooks.write = realWrite;
    taken = acquire(planLock, { log: () => undefined });
    if (taken.status !== "held") throw new Error("plan.lock not held");
    expect(presentMarkerClaim(sibling, 1, { plan: true })).toBe("written");
    taken.lock.release();
    rmSync(marker());

    // { session: n }: the lock file stops carrying this acquisition's token while the temp file is written.
    setSession(1, { state: "attached", attachAttempts: 1, supervisor: gone });
    const seen: string[] = [];
    const holder = transportFor({
      confirmGone: async () => {
        const lock = path.join(dirOf(1), SESSION_LOCK_FILE);
        const body = readFileSync(lock, "utf8");
        fsHooks.write = (fd, bytes, offset, length) => {
          if (writingMarker(bytes)) writeFileSync(lock, body.replace(/"token":"[0-9a-f]+"/, `"token":"${newSupervisorToken()}"`));
          return realWrite(fd, bytes, offset, length);
        };
        seen.push(presentMarkerClaim(holder, 1, { session: 1 }));
        fsHooks.write = realWrite;
        seen.push(String(leftovers().length));
        writeFileSync(lock, body);
        seen.push(presentMarkerClaim(holder, 1, { session: 1 }));
        rmSync(marker());
        return "empty";
      },
    });
    expect(await holder.cleanupDecided(loadCall(home, 1)!.call)).toBe("cleaned");
    expect(seen).toEqual(["refused", "0", "written"]);
  });
});

describe("a resolution record is followed only when it says what the evidence says (3.3)", () => {
  it("records whose classification contradicts the bundle and the recorded digest, and records with a malformed member: 1; the same forged record gives no retention in cleanupDecided", async () => {
    await paid(1);
    const bytes = "{\"bundle\":1}";
    const digest = sha256Hex(bytes);
    const base = { version: "subetha-cleanup-resolution-v1", callNumber: 1, idempotencyKey: readExecution(dirOf(1))!.idempotencyKey, at: new Date(world.now()).toISOString(), source: "failed:cleanup_unconfirmed", checked: [{ pgid: gone.pgid, bootId: gone.bootId, startedAtMs: gone.startedAtMs }] };
    const empty = sha256Hex("");
    const refused = async (name: string, file: string, recorded: string | undefined, record: unknown, reason: string): Promise<void> => {
      writeFileSync(bundleFile(1), file);
      updateExecution(dirOf(1), { session: { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone, ...(recorded === undefined ? {} : { bundleSha256: recorded }) } }, world.now);
      writeFileSync(resolutionFile(1), JSON.stringify(record));
      writeMarker(1);
      const before = snapshot();
      expect(await run(), name).toEqual({ exit: 1, lines: [`blocked — the resolution record of call 1 ${reason}; ${NO_CHANGE}`] });
      expect(snapshot(), name).toEqual(before);
    };
    const disagrees = "does not agree with the bundle and the digest the call records";
    // An EMPTY bundle whose recorded digest matches, described as a published one.
    await refused("empty described as published", "", empty, { ...base, destination: "bundle_ready", bundle: { present: true, sha256: empty, length: 0, classification: "matches_recorded_digest" } }, disagrees);
    // A non-empty bundle whose recorded digest matches, described as one without a recorded digest.
    await refused("published described as without digest", bytes, digest, { ...base, destination: "failed:cleanup_resolved", bundle: { present: true, sha256: digest, length: bytes.length, classification: "no_recorded_digest" } }, disagrees);
    // A bundle with another recorded digest, described as one without; and one without, described as differing.
    await refused("differing described as without digest", bytes, empty, { ...base, destination: "failed:cleanup_resolved", bundle: { present: true, sha256: digest, length: bytes.length, classification: "no_recorded_digest" } }, disagrees);
    await refused("without digest described as differing", bytes, undefined, { ...base, destination: "failed:cleanup_resolved", bundle: { present: true, sha256: digest, length: bytes.length, classification: "digest_differs" } }, disagrees);
    // The schema, member by member.
    const good = { ...base, destination: "failed:cleanup_resolved", bundle: { present: true, sha256: digest, length: bytes.length, classification: "no_recorded_digest" } };
    for (const [name, record] of [
      ["checked: [null]", { ...good, checked: [null] }],
      ["an identity with a token", { ...good, checked: [{ pgid: 1, bootId: "b", startedAtMs: 1, token: "t" }] }],
      ["an identity without its group", { ...good, checked: [{ bootId: "b", startedAtMs: 1 }] }],
      ["checked is not a list", { ...good, checked: {} }],
      ["no time", { ...good, at: "not a time" }],
      ["an extra member", { ...good, override: true }],
      ["an extra bundle member", { ...good, bundle: { ...good.bundle, note: "x" } }],
      ["a negative length", { ...good, bundle: { ...good.bundle, length: -1 } }],
    ] as const) {
      await refused(name, bytes, undefined, record, "does not parse");
    }
    // The twin: the record that says what the evidence says is followed.
    writeFileSync(resolutionFile(1), JSON.stringify(good));
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    expect(readFileSync(bundleFile(1), "utf8")).toBe(bytes);

    // Retention uses the same validation: with the valid record the decided-call cleanup keeps the bundle; with a
    // record that misdescribes the same bundle it does not.
    expect(recordUnverified({ home, callNumber: 1 }, "execution_failed:cleanup_resolved", world.now)).toMatchObject({ ok: true });
    expect(await inert().cleanupDecided(loadCall(home, 1)!.call)).toBe("nothing");
    expect(readFileSync(bundleFile(1), "utf8")).toBe(bytes);
    writeFileSync(resolutionFile(1), JSON.stringify({ ...good, bundle: { ...good.bundle, classification: "digest_differs" } }));
    expect(await inert().cleanupDecided(loadCall(home, 1)!.call)).toBe("cleaned");
    expect(existsSync(bundleFile(1))).toBe(false);
  });
});

describe("a session record that parses but is malformed decides nothing (3.3)", () => {
  it("a misspelled state with committed output, and members of the wrong shape: 1, the output untouched; corrected: its output is kept as the table says", async () => {
    await paid(2);
    unconfirmed(1);
    const kept = committed(2, 0);
    writeMarker(1);
    const good = readExecution(dirOf(2))!.session!;
    const malformed: [string, Record<string, unknown>][] = [
      ["a misspelled state", { ...good, state: "session_don" }],
      ["an empty ending", { ...good, state: "failed:" }],
      ["a state that is not a string", { ...good, state: 7 }],
      ["a counter that is not a number", { ...good, attachAttempts: "1" }],
      ["a negative prove counter", { ...good, prove: { attempts: -1 } }],
      ["session_done without the digest of its output", { ...good, secretSha256: undefined }],
      ["session_done without its run directory's token", { ...good, runDirToken: undefined }],
      ["a digest that is not one", { ...good, secretSha256: "abc" }],
      ["bundle_ready without the bundle's digest", { ...good, state: "bundle_ready" }],
      ["a session that is not an object", [] as unknown as Record<string, unknown>],
    ];
    for (const [name, session] of malformed) {
      updateExecution(dirOf(2), { session: session as unknown as SessionProgress }, world.now);
      const before = snapshot();
      expect(await run(), name).toEqual({ exit: 1, lines: [`blocked — the execution record of call 2 is malformed; ${NO_CHANGE}`] });
      expect(snapshot(), name).toEqual(before);
      expect(runDirs(2), name).toEqual([`executor-run-${kept}`]);
    }
    updateExecution(dirOf(2), { session: good }, world.now);
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: left as it was (session_done); it resumes by the usual rules"] });
    expect(runDirs(2)).toEqual([`executor-run-${kept}`]);
  });
});

describe("a home that also holds records of another transport kind", () => {
  const foreignReason = (n: number): string => `blocked — call ${n} belongs to another transport kind and holds something this command would have to change or remove; ${NO_CHANGE}`;
  const asWitness = (n: number, extra: Record<string, unknown> = {}): void =>
    writePrivateJson(path.join(dirOf(n), "execution.json"), { version: "subetha-exec-record-v1", transport: "witness", witnessOrigin: front.origin, idempotencyKey: readExecution(dirOf(n))!.idempotencyKey, lastState: "started", updatedAt: "x", ...extra });

  it("such a record that the command would have to change or clean stops it before any change: 1", async () => {
    await paid(2);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const original = readFileSync(path.join(dirOf(2), "execution.json"));
    const cases: [string, () => void, () => void][] = [
      ["another kind, ended unconfirmed", () => asWitness(2, { session: { state: "failed:cleanup_unconfirmed", attachAttempts: 1, supervisor: gone } }), () => undefined],
      ["another kind, with a run directory", () => (asWitness(2), void runDir(2)), () => rmSync(path.join(dirOf(2), runDirs(2)[0]!), { recursive: true })],
      ["another kind, with a partial bundle", () => (asWitness(2), writeFileSync(`${bundleFile(2)}.tmp`, "partial")), () => rmSync(`${bundleFile(2)}.tmp`)],
      ["another kind, with a resolution record", () => (asWitness(2), writeFileSync(resolutionFile(2), "{}")), () => rmSync(resolutionFile(2))],
      ["another kind, named by the marker", () => (asWitness(2), writeMarker(2)), () => writeMarker(1)],
    ];
    for (const [name, make, undo] of cases) {
      make();
      const before = snapshot();
      expect(await run(), name).toEqual({ exit: 1, lines: [foreignReason(2)] });
      expect(snapshot(), name).toEqual(before);
      expect(runDirs(1), name).toHaveLength(1);
      expect(stateOf(1), name).toBe("failed:cleanup_unconfirmed");
      undo();
      writeFileSync(path.join(dirOf(2), "execution.json"), original);
    }
    // The twin: with call 2 this transport's own again, the home resolves.
    expect((await run()).exit).toBe(0);
  });

  it("such a record with nothing to change or clean is locked, read, its identities checked, and never changed", async () => {
    await paid(3);
    unconfirmed(1);
    asWitness(2);
    // A record of another kind that carries a recorded group, and that group is alive: it stands in the way like
    // any other identity of the home.
    const live = await liveIdentity();
    asWitness(3, { session: { state: "attached", attachAttempts: 1, supervisor: live.identity } });
    writeMarker(1);
    const records = [2, 3].map((n) => readFileSync(path.join(dirOf(n), "execution.json")));
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`unconfirmed — process group ${live.identity.pgid} could not be confirmed gone; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    await kill(live.child);
    // Their locks are taken like the others': a held one is exit 3.
    const held = acquire(path.join(dirOf(2), "verify.lock"), { log: () => undefined });
    if (held.status !== "held") throw new Error("not held");
    expect((await run()).exit).toBe(3);
    held.lock.release();
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: left as it was (none); it resumes by the usual rules", "call 3: left as it was (attached); it resumes by the usual rules"] });
    [2, 3].forEach((n, index) => expect(readFileSync(path.join(dirOf(n), "execution.json")).equals(records[index]!)).toBe(true));
  });
});

describe("the command is offline and does not depend on the configured witness origin", () => {
  const ORIGIN_B = "https://witness-b.example";
  const holdingAt = (origin: string): RequesterTransport => ({ kind: "requester-executor", witnessOrigin: origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) });
  const configFile = (): string => path.join(dataDir, "config.json");
  const setConfiguredOrigin = (origin: string): void => {
    const config = JSON.parse(readFileSync(configFile(), "utf8")) as Record<string, unknown>;
    writeFileSync(configFile(), JSON.stringify({ ...config, witnessOrigin: origin, routerUrl: origin }));
  };

  it("resolved under witness A; the configuration changed to B; a call of B quarantined: it is resolved, and the A call's earlier resolution record is read as valid — under either configuration", async () => {
    // Call 1 belongs to witness A (the configured one) and is resolved, with a bundle its record names.
    await paid(1);
    unconfirmed(1);
    writeFileSync(bundleFile(1), "{\"bundle\":1}");
    writeMarker(1);
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)"] });
    // The configuration now names witness B, and call 2 is planned and quarantined under B.
    setConfiguredOrigin(ORIGIN_B);
    expect(await plan(holdingAt(ORIGIN_B))).toMatchObject({ ok: true });
    expect([readExecution(dirOf(1))!.witnessOrigin, readExecution(dirOf(2))!.witnessOrigin]).toEqual([front.origin, ORIGIN_B]);
    unconfirmed(2);
    runDir(2);
    writeMarker(2);
    const firstCall = snapshot(dirOf(1));
    expect(await reserve()).toEqual(REFUSED);
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)"] });
    expect(snapshot(dirOf(1))).toEqual(firstCall);
    expect(stateOf(2)).toBe("failed:cleanup_resolved");
    expect(runDirs(2)).toEqual([]);
    expect(resolution(2)).toMatchObject({ callNumber: 2, destination: "failed:cleanup_resolved" });
    expect(existsSync(marker())).toBe(false);
    // And with the configuration back at A, a third quarantine (of the B call) resolves just the same.
    setConfiguredOrigin(front.origin);
    setSession(2, { state: "failed:cleanup_unconfirmed" });
    const records = [1, 2].map((n) => readFileSync(resolutionFile(n)));
    expect(await run()).toEqual({ exit: 0, lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: closed (failed:cleanup_resolved)"] });
    [1, 2].forEach((n, index) => expect(readFileSync(resolutionFile(n)).equals(records[index]!)).toBe(true));
    expect(snapshot(dirOf(1))).toEqual(firstCall);
  });

  it("a home whose calls are all of another origin than the configuration's, and a data directory with NO usable configuration: resolved by the same rules", async () => {
    for (const configuration of ["another origin", "unparseable", "absent"] as const) {
      const task = `task-${configuration.replace(" ", "-")}`;
      home = homeOf(task);
      makeHome(home);
      expect(await plan(holdingAt(ORIGIN_B))).toMatchObject({ ok: true });
      expect(await plan(holdingAt(ORIGIN_B))).toMatchObject({ ok: true });
      expect(await plan(holdingAt(ORIGIN_B))).toMatchObject({ ok: true });
      unconfirmed(1);
      runDir(1);
      // Held-back calls of that origin get their retention like any other: an `attached` call loses its run
      // directory, committed output that may still be proved is kept.
      setSession(2, { state: "attached", attachAttempts: 1, supervisor: gone });
      runDir(2);
      const kept = committed(3, 0);
      writeMarker(1);
      if (configuration === "unparseable") writeFileSync(configFile(), "{");
      if (configuration === "absent") rmSync(configFile());
      expect(await run({}, task), configuration).toEqual({
        exit: 0,
        lines: [RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: output no longer allowed was removed (attached)", "call 3: left as it was (session_done); it resumes by the usual rules"],
      });
      expect([runDirs(1), runDirs(2), runDirs(3)], configuration).toEqual([[], [], [`executor-run-${kept}`]]);
      expect(existsSync(marker()), configuration).toBe(false);
      // The checks are not relaxed for it: the same home with a live recorded group is still exit 1.
      const live = await liveIdentity();
      setSession(2, { supervisor: live.identity });
      writeMarker(2);
      expect((await run({}, task)).exit, configuration).toBe(1);
      await kill(live.child);
      expect((await run({}, task)).exit, configuration).toBe(0);
    }
    // No configuration was created or repaired by the command.
    expect(existsSync(configFile())).toBe(false);
  });

  it("no network access of any kind: no socket is opened, no name is looked up, nothing is fetched", async () => {
    const net = (await import("node:net")).default;
    const dns = (await import("node:dns")).default;
    await paid(2);
    unconfirmed(1);
    runDir(1);
    committed(2, 2);
    writeMarker(1);
    let connects = 0;
    let lookups = 0;
    let fetches = 0;
    const connect = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: import("node:net").Socket) {
      connects += 1;
      return this;
    } as unknown as typeof net.Socket.prototype.connect);
    const lookup = vi.spyOn(dns, "lookup").mockImplementation((() => {
      lookups += 1;
    }) as unknown as typeof dns.lookup);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("no fetch is expected");
    }) as typeof fetch;
    try {
      // The command exactly as the command line builds it: no member of the transport is replaced.
      const lines: string[] = [];
      expect(await runQuarantineResolve(dataDir, TASK, undefined, (line) => void lines.push(line))).toBe(0);
      expect(lines).toEqual([RESOLVED, "call 1: closed (failed:cleanup_resolved)", "call 2: output no longer allowed was removed (failed:prove_failed)"]);
      expect({ connects, lookups, fetches }).toEqual({ connects: 0, lookups: 0, fetches: 0 });
      // The twin: the spies do see a connection, a lookup and a fetch when there is one.
      new net.Socket().connect(front.port, "127.0.0.1");
      dns.lookup("localhost", () => undefined);
      await fetch(front.origin).catch(() => undefined);
      expect({ connects, lookups, fetches }).toEqual({ connects: 1, lookups: 1, fetches: 1 });
    } finally {
      connect.mockRestore();
      lookup.mockRestore();
      globalThis.fetch = realFetch;
    }
    expect(front.requests).toEqual([]);
  });
});

describe("what the command says is what it established", () => {
  it("a damaged ledger is 1 also when no call is held back (only calls to close)", async () => {
    await paid(1);
    unconfirmed(1);
    runDir(1);
    writeMarker(1);
    const ledger = readFileSync(path.join(home, "ledger.jsonl"));
    writeFileSync(path.join(home, "ledger.jsonl"), Buffer.concat([ledger, Buffer.from("{not json\n")]));
    const before = snapshot();
    expect(await run()).toEqual({ exit: 1, lines: [`blocked — a record of this home cannot be read; ${NO_CHANGE}`] });
    expect(snapshot()).toEqual(before);
    writeFileSync(path.join(home, "ledger.jsonl"), ledger);
    expect((await run()).exit).toBe(0);
  });

  it("after a partial run the marker cannot be looked at: the output says its presence is not confirmed, never that it exists", async () => {
    await paid(1);
    unconfirmed(1);
    writeMarker(1);
    quarantineSeams.step = (name) => {
      if (name !== "rq_after_c3_call_1") return;
      // From here nothing in the home can be looked at (no search permission on it).
      chmodSync(home, 0o000);
      throw new Error("interrupted here");
    };
    let ran: Ran;
    try {
      ran = await run();
    } finally {
      chmodSync(home, 0o700);
    }
    expect(ran).toEqual({ exit: 5, lines: [INCOMPLETE, "call 1: resolution record published", "call 1: state failed:cleanup_resolved published", "publishing the state of call 1 did not finish", "whether the marker exists could not be confirmed"] });
    expect(ran.lines).not.toContain(STANDS);
    expect(resolutionOutput({ outcome: "incomplete", changes: [], marker: "unknown" }).lines.at(-1)).toBe("whether the marker exists could not be confirmed");
    expect(resolutionOutput({ outcome: "incomplete", changes: [], marker: "absent" }).lines.at(-1)).toBe("the marker does not exist");
    expect(resolutionOutput({ outcome: "resolved", calls: [{ callNumber: 4, kind: "ended", state: "failed:call_decided" }] }).lines.at(-1)).toBe("call 4: ended (failed:call_decided); it had no output to remove");
  });
});

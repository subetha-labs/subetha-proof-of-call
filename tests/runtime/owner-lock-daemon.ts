/**
 * CR1 — two things in one file (the task's file list has no other place for either):
 *
 * 1. THE SEPARATE PROCESS OF THE LOCK TESTS (`owner-lock.test.ts`), run with `node --import tsx <this file>` and
 *    `OLD_ROLE` set. It uses the real `packages/runtime/src/owner-lock.ts` with the real system lookups. The test
 *    stops it (SIGSTOP), kills it (SIGKILL) or lets it race against others. Roles:
 *
 *    - `daemon`: prints `ready <json>` (pid, identity), then answers one `answer <json>` per stdin line
 *      `{ id, op, … }`. Ops: `acquire` / `release` / `inspect` (`path`), `readStart` (`pid`; the raw start value,
 *      as the platform gives it), `oldAcquire` (`path`; the old build's exclusive creation),
 *      `ownerChildThenBlock` (`path`; starts a child in role `owner`, answers with its pid once it holds the lock,
 *      then blocks without ever collecting the child, so that a killed child stays a zombie), `execSelf` (replaces
 *      this process by a new image of this file in role `daemon`, same pid), `exit`.
 *    - `owner`: acquires `OLD_PATH`, prints `held <json>`, blocks until it is killed.
 *
 *    Named places inside the module (its `hook`), selected by the environment, all files under `OLD_DIR`:
 *      OLD_PAUSE_AT=<point>  writes `<point>.paused` and blocks until the process is killed;
 *      OLD_HOLD_AT=<point>   writes `<point>.paused`, waits for `<point>.go`, then goes on (the first time only).
 *    The time spent held is taken out of the monotonic clock this process gives the module, so that a hold decided
 *    by the test does not use up the module's budget.
 *    `OLD_PS` replaces the `ps` program of the lookups (a program that hangs, for the budget test).
 *
 *    Every process ends itself at a hard deadline (`OLD_DEADLINE_MS`), also while it is blocked or held, and when
 *    its stdin closes; the test kills it earlier.
 *
 * 2. WHAT THE TEST SHARES WITH IT: `startDaemon` and its helpers, and the old build's lock code (`oldExclusiveCreate`,
 *    kept here as it is in `agents/requester-mcp/src/budget.ts` and `agents/requester/src/plan-call.ts` at the
 *    specification's commit) for the contention test L-11. Nothing below runs on import.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { createOwnerLocks, realOwnerLockSystem, type AcquireResult, type HeldLock, type InspectResult, type OwnerLockPoint } from "../../packages/runtime/src/owner-lock.js";

export const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const DAEMON = fileURLToPath(import.meta.url);
/** No process of these tests lives longer, whatever happens to the test. */
export const DAEMON_DEADLINE_MS = 90_000;

// ---------------------------------------------------------------------------------------------------------------
// Shared: the old build's lock
// ---------------------------------------------------------------------------------------------------------------

/**
 * The lock of the builds before this change: exclusive creation of a regular file (`owner.lock` wrote
 * `<pid> <token>`, the three home locks stayed empty). Answers the errno code when the creation failed.
 */
export function oldExclusiveCreate(lockFile: string, content: "owner" | "empty"): { ok: true } | { ok: false; code: string } {
  let fd: number;
  try {
    fd = openSync(lockFile, "wx", 0o600);
  } catch (error) {
    return { ok: false, code: String((error as NodeJS.ErrnoException).code) };
  }
  try {
    if (content === "owner") writeSync(fd, `${process.pid} ${randomBytes(12).toString("hex")}\n`);
  } finally {
    closeSync(fd);
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared: starting and talking to the process
// ---------------------------------------------------------------------------------------------------------------

export async function waitFor(check: () => boolean, what: string, limitMs: number): Promise<void> {
  const until = Date.now() + limitMs;
  for (;;) {
    if (check()) return;
    if (Date.now() >= until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** What `acquire` answered, without the lock object. */
export type AcquireAnswer = (Omit<Extract<AcquireResult, { status: "held" }>, "lock"> & { readonly entry: string }) | Exclude<AcquireResult, { status: "held" }>;

export interface DaemonOptions {
  readonly role?: "daemon";
  /** The directory of the pause files. */
  readonly dir?: string;
  readonly pauseAt?: OwnerLockPoint;
  readonly holdAt?: OwnerLockPoint;
  readonly ps?: string;
  /** Extra environment (the time zone and locale cases of L-9). */
  readonly env?: Readonly<Record<string, string>>;
  /** Another program and arguments in place of `node --import tsx <this file>` (L-9: a shell that execs it). */
  readonly command?: { readonly file: string; readonly args: readonly string[] };
}

export interface Daemon {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** The `ready` line (also the one a new image prints after `execSelf`: `ready(2)`). */
  ready(nth?: number): Promise<{ pid: number; identity: { start: string; pidns: string; bootId: string; machineId: string }; rawStart: string | undefined }>;
  call<T = Record<string, unknown>>(op: string, args?: Record<string, unknown>): Promise<T>;
  /** Writes one line to stdin without waiting for anything. */
  send(line: string): void;
  acquire(lockPath: string): Promise<AcquireAnswer>;
  release(lockPath: string): Promise<{ result: string }>;
  inspect(lockPath: string): Promise<InspectResult>;
  /** SIGKILL, and the process is gone (collected by this process). */
  kill(): Promise<void>;
  output(): string;
  /** The stdout lines that start with `prefix`, without it. */
  lines(prefix: string): string[];
}

export function daemonArgs(): string[] {
  return ["--import", "tsx", DAEMON];
}

export function startDaemon(options: DaemonOptions = {}): Daemon {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("OLD_") && !key.startsWith("VITEST")) env[key] = value;
  }
  env["OLD_ROLE"] = options.role ?? "daemon";
  env["OLD_DEADLINE_MS"] = String(DAEMON_DEADLINE_MS);
  if (options.dir !== undefined) env["OLD_DIR"] = options.dir;
  if (options.pauseAt !== undefined) env["OLD_PAUSE_AT"] = options.pauseAt;
  if (options.holdAt !== undefined) env["OLD_HOLD_AT"] = options.holdAt;
  if (options.ps !== undefined) env["OLD_PS"] = options.ps;
  Object.assign(env, options.env ?? {});
  const command = options.command ?? { file: process.execPath, args: daemonArgs() };
  const child = spawn(command.file, [...command.args], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), DAEMON_DEADLINE_MS + 5_000);
  let out = "";
  let err = "";
  let ended = false;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  child.stdin?.on("error", () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", () => done({ code: null, signal: null }));
  }).finally(() => {
    ended = true;
    clearTimeout(deadline);
  });
  const lines = (prefix: string): string[] => out.split("\n").filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  const output = (): string => `${out}\n${err}`.slice(-4000);
  let nextId = 0;
  const call = async <T>(op: string, args: Record<string, unknown> = {}): Promise<T> => {
    nextId += 1;
    const id = nextId;
    child.stdin?.write(`${JSON.stringify({ id, op, ...args })}\n`);
    let found: string | undefined;
    await waitFor(() => {
      found = lines("answer ").find((line) => (JSON.parse(line) as { id?: number }).id === id);
      if (found !== undefined) return true;
      if (ended) throw new Error(`the process ended before it answered ${op}: ${output()}`);
      return false;
    }, `the answer to ${op}`, 30_000);
    return JSON.parse(found as string) as T;
  };
  return {
    child,
    pid: child.pid ?? -1,
    exited,
    async ready(nth = 1) {
      await waitFor(() => {
        if (lines("ready ").length >= nth) return true;
        if (ended) throw new Error(`the process ended before it was ready: ${output()}`);
        return false;
      }, "the process to be ready", 30_000);
      return JSON.parse(lines("ready ")[nth - 1] as string) as Awaited<ReturnType<Daemon["ready"]>>;
    },
    call,
    send: (line) => void child.stdin?.write(`${line}\n`),
    acquire: (lockPath) => call<AcquireAnswer>("acquire", { path: lockPath }),
    release: (lockPath) => call<{ result: string }>("release", { path: lockPath }),
    inspect: (lockPath) => call<InspectResult>("inspect", { path: lockPath }),
    async kill() {
      if (!ended) child.kill("SIGKILL");
      await exited;
    },
    output,
    lines,
  };
}

/** Waits until the process has written `<dir>/<point>.paused`, failing if it ended first. */
export async function paused(daemon: Daemon, dir: string, point: OwnerLockPoint): Promise<void> {
  let ended = false;
  void daemon.exited.then(() => (ended = true));
  await waitFor(() => {
    if (existsSync(path.join(dir, `${point}.paused`))) return true;
    if (ended) throw new Error(`the process ended before ${point}: ${daemon.output()}`);
    return false;
  }, `the pause point ${point}`, 30_000);
}

/** Lets a process held at `point` go on. */
export function letGo(dir: string, point: OwnerLockPoint): void {
  writeFileSync(path.join(dir, `${point}.go`), "");
}

// ---------------------------------------------------------------------------------------------------------------
// The process
// ---------------------------------------------------------------------------------------------------------------

function main(role: string): void {
  const hardDeadline = Date.now() + Number(process.env["OLD_DEADLINE_MS"] ?? DAEMON_DEADLINE_MS);
  setTimeout(() => process.exit(9), Math.max(1, hardDeadline - Date.now()));
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const say = (line: string): void => void writeSync(1, `${line}\n`);
  /** Blocks this thread; the process still ends itself at the hard deadline. */
  const blockUntil = (done: () => boolean): void => {
    while (!done()) {
      Atomics.wait(cell, 0, 0, 10);
      if (Date.now() >= hardDeadline) process.exit(9);
    }
  };
  const dir = process.env["OLD_DIR"];
  const pauseAt = process.env["OLD_PAUSE_AT"];
  const holdAt = process.env["OLD_HOLD_AT"];
  let heldMs = 0;
  let heldOnce = false;
  const hook = (point: OwnerLockPoint): void => {
    if (dir === undefined) return;
    if (point === pauseAt) {
      writeFileSync(path.join(dir, `${point}.paused`), `${process.pid}\n`);
      blockUntil(() => false);
    }
    if (point === holdAt && !heldOnce) {
      heldOnce = true;
      const began = performance.now();
      writeFileSync(path.join(dir, `${point}.paused`), `${process.pid}\n`);
      blockUntil(() => existsSync(path.join(dir, `${point}.go`)));
      heldMs += performance.now() - began;
    }
  };
  const ps = process.env["OLD_PS"];
  const system = realOwnerLockSystem(ps === undefined ? {} : { psFile: ps });
  /** A reader of its own: start values as the platform gives them (L-9 measures exactly these). */
  const raw = realOwnerLockSystem(ps === undefined ? {} : { psFile: ps });
  const rawStart = (pid: number): string | undefined => {
    const seen = raw.read(pid, 1000);
    return seen === undefined || seen === "timeout" ? undefined : seen.start;
  };
  const logs: string[] = [];
  const locks = createOwnerLocks({ system, hook, monotonicMs: () => performance.now() - heldMs, log: (line) => void logs.push(line) });
  const held = new Map<string, HeldLock>();
  const acquire = (lockPath: string): Record<string, unknown> => {
    const began = performance.now();
    const result = locks.acquire(lockPath);
    const elapsedMs = performance.now() - began;
    if (result.status !== "held") return { ...result, elapsedMs };
    held.set(lockPath, result.lock);
    return { status: "held", entry: result.lock.entry, token: result.lock.token, ...(result.takeover === undefined ? {} : { takeover: result.takeover }), elapsedMs };
  };

  if (role === "owner") {
    const answer = acquire(String(process.env["OLD_PATH"]));
    say(`held ${JSON.stringify({ pid: process.pid, ...answer })}`);
    blockUntil(() => false);
    return;
  }

  say(`ready ${JSON.stringify({ pid: process.pid, identity: system.identity(1000), rawStart: rawStart(process.pid) })}`);
  const input = createInterface({ input: process.stdin });
  input.on("close", () => process.exit(0));
  input.on("line", (line) => {
    let request: { id?: number; op?: string; path?: string; pid?: number };
    try {
      request = JSON.parse(line) as typeof request;
    } catch {
      return;
    }
    const lockPath = String(request.path ?? "");
    const answer = (value: Record<string, unknown>): void => say(`answer ${JSON.stringify({ id: request.id, ...value })}`);
    switch (request.op) {
      case "acquire":
        answer({ ...acquire(lockPath), logs: logs.splice(0) });
        break;
      case "release": {
        const lock = held.get(lockPath);
        answer({ result: lock === undefined ? "not_held_here" : lock.release(), logs: logs.splice(0) });
        break;
      }
      case "inspect": {
        const began = performance.now();
        const result = locks.inspect(lockPath);
        answer({ ...result, elapsedMs: performance.now() - began });
        break;
      }
      case "readStart":
        answer({ start: rawStart(Number(request.pid)) ?? null });
        break;
      case "oldAcquire":
        answer({ ...oldExclusiveCreate(lockPath, "owner") });
        break;
      case "ownerChildThenBlock": {
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
        delete env["OLD_PAUSE_AT"];
        delete env["OLD_HOLD_AT"];
        env["OLD_ROLE"] = "owner";
        env["OLD_PATH"] = lockPath;
        const owner = spawn(process.execPath, daemonArgs(), { cwd: REPO, env, stdio: ["ignore", "pipe", "inherit"] });
        let text = "";
        owner.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
          const first = text.split("\n").find((candidate) => candidate.startsWith("held "));
          if (first === undefined || !text.includes("\n")) return;
          answer({ child: JSON.parse(first.slice(5)) as unknown });
          // From here on this process never runs its event loop again: the child is never collected by it.
          blockUntil(() => false);
        });
        break;
      }
      case "execSelf": {
        const execve = (process as unknown as { execve?: (file: string, args: readonly string[], env: Record<string, string | undefined>) => never }).execve;
        if (typeof execve !== "function") {
          answer({ exec: "unsupported" });
          break;
        }
        answer({ exec: "now" });
        execve.call(process, process.execPath, [process.execPath, ...daemonArgs()], process.env);
        break;
      }
      case "exit":
        process.exit(0);
        break;
      default:
        answer({ error: "unknown op" });
    }
  });
}

const role = process.env["OLD_ROLE"];
if (role !== undefined && process.argv[1] !== undefined && path.resolve(process.argv[1]) === DAEMON) main(role);

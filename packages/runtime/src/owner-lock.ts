/**
 * Locks that name their owner and are taken over only from an owner that is confirmed dead
 * (specs/requester-crash-recovery.md, sections 3.1, 3.2, 3.5, 3.7; task CR1). The requester's four locks —
 * `owner.lock`, `hire.lock`, `plan.lock` and `verify.lock` — are acquired only through this module (task CR2).
 *
 * A lock is a DIRECTORY at the lock's path that holds exactly one entry, the baton:
 *
 *   <lock>/free
 *   <lock>/owner.<pid>.<start>.<pidns>.<bootId>.<machineId>.<atMs>.<token>
 *
 * The baton is only ever moved by a `rename` that names its source, so of several contenders exactly one wins and
 * nobody can move an entry it has not looked at. The rules this file keeps, each with a test in
 * `tests/runtime/owner-lock.test.ts`:
 *
 *  - No entry is renamed or removed unless this call has judged exactly that entry: `free` is taken, an owner entry
 *    is taken over only after the decision table called its owner dead, and a release moves only the entry carrying
 *    this acquisition's own token. The only removals are this call's own `<lock>.init-<token>` directory and, by a
 *    process that holds the lock, the leftover `<lock>.init-*` directories of initializers (section 3.1): once the
 *    lock directory exists and holds a baton no such directory can become the lock any more. A candidate is
 *    removed only if it is a real directory that is empty or holds exactly an empty directory `free`. THE BOUNDARY
 *    OF THAT CHECK: the protocol protects against cooperating processes, not against one that rewrites the parent
 *    directory. If a checked initializer directory is replaced by a symbolic link between the check and the
 *    removal, the `rmdir` of its `free` child is redirected to the link's target (only an empty directory named
 *    `free` there can be lost). Closing this needs removal relative to an open directory handle (`unlinkat`), which
 *    Node's synchronous file API does not offer.
 *  - No decision reads the lock's age or the wall clock. `atMs` and the directory's times are reported only. The
 *    monotonic clock is read for one thing: the latency budget, whose only possible answer is `blocked`.
 *  - `dead` comes from a row of the table (`judge`), never from a failed read, and never after the budget ended.
 *  - `held` is answered only after THIS process has fsynced the lock directory and then its parent, unless this
 *    same process has already done both for this lock directory (same device and inode).
 *  - A regular file (or anything that is not a directory) at a lock path is an old-format lock: reported, never
 *    changed.
 *  - A readable start value is always recorded and compared: equal values are `busy`. The answers that conclude a
 *    DEATH from a start value (T13, and T7's `dead`) are enabled per platform only where the value's stability is
 *    shown (`START_VALUE_EVIDENCE`); elsewhere a different value is `blocked: start_unknown`. Today: no platform.
 *
 * The module is synchronous, like the code it will replace. File-system calls (`rename`, `fsync`, `readdir`) cannot
 * be interrupted and are not bounded by the budget; every process lookup, wait and retry is, and the sweep of
 * leftover initializer directories is bounded by a count. The reserve kept back from each budget is therefore an
 * allowance, not a guarantee.
 *
 * Lookups that run out of time: a lookup of the OWNER that is cut off answers `blocked: budget_exhausted` at once,
 * even if the acquisition has time left (nothing is concluded from it and nothing more is asked). A lookup of this
 * process's OWN identity that is cut off leaves that field unknown for this call, and the next call reads it again.
 * An unknown own field matters only to the rows that need it as evidence, in the table's order: an unknown boot id
 * blocks every judgement (T2); an unknown machine id matters only where the boot ids differ (T4 in place of T3) and
 * not at all where they are equal; an unknown pid namespace blocks every judgement within one boot (T6); an unknown
 * own start value matters only when the recorded pid is this process's own (T7: `start_unknown`) and does not keep
 * T8…T13 from judging another pid.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";

import { fsHooks } from "./fsutil.js";
import { currentBootId } from "./gated-exec.js";

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

/** CR-13: one acquisition takes at most this long, one inspection at most `INSPECT_BUDGET_MS`. */
export const ACQUIRE_BUDGET_MS = 3000;
export const INSPECT_BUDGET_MS = 1000;
/**
 * Kept back from each budget: the time in which this module starts lookups, waits and retries is the budget minus
 * this. A lookup that is cut off at the end of that time still has to be killed and collected, and the answer
 * returned, inside the budget itself.
 */
export const BUDGET_RESERVE_MS = 250;
/** No single process lookup may take longer (section 3.1). */
export const LOOKUP_LIMIT_MS = 1000;
/** How often an exiting (zombie) owner is looked at again while an acquisition waits for it to be reaped (T9). */
const ZOMBIE_POLL_MS = 50;
/**
 * With less than this left of the budget, the STATE of an owner last seen exiting is not looked up again (that
 * lookup could only be cut off); its existence is still checked to the end of the budget.
 */
const ZOMBIE_LAST_LOOK_MS = 200;

const FREE = "free";
const OWNER_PREFIX = "owner.";

/**
 * Whether a platform's process start value may prove a DEATH (T13, and T7's `dead`): only where test L-9's evidence
 * exists. Where it is `false`, start values are still recorded and compared — equal is `busy` — but a different
 * value is `blocked: start_unknown`; T3 (another boot) and T8 (no such process) take over as everywhere.
 *
 *  - `darwin`: `false` (CR1 review, 2026-12-06). The exec and time-zone/locale parts of L-9 pass on macOS, but
 *    there is no real clock-step test, and the value is a wall-clock sample stored when the process is made, which
 *    is not "does not derive from the adjustable clock". A reading of the XNU sources that suggests the stored
 *    value is never rewritten was not matched to the running kernel and was not exhaustive: partial evidence only.
 *  - `linux`: `false`. Field 22 of `/proc/<pid>/stat` counts clock ticks since boot (the kernel's documentation of
 *    that file), which is the clock evidence the specification accepts, but L-9's tests have not been run on Linux.
 *
 * What enables a platform (specification, L-9): a recorded real clock-step test on that platform, or a
 * version-matched immutability proof accepted by a later amendment — with every other part of L-9 run, none skipped.
 * `owner-lock.test.ts` fails when an entry here is `true` while a part of L-9 was skipped or is still to do.
 */
export const START_VALUE_EVIDENCE: Readonly<Record<string, boolean>> = Object.freeze({ darwin: false, linux: false });

/** How many leftover `<lock>.init-*` candidates one acquisition looks at; the rest is left to later acquisitions. */
export const INIT_SWEEP_LIMIT = 8;

const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MACHINE_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const PIDNS_ID = /^[0-9]{1,20}$/;
const START_VALUE = /^[lm][0-9]{1,20}$/;
const PID = /^[1-9][0-9]{0,9}$/;
const AT_MS = /^[0-9]{1,15}$/;
const TOKEN = /^[0-9a-f]{32}$/;
const UNKNOWN = "u";

// ---------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------

/** The reason of a `blocked` answer (section 3.7). */
export type BlockedRow =
  | "old_format"
  | "owner_unreadable"
  | "boot_unknown"
  | "other_machine_or_unknown"
  | "conflicting_identity"
  | "other_pid_namespace"
  | "start_unknown"
  | "owner_exiting"
  | "not_a_lock_directory"
  | "budget_exhausted"
  | "lock_io_error";

/** Why an owner is dead (the `<rule>` of the takeover line). */
export type DeadRule = "no such process" | "pid reused" | "written before the last boot";

/** The row of the decision table (section 3.2) that gave an answer. */
export type TableRow = "T1" | "T2" | "T3" | "T4" | "T5" | "T6" | "T7" | "T8" | "T9" | "T10" | "T11" | "T12" | "T13";

/** What the process knows about itself. A field that could not be read is `u`. */
export interface OwnIdentity {
  readonly start: string;
  readonly pidns: string;
  readonly bootId: string;
  readonly machineId: string;
}

/** The fields of an owner entry's name. Only `pid`, `atMs` and `token` are checked by the parser; the table judges the rest. */
export interface OwnerEntry extends OwnIdentity {
  readonly pid: number;
  readonly atMs: number;
  readonly token: string;
}

/** What a lookup saw of a live or exiting process. `start` is `u` when the value is not usable on this platform. */
export interface ProcessSeen {
  readonly zombie: boolean;
  readonly start: string;
}

/** The process lookups the table needs. Replaced in tests ("an injected reader"). */
export interface OwnerLockSystem {
  /** This process's pid. */
  readonly pid: number;
  /** This process's identity. `budgetMs` bounds every lookup it makes. */
  identity(budgetMs: number): OwnIdentity;
  /** `kill(pid, 0)`: `false` only when the kernel answers `ESRCH`. */
  exists(pid: number): boolean;
  /**
   * The state and start value of a process. `undefined`: they could not be read, for whatever reason. `timeout`: the
   * lookup did not answer within `budgetMs` and was cut off.
   */
  read(pid: number, budgetMs: number): ProcessSeen | "timeout" | undefined;
}

/** The file-system calls of the module, behind one object so tests can observe and fail them. */
export interface OwnerLockFs {
  lstat(file: string): { isDirectory(): boolean; isFile(): boolean; readonly size: number | bigint; readonly mtimeMs: number | bigint; readonly dev: number | bigint; readonly ino: number | bigint };
  readdir(dir: string): string[];
  mkdir(dir: string): void;
  rmdir(dir: string): void;
  rename(from: string, to: string): void;
  fsyncDir(dir: string): void;
  /** At most `maxBytes` from the start of a regular file (an old-format lock's pid, for the report only). */
  readHead(file: string, maxBytes: number): string;
}

/** Named places between two steps, for tests that stop or kill a process exactly there. Unused in production. */
export type OwnerLockPoint =
  | "init_dir_made"
  | "init_free_made"
  | "init_synced"
  | "init_renamed"
  | "before_free_rename"
  | "after_probe"
  | "zombie_wait"
  | "before_takeover_rename"
  | "acquire_renamed"
  | "lock_dir_synced"
  | "held"
  | "before_release_rename"
  | "released";

export interface OwnerLockDeps {
  readonly system: OwnerLockSystem;
  readonly fs: OwnerLockFs;
  /** A clock that never goes back and does not move with the wall clock. Read for the budget only. */
  readonly monotonicMs: () => number;
  /** The wall clock. Read for `atMs` and for the age in a report; never for a decision. */
  readonly wallMs: () => number;
  /** Blocks this thread. */
  readonly sleep: (ms: number) => void;
  /** Whether a different start value may prove a death on this platform (`START_VALUE_EVIDENCE`). */
  readonly startEvidence: boolean;
  readonly log: (line: string) => void;
  /** 128 random bits, hex. */
  readonly randomToken: () => string;
  readonly hook?: (point: OwnerLockPoint, info: { readonly lockPath: string; readonly entry?: string }) => void;
}

export interface LockCallOptions {
  /** Where this call's lines go (section 3.7). `acquire` logs to the module's log without it; `inspect` logs nothing without it. */
  readonly log?: (line: string) => void;
  /**
   * A cap on THIS call's budget, in milliseconds on the monotonic clock: the call's budget is the smaller of this and
   * the module's own (`ACQUIRE_BUDGET_MS` for `acquire`, `INSPECT_BUDGET_MS` for `inspect`). For a caller that has
   * less time left than the module would take (a bounded wait around several acquisitions). Absent: the module's
   * budget, exactly as without this option. It only ever SHORTENS the time in which lookups, waits and retries are
   * started (`BUDGET_RESERVE_MS` is kept back from it as from the module's budget); it changes no row of the
   * decision table: a budget that runs out answers `busy` after a `free` baton that others took, otherwise
   * `blocked` (`budget_exhausted`, or `owner_exiting` for an owner still exiting) — never `dead`, never `held`
   * without the rename and the syncs. A value that is not a finite number counts as 0. Synchronous file-system
   * calls are not bounded by it either.
   */
  readonly budgetMs?: number;
}

/** The budget of one call: the module's, or the caller's cap if that is smaller (`LockCallOptions.budgetMs`). */
function budgetOf(own: number, cap: number | undefined): number {
  if (cap === undefined) return own;
  return Number.isFinite(cap) ? Math.min(own, Math.max(0, cap)) : 0;
}

export type ReleaseResult = "released" | "lock_lost" | "lock_io_error";

export interface HeldLock {
  readonly lockPath: string;
  /** The name of this acquisition's entry inside the lock directory. */
  readonly entry: string;
  readonly token: string;
  /** Whether the entry with this acquisition's token exists. */
  isHeld(): boolean;
  /**
   * Gives the baton back. `lock_lost`: the entry was not there any more (the lock was taken over); it is logged and
   * nothing is repaired. A second call returns what the first returned.
   */
  release(): ReleaseResult;
}

export interface TakeoverReport {
  readonly entry: string;
  readonly pid: number;
  readonly rule: DeadRule;
  readonly table: TableRow;
  readonly ageSeconds: number;
  readonly message: string;
}

export interface HeldResult {
  readonly status: "held";
  readonly lock: HeldLock;
  /** Present when the lock was taken over from a dead owner. */
  readonly takeover?: TakeoverReport;
}

export interface BusyResult {
  readonly status: "busy";
  readonly lockPath: string;
  /** Absent when the lock was `free` each time it was looked at and another process took it first each time. */
  readonly entry?: string;
  readonly pid?: number;
  readonly ageSeconds?: number;
  readonly table?: TableRow;
}

export interface BlockedResult {
  readonly status: "blocked";
  readonly row: BlockedRow;
  readonly lockPath: string;
  readonly table?: TableRow;
  /** The entry judged (an owner entry's name), when there was one. */
  readonly entry?: string;
  readonly pid?: number;
  readonly ageSeconds?: number;
  /** `old_format` only: the size of what is at the lock path. */
  readonly sizeBytes?: number;
  /** The block line of section 3.7. */
  readonly message: string;
}

export interface FreeResult {
  readonly status: "free";
  readonly lockPath: string;
  /** The lock path does not exist yet (its first use has not happened). */
  readonly absent: boolean;
}

export interface EligibleResult {
  readonly status: "eligible";
  readonly lockPath: string;
  readonly entry: string;
  readonly pid: number;
  readonly rule: DeadRule;
  readonly table: TableRow;
  readonly ageSeconds: number;
  /** `eligible for takeover: <lock> (process <pid> is gone)` — a forecast, not a takeover. */
  readonly message: string;
}

export type AcquireResult = HeldResult | BusyResult | BlockedResult;
export type InspectResult = FreeResult | BusyResult | BlockedResult | EligibleResult;

export interface OwnerLocks {
  /** Takes the lock, or takes it over from an owner the table calls dead; otherwise `busy` or `blocked`. A try-lock: never waits beyond CR-13's budget. */
  acquire(lockPath: string, options?: LockCallOptions): AcquireResult;
  /** The same table without renaming, creating or waiting. */
  inspect(lockPath: string, options?: LockCallOptions): InspectResult;
  /**
   * Read-only (specs/requester-quarantine-resolve.md 3.2): whether THIS process holds the lock right now. It reads
   * the lock directory when called and is true only when its one entry carries a token that these lock functions
   * acquired for this very path and have not released. Nothing is created, renamed or logged, no owner is judged,
   * and the answer is a fact of the moment of the call: a caller asks again instead of keeping it.
   */
  holds(lockPath: string): boolean;
}

type Judgement =
  | { readonly verdict: "busy"; readonly table: TableRow }
  | { readonly verdict: "dead"; readonly table: TableRow; readonly rule: DeadRule }
  | { readonly verdict: "blocked"; readonly row: BlockedRow; readonly table?: TableRow };

// ---------------------------------------------------------------------------------------------------------------
// Entry names and texts
// ---------------------------------------------------------------------------------------------------------------

/** The name of an owner entry. Fields are written as given; a caller passes `u` for what it does not know. */
export function ownerEntryName(owner: OwnerEntry): string {
  return `${OWNER_PREFIX}${owner.pid}.${owner.start}.${owner.pidns}.${owner.bootId}.${owner.machineId}.${owner.atMs}.${owner.token}`;
}

/**
 * Reads an owner entry's name. `undefined` (T1) when it does not have the eight fields, or its pid, time or token is
 * not well-formed. The other four fields are returned as written: whether they are usable is the table's question.
 */
export function parseOwnerEntry(name: string): OwnerEntry | undefined {
  const parts = name.split(".");
  if (parts.length !== 8 || parts[0] !== "owner") return undefined;
  const [, pidText, start, pidns, bootId, machineId, atText, token] = parts as [string, string, string, string, string, string, string, string];
  if (!PID.test(pidText) || !AT_MS.test(atText) || !TOKEN.test(token)) return undefined;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) return undefined;
  if (start === "" || pidns === "" || bootId === "" || machineId === "") return undefined;
  return { pid, start, pidns, bootId, machineId, atMs: Number(atText), token };
}

/** The block line of section 3.7. */
export function blockLine(lockPath: string, row: BlockedRow, pid: number | undefined, ageSeconds: number | undefined): string {
  return `requester: ${lockPath} is held and its owner cannot be confirmed gone (${row}; process ${pid === undefined ? "unknown" : String(pid)}; lock age ${ageSeconds === undefined ? "unknown" : `${ageSeconds} s`}). Nothing was taken over. If no requester is running, remove it by hand.`;
}

/** The takeover line of section 3.7. */
export function takeoverLine(lockPath: string, pid: number, rule: DeadRule, ageSeconds: number): string {
  return `requester: took over ${lockPath} from process ${pid}, which is gone (${rule}; lock age ${ageSeconds} s)`;
}

/** The forecast line of section 3.7 (`poc serve` at start). */
export function eligibleLine(lockPath: string, pid: number): string {
  return `eligible for takeover: ${lockPath} (process ${pid} is gone)`;
}

function sameMethod(a: string, b: string): boolean {
  return START_VALUE.test(a) && START_VALUE.test(b) && a[0] === b[0];
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

// ---------------------------------------------------------------------------------------------------------------
// The real system
// ---------------------------------------------------------------------------------------------------------------

const TOOL_ENV = Object.freeze({ PATH: "/usr/bin:/bin:/usr/sbin", LC_ALL: "C", TZ: "UTC" });
const MONTHS: Readonly<Record<string, number>> = Object.freeze({ Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 });
/** `ps -o stat= -o lstart=` under `LC_ALL=C TZ=UTC`: `S    Sat Dec  5 19:09:59 2026`. */
const PS_LINE = /^(\S+)\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+([0-9]{1,2})\s+([0-9]{2}):([0-9]{2}):([0-9]{2})\s+([0-9]{4})$/;

/** Parses one line of `/bin/ps -o stat= -o lstart= -p <pid>` (macOS, fixed environment). Exported for its test. */
export function parsePsLine(output: string): ProcessSeen | undefined {
  const lines = output.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length !== 1) return undefined;
  const match = PS_LINE.exec(lines[0] as string);
  if (match === null) return undefined;
  const seconds = Date.UTC(Number(match[7]), MONTHS[match[2] as string] as number, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])) / 1000;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  return { zombie: (match[1] as string).startsWith("Z"), start: `m${seconds}` };
}

/** Parses `/proc/<pid>/stat` (Linux): the state (field 3) and the start in clock ticks since boot (field 22), read after the last `)`. Exported for its test. */
export function parseProcStat(text: string): ProcessSeen | undefined {
  const close = text.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const ticks = fields[19];
  if (state === undefined || !/^[A-Za-z]$/.test(state) || ticks === undefined || !/^[0-9]{1,20}$/.test(ticks)) return undefined;
  return { zombie: state === "Z", start: `l${ticks}` };
}

export interface RealSystemOptions {
  readonly platform?: NodeJS.Platform;
  /** macOS: the `ps` and `sysctl` programs (tests replace `ps` by one that hangs). */
  readonly psFile?: string;
  readonly sysctlFile?: string;
}

/**
 * The lookups of this machine: `/proc` on Linux, `ps` and `sysctl` on macOS, nothing readable elsewhere. Start
 * values are read and handed out as the platform gives them; whether a difference may prove a death is not decided
 * here (`START_VALUE_EVIDENCE`, applied by the table).
 */
export function realOwnerLockSystem(options: RealSystemOptions = {}): OwnerLockSystem {
  const platform = options.platform ?? process.platform;
  const psFile = options.psFile ?? "/bin/ps";
  const sysctlFile = options.sysctlFile ?? "/usr/sbin/sysctl";
  let cached: OwnIdentity | undefined;

  /** Runs a lookup program with the fixed environment. `timeout`: no time was left, or it was cut off (SIGKILL) when its time ended. */
  const run = (file: string, args: readonly string[], budgetMs: number): { readonly out: string } | "timeout" | undefined => {
    const timeout = Math.floor(Math.min(LOOKUP_LIMIT_MS, budgetMs));
    if (!(timeout >= 1)) return "timeout";
    try {
      return { out: execFileSync(file, args, { env: TOOL_ENV, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 }) };
    } catch (error) {
      return codeOf(error) === "ETIMEDOUT" ? "timeout" : undefined;
    }
  };

  const read = (pid: number, budgetMs: number): ProcessSeen | "timeout" | undefined => {
    let seen: ProcessSeen | undefined;
    if (platform === "linux") {
      try {
        seen = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return undefined;
      }
    } else if (platform === "darwin") {
      const ran = run(psFile, ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], budgetMs);
      if (ran === "timeout") return "timeout";
      seen = ran === undefined ? undefined : parsePsLine(ran.out);
    }
    return seen;
  };

  const readIdentity = (budgetMs: number): OwnIdentity => {
    const began = performance.now();
    const rest = (): number => budgetMs - (performance.now() - began);
    let bootId = UNKNOWN;
    let machineId = UNKNOWN;
    let pidns = UNKNOWN;
    if (platform === "linux") {
      const boot = currentBootId();
      if (BOOT_ID.test(boot)) bootId = boot;
      try {
        const id = readFileSync("/etc/machine-id", "utf8").trim().toLowerCase();
        if (MACHINE_ID.test(id)) machineId = id;
      } catch {
        // Unknown.
      }
      try {
        const match = /^pid:\[([0-9]{1,20})\]$/.exec(readlinkSync("/proc/self/ns/pid"));
        if (match !== null) pidns = match[1] as string;
      } catch {
        // Unknown.
      }
    } else if (platform === "darwin") {
      pidns = "0";
      const ran = run(sysctlFile, ["-n", "kern.bootsessionuuid", "kern.uuid"], rest());
      const lines = (ran === "timeout" || ran === undefined ? "" : ran.out).split("\n").map((line) => line.trim().toLowerCase());
      if (lines[0] !== undefined && BOOT_ID.test(lines[0])) bootId = lines[0];
      if (lines[1] !== undefined && MACHINE_ID.test(lines[1])) machineId = lines[1];
    }
    const self = read(process.pid, rest());
    const start = self !== undefined && self !== "timeout" && START_VALUE.test(self.start) ? self.start : UNKNOWN;
    return { start, pidns, bootId, machineId };
  };

  return {
    pid: process.pid,
    identity(budgetMs: number): OwnIdentity {
      if (cached !== undefined) return cached;
      const found = readIdentity(budgetMs);
      // Read once: kept as soon as everything this platform can know was read. An incomplete answer (a lookup that
      // failed or was cut off) is used for this call and read again by the next one.
      const complete = BOOT_ID.test(found.bootId) && MACHINE_ID.test(found.machineId) && PIDNS_ID.test(found.pidns) && START_VALUE.test(found.start);
      if (complete) cached = found;
      return found;
    },
    exists(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return codeOf(error) !== "ESRCH";
      }
    },
    read,
  };
}

/** The real file system. `fsyncDir` goes through `fsHooks`, the seam the durability tests of this repository use. */
export function realOwnerLockFs(): OwnerLockFs {
  return {
    lstat: (file) => lstatSync(file, { bigint: true }),
    readdir: (dir) => readdirSync(dir),
    mkdir: (dir) => mkdirSync(dir, { mode: 0o700 }),
    rmdir: (dir) => rmdirSync(dir),
    rename: (from, to) => renameSync(from, to),
    fsyncDir: (dir) => fsHooks.fsyncDir(dir),
    readHead: (file, maxBytes) => {
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(maxBytes);
        return buffer.subarray(0, readSync(fd, buffer, 0, maxBytes, 0)).toString("utf8");
      } finally {
        closeSync(fd);
      }
    },
  };
}

function blockingSleep(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------------------------------------------

/** Makes the lock functions over the given parts (tests); `acquire` and `inspect` below are the process's own. */
export function createOwnerLocks(overrides: Partial<OwnerLockDeps> = {}): OwnerLocks {
  const evidence = overrides.startEvidence ?? START_VALUE_EVIDENCE[process.platform] === true;
  const deps: OwnerLockDeps = {
    system: overrides.system ?? realOwnerLockSystem(),
    fs: overrides.fs ?? realOwnerLockFs(),
    monotonicMs: overrides.monotonicMs ?? (() => performance.now()),
    wallMs: overrides.wallMs ?? (() => Date.now()),
    sleep: overrides.sleep ?? blockingSleep,
    startEvidence: evidence,
    log: overrides.log ?? ((line) => void process.stderr.write(`${line}\n`)),
    randomToken: overrides.randomToken ?? (() => randomBytes(16).toString("hex")),
    ...(overrides.hook === undefined ? {} : { hook: overrides.hook }),
  };
  const { system, fs } = deps;
  /** Lock directories (device and inode) that this process has fsynced, with their parent, successfully. */
  const synced = new Set<string>();
  /**
   * Lock path and entry for which this process has already logged a block (CR-12). Never emptied: forgetting an
   * entry would log it a second time. It grows by one short string per distinct blocked entry this process meets,
   * which is bounded by the locks it ever asks for.
   */
  const reported = new Set<string>();
  /** Lock directories whose leftover initializer directories this process has not finished looking at. */
  const sweepPending = new Set<string>();
  /** Initializer candidates this process looked at and left alone: not looked at again. */
  const leftAlone = new Set<string>();
  /**
   * The acquisitions of these lock functions that have not been released: lock path and token. Read by `holds` only;
   * no decision of `acquire` or `inspect` reads it.
   */
  const unreleased = new Set<string>();
  const unreleasedKey = (lockPath: string, token: string): string => `${path.resolve(lockPath)}\u0000${token}`;

  const ageOf = (atMs: number): number => Math.max(0, Math.floor((deps.wallMs() - atMs) / 1000));

  const logBlockOnce = (log: ((line: string) => void) | undefined, lockPath: string, entry: string | undefined, message: string): void => {
    if (log === undefined) return;
    const key = `${lockPath}\u0000${entry ?? ""}`;
    if (reported.has(key)) return;
    reported.add(key);
    log(message);
  };

  /**
   * The decision table of section 3.2: the first matching row, top to bottom. `own` is this process; `waits` says
   * whether an exiting owner may be waited for (an acquisition) or not (an inspection); `remaining` is what is left
   * of the budget. This function renames nothing.
   */
  const judge = (lockPath: string, name: string, owner: OwnerEntry | undefined, own: OwnIdentity, waits: boolean, remaining: () => number): Judgement => {
    // T1
    if (owner === undefined) return { verdict: "blocked", row: "owner_unreadable", table: "T1" };
    // T2
    if (!BOOT_ID.test(owner.bootId) || !BOOT_ID.test(own.bootId)) return { verdict: "blocked", row: "boot_unknown", table: "T2" };
    const machinesKnown = MACHINE_ID.test(owner.machineId) && MACHINE_ID.test(own.machineId);
    if (owner.bootId !== own.bootId) {
      // T3: a reboot of this machine ended every process and namespace. Pid, start value and namespace are not consulted.
      if (machinesKnown && owner.machineId === own.machineId) return { verdict: "dead", rule: "written before the last boot", table: "T3" };
      // T4
      return { verdict: "blocked", row: "other_machine_or_unknown", table: "T4" };
    }
    // T5
    if (machinesKnown && owner.machineId !== own.machineId) return { verdict: "blocked", row: "conflicting_identity", table: "T5" };
    // T6
    if (!PIDNS_ID.test(owner.pidns) || !PIDNS_ID.test(own.pidns) || owner.pidns !== own.pidns) return { verdict: "blocked", row: "other_pid_namespace", table: "T6" };
    // T7: this process's own pid. No lookup: the own start value is known.
    if (owner.pid === system.pid) {
      if (!sameMethod(owner.start, own.start)) return { verdict: "blocked", row: "start_unknown", table: "T7" };
      if (owner.start === own.start) return { verdict: "busy", table: "T7" };
      return deps.startEvidence ? { verdict: "dead", rule: "pid reused", table: "T7" } : { verdict: "blocked", row: "start_unknown", table: "T7" };
    }
    // T8
    if (remaining() <= 0) return { verdict: "blocked", row: "budget_exhausted" };
    if (!system.exists(owner.pid)) return { verdict: "dead", rule: "no such process", table: "T8" };
    deps.hook?.("after_probe", { lockPath, entry: name });
    for (;;) {
      if (remaining() <= 0) return { verdict: "blocked", row: "budget_exhausted" };
      const seen = system.read(owner.pid, Math.min(LOOKUP_LIMIT_MS, remaining()));
      // A lookup that did not answer in its time (CR-13): `budget_exhausted` at once, whatever was seen before it
      // (an exiting owner included). Nothing is concluded from it, and nothing more is asked.
      if (seen === "timeout") return { verdict: "blocked", row: "budget_exhausted" };
      if (seen === undefined) {
        // T10: the read failed. That alone says nothing; only `ESRCH`, asked once more and inside the budget, is a death.
        if (remaining() <= 0) return { verdict: "blocked", row: "budget_exhausted" };
        if (!system.exists(owner.pid)) return { verdict: "dead", rule: "no such process", table: "T8" };
        return { verdict: "blocked", row: "start_unknown", table: "T10" };
      }
      if (seen.zombie) {
        // T9
        if (!waits) return { verdict: "blocked", row: "owner_exiting", table: "T9" };
        // The wait for the reaping. The cheap existence check (`kill(pid, 0)`) goes on in steps to the END of the
        // budget, so that an `ESRCH` that arrives inside the budget is always seen (T8). Only the state lookup,
        // which could be cut off, is not started any more once less than `ZOMBIE_LAST_LOOK_MS` is left; from then
        // on the owner counts as still exiting unless the kernel says the pid is gone.
        for (;;) {
          if (remaining() <= 0) return { verdict: "blocked", row: "owner_exiting", table: "T9" };
          deps.hook?.("zombie_wait", { lockPath, entry: name });
          deps.sleep(Math.min(ZOMBIE_POLL_MS, Math.max(1, remaining())));
          if (remaining() <= 0) return { verdict: "blocked", row: "owner_exiting", table: "T9" };
          if (!system.exists(owner.pid)) return { verdict: "dead", rule: "no such process", table: "T8" };
          if (remaining() >= ZOMBIE_LAST_LOOK_MS) break;
        }
        continue;
      }
      // T11
      if (!sameMethod(owner.start, seen.start)) return { verdict: "blocked", row: "start_unknown", table: "T11" };
      // T12
      if (owner.start === seen.start) return { verdict: "busy", table: "T12" };
      // T13
      return deps.startEvidence ? { verdict: "dead", rule: "pid reused", table: "T13" } : { verdict: "blocked", row: "start_unknown", table: "T13" };
    }
  };

  const blocked = (log: ((line: string) => void) | undefined, lockPath: string, row: BlockedRow, about: { table?: TableRow; entry?: string; pid?: number; ageSeconds?: number; sizeBytes?: number } = {}): BlockedResult => {
    const message = blockLine(lockPath, row, about.pid, about.ageSeconds);
    logBlockOnce(log, lockPath, about.entry, message);
    return {
      status: "blocked",
      row,
      lockPath,
      ...(about.table === undefined ? {} : { table: about.table }),
      ...(about.entry === undefined ? {} : { entry: about.entry }),
      ...(about.pid === undefined ? {} : { pid: about.pid }),
      ...(about.ageSeconds === undefined ? {} : { ageSeconds: about.ageSeconds }),
      ...(about.sizeBytes === undefined ? {} : { sizeBytes: about.sizeBytes }),
      message,
    };
  };

  /** Something that is not a directory at the lock path (section 3.5): size, age and, if it names one, the old owner's pid. Read only. */
  const oldFormat = (log: ((line: string) => void) | undefined, lockPath: string, stat: ReturnType<OwnerLockFs["lstat"]>): BlockedResult => {
    let pid: number | undefined;
    if (stat.isFile() && Number(stat.size) > 0) {
      try {
        const first = fs.readHead(lockPath, 64).trim().split(/\s+/)[0] ?? "";
        if (PID.test(first) && Number(first) <= 2_147_483_647) pid = Number(first);
      } catch {
        // An unreadable old lock is still an old lock.
      }
    }
    return blocked(log, lockPath, "old_format", { ...(pid === undefined ? {} : { pid }), ageSeconds: ageOf(Number(stat.mtimeMs)), sizeBytes: Number(stat.size) });
  };

  /** A directory that does not hold exactly one baton. Nothing in it is touched. */
  const notALock = (log: ((line: string) => void) | undefined, lockPath: string, names: readonly string[], stat: ReturnType<OwnerLockFs["lstat"]>): BlockedResult =>
    blocked(log, lockPath, "not_a_lock_directory", { entry: [...names].sort().join("/"), ageSeconds: ageOf(Number(stat.mtimeMs)) });

  /**
   * Removes a `<lock>.init-<token>` directory, and only one that is exactly what a first use makes: a real
   * directory (`lstat`: a symbolic link is not followed and not touched) that is empty, or holds exactly `free`,
   * itself a real, empty directory. Anything else is left completely untouched; nothing is removed before the whole
   * shape has been checked. `true`: it is gone. The removals are `rmdir`, which removes only an empty directory and
   * never follows a link in its last component, so a change between the check and the removal cannot make this
   * remove anything that is not an empty directory at these two names.
   */
  const removeInit = (init: string): boolean => {
    const child = path.join(init, FREE);
    try {
      if (!fs.lstat(init).isDirectory()) return false;
      const names = fs.readdir(init);
      if (names.length > 1 || (names.length === 1 && names[0] !== FREE)) return false;
      if (names.length === 1) {
        if (!fs.lstat(child).isDirectory() || fs.readdir(child).length !== 0) return false;
        fs.rmdir(child);
      }
      fs.rmdir(init);
      return true;
    } catch {
      // Not there, changed meanwhile, or not removable: left as it is.
      return false;
    }
  };

  /**
   * First use (section 3.1): the directory is made under a temporary name with its baton, fsynced, and only then
   * given the lock's name. Answers `again` (read the path again) or `io`.
   */
  const firstUse = (lockPath: string): "again" | "io" => {
    const init = `${lockPath}.init-${deps.randomToken()}`;
    const exists = (): boolean => {
      try {
        fs.lstat(lockPath);
        return true;
      } catch {
        return false;
      }
    };
    try {
      fs.mkdir(init);
      deps.hook?.("init_dir_made", { lockPath });
      fs.mkdir(path.join(init, FREE));
      deps.hook?.("init_free_made", { lockPath });
      fs.fsyncDir(init);
    } catch {
      removeInit(init);
      // Somebody else's lock directory is there meanwhile (its holder may have cleared this temporary directory
      // away): that one is used. Otherwise the first use failed.
      return exists() ? "again" : "io";
    }
    deps.hook?.("init_synced", { lockPath });
    try {
      fs.rename(init, lockPath);
    } catch {
      // Another initializer won, or a regular file is there: whatever is at the path now is judged.
      removeInit(init);
      return exists() ? "again" : "io";
    }
    deps.hook?.("init_renamed", { lockPath });
    return "again";
  };

  /**
   * Leftover `<lock>.init-*` directories of initializers that never finished. Called by a holder only. At most
   * `INIT_SWEEP_LIMIT` candidates are checked and removed per call; `true` says there are more, and the holder's
   * next acquisition goes on. What is bounded is the number of file-system calls on candidates (a fixed number per
   * call). What is NOT bounded: the one `readdir` of the parent directory, and the in-memory selection over its
   * names, both of which grow with the number of entries in that directory (a requester home or data directory).
   */
  const sweepInits = (lockPath: string): boolean => {
    const parent = path.dirname(lockPath);
    const prefix = `${path.basename(lockPath)}.init-`;
    let names: string[];
    try {
      names = fs.readdir(parent);
    } catch {
      return false;
    }
    const candidates = names.filter((name) => name.startsWith(prefix) && TOKEN.test(name.slice(prefix.length)) && !leftAlone.has(path.join(parent, name))).sort();
    for (const name of candidates.slice(0, INIT_SWEEP_LIMIT)) {
      const init = path.join(parent, name);
      if (!removeInit(init)) leftAlone.add(init);
    }
    return candidates.length > INIT_SWEEP_LIMIT;
  };

  /**
   * The durability rule (section 3.1), run after this process's rename and before it says `held`: fsync the lock
   * directory, then its parent, unless this process has done both for this very directory before. `false`: a sync
   * failed; the caller gives the baton back.
   */
  const makeDurable = (lockPath: string): boolean => {
    let key: string;
    try {
      const stat = fs.lstat(lockPath);
      key = `${stat.dev}:${stat.ino}`;
      if (!synced.has(key)) {
        fs.fsyncDir(lockPath);
        deps.hook?.("lock_dir_synced", { lockPath });
        fs.fsyncDir(path.dirname(lockPath));
        synced.add(key);
        sweepPending.add(key);
      }
    } catch {
      return false;
    }
    if (sweepPending.has(key) && !sweepInits(lockPath)) sweepPending.delete(key);
    return true;
  };

  const heldLock = (lockPath: string, entry: string, token: string, log: (line: string) => void): HeldLock => {
    const mine = path.join(lockPath, entry);
    let result: ReleaseResult | undefined;
    return {
      lockPath,
      entry,
      token,
      isHeld(): boolean {
        try {
          fs.lstat(mine);
          return true;
        } catch {
          return false;
        }
      },
      release(): ReleaseResult {
        if (result !== undefined) return result;
        deps.hook?.("before_release_rename", { lockPath, entry });
        try {
          fs.rename(mine, path.join(lockPath, FREE));
        } catch (error) {
          if (codeOf(error) !== "ENOENT") return "lock_io_error";
          result = "lock_lost";
          unreleased.delete(unreleasedKey(lockPath, token));
          log(`requester: ${lockPath} was no longer held by process ${system.pid} when it released it (lock_lost). Nothing was repaired.`);
          return result;
        }
        result = "released";
        unreleased.delete(unreleasedKey(lockPath, token));
        deps.hook?.("released", { lockPath, entry });
        return result;
      },
    };
  };

  /** After this process's rename to `entry`: the durability rule, then `held`; or the baton back and `lock_io_error`. */
  const finish = (log: (line: string) => void, lockPath: string, entry: string, token: string, takeover: TakeoverReport | undefined): AcquireResult => {
    deps.hook?.("acquire_renamed", { lockPath, entry });
    if (!makeDurable(lockPath)) {
      try {
        fs.rename(path.join(lockPath, entry), path.join(lockPath, FREE));
      } catch {
        // Not there any more, or not movable: nothing else is touched.
      }
      return blocked(log, lockPath, "lock_io_error");
    }
    if (takeover !== undefined) log(takeover.message);
    unreleased.add(unreleasedKey(lockPath, token));
    deps.hook?.("held", { lockPath, entry });
    return { status: "held", lock: heldLock(lockPath, entry, token, log), ...(takeover === undefined ? {} : { takeover }) };
  };

  const acquire = (lockPath: string, options: LockCallOptions = {}): AcquireResult => {
    const log = options.log ?? deps.log;
    const deadline = deps.monotonicMs() + budgetOf(ACQUIRE_BUDGET_MS, options.budgetMs) - BUDGET_RESERVE_MS;
    const remaining = (): number => deadline - deps.monotonicMs();
    const own = system.identity(Math.min(LOOKUP_LIMIT_MS, remaining()));
    const token = deps.randomToken();
    const entry = ownerEntryName({ pid: system.pid, start: START_VALUE.test(own.start) ? own.start : UNKNOWN, pidns: PIDNS_ID.test(own.pidns) ? own.pidns : UNKNOWN, bootId: BOOT_ID.test(own.bootId) ? own.bootId : UNKNOWN, machineId: MACHINE_ID.test(own.machineId) ? own.machineId : UNKNOWN, atMs: Math.max(0, Math.floor(deps.wallMs())), token });
    /** Whether the entry seen last was `free` (step 5: `busy` at the end of the budget) or anything else. */
    let lastWasFree = false;
    for (;;) {
      if (remaining() <= 0) return lastWasFree ? { status: "busy", lockPath } : blocked(log, lockPath, "budget_exhausted");
      // 1.
      let stat: ReturnType<OwnerLockFs["lstat"]>;
      try {
        stat = fs.lstat(lockPath);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") return blocked(log, lockPath, "lock_io_error");
        if (firstUse(lockPath) === "io") return blocked(log, lockPath, "lock_io_error");
        continue;
      }
      if (!stat.isDirectory()) return oldFormat(log, lockPath, stat);
      // 2.
      let names: string[];
      try {
        names = fs.readdir(lockPath);
      } catch (error) {
        if (codeOf(error) === "ENOENT") continue;
        return blocked(log, lockPath, "lock_io_error");
      }
      if (names.length !== 1) return notALock(log, lockPath, names, stat);
      const name = names[0] as string;
      // 3.
      if (name === FREE) {
        deps.hook?.("before_free_rename", { lockPath, entry: name });
        try {
          fs.rename(path.join(lockPath, FREE), path.join(lockPath, entry));
        } catch (error) {
          if (codeOf(error) !== "ENOENT") return blocked(log, lockPath, "lock_io_error");
          lastWasFree = true;
          continue;
        }
        return finish(log, lockPath, entry, token, undefined);
      }
      if (!name.startsWith(OWNER_PREFIX)) return notALock(log, lockPath, names, stat);
      // 4.
      lastWasFree = false;
      const owner = parseOwnerEntry(name);
      const about = owner === undefined ? { entry: name } : { entry: name, pid: owner.pid, ageSeconds: ageOf(owner.atMs) };
      const judged = judge(lockPath, name, owner, own, true, remaining);
      if (judged.verdict === "busy") return { status: "busy", lockPath, ...about, table: judged.table };
      if (judged.verdict === "blocked") return blocked(log, lockPath, judged.row, { ...about, ...(judged.table === undefined ? {} : { table: judged.table }) });
      // Dead by the table. Not after the budget ended (CR-13: then the answer is `blocked`, never `dead`).
      if (owner === undefined || remaining() <= 0) return blocked(log, lockPath, "budget_exhausted", about);
      deps.hook?.("before_takeover_rename", { lockPath, entry: name });
      try {
        // The takeover: one rename that names the entry judged. If that entry is gone, nothing is moved.
        fs.rename(path.join(lockPath, name), path.join(lockPath, entry));
      } catch (error) {
        if (codeOf(error) !== "ENOENT") return blocked(log, lockPath, "lock_io_error", about);
        continue;
      }
      const ageSeconds = ageOf(owner.atMs);
      return finish(log, lockPath, entry, token, { entry: name, pid: owner.pid, rule: judged.rule, table: judged.table, ageSeconds, message: takeoverLine(lockPath, owner.pid, judged.rule, ageSeconds) });
    }
  };

  const inspect = (lockPath: string, options: LockCallOptions = {}): InspectResult => {
    const log = options.log;
    const deadline = deps.monotonicMs() + budgetOf(INSPECT_BUDGET_MS, options.budgetMs) - BUDGET_RESERVE_MS;
    const remaining = (): number => deadline - deps.monotonicMs();
    let stat: ReturnType<OwnerLockFs["lstat"]>;
    try {
      stat = fs.lstat(lockPath);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return { status: "free", lockPath, absent: true };
      return blocked(log, lockPath, "lock_io_error");
    }
    if (!stat.isDirectory()) return oldFormat(log, lockPath, stat);
    let names: string[];
    try {
      names = fs.readdir(lockPath);
    } catch {
      return blocked(log, lockPath, "lock_io_error");
    }
    if (names.length !== 1) return notALock(log, lockPath, names, stat);
    const name = names[0] as string;
    if (name === FREE) return { status: "free", lockPath, absent: false };
    if (!name.startsWith(OWNER_PREFIX)) return notALock(log, lockPath, names, stat);
    const owner = parseOwnerEntry(name);
    const about = owner === undefined ? { entry: name } : { entry: name, pid: owner.pid, ageSeconds: ageOf(owner.atMs) };
    const own = system.identity(Math.min(LOOKUP_LIMIT_MS, remaining()));
    const judged = judge(lockPath, name, owner, own, false, remaining);
    if (judged.verdict === "busy") return { status: "busy", lockPath, ...about, table: judged.table };
    if (judged.verdict === "blocked") return blocked(log, lockPath, judged.row, { ...about, ...(judged.table === undefined ? {} : { table: judged.table }) });
    if (owner === undefined || remaining() <= 0) return blocked(log, lockPath, "budget_exhausted", about);
    return { status: "eligible", lockPath, entry: name, pid: owner.pid, rule: judged.rule, table: judged.table, ageSeconds: ageOf(owner.atMs), message: eligibleLine(lockPath, owner.pid) };
  };

  const holds = (lockPath: string): boolean => {
    let names: string[];
    try {
      names = fs.readdir(lockPath);
    } catch {
      // Not there, not a directory, not readable: not held.
      return false;
    }
    if (names.length !== 1) return false;
    const owner = parseOwnerEntry(names[0] as string);
    return owner !== undefined && owner.pid === system.pid && unreleased.has(unreleasedKey(lockPath, owner.token));
  };

  return { acquire, inspect, holds };
}

let processLocks: OwnerLocks | undefined;
function ownLocks(): OwnerLocks {
  processLocks ??= createOwnerLocks();
  return processLocks;
}

/** `acquire` of this process (one identity, one record of what it has synced and reported). */
export function acquire(lockPath: string, options: LockCallOptions = {}): AcquireResult {
  return ownLocks().acquire(lockPath, options);
}

/** `inspect` of this process. */
export function inspect(lockPath: string, options: LockCallOptions = {}): InspectResult {
  return ownLocks().inspect(lockPath, options);
}

/** `holds` of this process: whether the lock at `lockPath` is held by an unreleased `acquire` of this process, read now. */
export function holds(lockPath: string): boolean {
  return ownLocks().holds(lockPath);
}

/**
 * The worker service's durable execution store (specs/worker-executor-design.md 7.1, 7.3, 7.4; tasks 4A "WK1").
 * One flat directory (`WORKER_EXECUTION_DIR`, dedicated to this store, 0700) that only this process writes:
 *
 *   executor.lock                         the single-instance lock (pid, host)
 *   executor.lock.acquire/<baton>         serializes lock acquisition; permanent (see `LOCK_MAINTENANCE_BYTES`)
 *   executor.lock.tmp                     the lock's contents before publication; the baton holder's only
 *   <taskId>-<seq>.reservation.json       a reservation that was never consumed (live, released, lapsed)
 *   <taskId>-<seq>.json                   the execution record; its existence IS "the reservation was consumed"
 *   <taskId>-<seq>.bundle                 the service's own copy of the bundle
 *   <key>.quarantine.json                 a cleanup obligation that outlived requester access
 *   <any of the above>.tmp                a publication that has not reached its rename
 *
 * Every publication is temp file (exclusive) + complete write + fsync + rename + fsync of the directory, size-checked
 * against its own maximum and against the directory's budget before a byte is written. A file that exists and cannot
 * be read or does not parse strictly is never "absent": reads throw, and the slot is not granted (fail closed).
 *
 * The slot. One reservation-or-admitted call at a time. Who holds it is DERIVED FROM THE FILES at construction and
 * again when the lock is taken: a live unconsumed reservation, else an execution record whose `cleanup` is not
 * "done", else a quarantine record with `holdsSlot: true`. While the process runs the holder is kept in memory and
 * is given up only by `releaseSlot` (or by an unconsumed reservation's expiry, by the clock) — so publishing
 * `cleanup: "done"` or resolving a quarantine does not by itself free the slot in the running process, while a crash
 * right after either leaves no holder on disk.
 *
 * A record holds ids, digests, states, times, supervisor identities, a fixed failure reason and the worker's own
 * signed statement. It never holds the order, the grant's signature, a credential or the response: the parsers accept
 * exactly the listed members and nothing else.
 *
 * No import from the protocol module: the bounds are a constructor argument and the results are this file's own.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";

import { fsHooks, sha256Hex, writeAll } from "../../../packages/runtime/src/fsutil.js";

export const EXECUTION_RECORD_VERSION = "subetha-worker-execution-v1";
export const QUARANTINE_RECORD_VERSION = "subetha-worker-quarantine-v1";
export const RESERVATION_RECORD_VERSION = "subetha-worker-reservation-v1";

/** Design 7.1's per-file maxima, checked before every publication. */
export const MAX_EXECUTION_RECORD_BYTES = 8 * 1024;
export const MAX_QUARANTINE_RECORD_BYTES = 4 * 1024;
export const MAX_RESERVATION_RECORD_BYTES = 1024;
export const MAX_RETAINED_BUNDLE_BYTES = 256 * 1024;
/** Accounting unit: every file counts as its size rounded up to this, and never less than one unit. */
export const ACCOUNTING_BLOCK_BYTES = 4096;
/** Supervisor identities one record may carry (session and proof need two; the cap keeps a quarantine under 4 KiB). */
export const MAX_SUPERVISORS = 8;

/**
 * The files of lock acquisition are a constant set of fixed names, and acquisition is serialized before any of them
 * is written:
 *
 *   executor.lock.acquire/           a directory that, once made, is never removed and always holds exactly one
 *     free | owner.<pid>.<ms>.<host>.<nonce>   child, the BATON: `free`, or the one process that is acquiring now
 *   executor.lock.tmp                the lock's contents before they become the lock; written only by the baton holder
 *   executor.lock                    the lock
 *
 * The baton moves only by `rename` inside its directory, and every move names what it expects to find, so each is
 * atomic AND conditional: `free -> owner.<me>` (take), `owner.<me> -> free` (give back), `owner.<dead> -> owner.<me>`
 * (reclaim from a process that is provably dead on this host). Of any number of contenders exactly one rename
 * succeeds; the others find the name gone. No entry is created or removed to serialize, so no contender adds a byte
 * before it is alone, and nothing a dead contender left needs another contender's removal-then-creation.
 *
 * The directory and its one child are permanent and counted by `usedBytes()` like everything else (two blocks). What
 * acquisition adds beyond them is one block, the temp file — `LOCK_MAINTENANCE_BYTES`, the headroom every other write
 * and every admission leaves free. (The lock's own block is present whenever an ordinary write happens.)
 */
export const LOCK_MAINTENANCE_BYTES = ACCOUNTING_BLOCK_BYTES;

const LOCK_NAME = "executor.lock";
const LOCK_TEMP_NAME = "executor.lock.tmp";
const ACQUIRE_NAME = "executor.lock.acquire";
const BATON_FREE = "free";
const BATON_OWNER = /^owner\.([1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,15})\.([0-9a-f]{16})\.([0-9a-f]{8})$/;
const BATON_ATTEMPTS = 8;
const MAX_LOCK_BYTES = 1024;

/** This host, as it appears in a baton's name (a name component cannot carry an arbitrary host name). */
function hostTag(): string {
  return sha256Hex(os.hostname()).slice(0, 16);
}

/**
 * The two remaining low-level operations a publication depends on (the write and the directory fsync are
 * `fsHooks`'), behind one object so that tests can make each fail.
 */
export const executionStoreFs = {
  fsyncFile(fd: number): void {
    fsyncSync(fd);
  },
  rename(from: string, to: string): void {
    renameSync(from, to);
  },
  /** Hard link: fails with `EEXIST` when `to` exists (exclusive creation of a file that already has its contents). */
  link(from: string, to: string): void {
    linkSync(from, to);
  },
};

/**
 * The bytes of a REGULAR file, or "absent" when the directory entry itself does not exist. Never follows a symbolic
 * link, never opens a FIFO or a device, never reads a file over `maxBytes`: the entry is examined first (`lstat`),
 * opened without following links and without blocking, and the open descriptor is checked to be that same regular
 * file before a byte is read. Anything else throws — an entry that exists is never "absent".
 */
function readRegular(file: string, maxBytes: number): Buffer | "absent" {
  let entry: Stats;
  try {
    entry = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return "absent";
    throw error;
  }
  if (!entry.isFile() || entry.size > maxBytes) throw new Error("not a regular file within its bound");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes || opened.ino !== entry.ino || opened.dev !== entry.dev) throw new Error("not the regular file that was examined");
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== bytes.length) throw new Error("short read");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Creates `file` exclusively (0600) with all of `bytes`, synced. On failure nothing is left behind. */
function writeDurable(file: string, bytes: Uint8Array): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    writeAll(fd, bytes);
    executionStoreFs.fsyncFile(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw error;
  }
  closeSync(fd);
}

export interface ExecutorBounds {
  reservationMs: number;
  executionMaxMs: number;
  runFsBytesMax: number;
  execDirBytesMax: number;
  callDataReserveBytes: number;
  bundleRetainAfterDeadlineMs: number;
  recordRetainAfterDeadlineMs: number;
  deletionGraceMs: number;
  maxExecutionRecords: number;
}

export type CleanupStatus = "pending" | "done" | "unconfirmed";

/** C1's `SupervisorIdentity`, structurally. */
export interface SupervisorIdentityRef {
  pgid: number;
  token: string;
  bootId: string;
  startedAtMs: number;
}

export interface ExecutionRecord {
  version: "subetha-worker-execution-v1";
  taskId: string;
  seq: number;
  taskSecretSha256: string;
  taskDeadlineAtMs: number;
  handoverSha256: string;
  paymentId: string;
  grantSha256: string;
  state: string;
  runToken: string;
  supervisors: readonly SupervisorIdentityRef[];
  attachSentAtMs?: number;
  gateOpenedAtMs?: number;
  failure?: { stage: string; reason: string };
  bundle?: { sha256: string; bytes: number };
  statement?: { text: string; signer: string; signature: string };
  bundleRetainUntilMs: number;
  recordRetainUntilMs: number;
  cleanup: CleanupStatus;
  admittedAtMs: number;
  updatedAtMs: number;
}

/**
 * A cleanup obligation that outlives requester access. `key` addresses it (operator command, resolve):
 * "<taskId>-<seq>" for origin "execution"; "entry-<sha256 of the run-root entry name>" for origin "unowned".
 */
export interface QuarantineRecord {
  version: "subetha-worker-quarantine-v1";
  key: string;
  origin: "execution" | "unowned";
  /** Origin "execution" only. */
  taskId?: string;
  seq?: number;
  /** The run directory's name, when one is known. */
  runToken?: string;
  /** Origin "unowned": the run-root entry as found. */
  entryName?: string;
  /**
   * Whether this obligation holds the executor slot. Copied from the execution record's slot ownership when the
   * record is rewritten as a quarantine; always false for origin "unowned". Persisted, so a restart rebuilds it.
   */
  holdsSlot: boolean;
  supervisors: readonly SupervisorIdentityRef[];
  cleanup: "pending" | "unconfirmed";
  createdAtMs: number;
  recordRetainUntilMs?: number;
}

export type ReserveResult =
  | { ok: true; reservationId: string; expiresAtMs: number }
  | { ok: false; reason: "no_capacity" | "consumed" | "expired" | "storage" | "record_limit"; retryAfterMs?: number };

export type SlotHolder = { key: string; kind: "reservation" | "execution" | "quarantine" };

export type ExecutionStoreErrorCode =
  | "locked" // another live instance owns the directory, OR another process is acquiring it right now (or the lock
  //            files are in a state this process may not take over): retry later with backoff, and do not proceed
  //            to reconciliation — this process does not own the directory
  | "not_locked" // a mutation before `lock()`
  | "unreadable" // a file exists and cannot be read, or does not parse strictly
  | "inconsistent" // the files do not name at most one slot holder
  | "invalid" // an argument or a record this store would refuse to read back
  | "too_large" // over the file kind's maximum
  | "storage" // the directory's byte budget would be exceeded
  | "unknown_execution" // no execution record for that key
  | "conflict" // the change contradicts what is already published
  | "slot_unresolved" // `releaseSlot` while the obligation is still on disk
  | "publish_uncertain"; // renamed, but the directory fsync failed

export class ExecutionStoreError extends Error {
  readonly code: ExecutionStoreErrorCode;
  constructor(code: ExecutionStoreErrorCode, detail?: string) {
    super(detail === undefined ? `execution_store_${code}` : `execution_store_${code}: ${detail}`);
    this.name = "ExecutionStoreError";
    this.code = code;
  }
}

/** Test seam: the named steps of a publication or removal. `name` is the file's name inside the directory. */
export type StorePoint = "before_write" | "tmp_written" | "renamed" | "published" | "removed";

// ---- names and keys ----------------------------------------------------------------------------------------------

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const SEQ = /^(0|[1-9][0-9]{0,15})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WORD = /^[a-z][a-z0-9_]{0,31}$/;
const REASON = /^[A-Za-z0-9_:.-]{1,120}$/;
const RUN_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const SUPERVISOR_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const BOOT_ID = /^[\x21-\x7e]{0,128}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE = /^0x[0-9a-f]{130}$/;
const RESERVATION_ID = /^[0-9a-f]{32}$/;
const UNOWNED_KEY = /^entry-[0-9a-f]{64}$/;
const MAX_STATEMENT_CHARS = 4096;
const MAX_ENTRY_NAME_BYTES = 255;

/**
 * A run-root entry's name as a directory listing can return it: one path component of at most 255 bytes — no
 * separator, no NUL, not `.` or `..`. Spaces, quotes, backslashes, control characters and non-ASCII are legitimate.
 * The name is later a cleanup target for the runner, so nothing that could address another directory is accepted.
 */
export function validEntryName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && Buffer.byteLength(value, "utf8") <= MAX_ENTRY_NAME_BYTES
    && !value.includes("/") && !value.includes("\0") && value !== "." && value !== ".." && Buffer.from(value, "utf8").toString("utf8") === value; // the last: no lone surrogate
}

function validSeq(seq: unknown): seq is number {
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 && SEQ.test(String(seq));
}

/** The key of an execution, its reservation and its execution-origin quarantine: "<taskId>-<seq>". Throws on a bad id. */
export function executionKey(taskId: string, seq: number): string {
  if (typeof taskId !== "string" || !ID.test(taskId) || !validSeq(seq)) throw new ExecutionStoreError("invalid", "task id or seq");
  return `${taskId}-${seq}`;
}

/** The key of an unowned quarantine: "entry-<sha256 of the run-root entry name>". */
export function unownedQuarantineKey(entryName: string): string {
  return `entry-${sha256Hex(entryName)}`;
}

function keyOrUndefined(taskId: unknown, seq: unknown): string | undefined {
  return typeof taskId === "string" && ID.test(taskId) && validSeq(seq) ? `${taskId}-${seq}` : undefined;
}

function parseExecutionKey(key: string): { taskId: string; seq: number } | undefined {
  const at = key.lastIndexOf("-");
  if (at <= 0) return undefined;
  const taskId = key.slice(0, at);
  const digits = key.slice(at + 1);
  if (!ID.test(taskId) || !SEQ.test(digits)) return undefined;
  const seq = Number(digits);
  return validSeq(seq) ? { taskId, seq } : undefined;
}

type FileClass = "lock" | "temp" | "reservation" | "quarantine" | "bundle" | "record" | "other";

function classify(name: string): { kind: FileClass; key: string } {
  if (name === LOCK_NAME || name === LOCK_TEMP_NAME || name === ACQUIRE_NAME) return { kind: "lock", key: "" };
  if (name.endsWith(".tmp")) return { kind: "temp", key: "" };
  for (const [suffix, kind] of [[".reservation.json", "reservation"], [".quarantine.json", "quarantine"], [".bundle", "bundle"], [".json", "record"]] as const) {
    if (name.endsWith(suffix) && name.length > suffix.length) return { kind, key: name.slice(0, -suffix.length) };
  }
  return { kind: "other", key: "" };
}

const recordName = (key: string) => `${key}.json`;
const bundleName = (key: string) => `${key}.bundle`;
const reservationName = (key: string) => `${key}.reservation.json`;
const quarantineName = (key: string) => `${key}.quarantine.json`;

function rounded(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / ACCOUNTING_BLOCK_BYTES)) * ACCOUNTING_BLOCK_BYTES;
}

// ---- strict parsers ----------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exactly the required keys, plus any of the optional ones, and nothing else. */
function keysOk(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key) && value[key] !== undefined) && keys.every((key) => required.includes(key) || (optional.includes(key) && value[key] !== undefined));
}

function str(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseSupervisors(value: unknown): SupervisorIdentityRef[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SUPERVISORS) return undefined;
  const out: SupervisorIdentityRef[] = [];
  for (const entry of value as unknown[]) {
    if (!isRecord(entry) || !keysOk(entry, ["pgid", "token", "bootId", "startedAtMs"])) return undefined;
    const { pgid, token, bootId, startedAtMs } = entry;
    // A group id of 0 or 1 is never a supervisor's: signalling it would reach this process's own group or everything.
    if (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid < 2) return undefined;
    if (!str(token, SUPERVISOR_TOKEN) || !str(bootId, BOOT_ID) || !time(startedAtMs)) return undefined;
    out.push({ pgid, token, bootId, startedAtMs });
  }
  return out;
}

const RECORD_REQUIRED = ["version", "taskId", "seq", "taskSecretSha256", "taskDeadlineAtMs", "handoverSha256", "paymentId", "grantSha256", "state", "runToken", "supervisors", "bundleRetainUntilMs", "recordRetainUntilMs", "cleanup", "admittedAtMs", "updatedAtMs"] as const;
const RECORD_OPTIONAL = ["attachSentAtMs", "gateOpenedAtMs", "failure", "bundle", "statement"] as const;

/**
 * Strict reading of an execution record: exactly the members of the type at every level (so an order, a grant
 * signature or a response cannot ride along), each with its format. `undefined` for anything else.
 */
export function parseExecutionRecord(value: unknown): ExecutionRecord | undefined {
  if (!isRecord(value) || !keysOk(value, RECORD_REQUIRED, RECORD_OPTIONAL)) return undefined;
  if (value["version"] !== EXECUTION_RECORD_VERSION) return undefined;
  const { taskId, seq, taskSecretSha256, taskDeadlineAtMs, handoverSha256, paymentId, grantSha256, state, runToken, bundleRetainUntilMs, recordRetainUntilMs, cleanup, admittedAtMs, updatedAtMs } = value;
  if (!str(taskId, ID) || !validSeq(seq)) return undefined;
  if (!str(taskSecretSha256, SHA256_HEX) || !str(handoverSha256, SHA256_HEX) || !str(grantSha256, SHA256_HEX) || !str(paymentId, ID)) return undefined;
  if (!str(state, WORD) || !str(runToken, RUN_TOKEN)) return undefined;
  if (!time(taskDeadlineAtMs) || !time(bundleRetainUntilMs) || !time(recordRetainUntilMs) || !time(admittedAtMs) || !time(updatedAtMs)) return undefined;
  if (bundleRetainUntilMs > recordRetainUntilMs) return undefined;
  if (cleanup !== "pending" && cleanup !== "done" && cleanup !== "unconfirmed") return undefined;
  const supervisors = parseSupervisors(value["supervisors"]);
  if (supervisors === undefined) return undefined;
  const record: ExecutionRecord = {
    version: EXECUTION_RECORD_VERSION, taskId, seq, taskSecretSha256, taskDeadlineAtMs, handoverSha256, paymentId, grantSha256, state, runToken, supervisors,
    bundleRetainUntilMs, recordRetainUntilMs, cleanup, admittedAtMs, updatedAtMs,
  };
  for (const member of ["attachSentAtMs", "gateOpenedAtMs"] as const) {
    const at = value[member];
    if (at === undefined) continue;
    if (!time(at)) return undefined;
    record[member] = at;
  }
  const failure = value["failure"];
  if (failure !== undefined) {
    if (!isRecord(failure) || !keysOk(failure, ["stage", "reason"]) || !str(failure["stage"], WORD) || !str(failure["reason"], REASON)) return undefined;
    record.failure = { stage: failure["stage"], reason: failure["reason"] };
  }
  const bundle = value["bundle"];
  if (bundle !== undefined) {
    if (!isRecord(bundle) || !keysOk(bundle, ["sha256", "bytes"]) || !str(bundle["sha256"], SHA256_HEX)) return undefined;
    const bytes = bundle["bytes"];
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_RETAINED_BUNDLE_BYTES) return undefined;
    record.bundle = { sha256: bundle["sha256"], bytes };
  }
  const statement = value["statement"];
  if (statement !== undefined) {
    if (!isRecord(statement) || !keysOk(statement, ["text", "signer", "signature"])) return undefined;
    const text = statement["text"];
    if (typeof text !== "string" || text.length < 1 || text.length > MAX_STATEMENT_CHARS) return undefined;
    if (!str(statement["signer"], ADDRESS) || !str(statement["signature"], SIGNATURE)) return undefined;
    record.statement = { text, signer: statement["signer"], signature: statement["signature"] };
  }
  return record;
}

/** Strict reading of a quarantine record, with the per-origin member rules of tasks 4A. */
export function parseQuarantineRecord(value: unknown): QuarantineRecord | undefined {
  if (!isRecord(value) || !keysOk(value, ["version", "key", "origin", "holdsSlot", "supervisors", "cleanup", "createdAtMs"], ["taskId", "seq", "runToken", "entryName", "recordRetainUntilMs"])) return undefined;
  if (value["version"] !== QUARANTINE_RECORD_VERSION) return undefined;
  const { key, origin, holdsSlot, cleanup, createdAtMs, taskId, seq, runToken, entryName, recordRetainUntilMs } = value;
  if (typeof key !== "string" || typeof holdsSlot !== "boolean" || !time(createdAtMs)) return undefined;
  if (cleanup !== "pending" && cleanup !== "unconfirmed") return undefined;
  if (runToken !== undefined && !str(runToken, RUN_TOKEN)) return undefined;
  if (recordRetainUntilMs !== undefined && !time(recordRetainUntilMs)) return undefined;
  const supervisors = parseSupervisors(value["supervisors"]);
  if (supervisors === undefined) return undefined;
  const record: QuarantineRecord = { version: QUARANTINE_RECORD_VERSION, key, origin: "unowned", holdsSlot, supervisors, cleanup, createdAtMs };
  if (origin === "execution") {
    if (entryName !== undefined || keyOrUndefined(taskId, seq) !== key) return undefined;
    record.origin = "execution";
    record.taskId = taskId as string;
    record.seq = seq as number;
  } else if (origin === "unowned") {
    if (taskId !== undefined || seq !== undefined || holdsSlot) return undefined;
    if (!validEntryName(entryName) || unownedQuarantineKey(entryName) !== key) return undefined;
    record.entryName = entryName;
  } else {
    return undefined;
  }
  if (runToken !== undefined) record.runToken = runToken;
  if (recordRetainUntilMs !== undefined) record.recordRetainUntilMs = recordRetainUntilMs;
  return record;
}

/** A reservation that has not been consumed. Consumption is the execution record's existence; this file is then removed. */
interface ReservationRecord {
  version: typeof RESERVATION_RECORD_VERSION;
  taskId: string;
  seq: number;
  reservationId: string;
  createdAtMs: number;
  expiresAtMs: number;
  /** "released": given up before its expiry (task end, hard switch). "lapsed": seen expired when the slot was granted on. */
  state: "live" | "released" | "lapsed";
}

function parseReservation(value: unknown): ReservationRecord | undefined {
  if (!isRecord(value) || !keysOk(value, ["version", "taskId", "seq", "reservationId", "createdAtMs", "expiresAtMs", "state"])) return undefined;
  if (value["version"] !== RESERVATION_RECORD_VERSION) return undefined;
  const { taskId, seq, reservationId, createdAtMs, expiresAtMs, state } = value;
  if (!str(taskId, ID) || !validSeq(seq) || !str(reservationId, RESERVATION_ID) || !time(createdAtMs) || !time(expiresAtMs)) return undefined;
  if (state !== "live" && state !== "released" && state !== "lapsed") return undefined;
  return { version: RESERVATION_RECORD_VERSION, taskId, seq, reservationId, createdAtMs, expiresAtMs, state };
}

function sameSupervisor(a: SupervisorIdentityRef, b: SupervisorIdentityRef): boolean {
  return a.pgid === b.pgid && a.token === b.token && a.bootId === b.bootId && a.startedAtMs === b.startedAtMs;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface Snapshot {
  records: Map<string, ExecutionRecord>;
  reservations: Map<string, ReservationRecord>;
  quarantine: Map<string, QuarantineRecord>;
  bundles: Set<string>;
  /** Names of record, reservation and quarantine files that could not be read, and of bundles no record names. */
  unreadable: string[];
  /** The subset of `unreadable` that could be hiding a slot holder. */
  blocking: string[];
  /**
   * The keys of every unreadable file. A key in here has a file whose content is unknown: that it is missing from the
   * maps above is NOT absence, and nothing of that key is collected, rewritten or deleted.
   */
  unreadableKeys: Set<string>;
}

/** Whether a quarantine record keeps everything of the execution it stands for: token, identities, slot ownership. */
function preservesExecution(quarantine: QuarantineRecord, record: ExecutionRecord): boolean {
  return quarantine.origin === "execution" && quarantine.runToken === record.runToken && quarantine.holdsSlot === (record.cleanup !== "done")
    && quarantine.supervisors.length === record.supervisors.length && record.supervisors.every((identity, index) => sameSupervisor(identity, quarantine.supervisors[index] as SupervisorIdentityRef));
}

// ---- the store ---------------------------------------------------------------------------------------------------

export class ExecutionStore {
  readonly dir: string;
  readonly bounds: ExecutorBounds;
  /**
   * Test seam: called at the named step of every publication and removal. Throwing from it models a crash at that
   * boundary (a temp file written before the throw stays, as after a real crash).
   */
  crashAt: ((point: StorePoint, name: string) => void) | undefined;

  readonly #clock: () => number;
  #lastNow = 0;
  #locked = false;
  #holder: (SlotHolder & { expiresAtMs?: number }) | undefined;
  #fault: string | undefined;

  constructor(dir: string, bounds: ExecutorBounds, now: () => number = Date.now) {
    for (const [name, value] of Object.entries(bounds) as [string, unknown][]) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new ExecutionStoreError("invalid", `bound ${name}`);
    }
    if (bounds.callDataReserveBytes + LOCK_MAINTENANCE_BYTES + ACCOUNTING_BLOCK_BYTES > bounds.execDirBytesMax) throw new ExecutionStoreError("invalid", "bound callDataReserveBytes");
    this.dir = dir;
    this.bounds = { ...bounds };
    this.#clock = now;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    this.#rebuild();
  }

  /** The injected clock, never running backwards within this process. */
  #now(): number {
    const at = this.#clock();
    if (Number.isSafeInteger(at) && at > this.#lastNow) this.#lastNow = at;
    return this.#lastNow;
  }

  // ---- single-instance lock ------------------------------------------------------------------------------------

  /**
   * Takes the directory's single-instance lock; throws `locked` if another instance holds it or is acquiring it now
   * (retry later), `storage` if the acquisition's own files would not fit the byte budget.
   *
   * Acquisition is serialized by the baton (see `LOCK_MAINTENANCE_BYTES`): only its holder reads the lock, writes
   * `executor.lock.tmp` and creates or replaces `executor.lock`. The lock's contents are complete and synced in the
   * temp file BEFORE the lock can be seen; the lock is made from it by an exclusive hard link, or, when the lock
   * names a process that is no longer alive on this host, by a rename over it. So the lock is absent or whole, never
   * empty. A live owner — also a live process that reuses a dead owner's pid — a lock from another host and an
   * unreadable lock are refusals. A failed acquisition leaves no lock and no baton naming this process.
   *
   * What a starter that died left is taken over without an operator wherever its death is provable: a baton
   * `owner.<pid>…` of a dead process is reclaimed by one atomic rename (of several contenders exactly one), its temp
   * file is replaced by the next baton holder, a lock naming it is taken over.
   *
   * The ONE state left to the operator: `executor.lock.acquire/` exists and is EMPTY. It arises only from the very
   * first initialization of this data directory: its process died between the two adjacent `mkdir` calls that make
   * the directory and its `free` child, or power was lost after the directory's entry became durable but before the
   * fsync of the directory itself (step 5, before the first acquisition is reported) made its child durable. Nothing
   * names an owner then, so every start answers `locked`. The repair is `mkdir <data dir>/executor.lock.acquire/free`.
   * Once that fsync has completed the directory is never empty again: the baton is only ever renamed inside it, and
   * every later acquisition fsyncs it again before it is reported.
   *
   * Once the lock is held, the slot holder is derived from the files again.
   */
  lock(): void {
    if (this.#locked) return;
    const lockFile = path.join(this.dir, LOCK_NAME);
    const temp = path.join(this.dir, LOCK_TEMP_NAME);
    const acquireDir = path.join(this.dir, ACQUIRE_NAME);
    const free = path.join(acquireDir, BATON_FREE);
    const mine = path.join(acquireDir, `owner.${process.pid}.${this.#now()}.${hostTag()}.${randomBytes(4).toString("hex")}`);
    const ownerName = `${ACQUIRE_NAME}/owner`;
    const block = ACCOUNTING_BLOCK_BYTES;
    // A throw from the test seam models a crash: nothing is tidied after it. Every other failure tidies what it made.
    let crashed = false;
    const at = (point: StorePoint, name: string): void => {
      crashed = true;
      this.crashAt?.(point, name);
      crashed = false;
    };
    const absent = (file: string): boolean => {
      try {
        lstatSync(file);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return true;
        throw error;
      }
    };

    // 1. First use of this data directory: make the baton's directory and the baton. `mkdir` is exclusive, so of
    //    several first starters one makes them; it has checked that everything acquisition will ever add fits.
    at("before_write", ACQUIRE_NAME);
    if (absent(acquireDir)) {
      if (this.usedBytes() + 2 * block + LOCK_MAINTENANCE_BYTES + (absent(lockFile) ? block : 0) > this.bounds.execDirBytesMax) throw new ExecutionStoreError("storage", ACQUIRE_NAME);
      let made = false;
      try {
        mkdirSync(acquireDir, { mode: 0o700 });
        made = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error;
      }
      if (made) {
        at("published", ACQUIRE_NAME);
        mkdirSync(free, { mode: 0o700 });
        at("published", `${ACQUIRE_NAME}/${BATON_FREE}`);
      }
    }

    // 2. Take the baton: from `free`, or from an owner that is provably dead. Nothing is written before this succeeds.
    this.#takeBaton(acquireDir, mine);
    let owned = false;
    try {
      at("renamed", ownerName);
      // 3. Alone now. Judge the lock.
      let holder: unknown;
      let lockAbsent = false;
      try {
        const found = readRegular(lockFile, MAX_LOCK_BYTES);
        if (found === "absent") lockAbsent = true;
        else holder = JSON.parse(found.toString("utf8")) as unknown;
      } catch {
        throw new ExecutionStoreError("locked");
      }
      if (!lockAbsent) {
        if (!isRecord(holder) || holder["host"] !== os.hostname()) throw new ExecutionStoreError("locked");
        const pid = holder["pid"];
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) throw new ExecutionStoreError("locked");
      }
      // 4. The temp file: a previous baton holder's leftover is this holder's to replace. One block, plus the lock's
      //    own block when there is no lock yet — exactly what every other write left free.
      rmSync(temp, { force: true });
      if (this.usedBytes() + LOCK_MAINTENANCE_BYTES + (lockAbsent ? block : 0) > this.bounds.execDirBytesMax) throw new ExecutionStoreError("storage", LOCK_NAME);
      writeDurable(temp, Buffer.from(JSON.stringify({ pid: process.pid, host: os.hostname(), atMs: this.#now() }), "utf8"));
      at("tmp_written", LOCK_TEMP_NAME);
      // 5. Publish: synced contents first, then the name.
      if (lockAbsent) {
        try {
          executionStoreFs.link(temp, lockFile);
        } catch (error) {
          // A lock appeared although this process holds the baton: someone made it outside the protocol. Hands off.
          if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") throw new ExecutionStoreError("locked");
          throw error;
        }
        owned = true;
        at("renamed", LOCK_NAME);
        rmSync(temp, { force: true });
        at("removed", LOCK_TEMP_NAME);
      } else {
        executionStoreFs.rename(temp, lockFile);
        owned = true;
        at("renamed", LOCK_NAME);
      }
      // The baton's directory itself, not only the data directory that names it: fsyncing `this.dir` makes the entry
      // `executor.lock.acquire` durable but not the entries INSIDE it, so without this a power loss after a first
      // initialization could leave the directory empty. Done on every acquisition (it then holds this process's
      // baton, one child), so no acquisition is reported before the directory durably holds a baton.
      fsHooks.fsyncDir(acquireDir);
      fsHooks.fsyncDir(this.dir);
      // 6. Give the baton back.
      executionStoreFs.rename(mine, free);
      at("removed", ownerName);
    } catch (error) {
      if (!crashed) {
        // Not acquired, or not durably: this process is not the owner. No lock and no baton naming it stay behind.
        if (owned) rmSync(lockFile, { force: true });
        rmSync(temp, { force: true });
        try {
          renameSync(mine, free);
        } catch {
          // Already given back, or the directory is gone: nothing names this process.
        }
      }
      throw error;
    }
    this.#locked = true;
    at("published", LOCK_NAME);
    this.#rebuild();
  }

  /**
   * Moves the baton to `mine`. Every step is one `rename` that names its source, so it happens exactly when the baton
   * is what this contender saw: `ENOENT` means someone else moved it first, and the state is read again.
   */
  #takeBaton(acquireDir: string, mine: string): void {
    for (let attempt = 0; attempt < BATON_ATTEMPTS; attempt += 1) {
      let children: string[];
      try {
        children = readdirSync(acquireDir);
      } catch {
        throw new ExecutionStoreError("locked", `${ACQUIRE_NAME} cannot be listed`);
      }
      // Empty: the first initializer is between its two steps, or died there, or power was lost before its fsync of
      // this directory was durable (the operator's case, see `lock`).
      // More than one child, or a name that is not a baton: not this protocol's doing. Fail closed.
      if (children.length !== 1) throw new ExecutionStoreError("locked", children.length === 0 ? `${ACQUIRE_NAME} is empty` : `${ACQUIRE_NAME} is not a baton directory`);
      const child = children[0] as string;
      if (child !== BATON_FREE) {
        const owner = BATON_OWNER.exec(child);
        if (owner === null || owner[3] !== hostTag()) throw new ExecutionStoreError("locked");
        const pid = Number(owner[1]);
        // This process's own pid on a baton it is not holding: an earlier, abandoned attempt of this same process
        // (acquisition is synchronous, so no other attempt of this process is in progress). Anything else alive: retry later.
        if (pid !== process.pid && pidAlive(pid)) throw new ExecutionStoreError("locked");
      }
      try {
        executionStoreFs.rename(path.join(acquireDir, child), mine);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
      }
    }
    throw new ExecutionStoreError("locked");
  }

  /** Gives the lock up (orderly shutdown). Nothing else is touched. */
  close(): void {
    if (!this.#locked) return;
    this.#locked = false;
    rmSync(path.join(this.dir, LOCK_NAME), { force: true });
  }

  #requireLock(): void {
    if (!this.#locked) throw new ExecutionStoreError("not_locked");
  }

  // ---- low-level files -----------------------------------------------------------------------------------------

  /** Lists the directory; a failure is never "empty". */
  #names(): string[] {
    try {
      return readdirSync(this.dir).sort();
    } catch {
      throw new ExecutionStoreError("unreadable", "directory");
    }
  }

  /**
   * The file's bytes, or `undefined` when it is certain that it does not exist: the read answered `ENOENT` AND the
   * directory can be listed. Any other failure, and a file over its maximum, throws.
   */
  #readFile(name: string, maxBytes: number): Buffer | undefined {
    let found: Buffer | "absent";
    try {
      found = readRegular(path.join(this.dir, name), maxBytes);
    } catch {
      throw new ExecutionStoreError("unreadable", name);
    }
    if (found !== "absent") return found;
    // `ENOENT` is also what a vanished directory answers; listing it proves the lookup itself worked.
    this.#names();
    return undefined;
  }

  #readParsed<T>(name: string, maxBytes: number, parse: (value: unknown) => T | undefined, matches: (value: T) => boolean): T | undefined {
    const bytes = this.#readFile(name, maxBytes);
    if (bytes === undefined) return undefined;
    let parsed: T | undefined;
    try {
      parsed = parse(JSON.parse(bytes.toString("utf8")) as unknown);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || !matches(parsed)) throw new ExecutionStoreError("unreadable", name);
    return parsed;
  }

  #readRecord(key: string): ExecutionRecord | undefined {
    return this.#readParsed(recordName(key), MAX_EXECUTION_RECORD_BYTES, parseExecutionRecord, (record) => `${record.taskId}-${record.seq}` === key);
  }

  #readReservation(key: string): ReservationRecord | undefined {
    return this.#readParsed(reservationName(key), MAX_RESERVATION_RECORD_BYTES, parseReservation, (record) => `${record.taskId}-${record.seq}` === key);
  }

  #readQuarantine(key: string): QuarantineRecord | undefined {
    return this.#readParsed(quarantineName(key), MAX_QUARANTINE_RECORD_BYTES, parseQuarantineRecord, (record) => record.key === key);
  }

  /**
   * Atomic publication of one file: size check against the kind's maximum and the directory budget (the temp file
   * included) BEFORE anything is written; temp (exclusive, 0600), complete write, fsync, rename, fsync of the
   * directory. A failure before the rename leaves nothing published and no temp file. `visible` runs right after the
   * rename (the moment the file can be read back), before the directory fsync, whose failure throws
   * `publish_uncertain`.
   */
  #write(name: string, bytes: Uint8Array, maxBytes: number, visible?: () => void): void {
    if (bytes.length > maxBytes) throw new ExecutionStoreError("too_large", name);
    const file = path.join(this.dir, name);
    const temp = `${file}.tmp`;
    this.crashAt?.("before_write", name);
    // A leftover of a crashed write of this same file: never published, and this process is the single owner.
    rmSync(temp, { force: true });
    if (this.usedBytes() + rounded(bytes.length) + LOCK_MAINTENANCE_BYTES > this.bounds.execDirBytesMax) throw new ExecutionStoreError("storage", name);
    writeDurable(temp, bytes);
    this.crashAt?.("tmp_written", name);
    try {
      executionStoreFs.rename(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    visible?.();
    this.crashAt?.("renamed", name);
    try {
      fsHooks.fsyncDir(this.dir);
    } catch {
      throw new ExecutionStoreError("publish_uncertain", name);
    }
    this.crashAt?.("published", name);
  }

  #writeJson(name: string, value: unknown, maxBytes: number, visible?: () => void): void {
    this.#write(name, Buffer.from(`${JSON.stringify(value)}\n`, "utf8"), maxBytes, visible);
  }

  /** Removes one file durably. `false` when it was not there. */
  #remove(name: string): boolean {
    const file = path.join(this.dir, name);
    try {
      rmSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
      throw error;
    }
    this.crashAt?.("removed", name);
    fsHooks.fsyncDir(this.dir);
    return true;
  }

  // ---- what is on disk -----------------------------------------------------------------------------------------

  #scan(): Snapshot {
    const snapshot: Snapshot = { records: new Map(), reservations: new Map(), quarantine: new Map(), bundles: new Set(), unreadable: [], blocking: [], unreadableKeys: new Set() };
    const bundles: string[] = [];
    for (const name of this.#names()) {
      const { kind, key } = classify(name);
      try {
        if (kind === "record") {
          const record = parseExecutionKey(key) === undefined ? undefined : this.#readRecord(key);
          if (record === undefined) throw new ExecutionStoreError("unreadable", name);
          snapshot.records.set(key, record);
        } else if (kind === "reservation") {
          const record = parseExecutionKey(key) === undefined ? undefined : this.#readReservation(key);
          if (record === undefined) throw new ExecutionStoreError("unreadable", name);
          snapshot.reservations.set(key, record);
        } else if (kind === "quarantine") {
          const record = parseExecutionKey(key) === undefined && !UNOWNED_KEY.test(key) ? undefined : this.#readQuarantine(key);
          if (record === undefined) throw new ExecutionStoreError("unreadable", name);
          snapshot.quarantine.set(key, record);
        } else if (kind === "bundle") {
          // Not read here, but it must be a regular file: anything else under a bundle's name is not a bundle.
          if (!lstatSync(path.join(this.dir, name)).isFile()) throw new ExecutionStoreError("unreadable", name);
          bundles.push(key);
        }
      } catch {
        snapshot.unreadable.push(name);
        snapshot.blocking.push(name);
        snapshot.unreadableKeys.add(key);
      }
    }
    for (const key of bundles) {
      // A bundle exists only next to its execution record (or, mid-rewrite, its quarantine); otherwise it is reported.
      if (snapshot.records.has(key) || snapshot.quarantine.has(key)) snapshot.bundles.add(key);
      else {
        snapshot.unreadable.push(bundleName(key));
        snapshot.unreadableKeys.add(key);
      }
    }
    snapshot.unreadable.sort();
    return snapshot;
  }

  /** Every slot holder the files name. More than one, or a file that could hide one, is a store error. */
  #holdersOf(snapshot: Snapshot, nowMs: number): (SlotHolder & { expiresAtMs?: number })[] {
    const holders: (SlotHolder & { expiresAtMs?: number })[] = [];
    for (const [key, reservation] of snapshot.reservations) {
      if (snapshot.records.has(key) || snapshot.quarantine.has(key)) continue; // consumed: the removal was interrupted
      if (reservation.state === "live" && nowMs < reservation.expiresAtMs) holders.push({ key, kind: "reservation", expiresAtMs: reservation.expiresAtMs });
    }
    for (const [key, record] of snapshot.records) {
      // An execution with cleanup outstanding holds the slot unless a quarantine record holds it in its place; a
      // quarantine that does not claim the slot never takes it away from the execution.
      if (record.cleanup !== "done" && snapshot.quarantine.get(key)?.holdsSlot !== true) holders.push({ key, kind: "execution" });
    }
    for (const [key, record] of snapshot.quarantine) {
      if (record.holdsSlot) holders.push({ key, kind: "quarantine" });
    }
    return holders;
  }

  #rebuild(): void {
    this.#holder = undefined;
    this.#fault = undefined;
    let snapshot: Snapshot;
    try {
      snapshot = this.#scan();
    } catch {
      this.#fault = "directory unreadable";
      return;
    }
    if (snapshot.blocking.length > 0) {
      this.#fault = `unreadable: ${snapshot.blocking.join(", ")}`;
      return;
    }
    const holders = this.#holdersOf(snapshot, this.#now());
    if (holders.length > 1) {
      this.#fault = `more than one slot holder: ${holders.map((holder) => `${holder.kind} ${holder.key}`).join(", ")}`;
      return;
    }
    this.#holder = holders[0];
  }

  /** While the files are inconsistent they are read again at every question, so a repaired directory is noticed. */
  #requireConsistent(): void {
    if (this.#fault !== undefined) this.#rebuild();
    if (this.#fault !== undefined) throw new ExecutionStoreError("inconsistent", this.#fault);
  }

  // ---- the slot ------------------------------------------------------------------------------------------------

  /**
   * Who holds the slot. Derived from the files at construction and when the lock is taken — a live unconsumed
   * reservation; else an execution record whose `cleanup` is not "done"; else a quarantine record with
   * `holdsSlot: true` — and from then on changed only by this store's own publications, by `releaseSlot`, and by an
   * unconsumed reservation's expiry. Throws `inconsistent` when the files name more than one holder or one of them
   * cannot be read (fail closed: the executor is off).
   */
  slotHolder(): SlotHolder | undefined {
    this.#requireConsistent();
    const holder = this.#holder;
    if (holder === undefined) return undefined;
    if (holder.kind === "reservation" && holder.expiresAtMs !== undefined && this.#now() >= holder.expiresAtMs) {
      this.#holder = undefined;
      return undefined;
    }
    return { key: holder.key, kind: holder.kind };
  }

  /** `true` also when the holder cannot be established. */
  slotHeld(): boolean {
    try {
      return this.slotHolder() !== undefined;
    } catch {
      return true;
    }
  }

  /**
   * Releases the slot held under `key`. A no-op if that key does not hold it. For an execution, or an execution-origin
   * quarantine, the obligation must already be gone from disk (`cleanup: "done"` published, or the quarantine
   * resolved) — releasing with it still there throws `slot_unresolved`, because a restart would find the slot held.
   * For an unconsumed reservation (task end, hard switch) the reservation is durably marked released; its seq is not
   * reservable again.
   */
  releaseSlot(key: string): void {
    this.#requireLock();
    if (this.#fault !== undefined) this.#rebuild();
    // With inconsistent files nothing is held in memory that could be given up; the fault itself keeps the slot closed.
    if (this.#fault !== undefined) return;
    const holder = this.slotHolder();
    if (holder === undefined || holder.key !== key) return;
    if (holder.kind === "reservation") {
      const reservation = this.#readReservation(key);
      if (reservation !== undefined && reservation.state === "live") {
        this.#writeJson(reservationName(key), { ...reservation, state: "released" }, MAX_RESERVATION_RECORD_BYTES, () => {
          this.#holder = undefined;
        });
      }
      this.#holder = undefined;
      return;
    }
    if (this.#readQuarantine(key)?.holdsSlot === true) throw new ExecutionStoreError("slot_unresolved", key);
    const record = this.#readRecord(key);
    if (record !== undefined && record.cleanup !== "done") throw new ExecutionStoreError("slot_unresolved", key);
    this.#holder = undefined;
  }

  // ---- reservations --------------------------------------------------------------------------------------------

  /**
   * Reserves the slot for (task, seq). The same id and expiry on repeat while it is live; never renewed; one
   * reservation per seq for as long as any record of it exists. Refuses unless
   * `usedBytes() + callDataReserveBytes + LOCK_MAINTENANCE_BYTES <= execDirBytesMax` and fewer than
   * `maxExecutionRecords` records are kept. That is design 7.1's admission formula
   * (`used + CALL_DATA_RESERVE <= EXEC_DIR_BYTES_MAX`) made more conservative by one block: the store never lets
   * ordinary data use the block a restart's lock acquisition needs, so `used` here also counts the lock, the baton
   * directory and its child (three blocks), and one further block stays free.
   * Throws `inconsistent` when the slot holder cannot be established.
   */
  reserve(taskId: string, seq: number): ReserveResult {
    this.#requireLock();
    const key = executionKey(taskId, seq);
    this.#requireConsistent();
    const nowMs = this.#now();
    if (this.#readRecord(key) !== undefined || this.#readQuarantine(key) !== undefined) return { ok: false, reason: "consumed" };
    const existing = this.#readReservation(key);
    if (existing !== undefined) {
      if (existing.state !== "live" || nowMs >= existing.expiresAtMs) return { ok: false, reason: "expired" };
      return { ok: true, reservationId: existing.reservationId, expiresAtMs: existing.expiresAtMs };
    }
    const holder = this.slotHolder();
    if (holder !== undefined) {
      const retryAfterMs = this.#retryAfterHolder(holder, nowMs);
      return { ok: false, reason: "no_capacity", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    }
    const snapshot = this.#scan();
    const retryAfterMs = this.#retryAfterCollection(snapshot, nowMs);
    const retry = retryAfterMs === undefined ? {} : { retryAfterMs };
    if (snapshot.records.size + snapshot.reservations.size + snapshot.quarantine.size + snapshot.blocking.length >= this.bounds.maxExecutionRecords) return { ok: false, reason: "record_limit", ...retry };
    if (this.usedBytes() + this.bounds.callDataReserveBytes + LOCK_MAINTENANCE_BYTES > this.bounds.execDirBytesMax) return { ok: false, reason: "storage", ...retry };
    // A reservation seen expired while the slot is granted on is marked, so that a clock set back cannot revive it.
    for (const [otherKey, other] of snapshot.reservations) {
      if (other.state === "live" && !snapshot.records.has(otherKey) && !snapshot.quarantine.has(otherKey)) {
        this.#writeJson(reservationName(otherKey), { ...other, state: "lapsed" }, MAX_RESERVATION_RECORD_BYTES);
      }
    }
    const reservation: ReservationRecord = {
      version: RESERVATION_RECORD_VERSION, taskId, seq, reservationId: randomBytes(16).toString("hex"), createdAtMs: nowMs, expiresAtMs: nowMs + this.bounds.reservationMs, state: "live",
    };
    this.#writeJson(reservationName(key), reservation, MAX_RESERVATION_RECORD_BYTES, () => {
      this.#holder = { key, kind: "reservation", expiresAtMs: reservation.expiresAtMs };
    });
    return { ok: true, reservationId: reservation.reservationId, expiresAtMs: reservation.expiresAtMs };
  }

  #retryAfterHolder(holder: SlotHolder, nowMs: number): number | undefined {
    if (holder.kind === "reservation") return Math.max(1, (this.#holder?.expiresAtMs ?? nowMs) - nowMs);
    if (holder.kind === "quarantine") return undefined;
    const record = this.#readRecord(holder.key);
    if (record === undefined) return 1000;
    return Math.max(1000, record.admittedAtMs + this.bounds.executionMaxMs - nowMs);
  }

  /** When the collector can next free something: the earliest pending expiry of a cleaned execution, plus the grace. */
  #retryAfterCollection(snapshot: Snapshot, nowMs: number): number | undefined {
    let earliest: number | undefined;
    for (const [key, record] of snapshot.records) {
      if (record.cleanup !== "done") continue;
      const at = snapshot.bundles.has(key) ? record.bundleRetainUntilMs : record.recordRetainUntilMs;
      if (earliest === undefined || at < earliest) earliest = at;
    }
    return earliest === undefined ? undefined : Math.max(0, earliest - nowMs) + this.bounds.deletionGraceMs;
  }

  /**
   * What `consume` would answer for this reservation id, without changing anything (the executor's validation order
   * checks the reservation before the grant and consumes it last).
   */
  peekReservation(taskId: string, seq: number, reservationId: string): "live" | "unknown" | "expired" | "consumed" {
    const key = keyOrUndefined(taskId, seq);
    if (key === undefined) return "unknown";
    if (this.#readRecord(key) !== undefined || this.#readQuarantine(key) !== undefined) return "consumed";
    const reservation = this.#readReservation(key);
    if (reservation === undefined || reservation.reservationId !== reservationId) return "unknown";
    return reservation.state !== "live" || this.#now() >= reservation.expiresAtMs ? "expired" : "live";
  }

  /**
   * Consumes the reservation and publishes the execution record, as one step: the record's rename is the commit. The
   * record must be this (task, seq)'s, with `cleanup: "pending"` and the retention times the bounds give for its
   * task deadline. A crash before the rename leaves the reservation unconsumed; after it, the execution exists and
   * the reservation counts as consumed whether or not its file was removed yet.
   */
  consume(taskId: string, seq: number, reservationId: string, record: ExecutionRecord): "ok" | "unknown" | "expired" | "consumed" {
    this.#requireLock();
    const key = executionKey(taskId, seq);
    this.#requireConsistent();
    const answer = this.peekReservation(taskId, seq, reservationId);
    if (answer !== "live") return answer;
    const parsed = parseExecutionRecord(record);
    if (parsed === undefined || parsed.taskId !== taskId || parsed.seq !== seq) throw new ExecutionStoreError("invalid", "execution record");
    if (parsed.cleanup !== "pending") throw new ExecutionStoreError("invalid", "an admitted execution starts with cleanup pending");
    if (parsed.bundleRetainUntilMs !== parsed.taskDeadlineAtMs + this.bounds.bundleRetainAfterDeadlineMs || parsed.recordRetainUntilMs !== parsed.taskDeadlineAtMs + this.bounds.recordRetainAfterDeadlineMs) {
      throw new ExecutionStoreError("invalid", "retention times");
    }
    const holder = this.slotHolder();
    if (holder === undefined || holder.key !== key || holder.kind !== "reservation") throw new ExecutionStoreError("inconsistent", "a live reservation that does not hold the slot");
    this.#writeJson(recordName(key), parsed, MAX_EXECUTION_RECORD_BYTES, () => {
      this.#holder = { key, kind: "execution" };
    });
    this.#remove(reservationName(key));
    return "ok";
  }

  // ---- execution records and bundles ---------------------------------------------------------------------------

  /**
   * The execution of (task, seq): its record with `expired` decided by the clock at this call (never by whether the
   * collector ran), or the quarantine record it was rewritten as. `undefined` only when it is certain that neither
   * file exists; a file that cannot be read or does not parse throws.
   */
  read(taskId: string, seq: number): { kind: "record"; record: ExecutionRecord; expired: boolean } | { kind: "quarantine"; record: QuarantineRecord } | undefined {
    const key = keyOrUndefined(taskId, seq);
    if (key === undefined) return undefined;
    const quarantine = this.#readQuarantine(key);
    if (quarantine !== undefined) return { kind: "quarantine", record: quarantine };
    const record = this.#readRecord(key);
    if (record === undefined) return undefined;
    return { kind: "record", record, expired: this.#now() >= record.recordRetainUntilMs };
  }

  /**
   * Publishes a new version of an existing execution record. What identifies the execution never changes, a recorded
   * supervisor identity is never dropped, `cleanup: "done"` is never taken back, and a record with cleanup
   * outstanding is accepted only from the execution that holds the slot.
   */
  publish(record: ExecutionRecord): void {
    this.#requireLock();
    const parsed = parseExecutionRecord(record);
    if (parsed === undefined) throw new ExecutionStoreError("invalid", "execution record");
    const key = executionKey(parsed.taskId, parsed.seq);
    const serialized = Buffer.from(`${JSON.stringify(parsed)}\n`, "utf8");
    if (serialized.length > MAX_EXECUTION_RECORD_BYTES) throw new ExecutionStoreError("too_large", recordName(key));
    if (this.#readQuarantine(key) !== undefined) throw new ExecutionStoreError("conflict", "the execution is quarantined");
    const current = this.#readRecord(key);
    if (current === undefined) throw new ExecutionStoreError("unknown_execution", key);
    for (const member of ["taskSecretSha256", "taskDeadlineAtMs", "handoverSha256", "paymentId", "grantSha256", "runToken", "bundleRetainUntilMs", "recordRetainUntilMs", "admittedAtMs"] as const) {
      if (current[member] !== parsed[member]) throw new ExecutionStoreError("conflict", member);
    }
    if (current.supervisors.length > parsed.supervisors.length || !current.supervisors.every((identity, index) => sameSupervisor(identity, parsed.supervisors[index] as SupervisorIdentityRef))) {
      throw new ExecutionStoreError("conflict", "supervisors");
    }
    if (current.cleanup === "done" && parsed.cleanup !== "done") throw new ExecutionStoreError("conflict", "cleanup");
    if (parsed.cleanup !== "done" && this.#fault === undefined && !(this.#holder?.key === key && this.#holder.kind === "execution")) {
      throw new ExecutionStoreError("conflict", "cleanup outstanding for an execution that does not hold the slot");
    }
    this.#write(recordName(key), serialized, MAX_EXECUTION_RECORD_BYTES);
  }

  /**
   * Publishes the service's own copy of the bundle next to its execution record. Refused before any write when it is
   * empty, over 256 KiB, has no execution record, or differs from a bundle already published or recorded.
   */
  publishBundle(taskId: string, seq: number, bytes: Uint8Array): { sha256: string; bytes: number } {
    this.#requireLock();
    const key = executionKey(taskId, seq);
    if (bytes.length < 1 || bytes.length > MAX_RETAINED_BUNDLE_BYTES) throw new ExecutionStoreError("too_large", bundleName(key));
    if (this.#readQuarantine(key) !== undefined) throw new ExecutionStoreError("conflict", "the execution is quarantined");
    const record = this.#readRecord(key);
    if (record === undefined) throw new ExecutionStoreError("unknown_execution", key);
    const result = { sha256: sha256Hex(bytes), bytes: bytes.length };
    if (record.bundle !== undefined && (record.bundle.sha256 !== result.sha256 || record.bundle.bytes !== result.bytes)) throw new ExecutionStoreError("conflict", "bundle");
    const existing = this.#readFile(bundleName(key), MAX_RETAINED_BUNDLE_BYTES);
    if (existing !== undefined) {
      if (sha256Hex(existing) !== result.sha256) throw new ExecutionStoreError("conflict", "bundle");
      return result;
    }
    this.#write(bundleName(key), bytes, MAX_RETAINED_BUNDLE_BYTES);
    return result;
  }

  /**
   * The retained bundle. `undefined` when there is none, and — by the clock, whether or not the collector has run —
   * from `bundleRetainUntilMs` on. A bundle that does not match its record's digest throws.
   */
  readBundle(taskId: string, seq: number): Buffer | undefined {
    const found = this.read(taskId, seq);
    if (found === undefined || found.kind !== "record") return undefined;
    if (this.#now() >= found.record.bundleRetainUntilMs) return undefined;
    const name = bundleName(`${taskId}-${seq}`);
    const bytes = this.#readFile(name, MAX_RETAINED_BUNDLE_BYTES);
    if (bytes === undefined) return undefined;
    const recorded = found.record.bundle;
    if (bytes.length < 1 || (recorded !== undefined && (recorded.bytes !== bytes.length || recorded.sha256 !== sha256Hex(bytes)))) throw new ExecutionStoreError("unreadable", name);
    return bytes;
  }

  // ---- accounting ----------------------------------------------------------------------------------------------

  /**
   * Bytes this directory accounts for: every entry directly in it — records, bundles, reservations, quarantine
   * records, temporary files, the lock, the baton directory, anything else found there — each rounded up to
   * `ACCOUNTING_BLOCK_BYTES`, plus one block for the baton inside its directory.
   */
  usedBytes(): number {
    let total = 0;
    for (const name of this.#names()) {
      try {
        const entry = lstatSync(path.join(this.dir, name));
        total += rounded(entry.size);
        // The baton's directory is the one place this store keeps an entry below the top level: its child counts too.
        if (name === ACQUIRE_NAME && entry.isDirectory()) total += readdirSync(path.join(this.dir, name)).length * ACCOUNTING_BLOCK_BYTES;
      } catch {
        throw new ExecutionStoreError("unreadable", name);
      }
    }
    return total;
  }

  /**
   * Every execution record (logically expired ones included) and quarantine record, and the names of files that
   * could not be read — reported, never guessed, never deleted.
   */
  list(): { records: ExecutionRecord[]; quarantine: QuarantineRecord[]; unreadable: string[] } {
    const snapshot = this.#scan();
    return { records: [...snapshot.records.values()], quarantine: [...snapshot.quarantine.values()], unreadable: snapshot.unreadable };
  }

  /** Removes the temporary files of publications that never reached their rename (nothing they held was published). */
  removeTemps(): number {
    this.#requireLock();
    let removed = 0;
    for (const name of this.#names()) {
      if (classify(name).kind === "temp" && this.#remove(name)) removed += 1;
    }
    return removed;
  }

  // ---- the collector -------------------------------------------------------------------------------------------

  /**
   * One collector pass. Physical deletion only: no answer depends on it.
   *
   * - An execution with `cleanup: "done"`: its bundle is removed from `bundleRetainUntilMs`, its record from
   *   `recordRetainUntilMs` (bundle first, so no bundle is left without its record).
   * - An execution with cleanup outstanding is never deleted. From `recordRetainUntilMs` its record is rewritten as
   *   a quarantine record (`holdsSlot: true`: cleanup outstanding is exactly what holds the slot) — published first,
   *   then the service's own bundle copy and the record are removed; a crash in between is finished by the next pass.
   *   Its supervisor identities move into the quarantine record; nothing under the run root is touched.
   * - Reservations: one whose execution exists is removed (an interrupted consumption); one that was never consumed
   *   is removed `recordRetainAfterDeadlineMs` after its own expiry.
   * - Unreadable files and temporary files are left alone.
   */
  collect(): { bundles: number; records: number; quarantined: number; reservations: number } {
    this.#requireLock();
    const result = { bundles: 0, records: 0, quarantined: 0, reservations: 0 };
    const snapshot = this.#scan();
    const nowMs = this.#now();
    for (const [key, record] of snapshot.records) {
      // A file of this key that cannot be read (a quarantine record, a bundle) is unknown, not absent: hands off.
      if (snapshot.unreadableKeys.has(key)) continue;
      const existing = snapshot.quarantine.get(key);
      if (record.cleanup === "done" && existing === undefined) {
        if (nowMs >= record.bundleRetainUntilMs && snapshot.bundles.has(key) && this.#remove(bundleName(key))) result.bundles += 1;
        if (nowMs >= record.recordRetainUntilMs && this.#remove(recordName(key))) result.records += 1;
        continue;
      }
      if (nowMs < record.recordRetainUntilMs) continue;
      // A rewrite is finished only over a quarantine record that keeps the execution's token, identities and slot.
      if (existing !== undefined && !preservesExecution(existing, record)) continue;
      if (existing === undefined) {
        const quarantine: QuarantineRecord = {
          version: QUARANTINE_RECORD_VERSION, key, origin: "execution", taskId: record.taskId, seq: record.seq, runToken: record.runToken, holdsSlot: true,
          supervisors: record.supervisors, cleanup: record.cleanup === "unconfirmed" ? "unconfirmed" : "pending", createdAtMs: nowMs, recordRetainUntilMs: record.recordRetainUntilMs,
        };
        this.#writeJson(quarantineName(key), quarantine, MAX_QUARANTINE_RECORD_BYTES, () => {
          if (this.#holder?.key === key) this.#holder = { key, kind: "quarantine" };
        });
      }
      if (snapshot.bundles.has(key) && this.#remove(bundleName(key))) result.bundles += 1;
      this.#remove(recordName(key));
      result.quarantined += 1;
    }
    for (const [key, reservation] of snapshot.reservations) {
      if (snapshot.unreadableKeys.has(key)) continue;
      const consumed = snapshot.records.has(key) || snapshot.quarantine.has(key);
      const live = reservation.state === "live" && nowMs < reservation.expiresAtMs;
      if (consumed || (!live && nowMs >= reservation.expiresAtMs + this.bounds.recordRetainAfterDeadlineMs)) {
        if (this.#remove(reservationName(key))) result.reservations += 1;
      }
    }
    if (this.#fault !== undefined) this.#rebuild();
    return result;
  }

  // ---- quarantine ----------------------------------------------------------------------------------------------

  /**
   * Publishes a quarantine record (durable, at most 4 KiB, counted in `usedBytes()`). An existing record's
   * `holdsSlot` cannot be changed, and a new one may claim the slot only for the execution that holds it.
   */
  publishQuarantine(record: QuarantineRecord): void {
    this.#requireLock();
    const parsed = parseQuarantineRecord(record);
    if (parsed === undefined) throw new ExecutionStoreError("invalid", "quarantine record");
    const current = this.#readQuarantine(parsed.key);
    const execution = parsed.origin === "execution" ? this.#readRecord(parsed.key) : undefined;
    if (execution !== undefined) {
      // While the execution's record exists, a quarantine record can only be its faithful rewrite: made once requester
      // access has ended, for cleanup that is outstanding, with the same run token, every supervisor identity, and
      // the slot ownership that cleanup status implies.
      if (this.#now() < execution.recordRetainUntilMs) throw new ExecutionStoreError("conflict", "the execution's record is still retained");
      if (execution.cleanup === "done") throw new ExecutionStoreError("conflict", "the execution has no cleanup outstanding");
      if (!preservesExecution(parsed, execution)) throw new ExecutionStoreError("conflict", "run token, supervisors or holdsSlot differ from the execution's");
      if (parsed.recordRetainUntilMs !== undefined && parsed.recordRetainUntilMs !== execution.recordRetainUntilMs) throw new ExecutionStoreError("conflict", "recordRetainUntilMs");
    }
    if (current !== undefined) {
      // Only `cleanup` may change in a later version: what identifies the obligation, and who holds the slot, never.
      for (const member of ["origin", "holdsSlot", "runToken", "entryName", "taskId", "seq", "createdAtMs", "recordRetainUntilMs"] as const) {
        if (current[member] !== parsed[member]) throw new ExecutionStoreError("conflict", member);
      }
      if (current.supervisors.length !== parsed.supervisors.length || !current.supervisors.every((identity, index) => sameSupervisor(identity, parsed.supervisors[index] as SupervisorIdentityRef))) {
        throw new ExecutionStoreError("conflict", "supervisors");
      }
    } else if (parsed.holdsSlot && this.#fault === undefined && this.#holder?.key !== parsed.key) {
      throw new ExecutionStoreError("conflict", "holdsSlot for a key that does not hold the slot");
    }
    this.#writeJson(quarantineName(parsed.key), parsed, MAX_QUARANTINE_RECORD_BYTES, () => {
      if (parsed.holdsSlot && this.#holder?.key === parsed.key) this.#holder = { key: parsed.key, kind: "quarantine" };
    });
  }

  /** The quarantine record under `key`; `undefined` only when it is certain that none exists. */
  readQuarantine(key: string): QuarantineRecord | undefined {
    if (parseExecutionKey(key) === undefined && !UNOWNED_KEY.test(key)) return undefined;
    return this.#readQuarantine(key);
  }

  /**
   * Deletes the quarantine record under `key`, durably; the caller has already cleaned. What an interrupted rewrite
   * left of the same execution (its expired record, its bundle copy) goes first, so that the obligation cannot come
   * back. The slot is NOT released here: `releaseSlot(key)` is the next, separate step. A no-op for an unknown key.
   */
  resolveQuarantine(key: string): void {
    this.#requireLock();
    if (parseExecutionKey(key) === undefined && !UNOWNED_KEY.test(key)) throw new ExecutionStoreError("invalid", "quarantine key");
    const record = this.#readQuarantine(key);
    if (record === undefined) return;
    if (record.origin === "execution") {
      this.#remove(bundleName(key));
      this.#remove(recordName(key));
    }
    this.#remove(quarantineName(key));
  }
}

import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";

import {
  ATTEMPT_NEUTRAL_SESSION_ERRORS,
  attachRequestHeaders,
  canonicalFinalOrder,
  CLAIM_CONSUMED_SESSION_ERRORS,
  finalOrderSha256,
  isSessionPathPaymentId,
  isSignatureHex,
  isWitnessOrigin,
  MAX_ATTACH_ATTEMPTS,
  MAX_BUNDLE_BYTES,
  MAX_FINAL_ORDER_BYTES,
  MAX_PROVE_ATTEMPTS,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_RESPONSE_BYTES,
  MIN_CREDENTIAL_REMAINING_MS,
  MIN_GATE_MS,
  parseSwitchingProtocols,
  readSessionAnswer,
  SESSION_REQUEST_VERSION,
  sessionPath,
  sessionRequestText,
  viewRequestHeaders,
  type LocalHandoffInput,
  type OwnSession,
  type SessionCredentials,
  type TransportCollectResult,
  type TransportReserveResult,
  type TransportStartResult,
  type VerifierSessionRequest,
  type VerifierSessionView,
} from "../../../packages/protocol/src/index.js";
import { fsHooks, readBounded, readJson, sha256Hex, writeAll, writePrivate } from "../../../packages/runtime/src/fsutil.js";
import { confirmGroupGone, listProcesses, newSupervisorToken, readBootId, startGated, type SupervisorIdentity } from "../../../packages/runtime/src/gated-exec.js";
import { holds } from "../../../packages/runtime/src/owner-lock.js";
import { testPausePoint, type TestPausePoint } from "../../../packages/runtime/src/test-pause.js";
import { startForwarder } from "./forwarder.js";
import { readLedger } from "./ledger.js";
import { callDirFor, executionFile, readExecution, updateExecution, type ExecutionRecord, type RequesterTransport, type SessionProgress, type SessionState, type TransportCall } from "./transport-local.js";

/**
 * Requester-executor design 5: the requester runs the unchanged lab binary itself. Its `executor-session` reaches the
 * purchase's Verifier through a loopback forwarder and one upgraded stream to the witness's front; `executor-prove`
 * runs locally. This file is the transport's own state machine; planning, verification and the audit are elsewhere.
 *
 * Spending safety. This transport never buys anything, and a session that may have started is never run again:
 * - that an attach was sent is durable (`attach_sent`, with the incremented counter) before the request leaves;
 * - after any answer but a valid `101`, the supervisor is stopped without the binary ever having started;
 * - another attach is sent only after the witness's own view read answered `404 session_not_found` (no claim exists),
 *   with a fresh directory, forwarder, supervisor and signature, the SAME nonce, and at most `MAX_ATTACH_ATTEMPTS`
 *   per call, counted across restarts. `session_exists` is terminal; an early refusal alone permits nothing;
 * - every answer is validated before it is used (design 3.6): the response head is at most 8 KiB on the wire, a body
 *   at most 16 KiB before it is parsed, and anything that is not exactly a known answer is `unknown`.
 *
 * Containment. The binary (session and each prove attempt) runs only under a gated supervisor whose identity is
 * durable before the gate opens. Before anything of a run is read as final or deleted, the recovery check of
 * `confirmGroupGone` must answer `empty`; otherwise the call ends `failed:cleanup_unconfirmed`, nothing is deleted or
 * signalled further, and `reserve` refuses every later call in this home until a person has looked.
 */
export interface RequesterExecutorOptions {
  /** R's private home (calls/<n>/execution.json lives there). */
  readonly home: string;
  /** The witness origin: the only host this transport sends anything to, and the `witness` line of the signed text. */
  readonly witnessOrigin: string;
  readonly access: { readonly principalId: string; readonly token: string };
  /** EIP-191 signature with the funding key that signed the purchase. */
  readonly signText: (text: string) => Promise<string>;
  /** The lab binary, its SRS file and the PATH it gets. `prefixArgs` come before the lab's own (tests: the fake's script). */
  readonly delivery: { readonly file: string; readonly srsFile: string; readonly pathEnv?: string; readonly prefixArgs?: readonly string[] };
  /** Design 5.1: binary digest, capabilities, SRS pin and the mode rule; run in `reserve`, before any quote. */
  readonly preflight: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Default: `https.request` (or `http.request` for an `http://` loopback origin). */
  readonly request?: typeof httpsRequest;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly supervisor?: typeof startGated;
  readonly confirmGone?: typeof confirmGroupGone;
  /** How long an answer (head and body) may take; default 10 s (design 5.2 step 7). */
  readonly answerTimeoutMs?: number;
  /** Upper bound of one prove run; default 15 minutes, never past `returnBundleBy`. */
  readonly proveTimeoutMs?: number;
  readonly killGraceMs?: number;
  /** How long `collect` waits for another process that owns this call's session; default 30 s. */
  readonly lockWaitMs?: number;
  /**
   * How long `collect` waits for another process's prove in this home (never past `returnBundleBy`); default 20 min.
   * Availability limit: this bounds the wait for the lock FILE only. Time spent before it, queued behind other
   * proves of this same process, is not counted, so the whole wait of one `collect` can be longer.
   */
  readonly proveLockWaitMs?: number;
  /** The process list `resolveQuarantine` reads for runs whose identity was never recorded; default `listProcesses`. */
  readonly listProcesses?: () => Promise<{ readonly pid: number; readonly pgid: number; readonly command: string }[]>;
}

/** Pause points of this file, for the process-kill tests (frozen in tests/requester-remote/fake-executor.mjs). */
export const SESSION_PAUSE_POINTS = [
  "re_after_prepared",
  "re_after_supervisor_spawned",
  "re_after_supervised",
  "re_before_attach_sent",
  "re_after_attach_sent",
  "re_after_attached",
  "re_after_gate_opened",
  "re_after_session_done",
  "re_after_prove_supervisor_spawned",
  "re_after_prove_identity",
  "re_during_prove",
  "re_after_bundle_rename",
  "re_after_bundle_ready",
] as const;
export type SessionPausePoint = (typeof SESSION_PAUSE_POINTS)[number];
/** `test-pause.ts` owns the mechanism and its guard (NODE_ENV=test and both variables); only the names are this file's. */
function pause(name: SessionPausePoint): void {
  testPausePoint(name as unknown as TestPausePoint);
}

/** In the home: written when a recorded run could not be confirmed gone. While it exists `reserve` refuses. */
export const CLEANUP_MARKER_FILE = "cleanup-unconfirmed.json";
/** In the call directory: the published bundle of this transport (its rename is the commit, design 5.4). */
export const LOCAL_BUNDLE_FILE = "bundle.local.json";
const RUN_DIR = /^executor-run-[0-9a-f]{32}$/;

/** What the user is told for the time-bound endings (design 5.2 steps 1 and 8). Keyed by the ending's reason. */
export const SESSION_REFUSAL_MESSAGES: Readonly<Record<"credential_lifetime_too_short" | "session_deadline_passed" | "deadline_before_gate", string>> = Object.freeze({
  credential_lifetime_too_short: "The payment credential had less than 30 seconds left when the session could start, so the session was not started. This call was paid and is not verified; nothing is refunded.",
  session_deadline_passed: "The session deadline was less than 30 seconds away when the session could start, so the session was not started. This call was paid and is not verified; nothing is refunded.",
  deadline_before_gate: "Less than 10 seconds of the payment credential or of the session were left when the witness answered, so the session was not run. This call was paid and is not verified; nothing is refunded.",
});

/** The signature is valid this long; the front accepts at most 120 s ahead on its own clock. */
const SESSION_SIGNATURE_TTL_MS = 90_000;
const ANSWER_TIMEOUT_MS = 10_000;
const DEFAULT_PROVE_TIMEOUT_MS = 900_000;
const DEFAULT_LOCK_WAIT_MS = 30_000;
const DEFAULT_PROVE_LOCK_WAIT_MS = 20 * 60_000;
/** After `sessionBy` the front forwards nothing; the binary gets this long to end by itself before it is stopped. */
const SESSION_END_GRACE_MS = 60_000;
/** `retryAfterMs` is honoured up to this (design 3.5); the same pause for a refusal that names no delay. */
const MAX_RETRY_WAIT_MS = 5_000;
const DEFAULT_RETRY_WAIT_MS = 1_000;

/** What driving a call's session ended in. `unknown`: only a later view read can say. */
type Drive = "verify" | "unknown" | "cleanup_unconfirmed" | { readonly ended: string };
type Exchange =
  | { readonly kind: "upgrade"; readonly response: IncomingMessage; readonly socket: Duplex; readonly head: Buffer }
  | { readonly kind: "response"; readonly response: IncomingMessage; readonly body: Buffer }
  | { readonly kind: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isEnded(result: Drive): result is { readonly ended: string } {
  return typeof result === "object";
}
/** The reason a terminal state ends the call with: the code after `refused:` or `failed:`. */
function reasonOf(state: SessionState): string {
  return state.slice(state.indexOf(":") + 1);
}

// ---------------------------------------------------------------------------------------------------------------
// Ownership across processes: lock files
// ---------------------------------------------------------------------------------------------------------------

/** In the call directory: held by the one process that drives, recovers or proves this call's session. */
export const SESSION_LOCK_FILE = "session.lock";
/** In the home: held by the one process that runs a prove in this data directory. */
export const PROVE_LOCK_FILE = "prove.lock";
const LOCK_VERSION = "subetha-requester-lock-v1";
const LOCK_POLL_MS = 100;
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only "no such process" says it is gone; anything else (not permitted, say) is a live process.
    return (error as { code?: unknown }).code === "ESRCH";
  }
}

/**
 * Takes a lock file, or answers `undefined` when another owner may hold it. The file names its owner (pid, boot id,
 * process start time, a random token) and is created exclusively. An existing lock is taken over ONLY when its owner
 * is certainly gone: it was written under another boot (two well-formed, different boot ids), or its process does not
 * exist. Anything else — an unreadable file, a live process with that pid (even if the pid was reused), an
 * interrupted take-over — leaves the lock alone: when in doubt the caller does not proceed and signals nothing.
 */
interface HeldLock {
  release(): void;
  /** Durably adds members to this owner's lock file (the supervisor identity of the run it is about to start). */
  record(extra: Record<string, unknown>): void;
  /** Read-only: whether the lock file still carries this acquisition's token, read now. */
  isHeld(): boolean;
}
/** `blocked`: the lock is abandoned, but what its owner left running could not be confirmed gone. */
type LockAttempt = HeldLock | "held" | "blocked";

/** Seam for the durability tests: the fsync of a newly created lock file. */
export const lockHooks = { fsync: (fd: number): void => fsyncSync(fd) };

function validIdentity(value: unknown): SupervisorIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const { pgid, token, bootId, startedAtMs } = value;
  if (typeof pgid !== "number" || typeof token !== "string" || typeof bootId !== "string" || typeof startedAtMs !== "number") return undefined;
  return { pgid, token, bootId, startedAtMs };
}

/**
 * Takes a lock file, or answers `held` when another owner may hold it. The file names its owner (pid, boot id,
 * process start time, a random token) and is created exclusively; if its first write or fsync fails, the file this
 * call created is removed again before the error is passed on, so a failed creation never leaves a lock behind.
 *
 * An existing lock is taken over ONLY when its owner is certainly gone: it was written under another boot (two
 * well-formed, different boot ids), or its process does not exist. Anything else — an unreadable file, a live process
 * with that pid (even if the pid was reused), an interrupted take-over — leaves the lock alone: when in doubt the
 * caller does not proceed and signals nothing.
 *
 * A dead owner may have left a run behind (a lock can carry `run`, the supervisor identity of what its owner
 * started). Before such a lock is replaced, `abandonedRun` must establish that this run is gone; if it cannot, the
 * lock stays where it is and the answer is `blocked`.
 */
async function tryLock(file: string, bootId: string, fields: Record<string, unknown>, abandonedRun?: (run: SupervisorIdentity, owner: Record<string, unknown>) => Promise<boolean>): Promise<LockAttempt> {
  const token = newSupervisorToken();
  const body = (extra: Record<string, unknown>): string => `${JSON.stringify({ version: LOCK_VERSION, pid: process.pid, bootId, processStartedAtMs: PROCESS_STARTED_AT_MS, token, ...fields, ...extra })}\n`;
  const create = (): boolean => {
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") return false;
      throw error;
    }
    const created = fstatSync(fd);
    try {
      writeAll(fd, Buffer.from(body({})));
      lockHooks.fsync(fd);
    } catch (error) {
      // Not initialized: nobody could ever release it. Remove it, but only the very file created above.
      try {
        const now = statSync(file);
        if (now.ino === created.ino && now.dev === created.dev) rmSync(file, { force: true });
      } catch {
        // Already gone.
      }
      throw error;
    } finally {
      closeSync(fd);
    }
    return true;
  };
  const mine = (): boolean => {
    const owner = readJson(file, 8192);
    return isRecord(owner) && owner["token"] === token;
  };
  const held: HeldLock = {
    release: () => {
      if (mine()) rmSync(file, { force: true });
    },
    record: (extra) => {
      if (!mine()) throw new Error("lock lost");
      writePrivate(file, body(extra));
    },
    isHeld: () => {
      try {
        return mine();
      } catch {
        // Unreadable: not shown to be held.
        return false;
      }
    },
  };
  if (create()) return held;
  const owner = readJson(file, 8192);
  if (!isRecord(owner) || owner["version"] !== LOCK_VERSION || typeof owner["pid"] !== "number" || !Number.isSafeInteger(owner["pid"]) || owner["pid"] <= 1 || typeof owner["token"] !== "string") return "held";
  const recordedBoot = typeof owner["bootId"] === "string" ? owner["bootId"] : "";
  const otherBoot = BOOT_ID.test(recordedBoot) && BOOT_ID.test(bootId) && recordedBoot !== bootId;
  if (!otherBoot && (owner["pid"] === process.pid || !pidGone(owner["pid"]))) return "held";
  // Abandoned. One process at a time may replace it, and only the very file it inspected.
  const guard = `${file}.takeover`;
  let guardFd: number;
  try {
    guardFd = openSync(guard, "wx", 0o600);
  } catch {
    return "held";
  }
  try {
    if (owner["run"] !== undefined) {
      // The owner is gone; what it started may not be. No one else may start a run under this lock until it is.
      const run = validIdentity(owner["run"]);
      if (run === undefined || abandonedRun === undefined || !(await abandonedRun(run, owner))) return "blocked";
    }
    const again = readJson(file, 8192);
    if (!isRecord(again) || again["token"] !== owner["token"]) return "held";
    rmSync(file, { force: true });
    return create() ? held : "held";
  } finally {
    closeSync(guardFd);
    rmSync(guard, { force: true });
  }
}

/** `tryLock`, polled while it answers `held`, until `giveUp()` says to stop. Real time only: the owner is another process. */
async function acquireLock(file: string, giveUp: () => boolean, fields: Record<string, unknown> = {}, abandonedRun?: (run: SupervisorIdentity, owner: Record<string, unknown>) => Promise<boolean>): Promise<LockAttempt> {
  const bootId = await readBootId();
  for (;;) {
    const attempt = await tryLock(file, bootId, fields, abandonedRun);
    if (attempt !== "held" || giveUp()) return attempt;
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/** Homes whose quarantine could not be written to disk in this process (the write itself failed). */
const blockedHomes = new Set<string>();

const queues = new Map<string, Promise<unknown>>();
/** One operation at a time per key in this process (a call directory; the home, for proving). */
async function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The home block and its resolution (specs/requester-quarantine-resolve.md)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Who may write or remove the home marker (CR-16): code that holds, in this process and at the moment of the
 * mutation, the home's `plan.lock` (`{ plan: true }`) or the `session.lock` of a call of this home
 * (`{ session: <call number> }`). A claim is a statement, never a lock object and never a stored answer: the
 * transport checks it itself, against its own home, immediately before it writes or removes.
 */
export type MarkerClaim = { readonly plan: true } | { readonly session: number };

/** `written`: durable. `unsynced`: renamed into place, the home's fsync failed. `failed`: not there. `refused`: the claim did not hold. */
type MarkerWrite = "written" | "unsynced" | "failed" | "refused";

/** In the call directory: what `resolveQuarantine` decided for a call that ended `failed:cleanup_unconfirmed`. Created once, never replaced. */
export const CLEANUP_RESOLUTION_FILE = "cleanup-resolution.json";
export const CLEANUP_RESOLUTION_VERSION = "subetha-cleanup-resolution-v1";
const QUARANTINED_STATE = "failed:cleanup_unconfirmed";
/** The terminal state of a resolved call whose bundle was not published with its digest. */
export const RESOLVED_STATE = "failed:cleanup_resolved";
const PLAN_LOCK_NAME = "plan.lock";
const MAX_RESOLUTION_BYTES = 16 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type ResolutionBundle =
  | { readonly present: false }
  | { readonly present: true; readonly sha256: string; readonly length: number; readonly classification: "matches_recorded_digest" | "no_recorded_digest" | "digest_differs" | "empty" };

/** `cleanup-resolution.json`. The identities carry no token. */
export interface CleanupResolution {
  readonly version: typeof CLEANUP_RESOLUTION_VERSION;
  readonly callNumber: number;
  readonly idempotencyKey: string;
  readonly at: string;
  readonly source: typeof QUARANTINED_STATE;
  readonly destination: "bundle_ready" | typeof RESOLVED_STATE;
  readonly checked: readonly { readonly pgid: number; readonly bootId: string; readonly startedAtMs: number }[];
  readonly bundle: ResolutionBundle;
}

/** What `resolveQuarantine` did for one call, for the `resolved` report. */
export interface ResolvedCall {
  readonly callNumber: number;
  /**
   * `closed`: it had ended `failed:cleanup_unconfirmed`. Held back: `removed` — at least one run entry was removed
   * (its state is the one given, published by this run or unchanged); `ended` — a terminal state was published and
   * there was nothing to remove; `left` — untouched.
   */
  readonly kind: "closed" | "removed" | "ended" | "left";
  /** The call's state after the command (`none`: it has no session record yet). */
  readonly state: string;
}

/**
 * The answer of `resolveQuarantine`. Each has one meaning (CR-11):
 *  - `resolved`: the block is lifted and durable;
 *  - `unconfirmed` / `blocked`: not resolved, and NO protected record was changed in this run;
 *  - `locked`: a lock is held (or `plan.lock` is not held by this process); nothing was read or changed;
 *  - `nothing`: the home is not quarantined;
 *  - `incomplete`: at least one protected record was changed in this run and the run did not reach a durable end.
 *    `changes` says, in order, what was changed (and which step then failed); `marker` whether the block stands.
 */
export type QuarantineResolution =
  | { readonly outcome: "resolved"; readonly calls: readonly ResolvedCall[] }
  | { readonly outcome: "unconfirmed"; readonly pgid: number }
  | { readonly outcome: "blocked"; readonly reason: string }
  | { readonly outcome: "locked" }
  | { readonly outcome: "nothing" }
  | { readonly outcome: "incomplete"; readonly changes: readonly string[]; readonly marker: "exists" | "removed_unconfirmed" | "absent" | "unknown" };

export interface ResolveQuarantineOptions {
  /**
   * Takes the decision lock (`verify.lock`) of one call WITHOUT waiting and answers its release, or `undefined` when
   * it is not held. Asked once per call that has an `execution.json`, ascending, each time before this transport
   * takes that call's session lock.
   */
  readonly lockCall: (callNumber: number, callDir: string) => (() => void) | undefined;
  /** Called with the answer while every lock is still held (the command prints here). */
  readonly report?: (result: QuarantineResolution) => void;
}

/**
 * Pause points for the process-kill tests of the resolver (task CR5), passed to `testPausePoint` like
 * `SESSION_PAUSE_POINTS` and kept apart from that frozen list. `re_after_cleanup_marker`: in the transport, between
 * the home marker and the call's `failed:cleanup_unconfirmed`. The `rq_*` points are inside `resolveQuarantine`; the
 * per-call ones are selected as `<name>_call_<n>` (`rq_after_c1_call_2`).
 */
export const QUARANTINE_PAUSE_POINTS = ["re_after_cleanup_marker", "rq_after_c0", "rq_after_c1", "rq_after_c2", "rq_after_c3", "rq_h_after_state", "rq_after_h", "rq_before_c4"] as const;
export type QuarantinePausePoint = (typeof QUARANTINE_PAUSE_POINTS)[number];

/**
 * Seams of the resolver and of the marker's ownership check, for their tests. `link`, `unlink` and `rmdir` are the
 * system calls that publish the resolution record, remove run entries and remove the marker (the temp-file writes
 * and directory syncs go through `fsHooks`). `step` is called at every pause point with its full name, before the
 * pause. `afterReserveRead` runs in `reserve` between the read of the quarantine and the repair of a missing
 * marker. None is set in production.
 */
export const quarantineSeams: {
  link: (from: string, to: string) => void;
  unlink: (file: string) => void;
  rmdir: (dir: string) => void;
  step?: (name: string) => void;
  afterReserveRead?: () => Promise<void> | void;
} = {
  link: (from, to) => linkSync(from, to),
  unlink: (file) => unlinkSync(file),
  rmdir: (dir) => rmdirSync(dir),
};

function quarantinePoint(step: QuarantinePausePoint, callNumber?: number): void {
  const name = callNumber === undefined ? step : `${step}_call_${callNumber}`;
  quarantineSeams.step?.(name);
  testPausePoint(name as unknown as TestPausePoint);
}

/** Whether something is at that path. An error other than "not there" is thrown: it decides nothing. */
function present(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Replaces a file durably and says how far it got: `before` — nothing was replaced (the temp file is removed);
 * `after` — the rename succeeded and a later step (the mode, the directory's fsync) failed; `ok`.
 * `mayPublish`, when given, is asked IMMEDIATELY before the rename, after all the temp-file work: `refused` — it said
 * no, nothing was replaced (the temp file is removed).
 */
function replaceDurably(file: string, text: string, mayPublish?: () => boolean): "ok" | "before" | "after" | "refused" {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeAll(fd, Buffer.from(text, "utf8"));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mayPublish !== undefined && !mayPublish()) {
      rmSync(temp, { force: true });
      return "refused";
    }
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
    return "before";
  }
  try {
    chmodSync(file, 0o600);
    fsHooks.fsyncDir(path.dirname(file));
  } catch {
    return "after";
  }
  return "ok";
}

/**
 * Removes a file or a directory tree one system call at a time; `removed` is called after EACH unlink or rmdir that
 * returned success, so the caller knows exactly whether anything was changed when a later one throws.
 */
function removeTree(target: string, removed: () => void): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(target);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return;
    throw error;
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) removeTree(path.join(target, entry), removed);
    quarantineSeams.rmdir(target);
  } else {
    quarantineSeams.unlink(target);
  }
  removed();
}

type BundleRead = { readonly present: false } | { readonly present: true; readonly bytes: Buffer } | "unreadable";

/** `bundle.local.json`, read in full within the bound, or `unreadable` (an error, not a regular file, too large). An empty file is readable. */
function readBundleStrict(file: string): BundleRead {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? { present: false } : "unreadable";
  }
  if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) return "unreadable";
  try {
    const bytes = readFileSync(file);
    return bytes.length > MAX_BUNDLE_BYTES ? "unreadable" : { present: true, bytes };
  } catch {
    return "unreadable";
  }
}

/** C3's rule (3.4): `bundle_ready` only for a bundle whose recorded digest equals the file's; everything else is terminal. */
function classifyBundle(read: Exclude<BundleRead, "unreadable">, recordedDigest: string | undefined): { readonly destination: CleanupResolution["destination"]; readonly bundle: ResolutionBundle } {
  if (!read.present) return { destination: RESOLVED_STATE, bundle: { present: false } };
  const sha256 = sha256Hex(read.bytes);
  const length = read.bytes.length;
  if (length === 0) return { destination: RESOLVED_STATE, bundle: { present: true, sha256, length, classification: "empty" } };
  if (recordedDigest === undefined) return { destination: RESOLVED_STATE, bundle: { present: true, sha256, length, classification: "no_recorded_digest" } };
  if (recordedDigest !== sha256) return { destination: RESOLVED_STATE, bundle: { present: true, sha256, length, classification: "digest_differs" } };
  return { destination: "bundle_ready", bundle: { present: true, sha256, length, classification: "matches_recorded_digest" } };
}

/**
 * A call's resolution record, judged by 3.3: `absent`; `invalid` (it does not parse, names another call or
 * idempotency key, has another source or destination, the call is in neither its source nor its destination state,
 * or its bundle entry no longer equals the file); `unreadable` (the bundle cannot be read, so the entry cannot be
 * checked); or the valid record. The one definition of "valid" for the resolver and for `cleanupDecided`.
 */
function readResolution(callDir: string, callNumber: number, record: ExecutionRecord): { readonly kind: "absent" } | { readonly kind: "invalid"; readonly why: string } | { readonly kind: "unreadable" } | { readonly kind: "valid"; readonly resolution: CleanupResolution } {
  const file = path.join(callDir, CLEANUP_RESOLUTION_FILE);
  if (!present(file)) return { kind: "absent" };
  const invalid = (why: string) => ({ kind: "invalid" as const, why });
  let raw: unknown;
  try {
    raw = readJson(file, MAX_RESOLUTION_BYTES);
  } catch {
    raw = undefined;
  }
  if (!isRecord(raw)) return invalid("does not parse");
  // The whole schema: exactly these members, each of its type.
  const exactly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => key in value);
  if (!exactly(raw, ["version", "callNumber", "idempotencyKey", "at", "source", "destination", "checked", "bundle"])) return invalid("does not parse");
  if (raw["version"] !== CLEANUP_RESOLUTION_VERSION || typeof raw["at"] !== "string" || !Number.isFinite(Date.parse(raw["at"])) || !Array.isArray(raw["checked"])) return invalid("does not parse");
  for (const identity of raw["checked"] as unknown[]) {
    if (!isRecord(identity) || !exactly(identity, ["pgid", "bootId", "startedAtMs"]) || !Number.isSafeInteger(identity["pgid"]) || typeof identity["bootId"] !== "string" || typeof identity["startedAtMs"] !== "number" || !Number.isFinite(identity["startedAtMs"])) return invalid("does not parse");
  }
  if (raw["callNumber"] !== callNumber) return invalid("names another call");
  if (raw["idempotencyKey"] !== record.idempotencyKey) return invalid("names another idempotency key");
  if (raw["source"] !== QUARANTINED_STATE) return invalid("has another source state");
  const destination = raw["destination"];
  if (destination !== "bundle_ready" && destination !== RESOLVED_STATE) return invalid("has another destination state");
  const bundle = raw["bundle"];
  if (!isRecord(bundle) || typeof bundle["present"] !== "boolean") return invalid("does not parse");
  const classes = ["matches_recorded_digest", "no_recorded_digest", "digest_differs", "empty"];
  if (!exactly(bundle, bundle["present"] ? ["present", "sha256", "length", "classification"] : ["present"])) return invalid("does not parse");
  if (bundle["present"] && (typeof bundle["sha256"] !== "string" || !SHA256_HEX.test(bundle["sha256"]) || !Number.isSafeInteger(bundle["length"]) || (bundle["length"] as number) < 0 || typeof bundle["classification"] !== "string" || !classes.includes(bundle["classification"]))) return invalid("does not parse");
  const published = bundle["present"] === true && bundle["classification"] === "matches_recorded_digest";
  if (published !== (destination === "bundle_ready")) return invalid("names a destination its bundle entry does not give");
  const state = record.session?.state;
  if (state !== QUARANTINED_STATE && state !== destination) return invalid("names states the call is not in");
  const now = readBundleStrict(path.join(callDir, LOCAL_BUNDLE_FILE));
  if (now === "unreadable") return { kind: "unreadable" };
  if (now.present !== bundle["present"]) return invalid("names a bundle that is no longer the file");
  if (now.present && (sha256Hex(now.bytes) !== bundle["sha256"] || now.bytes.length !== bundle["length"])) return invalid("names a bundle that is no longer the file");
  // The MEANING, not only the vocabulary: the record's destination and its bundle entry must be exactly what the
  // evidence as it is now gives by C3's rule — the file's bytes and the digest the call records (an empty file is
  // terminal whatever digest is recorded; `bundle_ready` only for a non-empty file whose recorded digest matches).
  const expected = classifyBundle(now, record.session?.bundleSha256);
  const same = expected.destination === destination && expected.bundle.present === bundle["present"] && (!expected.bundle.present || (expected.bundle.sha256 === bundle["sha256"] && expected.bundle.length === bundle["length"] && expected.bundle.classification === bundle["classification"]));
  if (!same) return invalid("does not agree with the bundle and the digest the call records");
  return { kind: "valid", resolution: raw as unknown as CleanupResolution };
}

const PLAIN_STATES: ReadonlySet<string> = new Set(["prepared", "supervised", "attach_sent", "attached", "gate_opened", "session_done", "bundle_ready", "unknown"]);
const ENDED_STATE = /^(refused|failed):[a-z][a-z0-9_]{0,63}$/;
const TOKEN_HEX = /^[0-9a-f]{32}$/;

/**
 * Whether a session record is one this transport writes: a recognised state, and every member the resolver or the
 * resume table reads has its type — in particular the members a state cannot be interpreted without (`session_done`
 * has the digest of its committed output and the token of its run directory; `bundle_ready` has the bundle's
 * digest). A record that parses but is not that is malformed: nothing is decided from it.
 */
function sessionWellFormed(session: unknown): session is SessionProgress {
  if (!isRecord(session)) return false;
  const state = session["state"];
  if (typeof state !== "string" || !(PLAIN_STATES.has(state) || ENDED_STATE.test(state))) return false;
  const count = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const optional = (value: unknown, ok: (given: unknown) => boolean): boolean => value === undefined || ok(value);
  const hex = (pattern: RegExp) => (value: unknown): boolean => typeof value === "string" && pattern.test(value);
  if (!count(session["attachAttempts"])) return false;
  if (!optional(session["supervisor"], (value) => validIdentity(value) !== undefined)) return false;
  const prove = session["prove"];
  if (prove !== undefined && (!isRecord(prove) || !count(prove["attempts"]) || !optional(prove["supervisor"], (value) => validIdentity(value) !== undefined))) return false;
  if (!optional(session["runDirToken"], hex(TOKEN_HEX)) || !optional(session["secretSha256"], hex(SHA256_HEX)) || !optional(session["bundleSha256"], hex(SHA256_HEX))) return false;
  for (const key of ["attachSentAtMs", "attachedAtMs", "gateOpenedAtMs"]) if (!optional(session[key], (value) => typeof value === "number" && Number.isFinite(value))) return false;
  if (!optional(session["endedReason"], (value) => typeof value === "string")) return false;
  if (state === "session_done" && (session["secretSha256"] === undefined || session["runDirToken"] === undefined)) return false;
  if (state === "bundle_ready" && session["bundleSha256"] === undefined) return false;
  return true;
}

/**
 * Read-only: whether the files of a home say it is quarantined — the marker exists, or a call's record says
 * `failed:cleanup_unconfirmed`. `unmarked` is such a call when the marker is missing.
 */
function quarantineOnDisk(home: string): { readonly marker: boolean; readonly unmarked?: number } {
  if (existsSync(path.join(home, CLEANUP_MARKER_FILE))) return { marker: true };
  let found: number | undefined;
  const calls = path.join(home, "calls");
  if (existsSync(calls)) {
    for (const entry of readdirSync(calls)) {
      if (!/^[0-9]+$/.test(entry)) continue;
      const execution = readJson(path.join(calls, entry, "execution.json"), 64 * 1024);
      const session = isRecord(execution) && isRecord(execution["session"]) ? execution["session"] : undefined;
      if (session?.["state"] === QUARANTINED_STATE) found = Number(entry);
    }
  }
  return found === undefined ? { marker: false } : { marker: false, unmarked: found };
}

/** Read-only, for listings (`poc quarantine-resolve`, exit 4): whether a home's files say it is quarantined. Unreadable counts as quarantined. */
export function homeQuarantined(home: string): boolean {
  try {
    const found = quarantineOnDisk(home);
    return found.marker || found.unmarked !== undefined;
  } catch {
    return true;
  }
}

let writeMarkerUnderClaim: (transport: RequesterExecutorTransport, callNumber: number, claim: MarkerClaim) => MarkerWrite = () => "refused";

/**
 * FOR THE OWNERSHIP TESTS (Q-9). Presents a claim to a transport's marker write exactly as an internal caller does,
 * so that stale and foreign claims can be shown to write nothing. It goes through the same check at the mutation
 * as every other write, so it can do nothing a holder of the named lock could not do, and what it can do is only
 * ever to BLOCK a home (write the marker). There is no such door to the marker's removal. Not used by the product.
 */
export function presentMarkerClaim(transport: RequesterExecutorTransport, callNumber: number, claim: MarkerClaim): "written" | "unsynced" | "failed" | "refused" {
  return writeMarkerUnderClaim(transport, callNumber, claim);
}

export class RequesterExecutorTransport implements RequesterTransport {
  readonly kind = "requester-executor" as const;
  readonly witnessOrigin: string;
  readonly home: string;
  readonly #options: RequesterExecutorOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #supervisor: typeof startGated;
  readonly #confirmGone: typeof confirmGroupGone;
  /**
   * The session locks THIS transport instance holds now, by call number of its own home: an entry is added after
   * the acquisition of `<home>/calls/<n>/session.lock` and removed before its release. What a `{ session: n }`
   * claim is checked against (CR-16).
   */
  readonly #sessionLocks = new Map<number, HeldLock>();

  static {
    // The ownership tests' door to the marker WRITE (never the removal): see `presentMarkerClaim`.
    writeMarkerUnderClaim = (transport, callNumber, claim) => transport.#writeMarker(callNumber, claim);
  }

  constructor(options: RequesterExecutorOptions) {
    if (!isWitnessOrigin(options.witnessOrigin)) throw new Error("witness origin must be a serialized https origin (or http on loopback)");
    this.witnessOrigin = options.witnessOrigin;
    this.home = options.home;
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#supervisor = options.supervisor ?? startGated;
    this.#confirmGone = options.confirmGone ?? confirmGroupGone;
  }

  // -------------------------------------------------------------------------------------------------------------
  // The transport interface
  // -------------------------------------------------------------------------------------------------------------

  /** Design 5.1. Before the quote: nothing is bought, no slot is requested. */
  async reserve(): Promise<TransportReserveResult> {
    // The read always; the repair of a missing marker only for a caller that holds this home's `plan.lock` (the
    // planner does). Anyone else is refused all the same and publishes nothing (CR-16).
    const found = this.#quarantineRead();
    if (found.blocked) {
      if (quarantineSeams.afterReserveRead !== undefined) await quarantineSeams.afterReserveRead();
      if (found.unmarked !== undefined && holds(path.join(this.home, PLAN_LOCK_NAME))) this.#repairMarker({ plan: true });
      return { ok: false, reason: "cleanup_unconfirmed" };
    }
    let checked: { ok: true } | { ok: false; reason: string };
    try {
      checked = await this.#options.preflight();
    } catch {
      checked = { ok: false, reason: "preflight_failed" };
    }
    return checked.ok ? { ok: true } : { ok: false, reason: checked.reason };
  }

  /** Design 5.2: attach and run the session. Does not prove. Never throws on ambiguity. */
  async start(call: TransportCall, ctx: { readonly ownerKey: string; readonly finalOrder: Buffer; readonly idempotencyKey: string; readonly slotId?: string; readonly local?: LocalHandoffInput }): Promise<TransportStartResult> {
    const record = this.#record(call);
    if (record === undefined || record.idempotencyKey !== ctx.idempotencyKey) return { outcome: "refused", reason: "execution_record_missing" };
    // The digest R signs must be the digest of the bytes R itself published.
    if (call.finalOrderSha256 === undefined || finalOrderSha256(ctx.finalOrder) !== call.finalOrderSha256) return { outcome: "refused", reason: "final_order_digest_mismatch" };
    const resumed = record.session !== undefined;
    let result: Drive | "busy";
    try {
      result = await this.#owned(call, 0, () => this.#drive(call, ctx.ownerKey));
    } catch {
      return { outcome: "unknown" };
    }
    if (result === "verify") return { outcome: resumed ? "exists" : "started" };
    // `busy`: another process owns this call's session right now; nothing was read as final, signalled or sent here.
    if (result === "unknown" || result === "busy") return { outcome: "unknown" };
    return { outcome: "refused", reason: result === "cleanup_unconfirmed" ? result : result.ended };
  }

  /**
   * Runs `work` as the one owner of this call's session: one at a time in this process, and across processes by the
   * lock file in the call directory, taken BEFORE anything of a recorded run may be signalled, read as final or
   * deleted. `busy`: another owner may hold it after `waitMs`; nothing was done.
   */
  async #owned<T>(call: TransportCall, waitMs: number, work: () => Promise<T>): Promise<T | "busy"> {
    const callDir = this.#callDir(call);
    return exclusive(callDir, async () => {
      const until = Date.now() + waitMs;
      const lock = await acquireLock(path.join(callDir, SESSION_LOCK_FILE), () => Date.now() >= until);
      if (typeof lock === "string") return "busy";
      // From here to the release this instance holds the session lock of this call of its own home: what a
      // `{ session: n }` claim is checked against.
      this.#sessionLocks.set(call.callNumber, lock);
      try {
        return await work();
      } finally {
        this.#sessionLocks.delete(call.callNumber);
        lock.release();
      }
    });
  }

  /**
   * The READ: whether this home is blocked for further paid calls (design 5.3). True when the marker exists, and
   * also when any call's durable record says `failed:cleanup_unconfirmed` without it (a crash or a failed write
   * between the two; `unmarked` is then such a call), or when a marker write failed in this process. Writes nothing.
   */
  #quarantineRead(): { readonly blocked: boolean; readonly unmarked?: number } {
    const found = quarantineOnDisk(this.home);
    if (found.marker) return { blocked: true };
    if (found.unmarked !== undefined) return { blocked: true, unmarked: found.unmarked };
    return { blocked: blockedHomes.has(path.resolve(this.home)) };
  }

  /**
   * The REPAIR: re-creates a missing marker for a call whose record says `failed:cleanup_unconfirmed`, read again
   * at this moment (an earlier read is not used). The claim is checked by `#writeMarker`.
   */
  #repairMarker(claim: MarkerClaim): void {
    const found = quarantineOnDisk(this.home);
    if (!found.marker && found.unmarked !== undefined) this.#writeMarker(found.unmarked, claim);
  }

  /** The read and, for the holder the claim names, the repair. The answer is the read's, whatever the repair did. */
  #quarantined(claim: MarkerClaim): boolean {
    const found = this.#quarantineRead();
    if (found.unmarked !== undefined) this.#repairMarker(claim);
    return found.blocked;
  }

  /**
   * Whether a claim holds NOW (CR-16), checked by this transport against its own home:
   *  - `{ plan: true }`: this process holds `<home>/plan.lock` at this moment (`holds` reads the lock directory);
   *  - `{ session: n }`: this instance holds the session lock of call `n` of this home — it is in the table of
   *    locks this instance acquired and has not released — and that lock's file still carries its token.
   * Anything else is no claim.
   */
  #claimHolds(claim: MarkerClaim): boolean {
    const given: unknown = claim;
    if (!isRecord(given)) return false;
    if (given["plan"] === true && given["session"] === undefined) return holds(path.join(this.home, PLAN_LOCK_NAME));
    const callNumber = given["session"];
    if (typeof callNumber !== "number" || given["plan"] !== undefined) return false;
    const lock = this.#sessionLocks.get(callNumber);
    return lock !== undefined && lock.isHeld();
  }

  /**
   * The home block, durable (temp, fsync, rename, fsync of the home). The claim is checked here twice: before any
   * temp-file work (a claim that does not hold creates nothing), and again IMMEDIATELY before the rename that
   * publishes the marker, after the temp file was written and synced — a lock released or replaced meanwhile
   * publishes nothing. Whenever the marker is not durably there afterwards, the home is blocked in this process.
   */
  #writeMarker(callNumber: number, claim: MarkerClaim): MarkerWrite {
    let done: MarkerWrite;
    if (!this.#claimHolds(claim)) done = "refused";
    else {
      const wrote = replaceDurably(path.join(this.home, CLEANUP_MARKER_FILE), `${JSON.stringify({ version: "subetha-cleanup-unconfirmed-v1", callNumber, at: new Date(this.#now()).toISOString() }, null, 2)}\n`, () => this.#claimHolds(claim));
      done = wrote === "ok" ? "written" : wrote === "after" ? "unsynced" : wrote === "refused" ? "refused" : "failed";
    }
    if (done !== "written") blockedHomes.add(path.resolve(this.home));
    return done;
  }

  /**
   * Removes the home marker. Private, and called from one place: the last step of `resolveQuarantine`, after the
   * whole-home check and every call's resolution. The claim is checked here, immediately before the unlink.
   * `unsynced`: the unlink succeeded and the home's fsync failed.
   */
  #removeMarker(claim: MarkerClaim): "removed" | "unsynced" | "failed" | "refused" {
    if (!this.#claimHolds(claim)) return "refused";
    try {
      quarantineSeams.unlink(path.join(this.home, CLEANUP_MARKER_FILE));
    } catch {
      return "failed";
    }
    try {
      fsHooks.fsyncDir(this.home);
    } catch {
      return "unsynced";
    }
    return "removed";
  }

  /** Design 5.4: the bundle of a finished session, proved here if it is not published yet. */
  async collect(call: TransportCall, ctx: { readonly ownerKey: string }): Promise<TransportCollectResult> {
    if (this.#record(call) === undefined) return { earlyReason: "execution_unreachable", detail: "execution_record_missing" };
    if (call.deadlines === undefined || call.finalOrderSha256 === undefined) return { earlyReason: "execution_unreachable", detail: "call_not_finalized" };
    const callDir = this.#callDir(call);
    const returnBundleBy = call.deadlines.returnBundleBy;
    const collected = await this.#owned(call, this.#options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, async (): Promise<TransportCollectResult> => {
      const result = await this.#drive(call, ctx.ownerKey);
      if (result === "cleanup_unconfirmed") return { earlyReason: "execution_failed", detail: result };
      if (result === "unknown") return { earlyReason: "execution_unreachable", detail: "session_unknown" };
      if (isEnded(result)) return { earlyReason: "execution_failed", detail: result.ended };
      if (readExecution(callDir)?.session?.state === "bundle_ready") return this.#prove(call, callDir);
      // One prove at a time per data directory, in this process and across processes (the home's prove lock).
      return exclusive(path.resolve(this.home), async (): Promise<TransportCollectResult> => {
        const blocked: TransportCollectResult = { earlyReason: "execution_unreachable", detail: "prove_blocked:cleanup_unconfirmed" };
        // A run in this home that could not be confirmed gone blocks every prove here, for every call.
        if (this.#quarantined({ session: call.callNumber })) return blocked;
        const until = Date.now() + (this.#options.proveLockWaitMs ?? DEFAULT_PROVE_LOCK_WAIT_MS);
        const lock = await acquireLock(
          path.join(this.home, PROVE_LOCK_FILE),
          () => Date.now() >= until || this.#now() >= returnBundleBy,
          { callNumber: call.callNumber },
          // The previous owner died with a prover recorded: that very group must be gone before another prover starts.
          async (run, owner) => {
            if ((await this.#confirmGone(run)) === "empty") return true;
            // The marker names the dead owner's call; the claim is this call's session lock, which this path holds.
            this.#writeMarker(typeof owner["callNumber"] === "number" ? owner["callNumber"] : call.callNumber, { session: call.callNumber });
            return false;
          },
        );
        if (lock === "blocked") return blocked;
        if (lock === "held") return { earlyReason: "execution_unreachable", detail: "prove_busy" };
        try {
          // Again, now as the owner: the previous owner may have quarantined the home and released the lock while
          // this process was waiting for it (its own prover could not be confirmed gone).
          if (this.#quarantined({ session: call.callNumber })) return blocked;
          return await this.#prove(call, callDir, lock);
        } finally {
          // Released only with nothing of this owner's prover left: every exit of `#prove` either saw its supervisor
          // confirm the group empty, confirmed it gone itself, or quarantined the home (checked above by the next owner).
          lock.release();
        }
      });
    });
    return collected === "busy" ? { earlyReason: "execution_unreachable", detail: "session_busy" } : collected;
  }

  /** Design 5.5, for `resumeSession`. `unknown` also when another process owns the session right now. */
  async resume(call: TransportCall, ownerKey: string): Promise<Drive> {
    const result = await this.#owned(call, 0, () => this.#drive(call, ownerKey));
    return result === "busy" ? "unknown" : result;
  }

  /**
   * Cleanup only, for a call that HAS a verdict (the caller's statement; design 5.5, last row: "`call_verdict`
   * present: removed if present"). Nothing more may be proved, attached or attested for such a call, so what its
   * session left behind is removed now:
   *  - under this call's session lock (`busy`: another process owns it; nothing was touched — ask again later);
   *  - only after the recovery check confirmed every recorded process gone. If it cannot, or this call's own state
   *    already says so, the answer is `cleanup_unconfirmed`: nothing is deleted and the home's quarantine stands;
   *  - the run directories (the session's plaintext) and any partial bundle are removed; a published bundle is kept
   *    only with the state that names its digest (`bundle_ready`: it is evidence the audit compares, not plaintext);
   *  - a state that could still lead to an attach or a proof becomes terminal: a session that may have run
   *    (`attached`, `gate_opened`) `failed:session_interrupted`, a finished one past the attest deadline
   *    `failed:attest_deadline_passed`, anything else undecided `failed:call_decided`. Terminal states and
   *    `bundle_ready` stay as they are.
   * It takes no prove lock, sends nothing to anyone, starts no process and decides nothing about the call.
   */
  async cleanupDecided(call: TransportCall): Promise<"cleaned" | "nothing" | "busy" | "cleanup_unconfirmed"> {
    if (this.#record(call) === undefined) return "nothing";
    const callDir = this.#callDir(call);
    // Never queued: if an operation of THIS process is working on the call (a session, a collection, a prove —
    // possibly waiting for the home's prove lock), the answer is `busy` at once, as for another process's lock.
    // The check and the entry into the queue below happen without an await in between.
    if (queues.has(callDir)) return "busy";
    return this.#owned(call, 0, async (): Promise<"cleaned" | "nothing" | "cleanup_unconfirmed"> => {
      const session = readExecution(callDir)?.session;
      if (session?.state === "failed:cleanup_unconfirmed") {
        if (!existsSync(path.join(this.home, CLEANUP_MARKER_FILE))) this.#writeMarker(call.callNumber, { session: call.callNumber });
        return "cleanup_unconfirmed";
      }
      for (const identity of [session?.supervisor, session?.prove?.supervisor]) {
        if (identity !== undefined && (await this.#confirmGone(identity)) !== "empty") return this.#unconfirmed(callDir, call.callNumber);
      }
      const state = session?.state;
      const published = state === "bundle_ready";
      // The one rule of specs/requester-quarantine-resolve.md 3.4: a bundle that a VALID resolution record of this
      // call names is kept, byte for byte. Retention only: nothing is proved, attested or decided because of it.
      const named = !published && this.#resolutionNamesBundle(callDir, call.callNumber);
      let removed = false;
      for (const entry of readdirSync(callDir)) {
        if (entry === LOCAL_BUNDLE_FILE && named) continue;
        if (RUN_DIR.test(entry) || entry.startsWith(`${LOCAL_BUNDLE_FILE}.tmp`) || (entry === LOCAL_BUNDLE_FILE && !published)) {
          rmSync(path.join(callDir, entry), { recursive: true, force: true });
          removed = true;
        }
      }
      const terminal = published || (state !== undefined && (state.startsWith("failed:") || (state.startsWith("refused:") && !(ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(reasonOf(state)))));
      if (!terminal) {
        const expired = state === "session_done" && call.deadlines !== undefined && this.#now() >= call.deadlines.returnBundleBy;
        this.#save(callDir, { state: state === "attached" || state === "gate_opened" ? "failed:session_interrupted" : expired ? "failed:attest_deadline_passed" : "failed:call_decided" });
      }
      return removed || !terminal ? "cleaned" : "nothing";
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Resolving a quarantine (specs/requester-quarantine-resolve.md; `poc quarantine-resolve`)
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Lifts this home's quarantine when — and only when — nothing of any run recorded in it is alive. For the operator
   * command, with the requester stopped. It starts nothing, sends nothing, has no override, and never touches the
   * ledger, a verdict, a call record, a purchase or hand-over artifact, `bundle.local.json`, a counter or a deadline.
   *
   * Order (each step durable before the next):
   *  1. LOCKS. The caller holds `<home>/plan.lock` (checked here; the command also holds the data directory's and
   *     the hire's lock). For every call that has an `execution.json`, ascending: the decision lock through
   *     `lockCall`, then this transport's session lock; each tried once. The home's prove lock is read, not taken:
   *     an owner that is not certainly gone answers `locked`. Everything is held until the answer was reported.
   *  2. READ AND CLASSIFY (3.3), still without any change: the marker, every execution record, every resolution
   *     record, the bundles of the calls to close, the ledger, the call records H needs. Anything missing,
   *     unreadable or contradictory answers `blocked`.
   *  3. PREFLIGHT, the whole home: the recovery check answers `empty` for every recorded identity of every call and
   *     for the run a dead prove-lock owner named, and the process list shows no process with a run directory of
   *     this home in its arguments. Otherwise `unconfirmed`. (The check may have killed a group it identified.)
   *  4. COMMIT. C0 the marker, if the home has none. Per call that ended `failed:cleanup_unconfirmed`: C1 the
   *     resolution record (created exclusively, never replaced), C2 its run directories and partial bundles removed,
   *     C3 its state (`bundle_ready` for a bundle whose recorded digest equals the file's, else
   *     `failed:cleanup_resolved`). H, per held-back call: the retention 5.5 gives its state now (3.5); a state is
   *     durable before the first file it explains is removed. C4 the marker removed, last.
   * The answer is taken from what actually changed (`QuarantineResolution`). Running it again is always safe.
   */
  async resolveQuarantine(options: ResolveQuarantineOptions): Promise<QuarantineResolution> {
    const releases: (() => void)[] = [];
    let result: QuarantineResolution;
    try {
      result = await this.#resolveUnderLocks(options, releases);
      try {
        options.report?.(result);
      } catch {
        // The report is the caller's; the answer stands.
      }
    } finally {
      // Reverse order: the last call's session lock first.
      for (const release of releases.reverse()) {
        try {
          release();
        } catch {
          // A lock that cannot be released is left to the lock rules; nothing else depends on it.
        }
      }
    }
    return result;
  }

  async #resolveUnderLocks(options: ResolveQuarantineOptions, releases: (() => void)[]): Promise<QuarantineResolution> {
    const home = this.home;
    const blocked = (reason: string): QuarantineResolution => ({ outcome: "blocked", reason });
    // ---- 1. Locks -------------------------------------------------------------------------------------------
    if (!this.#claimHolds({ plan: true })) return { outcome: "locked" };
    const callsDir = path.join(home, "calls");
    const calls: { readonly n: number; readonly dir: string }[] = [];
    let bootId: string;
    try {
      bootId = await readBootId();
      for (const entry of present(callsDir) ? readdirSync(callsDir) : []) {
        if (!/^[0-9]+$/.test(entry)) continue;
        const dir = path.join(callsDir, entry);
        if (!present(executionFile(dir))) continue;
        const n = Number(entry);
        if (!Number.isSafeInteger(n) || n < 1 || String(n) !== entry) return blocked("a call directory with an execution record does not have a call number as its name");
        calls.push({ n, dir });
      }
    } catch {
      return blocked("the calls of this home cannot be listed");
    }
    calls.sort((a, b) => a.n - b.n);
    for (const call of calls) {
      let release: (() => void) | undefined;
      try {
        release = options.lockCall(call.n, call.dir);
      } catch {
        release = undefined;
      }
      if (release === undefined) return { outcome: "locked" };
      releases.push(release);
      // This process is working on the call (a session, a collection, a prove): as for another process's lock.
      if (queues.has(call.dir)) return { outcome: "locked" };
      let lock: LockAttempt;
      try {
        lock = await tryLock(path.join(call.dir, SESSION_LOCK_FILE), bootId, {});
      } catch {
        return { outcome: "locked" };
      }
      if (typeof lock === "string") return { outcome: "locked" };
      const held = lock;
      this.#sessionLocks.set(call.n, held);
      releases.push(() => {
        this.#sessionLocks.delete(call.n);
        held.release();
      });
    }
    // The home's prove lock is read, never taken: a dead owner's lock is left for the transport's own takeover.
    let proveRun: SupervisorIdentity | undefined;
    try {
      const proveLock = path.join(home, PROVE_LOCK_FILE);
      if (present(`${proveLock}.takeover`)) return { outcome: "locked" };
      if (present(proveLock)) {
        const owner = readJson(proveLock, 8192);
        if (!isRecord(owner) || owner["version"] !== LOCK_VERSION || typeof owner["pid"] !== "number" || !Number.isSafeInteger(owner["pid"]) || owner["pid"] <= 1 || typeof owner["token"] !== "string") return { outcome: "locked" };
        const recordedBoot = typeof owner["bootId"] === "string" ? owner["bootId"] : "";
        const otherBoot = BOOT_ID.test(recordedBoot) && BOOT_ID.test(bootId) && recordedBoot !== bootId;
        if (!otherBoot && (owner["pid"] === process.pid || !pidGone(owner["pid"]))) return { outcome: "locked" };
        if (owner["run"] !== undefined) {
          proveRun = validIdentity(owner["run"]);
          if (proveRun === undefined) return blocked("the prove lock of a process that is gone names a run that cannot be read");
        }
      }
    } catch {
      return { outcome: "locked" };
    }

    // ---- 2. Read and classify (3.3). Nothing is changed. ------------------------------------------------------
    interface Closing {
      readonly n: number;
      readonly dir: string;
      readonly phase: "fresh" | "interrupted" | "done";
      readonly destination: CleanupResolution["destination"];
      readonly bundle: ResolutionBundle;
      readonly idempotencyKey: string;
    }
    interface HeldBack {
      readonly n: number;
      readonly dir: string;
      readonly ours: boolean;
      readonly decided: boolean;
      readonly returnBundleBy?: number;
    }
    const closing: Closing[] = [];
    const heldBack: HeldBack[] = [];
    const identities: SupervisorIdentity[] = [];
    const markerFile = path.join(home, CLEANUP_MARKER_FILE);
    let markerPresent: boolean;
    let lowestQuarantined: number | undefined;
    try {
      markerPresent = present(markerFile);
      let markerCall: number | undefined;
      if (markerPresent) {
        const marker = readJson(markerFile, 8192);
        const named = isRecord(marker) ? marker["callNumber"] : undefined;
        if (typeof named !== "number" || !Number.isSafeInteger(named) || named < 1) return blocked("the home marker cannot be read or names no call");
        markerCall = named;
      }
      const records = new Map<number, ExecutionRecord>();
      for (const call of calls) {
        const record = readExecution(call.dir);
        if (record === undefined) return blocked(`the execution record of call ${call.n} cannot be read`);
        const session: unknown = record.session;
        if (session !== undefined) {
          const prove = isRecord(session) ? session["prove"] : undefined;
          for (const recorded of [isRecord(session) ? session["supervisor"] : undefined, isRecord(prove) ? prove["supervisor"] : undefined]) {
            if (recorded === undefined) continue;
            const identity = validIdentity(recorded);
            if (identity === undefined) return blocked(`a recorded process identity of call ${call.n} cannot be read`);
            identities.push(identity);
          }
          // Parseable is not enough: an unrecognised state or a member of the wrong shape decides nothing.
          if (!sessionWellFormed(session)) return blocked(`the execution record of call ${call.n} is malformed`);
        }
        records.set(call.n, record);
      }
      if (markerCall !== undefined && !records.has(markerCall)) return blocked(`the home marker names call ${markerCall}, which has no readable execution record`);
      const quarantined = calls.filter((call) => records.get(call.n)!.session?.state === QUARANTINED_STATE);
      // Not quarantined: no marker, and no call in the state.
      if (!markerPresent && quarantined.length === 0) return { outcome: "nothing" };
      lowestQuarantined = quarantined[0]?.n;

      // The ledger, read unconditionally and before any change: who is decided, and that it can be read at all.
      const decided = new Set<number>();
      for (const line of readLedger(path.join(home, "ledger.jsonl"))) if (line.type === "call_verdict") decided.add(line.callNumber);

      // The witness ORIGIN of a requester-executor record is irrelevant here: this command sends nothing to any
      // witness, and what it does — containment checks of locally recorded identities, local removals, local state
      // writes, the local marker — does not depend on which witness a call belonged to. Records of every origin
      // are this command's own, whatever origin this instance was built with (no step below goes through
      // `#record`, whose origin guard stays exactly as it is for every other path).
      // A mixed home is one with a record of another transport KIND. Such a record is never changed by this
      // command. If it would have to be changed or cleaned for the home to be resolved — the marker
      // names it, it ended unconfirmed, it has a resolution record, or its call directory holds a run directory or
      // a partial bundle — the whole command stops here, before any change: it must not announce a resolved home
      // while plaintext it did not judge may remain.
      const foreign = (record: ExecutionRecord): boolean => record.transport !== "requester-executor";
      for (const call of calls) {
        const record = records.get(call.n)!;
        if (!foreign(record)) continue;
        const leftovers = readdirSync(call.dir).some((entry) => RUN_DIR.test(entry) || entry.startsWith(`${LOCAL_BUNDLE_FILE}.tmp`));
        if (markerCall === call.n || record.session?.state === QUARANTINED_STATE || present(path.join(call.dir, CLEANUP_RESOLUTION_FILE)) || leftovers) {
          return blocked(`call ${call.n} belongs to another transport kind and holds something this command would have to change or remove`);
        }
      }
      for (const call of calls) {
        const record = records.get(call.n)!;
        const session = record.session;
        if (foreign(record)) {
          // Locked, read, its identities checked with the others; nothing of it is touched.
          heldBack.push({ n: call.n, dir: call.dir, ours: false, decided: false });
          continue;
        }
        const found = readResolution(call.dir, call.n, record);
        if (found.kind === "invalid") return blocked(`the resolution record of call ${call.n} ${found.why}`);
        if (found.kind === "unreadable") return blocked(`the published bundle of call ${call.n} cannot be read in full, so nothing can be recorded or checked about it`);
        if (session?.state === QUARANTINED_STATE) {
          if (session.supervisor === undefined && session.prove?.supervisor === undefined) return blocked(`call ${call.n} ended unconfirmed and records no process identity, so nothing can be checked`);
          if (found.kind === "valid") {
            closing.push({ n: call.n, dir: call.dir, phase: "interrupted", destination: found.resolution.destination, bundle: found.resolution.bundle, idempotencyKey: record.idempotencyKey });
            continue;
          }
          const bundle = readBundleStrict(path.join(call.dir, LOCAL_BUNDLE_FILE));
          if (bundle === "unreadable") return blocked(`the published bundle of call ${call.n} cannot be read in full, so nothing can be recorded or checked about it`);
          closing.push({ n: call.n, dir: call.dir, phase: "fresh", ...classifyBundle(bundle, session.bundleSha256), idempotencyKey: record.idempotencyKey });
          continue;
        }
        if (found.kind === "valid") {
          // In the destination state its record names (`readResolution` allows no third state).
          closing.push({ n: call.n, dir: call.dir, phase: "done", destination: found.resolution.destination, bundle: found.resolution.bundle, idempotencyKey: record.idempotencyKey });
          continue;
        }
        // Held back. What H needs is read now, so that missing evidence is found before anything is changed.
        let returnBundleBy: number | undefined;
        if (session?.state === "session_done") {
          const callRecord = readJson(path.join(call.dir, "call.json"));
          const deadlines = isRecord(callRecord) && callRecord["callNumber"] === call.n ? callRecord["deadlines"] : undefined;
          if (!isRecord(deadlines) || !Number.isSafeInteger(deadlines["returnBundleBy"])) return blocked(`the call record of call ${call.n} cannot be read`);
          returnBundleBy = deadlines["returnBundleBy"] as number;
        }
        heldBack.push({ n: call.n, dir: call.dir, ours: true, decided: decided.has(call.n), ...(returnBundleBy === undefined ? {} : { returnBundleBy }) });
      }
    } catch {
      return blocked("a record of this home cannot be read");
    }

    // ---- 3. Preflight: the whole home (3.3). Signals only what `confirmGroupGone` may signal. ------------------
    if (proveRun !== undefined) identities.push(proveRun);
    // Every distinct COMPLETE identity is asked: two records that share a token but name another group, boot or
    // start are two identities. Only the very same identity is not asked twice.
    const asked = new Set<string>();
    for (const identity of identities) {
      const key = JSON.stringify([identity.pgid, identity.token, identity.bootId, identity.startedAtMs]);
      if (asked.has(key)) continue;
      asked.add(key);
      let answer: "empty" | "ambiguous";
      try {
        answer = await this.#confirmGone(identity);
      } catch {
        answer = "ambiguous";
      }
      if (answer !== "empty") return { outcome: "unconfirmed", pgid: identity.pgid };
    }
    try {
      // A run whose identity was never recorded: any process with a run directory of this home in its arguments.
      const prefixes = new Set<string>([home, path.resolve(home)]);
      try {
        prefixes.add(realpathSync(home));
      } catch {
        // The spellings above stay.
      }
      const runNames = new Set<string>();
      for (const entry of present(callsDir) ? readdirSync(callsDir) : []) {
        if (!/^[0-9]+$/.test(entry)) continue;
        for (const name of readdirSync(path.join(callsDir, entry))) if (RUN_DIR.test(name)) runNames.add(name);
      }
      const processes = await (this.#options.listProcesses ?? listProcesses)();
      for (const entry of processes) {
        let shows = [...runNames].some((name) => entry.command.includes(name));
        for (const prefix of prefixes) {
          const needle = `${path.join(prefix, "calls")}${path.sep}`;
          for (let at = entry.command.indexOf(needle); at >= 0 && !shows; at = entry.command.indexOf(needle, at + 1)) {
            shows = /^[0-9]+[\\/]executor-run-/.test(entry.command.slice(at + needle.length));
          }
        }
        if (shows) return { outcome: "unconfirmed", pgid: entry.pgid };
      }
    } catch {
      // A failed listing counts as "shows one".
      return blocked("the process list cannot be read, so a run without a recorded identity cannot be excluded");
    }

    // ---- 4. Commit --------------------------------------------------------------------------------------------
    // `mutations` counts the system calls that changed a protected record and returned success; `changes` says
    // what was changed, in order, and which step then failed. The answer is taken from these two and nothing else.
    const progress = { mutations: 0, changes: [] as string[], markerRemoved: false };
    let stage = "the commit";
    const reported: ResolvedCall[] = [];
    try {
      // C0: the marker first. From here to C4 it is the block, also for a quarantine that existed only as a state.
      if (!markerPresent) {
        stage = "writing the home marker";
        const wrote = this.#writeMarker(lowestQuarantined!, { plan: true });
        if (wrote === "refused") throw new Error("the planner lock is no longer held");
        if (wrote === "failed") throw new Error("the marker was not written");
        progress.mutations += 1;
        if (wrote === "unsynced") {
          progress.changes.push("the marker was written; its durability is not confirmed. Nothing else was changed");
          throw new Error("the marker is not durable");
        }
        progress.changes.push("the marker was written");
      } else {
        // The marker is there, but nothing says its name is durable: an earlier run of this command may have renamed
        // it into place and failed the home's fsync. The home is synced before any later change, so that no power
        // loss can take the marker away while a change that depends on it survives (CR-15).
        stage = "confirming the durability of the home marker";
        fsHooks.fsyncDir(home);
      }
      quarantinePoint("rq_after_c0");

      for (const call of closing) {
        if (call.phase === "fresh") {
          // C1: the resolution record, created exclusively. An existing file is never replaced or rewritten.
          stage = `publishing the resolution record of call ${call.n}`;
          const final = path.join(call.dir, CLEANUP_RESOLUTION_FILE);
          const record: CleanupResolution = {
            version: CLEANUP_RESOLUTION_VERSION,
            callNumber: call.n,
            idempotencyKey: call.idempotencyKey,
            at: new Date(this.#now()).toISOString(),
            source: QUARANTINED_STATE,
            destination: call.destination,
            checked: this.#checkedOf(call.dir),
            bundle: call.bundle,
          };
          const temp = `${final}.tmp-${process.pid}-${Date.now()}`;
          try {
            // This command's own temporary files of an earlier, interrupted run.
            for (const entry of readdirSync(call.dir)) if (entry.startsWith(`${CLEANUP_RESOLUTION_FILE}.tmp-`)) rmSync(path.join(call.dir, entry), { force: true });
            const fd = openSync(temp, "wx", 0o600);
            try {
              writeAll(fd, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8"));
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
            quarantineSeams.link(temp, final);
          } catch (error) {
            rmSync(temp, { force: true });
            progress.changes.push(`call ${call.n}: no resolution record was published for this call`);
            throw error;
          }
          progress.mutations += 1;
          progress.changes.push(`call ${call.n}: resolution record published`);
          rmSync(temp, { force: true });
          fsHooks.fsyncDir(call.dir);
          quarantinePoint("rq_after_c1", call.n);
        }
        // C2: by 5.5 a `failed:*` call keeps no run directory. `bundle.local.json` is never removed or rewritten.
        stage = `removing the run entries of call ${call.n}`;
        this.#removeRunEntries(call.n, call.dir, undefined, progress);
        quarantinePoint("rq_after_c2", call.n);
        if (call.phase !== "done") {
          // C3: one durable write that changes the state.
          stage = `publishing the state of call ${call.n}`;
          this.#publishState(call.n, call.dir, call.destination, progress);
          quarantinePoint("rq_after_c3", call.n);
        }
        reported.push({ callNumber: call.n, kind: "closed", state: call.destination });
      }

      // H: what a held-back call keeps (3.5), from the files and the clock as they are now.
      for (const call of heldBack) {
        stage = `applying the retention rule to call ${call.n}`;
        reported.push(this.#retain(call, progress));
        quarantinePoint("rq_after_h", call.n);
      }

      // C4: the marker last, still under every lock.
      quarantinePoint("rq_before_c4");
      stage = "removing the home marker";
      const removed = this.#removeMarker({ plan: true });
      if (removed === "refused") throw new Error("the planner lock is no longer held");
      if (removed === "failed") throw new Error("the marker was not removed");
      progress.mutations += 1;
      progress.markerRemoved = true;
      if (removed === "unsynced") {
        progress.changes.push("every call is resolved; the marker was removed and its removal is not confirmed durable");
        throw new Error("the removal is not durable");
      }
      blockedHomes.delete(path.resolve(home));
      return { outcome: "resolved", calls: reported.sort((a, b) => a.callNumber - b.callNumber) };
    } catch {
      // No protected record changed in this run: `blocked`. Otherwise `incomplete`, with what was changed.
      if (progress.mutations === 0) return blocked(`${stage} failed`);
      let marker: "exists" | "removed_unconfirmed" | "absent" | "unknown";
      if (progress.markerRemoved) marker = "removed_unconfirmed";
      else {
        try {
          marker = present(markerFile) ? "exists" : "absent";
        } catch {
          // The marker could not be looked at: neither its presence nor its absence is established.
          marker = "unknown";
        }
      }
      return { outcome: "incomplete", changes: [...progress.changes, `${stage} did not finish`], marker };
    }
  }

  /** The identities a resolution record names: what the call records, without the token. */
  #checkedOf(callDir: string): CleanupResolution["checked"] {
    const session = readExecution(callDir)?.session;
    return [session?.supervisor, session?.prove?.supervisor].filter((identity): identity is SupervisorIdentity => identity !== undefined).map((identity) => ({ pgid: identity.pgid, bootId: identity.bootId, startedAtMs: identity.startedAtMs }));
  }

  /**
   * Removes a call's run directories (all but `keep`) and partial bundles (`bundle.local.json.tmp*`), never
   * `bundle.local.json`. Every unlink and rmdir that returned success is counted; when one fails, the line says how
   * far it got before the error is passed on. The call directory is fsynced when anything was removed.
   */
  #removeRunEntries(callNumber: number, callDir: string, keep: string | undefined, progress: { mutations: number; changes: string[] }): number {
    const names = readdirSync(callDir).filter((entry) => (RUN_DIR.test(entry) && entry !== keep) || entry.startsWith(`${LOCAL_BUNDLE_FILE}.tmp`));
    let done = 0;
    let inside = 0;
    let failed = false;
    try {
      for (const name of names) {
        inside = 0;
        removeTree(path.join(callDir, name), () => {
          inside += 1;
          progress.mutations += 1;
        });
        inside = 0;
        done += 1;
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (done > 0 || inside > 0 || failed) progress.changes.push(`call ${callNumber}: ${done} of ${names.length} run entries removed${inside > 0 ? "; the next one was partly removed" : ""}`);
    }
    if (done > 0) fsHooks.fsyncDir(callDir);
    return done;
  }

  /** One durable write of `execution.json` that changes the session state (and its mirror `lastState`, as every state write does). */
  #publishState(callNumber: number, callDir: string, state: SessionState, progress: { mutations: number; changes: string[] }): void {
    const current = readExecution(callDir);
    if (current === undefined) throw new Error("execution record missing");
    const session: SessionProgress = { ...(current.session ?? { state: "prepared", attachAttempts: 0 }), state };
    const next: ExecutionRecord = { ...current, session, lastState: state, updatedAt: new Date(this.#now()).toISOString() };
    const wrote = replaceDurably(executionFile(callDir), `${JSON.stringify(next, null, 2)}\n`);
    if (wrote === "before") {
      progress.changes.push(`call ${callNumber}: its state was not published`);
      throw new Error("state not published");
    }
    progress.mutations += 1;
    if (wrote === "after") {
      progress.changes.push(`call ${callNumber}: state ${state} published; its durability is not confirmed`);
      throw new Error("state not durable");
    }
    progress.changes.push(`call ${callNumber}: state ${state} published`);
  }

  /**
   * H (3.5): the retention column of 5.5's row for a held-back call's state, as of now, and nothing else of that
   * row — no request, no attach, no proof, no verdict. The preflight has passed, so step 0 holds for every call.
   *  - A DECIDED call (the ledger has its `call_verdict` line) is treated as `cleanupDecided` treats it: a state
   *    that could still lead to an attach or a proof is made terminal by that method's own rule, then every run
   *    directory goes, also committed output with attempts and time left. `bundle.local.json` is not touched here.
   *  - `session_done` with exactly the committed output, no published bundle: kept while a proof is still allowed
   *    (attempts and the attest deadline); otherwise the state `#prove` would write at this moment is published
   *    FIRST and the output removed after it.
   *  - Every other row: every run directory removed, the state unchanged.
   * Partial bundles (`bundle.local.json.tmp*`) are removed in every row.
   */
  #retain(call: { readonly n: number; readonly dir: string; readonly ours: boolean; readonly decided: boolean; readonly returnBundleBy?: number }, progress: { mutations: number; changes: string[] }): ResolvedCall {
    const session = readExecution(call.dir)?.session;
    const state = session?.state;
    // A record of another transport has no session of this one: nothing of it is this command's.
    if (!call.ours) return { callNumber: call.n, kind: "left", state: state ?? "none" };
    let publish: SessionState | undefined;
    let keep: string | undefined;
    if (call.decided) {
      const terminal = state === "bundle_ready" || (state !== undefined && (state.startsWith("failed:") || (state.startsWith("refused:") && !(ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(reasonOf(state)))));
      if (!terminal) {
        const expired = state === "session_done" && call.returnBundleBy !== undefined && this.#now() >= call.returnBundleBy;
        publish = state === "attached" || state === "gate_opened" ? "failed:session_interrupted" : expired ? "failed:attest_deadline_passed" : "failed:call_decided";
      }
    } else if (state === "session_done" && session !== undefined && !present(path.join(call.dir, LOCAL_BUNDLE_FILE))) {
      const kept = this.#outputDir(call.dir, session);
      if (kept !== undefined) {
        const attempts = session.prove?.attempts ?? 0;
        const left = call.returnBundleBy === undefined ? 0 : call.returnBundleBy - this.#now();
        if (attempts >= MAX_PROVE_ATTEMPTS || left <= 0) publish = attempts >= MAX_PROVE_ATTEMPTS ? "failed:prove_failed" : "failed:attest_deadline_passed";
        else keep = path.basename(kept);
      }
    }
    if (publish !== undefined) {
      // State before removal: a kill in between leaves a `failed:*` call with run directories, which the next run
      // removes; the reverse could leave `session_done` without its output.
      this.#publishState(call.n, call.dir, publish, progress);
      quarantinePoint("rq_h_after_state", call.n);
    }
    const removed = this.#removeRunEntries(call.n, call.dir, keep, progress);
    // What is reported is what happened: `removed` only when an entry was removed; a state published with nothing
    // to remove is `ended`.
    return { callNumber: call.n, kind: removed > 0 ? "removed" : publish !== undefined ? "ended" : "left", state: publish ?? state ?? "none" };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Records
  // -------------------------------------------------------------------------------------------------------------

  #callDir(call: TransportCall): string {
    return callDirFor(this.home, call.callNumber);
  }

  #record(call: TransportCall): ExecutionRecord | undefined {
    const record = readExecution(this.#callDir(call));
    if (record === undefined || record.transport !== "requester-executor" || record.witnessOrigin !== this.witnessOrigin) return undefined;
    if (call.execution !== undefined && call.execution.idempotencyKey !== record.idempotencyKey) return undefined;
    return record;
  }

  /** One durable write (temp, fsync, rename, fsync of the directory) of the session progress. */
  #save(callDir: string, patch: Partial<SessionProgress>): SessionProgress {
    const current = readExecution(callDir);
    if (current === undefined) throw new Error("execution record missing");
    const base: SessionProgress = current.session ?? { state: "prepared", attachAttempts: 0 };
    const session: SessionProgress = { ...base, ...patch };
    updateExecution(callDir, { session, lastState: session.state }, this.#now);
    return session;
  }

  #end(callDir: string, state: SessionState, patch: Partial<SessionProgress> = {}): { readonly ended: string } {
    this.#save(callDir, { ...patch, state });
    return { ended: reasonOf(state) };
  }

  /** Design 5.3 "no confirmation, no cleanup": nothing is deleted or signalled; no further paid call starts here. */
  #unconfirmed(callDir: string, callNumber: number): "cleanup_unconfirmed" {
    // The home block first, durably: from here no further paid call starts, whatever happens to the next write. If
    // it cannot be written, the call's own terminal state (below) still blocks: `reserve` reconciles from it.
    // Every caller runs inside `#owned` for this very call: that session lock is the claim.
    this.#writeMarker(callNumber, { session: callNumber });
    quarantinePoint("re_after_cleanup_marker");
    this.#save(callDir, { state: "failed:cleanup_unconfirmed" });
    return "cleanup_unconfirmed";
  }

  /** Whether a valid resolution record of this call (`readResolution`) names the `bundle.local.json` that is there now. */
  #resolutionNamesBundle(callDir: string, callNumber: number): boolean {
    try {
      const record = readExecution(callDir);
      if (record === undefined) return false;
      const found = readResolution(callDir, callNumber, record);
      return found.kind === "valid" && found.resolution.bundle.present;
    } catch {
      return false;
    }
  }

  /** Removes the run directories of this call (unlinking, not secure erasure). Only ever called after the recovery check. */
  #removeRunDirs(callDir: string, keep?: string): void {
    for (const entry of readdirSync(callDir)) {
      if (RUN_DIR.test(entry) && entry !== keep) rmSync(path.join(callDir, entry), { recursive: true, force: true });
    }
  }

  /** The one retained run directory with the committed session output, or undefined (design 5.4 step 4, 5.5). */
  #outputDir(callDir: string, session: SessionProgress): string | undefined {
    const tokens = new Set([session.runDirToken, session.prove?.supervisor?.token].filter((token): token is string => token !== undefined));
    const present = [...tokens].map((token) => path.join(callDir, `executor-run-${token}`)).filter((dir) => existsSync(dir));
    if (present.length !== 1 || session.secretSha256 === undefined) return undefined;
    const dir = present[0]!;
    const secret = readBounded(path.join(dir, "executor", "private", "secret.json"), 16 * 1024 * 1024);
    if (secret === undefined || sha256Hex(secret) !== session.secretSha256 || !existsSync(path.join(dir, "order_final.json"))) return undefined;
    return dir;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Resume table (design 5.5) and the attach loop (5.2)
  // -------------------------------------------------------------------------------------------------------------

  async #drive(call: TransportCall, ownerKey: string): Promise<Drive> {
    const callDir = this.#callDir(call);
    const record = this.#record(call);
    if (record === undefined) return { ended: "execution_record_missing" };
    if (call.deadlines === undefined || call.finalOrderSha256 === undefined) return { ended: "call_not_finalized" };
    const session = record.session;
    if (session?.state === "failed:cleanup_unconfirmed") {
      // Repair, not only report: the home block must exist whenever this state does.
      if (!existsSync(path.join(this.home, CLEANUP_MARKER_FILE))) this.#writeMarker(call.callNumber, { session: call.callNumber });
      return "cleanup_unconfirmed";
    }

    // Step 0, every state: nothing of any recorded run may be alive before anything is read as final or deleted.
    for (const identity of [session?.supervisor, session?.prove?.supervisor]) {
      if (identity !== undefined && (await this.#confirmGone(identity)) !== "empty") return this.#unconfirmed(callDir, call.callNumber);
    }

    const state = session?.state;
    if (state === undefined || state === "prepared" || state === "supervised") {
      // Never sent.
      this.#removeRunDirs(callDir);
      return this.#attachLoop(call, ownerKey, callDir, record);
    }
    if (state === "bundle_ready") {
      this.#removeRunDirs(callDir);
      return "verify";
    }
    if (state === "session_done") {
      if (existsSync(path.join(callDir, LOCAL_BUNDLE_FILE))) {
        // Published, digest not recorded yet: the rename was the commit.
        const bundle = readBounded(path.join(callDir, LOCAL_BUNDLE_FILE), MAX_BUNDLE_BYTES);
        this.#removeRunDirs(callDir);
        if (bundle === undefined || bundle.length === 0) return this.#end(callDir, "failed:session_output_missing");
        this.#save(callDir, { state: "bundle_ready", bundleSha256: sha256Hex(bundle) });
        return "verify";
      }
      const kept = this.#outputDir(callDir, session!);
      if (kept === undefined) {
        this.#removeRunDirs(callDir);
        return this.#end(callDir, "failed:session_output_missing");
      }
      this.#removeRunDirs(callDir, path.basename(kept));
      return "verify";
    }
    this.#removeRunDirs(callDir);
    if (state === "attached" || state === "gate_opened") {
      // The session may have started; the provider may have been paid: never run again.
      return this.#end(callDir, "failed:session_interrupted");
    }
    const neutral = state.startsWith("refused:") && (ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(reasonOf(state));
    if (state === "attach_sent" || state === "unknown" || neutral) {
      const seen = await this.#readView(call, ownerKey, record);
      if (seen.kind === "none") return this.#attachLoop(call, ownerKey, callDir, record);
      // A claim exists, or the witness gave no usable answer: never attached again.
      return this.#end(callDir, "failed:session_interrupted", seen.kind === "view" ? { lastView: seen.view } : {});
    }
    // `refused:<terminal code>` and `failed:*`: nothing is sent.
    return { ended: reasonOf(state) };
  }

  async #attachLoop(call: TransportCall, ownerKey: string, callDir: string, record: ExecutionRecord): Promise<Drive> {
    for (;;) {
      const result = await this.#attempt(call, ownerKey, callDir, record);
      if (typeof result !== "object" || "ended" in result) return result;
      if (result.retryAfterMs > 0) await this.#sleep(result.retryAfterMs);
    }
  }

  #environment(): Record<string, string> {
    return { PATH: this.#options.delivery.pathEnv ?? "/usr/bin:/bin", DELIVERY_SRS_DAT: this.#options.delivery.srsFile };
  }

  /** Design 5.2 steps 1 to 9 for one attach attempt. `retryAfterMs`: the view read said no claim exists. */
  async #attempt(call: TransportCall, ownerKey: string, callDir: string, record: ExecutionRecord): Promise<Drive | { readonly retryAfterMs: number }> {
    const deadlines = call.deadlines!;
    const digest = call.finalOrderSha256!;
    const attempts = readExecution(callDir)?.session?.attachAttempts ?? 0;

    // The home's quarantine, checked as the owner of this call's session and before anything is prepared or started:
    // while a run in this home is not confirmed gone, no further binary starts here. This call's own record is left
    // as it is (its run is not the unconfirmed one); once a person has lifted the quarantine it resumes by 5.5.
    if (this.#quarantined({ session: call.callNumber })) return "cleanup_unconfirmed";

    // Step 6's bound first: a fourth attach is never prepared, also after a restart.
    if (attempts >= MAX_ATTACH_ATTEMPTS) return this.#end(callDir, "refused:attach_attempts_exhausted");
    // Step 1.
    if (!isSessionPathPaymentId(call.paymentId)) return this.#end(callDir, "refused:payment_id_unroutable");
    if (call.tls.mode !== "proxy") return this.#end(callDir, "refused:tls_mode_not_proxy");
    const orderFile = path.join(callDir, "order_final.json");
    const raw = readBounded(orderFile, MAX_FINAL_ORDER_BYTES + 1);
    const canonical = raw === undefined ? undefined : canonicalFinalOrder(raw, "lab");
    if (canonical === undefined || !canonical.ok || canonical.value.sha256 !== digest) return this.#end(callDir, "refused:final_order_digest_mismatch");
    const startedAt = this.#now();
    if (deadlines.sessionBy - startedAt < MIN_CREDENTIAL_REMAINING_MS) return this.#end(callDir, "refused:session_deadline_passed");
    if (deadlines.credentialExpiresAt - startedAt < MIN_CREDENTIAL_REMAINING_MS) return this.#end(callDir, "refused:credential_lifetime_too_short");

    // Step 2: a fresh private run directory, named by this attempt's supervisor token.
    const token = newSupervisorToken();
    this.#save(callDir, { state: "prepared", runDirToken: token });
    pause("re_after_prepared");
    const runDir = path.join(callDir, `executor-run-${token}`);
    mkdirSync(runDir, { mode: 0o700 });
    chmodSync(runDir, 0o700);
    const runOrder = path.join(runDir, "order_final.json");
    copyFileSync(orderFile, runOrder);
    chmodSync(runOrder, 0o600);
    const executorDir = path.join(runDir, "executor");
    mkdirSync(executorDir, { mode: 0o700 });
    mkdirSync(path.join(executorDir, "private_inbox"), { mode: 0o700 });

    // Step 3: a fresh forwarder; its port is kept in memory only.
    let supplyUpstream: (stream: Duplex) => void = () => undefined;
    let refuseUpstream: (error: Error) => void = () => undefined;
    const upstream = new Promise<Duplex>((resolve, reject) => {
      supplyUpstream = resolve;
      refuseUpstream = reject;
    });
    upstream.catch(() => undefined);
    const forwarder = await startForwarder({ connectUpstream: () => upstream });
    let run: Awaited<ReturnType<typeof startGated>> | undefined;
    let stream: Duplex | undefined;
    try {
      // Step 4: a fresh supervisor, gated. The binary has not been started.
      const timeoutSecs = Math.max(1, Math.floor((deadlines.sessionBy - this.#now()) / 1000));
      const args = [
        ...(this.#options.delivery.prefixArgs ?? []),
        "executor-session", "--executor-dir", executorDir, "--order", runOrder, "--verifier-addr", `127.0.0.1:${forwarder.port}`,
        "--host", call.api.host, "--port", "443", "--path", call.api.path, "--trust", call.tls.trust, "--timeout-secs", String(timeoutSecs), "--tls-mode", "proxy",
      ];
      // The end is absolute (the supervisor's own clock): `sessionBy` plus the grace, however late the gate opens.
      const sessionEndAt = Date.now() + (deadlines.sessionBy - this.#now()) + SESSION_END_GRACE_MS;
      run = await this.#supervisor(this.#options.delivery.file, args, { cwd: runDir, env: this.#environment(), timeoutMs: (timeoutSecs + 60) * 1000, deadlineAtMs: sessionEndAt, token, ...(this.#options.killGraceMs === undefined ? {} : { killGraceMs: this.#options.killGraceMs }) });
      pause("re_after_supervisor_spawned");
      this.#save(callDir, { state: "supervised", supervisor: run.identity });
      pause("re_after_supervised");

      // Step 5: the 3.1 text from R's own call record, a fresh signature, both durable before use.
      const expiresAtMs = this.#now() + SESSION_SIGNATURE_TTL_MS;
      let request: VerifierSessionRequest | undefined;
      let refusal: SessionState | undefined;
      try {
        const text = sessionRequestText({ witnessOrigin: this.witnessOrigin, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: digest, nonce: record.idempotencyKey, expiresAtMs });
        let signature: string | undefined;
        try {
          signature = await this.#options.signText(text);
        } catch {
          refusal = "refused:session_not_signed";
        }
        if (signature !== undefined && !isSignatureHex(signature)) refusal = "refused:session_signature_malformed";
        else if (signature !== undefined) {
          updateExecution(callDir, { text, signature, expiresAtMs }, this.#now);
          request = { version: SESSION_REQUEST_VERSION, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: digest, nonce: record.idempotencyKey, expiresAtMs, payerSignature: signature };
        }
      } catch {
        refusal = "refused:session_text_invalid";
      }
      const credentials: SessionCredentials = { principalId: this.#options.access.principalId, token: this.#options.access.token, ownerKey };
      let headers: Record<string, string> | undefined;
      if (request !== undefined) {
        try {
          headers = attachRequestHeaders(credentials, request);
        } catch {
          refusal = "refused:session_request_invalid";
        }
      }
      if (headers === undefined) {
        // Nothing was sent in this attempt.
        return await this.#afterNoSession(call, callDir, run, runDir, refusal ?? "refused:session_request_invalid");
      }
      pause("re_before_attach_sent");

      // Step 6: the latch. That an attach was sent is durable before it leaves.
      this.#save(callDir, { state: "attach_sent", attachAttempts: attempts + 1, attachSentAtMs: this.#now() });
      pause("re_after_attach_sent");

      // Step 7.
      const answer = await this.#exchange(sessionPath(call.paymentId), headers, true);
      const own: OwnSession = { paymentId: call.paymentId, nonce: record.idempotencyKey, finalOrderSha256: digest, witnessOrigin: this.witnessOrigin };
      if (answer.kind === "upgrade" && parseSwitchingProtocols(answer.response.statusCode ?? 0, answer.response.headers, answer.response.rawHeaders, record.idempotencyKey)) {
        stream = answer.socket;
        stream.on("error", () => undefined);
        this.#save(callDir, { state: "attached", attachedAtMs: this.#now() });
        pause("re_after_attached");

        // Step 8: the margins again; only then may the binary start.
        const gateAt = this.#now();
        if (deadlines.credentialExpiresAt - gateAt < MIN_GATE_MS || deadlines.sessionBy - gateAt < MIN_GATE_MS) {
          stream.destroy();
          return await this.#afterNoSession(call, callDir, run, runDir, "failed:deadline_before_gate");
        }
        this.#save(callDir, { state: "gate_opened", gateOpenedAtMs: gateAt });
        if (answer.head.length > 0) stream.unshift(answer.head);
        supplyUpstream(stream);
        run.openGate();
        pause("re_after_gate_opened");

        // Step 9: success needs all three — exit 0, complete output, the supervisor's own "group empty".
        const done = await run.done;
        stream.destroy();
        forwarder.close();
        const secretFile = path.join(executorDir, "private", "secret.json");
        const complete = existsSync(secretFile) && statSync(secretFile).isFile() && existsSync(runOrder);
        if (done.code === 0 && complete && done.groupConfirmedEmpty) {
          this.#save(callDir, { state: "session_done", secretSha256: sha256Hex(readFileSync(secretFile)) });
          pause("re_after_session_done");
          return "verify";
        }
        const failure = done.code === 124 ? "executor_session_timeout" : done.code !== 0 ? "executor_session_failed" : !complete ? "session_output_missing" : "executor_group_unconfirmed";
        return await this.#afterNoSession(call, callDir, run, runDir, `failed:${failure}`);
      }

      // No attach. On every outcome but a valid 101 the supervisor is stopped without ever starting the binary.
      if (answer.kind === "upgrade") answer.socket.destroy();
      const read = answer.kind === "response" ? readSessionAnswer(answer.response.statusCode ?? 0, answer.response.headers, answer.response.rawHeaders, answer.body, own) : { answer: "unknown" as const };
      const code = read.answer === "error" ? read.code : undefined;
      if (code !== undefined && CLAIM_CONSUMED_SESSION_ERRORS.has(code)) return await this.#afterNoSession(call, callDir, run, runDir, `failed:${code}`);
      if (code !== undefined && !ATTEMPT_NEUTRAL_SESSION_ERRORS.has(code) && code !== "session_not_found" && code !== "internal") {
        // Terminal, this attempt consumed nothing. `session_exists` carries the view of the session that holds the claim.
        const view = read.answer === "error" ? read.view : undefined;
        return await this.#afterNoSession(call, callDir, run, runDir, `refused:${code}`, view === undefined ? {} : { lastView: view, ...(view.end === undefined ? {} : { endedReason: view.end.reason }) });
      }
      // Attempt-neutral, or not an answer at all: this attempt shows nothing about an earlier one. Only the view read does.
      const neutral = code !== undefined && ATTEMPT_NEUTRAL_SESSION_ERRORS.has(code);
      const cleaned = await this.#afterNoSession(call, callDir, run, runDir, neutral ? `refused:${code}` : "unknown");
      if (cleaned === "cleanup_unconfirmed") return cleaned;
      const seen = await this.#readView(call, ownerKey, record);
      if (seen.kind === "view") return this.#end(callDir, "failed:session_exists", { lastView: seen.view, ...(seen.view.end === undefined ? {} : { endedReason: seen.view.end.reason }) });
      if (seen.kind === "ambiguous") return "unknown";
      const asked = read.answer === "error" ? read.retryAfterMs : undefined;
      return { retryAfterMs: code === "signature_expired" ? 0 : Math.min(asked ?? DEFAULT_RETRY_WAIT_MS, MAX_RETRY_WAIT_MS) };
    } finally {
      refuseUpstream(new Error("no upstream"));
      stream?.destroy();
      forwarder.close();
      // Closing the control pipe stops whatever the supervisor started; before the gate that is nothing.
      await run?.stop();
    }
  }

  /**
   * The end of an attempt whose session did not complete: the state is made durable first, then the supervisor is
   * stopped, its group confirmed gone, and only then the run directory removed. Returns the terminal outcome of the
   * state, or `unknown` for the two states only a view read resolves.
   */
  async #afterNoSession(call: TransportCall, callDir: string, run: Awaited<ReturnType<typeof startGated>>, runDir: string, state: SessionState, patch: Partial<SessionProgress> = {}): Promise<Drive> {
    this.#save(callDir, { ...patch, state });
    await run.stop();
    if ((await this.#confirmGone(run.identity)) !== "empty") return this.#unconfirmed(callDir, call.callNumber);
    rmSync(runDir, { recursive: true, force: true });
    const open = state === "unknown" || (state.startsWith("refused:") && (ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(reasonOf(state)));
    return open ? "unknown" : { ended: reasonOf(state) };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Prove (design 5.4)
  // -------------------------------------------------------------------------------------------------------------

  async #prove(call: TransportCall, callDir: string, proveLock?: HeldLock): Promise<TransportCollectResult> {
    const failed = (detail: string): TransportCollectResult => ({ earlyReason: "execution_failed", detail });
    const bundleFile = path.join(callDir, LOCAL_BUNDLE_FILE);
    for (;;) {
      const session = readExecution(callDir)?.session;
      if (session === undefined) return failed("execution_record_missing");
      if (session.state === "bundle_ready") {
        const bundle = readBounded(bundleFile, MAX_BUNDLE_BYTES);
        if (bundle === undefined || bundle.length === 0 || sha256Hex(bundle) !== session.bundleSha256) return { earlyReason: "no_bundle", detail: "local_bundle_missing_or_modified" };
        return { bundle, bundleSha256: session.bundleSha256 };
      }
      if (session.state !== "session_done") return failed(reasonOf(session.state));

      // 1. The previously recorded groups (the session's, an earlier prove's) are gone.
      for (const identity of [session.supervisor, session.prove?.supervisor]) {
        if (identity !== undefined && (await this.#confirmGone(identity)) !== "empty") return failed(this.#unconfirmed(callDir, call.callNumber));
      }
      for (const entry of readdirSync(callDir)) {
        if (entry.startsWith(`${LOCAL_BUNDLE_FILE}.tmp`)) rmSync(path.join(callDir, entry), { force: true });
      }
      const current = this.#outputDir(callDir, session);
      if (current === undefined) {
        this.#removeRunDirs(callDir);
        return failed(this.#end(callDir, "failed:session_output_missing").ended);
      }
      // Bounded: attempts in total, across restarts, and only before the attest deadline. Then the output is removed.
      const attempts = session.prove?.attempts ?? 0;
      const left = call.deadlines!.returnBundleBy - this.#now();
      if (attempts >= MAX_PROVE_ATTEMPTS || left <= 0) {
        this.#removeRunDirs(callDir);
        return failed(this.#end(callDir, attempts >= MAX_PROVE_ATTEMPTS ? "failed:prove_failed" : "failed:attest_deadline_passed").ended);
      }

      // 2. A fresh gated supervisor, with a fresh token that the directory will carry.
      const token = newSupervisorToken();
      const proveDir = path.join(callDir, `executor-run-${token}`);
      const executorDir = path.join(proveDir, "executor");
      const args = [...(this.#options.delivery.prefixArgs ?? []), "executor-prove", "--executor-dir", executorDir, "--order", path.join(proveDir, "order_final.json")];
      const timeoutMs = Math.max(1, Math.min(this.#options.proveTimeoutMs ?? DEFAULT_PROVE_TIMEOUT_MS, left));
      // The attest deadline as an ABSOLUTE end on the supervisor's own clock: it does not move with the time the
      // start-up and the durable writes below take, and a gate opened after it starts nothing.
      const proveEndAt = Date.now() + left;
      const run = await this.#supervisor(this.#options.delivery.file, args, { cwd: callDir, env: this.#environment(), timeoutMs, deadlineAtMs: proveEndAt, token, ...(this.#options.killGraceMs === undefined ? {} : { killGraceMs: this.#options.killGraceMs }) });
      try {
        pause("re_after_prove_supervisor_spawned");
        // 3. One write: the counter and the identity.
        this.#save(callDir, { prove: { attempts: attempts + 1, supervisor: run.identity } });
        // The home's prove lock names this run too, durably and before the gate: whoever takes the lock over after
        // this process died must first establish that this very group is gone.
        if (proveLock === undefined) throw new Error("prove lock not held");
        proveLock.record({ run: run.identity });
        pause("re_after_prove_identity");
        // 4. The directory takes the new token; the gate is still closed, so nothing has run under the old name.
        renameSync(current, proveDir);
        fsHooks.fsyncDir(callDir);
        this.#save(callDir, { runDirToken: token });
        // 5. The lab refuses to overwrite a partial bundle.
        rmSync(path.join(executorDir, "bundle.json"), { force: true });
        // The deadline again, immediately before the gate: start-up and the writes above took time. Past it the
        // prover is never started; the loop's next pass confirms the group gone, removes the output and ends the call.
        if (call.deadlines!.returnBundleBy - this.#now() <= 0 || Date.now() >= proveEndAt) continue;
        run.openGate();
        pause("re_during_prove");
        const done = await run.done;
        const produced = done.code === 0 && done.groupConfirmedEmpty ? readBounded(path.join(executorDir, "bundle.json"), MAX_BUNDLE_BYTES) : undefined;
        // The deadline once more, before the output is accepted: a clock moved forward while the prover ran, or a
        // prover that finished late, must not publish. The next pass removes the output and ends the call.
        if (produced !== undefined && (call.deadlines!.returnBundleBy - this.#now() <= 0 || Date.now() >= proveEndAt)) continue;
        if (produced !== undefined && produced.length > 0) {
          // 6. Publish: temp, fsync, rename (the commit), fsync of the directory; then the digest; then the cleanup.
          const temp = `${bundleFile}.tmp`;
          rmSync(temp, { force: true });
          const fd = openSync(temp, "wx", 0o600);
          try {
            writeAll(fd, produced);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          renameSync(temp, bundleFile);
          fsHooks.fsyncDir(callDir);
          pause("re_after_bundle_rename");
          const bundleSha256 = sha256Hex(produced);
          this.#save(callDir, { state: "bundle_ready", bundleSha256 });
          pause("re_after_bundle_ready");
          rmSync(proveDir, { recursive: true, force: true });
          return { bundle: produced, bundleSha256 };
        }
        // A failed attempt: the next one (if the bound allows) starts from step 1.
      } catch (error) {
        // An unexpected failure with a prover possibly started: the home's prove lock is released by the caller, so
        // this run must be gone first, or the home is quarantined.
        await run.stop();
        if ((await this.#confirmGone(run.identity)) !== "empty") this.#unconfirmed(callDir, call.callNumber);
        throw error;
      } finally {
        await run.stop();
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // HTTP (design 3.5, 3.6, 5.2 step 7)
  // -------------------------------------------------------------------------------------------------------------

  /** The session view of this purchase: the view, an authoritative "no claim exists", or nothing usable. */
  async #readView(call: TransportCall, ownerKey: string, record: ExecutionRecord): Promise<{ kind: "view"; view: VerifierSessionView } | { kind: "none" } | { kind: "ambiguous" }> {
    if (!isSessionPathPaymentId(call.paymentId) || call.finalOrderSha256 === undefined) return { kind: "ambiguous" };
    let headers: Record<string, string>;
    try {
      headers = viewRequestHeaders({ principalId: this.#options.access.principalId, token: this.#options.access.token, ownerKey });
    } catch {
      return { kind: "ambiguous" };
    }
    const answer = await this.#exchange(sessionPath(call.paymentId), headers, false);
    if (answer.kind !== "response") {
      if (answer.kind === "upgrade") answer.socket.destroy();
      return { kind: "ambiguous" };
    }
    const read = readSessionAnswer(answer.response.statusCode ?? 0, answer.response.headers, answer.response.rawHeaders, answer.body, { paymentId: call.paymentId, nonce: record.idempotencyKey, finalOrderSha256: call.finalOrderSha256, witnessOrigin: this.witnessOrigin });
    if (read.answer === "view") {
      this.#save(this.#callDir(call), { lastView: read.view });
      return { kind: "view", view: read.view };
    }
    // Only this answer is authoritative "no claim exists" (design 3.4).
    if (read.answer === "error" && read.code === "session_not_found") return { kind: "none" };
    return { kind: "ambiguous" };
  }

  /**
   * One `GET` to the configured witness origin and nothing else: HTTP/1.1 only (ALPN), no redirect is followed, one
   * bounded wait. The limits of design 3.5 are enforced here, on the wire, before anything is parsed further:
   * - the response head — every byte from the first one through the empty line — is at most 8 KiB;
   * - a body is accumulated up to 16 KiB and no further.
   * Anything over a limit, an interim response, a timeout or a transport error is `unknown`.
   */
  #exchange(target: string, headers: Record<string, string>, upgrade: boolean): Promise<Exchange> {
    return new Promise((resolve) => {
      const request = this.#options.request ?? (this.witnessOrigin.startsWith("http://") ? (httpRequest as unknown as typeof httpsRequest) : httpsRequest);
      let settled = false;
      let headBytes = 0;
      let matched = 0;
      let headDone = false;
      let overflow = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (value: Exchange): void => {
        if (settled) {
          if (value.kind === "upgrade") value.socket.destroy();
          return;
        }
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      };
      let req: ReturnType<typeof httpsRequest>;
      try {
        // `ALPNProtocols` reaches `tls.connect` (HTTP/1.1 only: an Upgrade does not exist in HTTP/2); plain HTTP ignores it.
        const options = { method: "GET", headers, agent: false, ALPNProtocols: ["http/1.1"] } as RequestOptions;
        req = request(new URL(target, this.witnessOrigin), options);
      } catch {
        resolve({ kind: "unknown" });
        return;
      }
      const giveUp = (): void => {
        req.destroy();
        finish({ kind: "unknown" });
      };
      timer = setTimeout(giveUp, this.#options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
      /** Counts the head on the wire, ahead of the parser (this listener is first), through the CRLF CRLF that ends it. */
      const count = (chunk: Buffer): void => {
        if (headDone || overflow) return;
        for (const byte of chunk) {
          headBytes += 1;
          if (byte === 13) matched = matched === 2 ? 3 : 1;
          else if (byte === 10) matched = matched === 1 ? 2 : matched === 3 ? 4 : 0;
          else matched = 0;
          if (headBytes > MAX_SESSION_HEADER_BYTES) {
            overflow = true;
            giveUp();
            return;
          }
          if (matched === 4) {
            headDone = true;
            return;
          }
        }
      };
      req.on("socket", (socket) => {
        socket.prependListener("data", count);
        socket.once("close", () => socket.removeListener("data", count));
      });
      req.on("information", giveUp);
      req.on("error", () => finish({ kind: "unknown" }));
      if (upgrade) {
        req.on("upgrade", (response, socket, head) => {
          socket.removeListener("data", count);
          if (overflow || !headDone) {
            socket.destroy();
            finish({ kind: "unknown" });
            return;
          }
          finish({ kind: "upgrade", response, socket, head });
        });
      }
      req.on("response", (response) => {
        if (overflow || !headDone) return giveUp();
        const declared = response.headers["content-length"];
        if (typeof declared === "string" && (!/^[0-9]{1,6}$/.test(declared) || Number(declared) > MAX_SESSION_RESPONSE_BYTES)) return giveUp();
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_SESSION_RESPONSE_BYTES) return giveUp();
          chunks.push(chunk);
        });
        response.on("end", () => finish({ kind: "response", response, body: Buffer.concat(chunks) }));
        response.on("error", giveUp);
        response.on("close", () => finish({ kind: "unknown" }));
      });
      req.end();
    });
  }
}

/**
 * Design 5.5: resumes the session of one call after a restart, from `execution.json` and the files only. The purchase
 * is never repeated and a session that may have started is never run again. `verify`: the caller verifies next (the
 * bundle is published, or `collect` proves it, or `collect` resolves what is still unknown); `ended`: not verified,
 * with that reason; `cleanup_unconfirmed`: a recorded run could not be confirmed gone — nothing was deleted, and no
 * further paid call may start in this home.
 */
export async function resumeSession(home: string, callNumber: number, transport: RequesterExecutorTransport): Promise<"verify" | { ended: string } | "cleanup_unconfirmed"> {
  if (path.resolve(home) !== path.resolve(transport.home)) return { ended: "execution_transport_mismatch" };
  const callDir = callDirFor(home, callNumber);
  const call = readJson(path.join(callDir, "call.json"));
  const owner = readJson(path.join(callDir, "owner.json"));
  if (!isRecord(call) || call["version"] !== "subetha-call-v1" || call["callNumber"] !== callNumber || !isRecord(owner) || typeof owner["ownerKey"] !== "string") return { ended: "call_record_missing_or_modified" };
  const api = call["api"];
  const tls = call["tls"];
  const texts = ["taskId", "orderId", "intentSha256", "paymentId"].every((key) => typeof call[key] === "string");
  if (!texts || !isRecord(api) || typeof api["host"] !== "string" || typeof api["path"] !== "string" || !isRecord(tls) || typeof tls["mode"] !== "string" || typeof tls["trust"] !== "string") return { ended: "call_record_missing_or_modified" };
  const deadlines = call["deadlines"];
  if (deadlines !== undefined && (!isRecord(deadlines) || !["credentialExpiresAt", "sessionBy", "returnBundleBy"].every((key) => Number.isSafeInteger(deadlines[key])))) return { ended: "call_record_missing_or_modified" };
  let result: Drive;
  try {
    result = await transport.resume(call as unknown as TransportCall, owner["ownerKey"]);
  } catch {
    // Nothing was decided; whatever is durable is resolved by the next resume or by `collect`.
    result = "unknown";
  }
  return result === "unknown" ? "verify" : result;
}

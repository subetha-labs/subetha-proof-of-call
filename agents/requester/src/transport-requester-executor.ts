import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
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
import { fsHooks, readBounded, readJson, sha256Hex, writeAll, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { confirmGroupGone, newSupervisorToken, readBootId, startGated, type SupervisorIdentity } from "../../../packages/runtime/src/gated-exec.js";
import { testPausePoint, type TestPausePoint } from "../../../packages/runtime/src/test-pause.js";
import { startForwarder } from "./forwarder.js";
import { callDirFor, readExecution, updateExecution, type ExecutionRecord, type RequesterTransport, type SessionProgress, type SessionState, type TransportCall } from "./transport-local.js";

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

export class RequesterExecutorTransport implements RequesterTransport {
  readonly kind = "requester-executor" as const;
  readonly witnessOrigin: string;
  readonly home: string;
  readonly #options: RequesterExecutorOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #supervisor: typeof startGated;
  readonly #confirmGone: typeof confirmGroupGone;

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
    if (this.#quarantined()) return { ok: false, reason: "cleanup_unconfirmed" };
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
      try {
        return await work();
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Whether this home is blocked for further paid calls (design 5.3). True when the marker exists, and also when any
   * call's durable record says `failed:cleanup_unconfirmed` without it (a crash or a failed write between the two):
   * the marker is then written again, and the answer is the same whether or not that write succeeds.
   */
  #quarantined(): boolean {
    const marker = path.join(this.home, CLEANUP_MARKER_FILE);
    if (existsSync(marker)) return true;
    let found: number | undefined;
    const calls = path.join(this.home, "calls");
    if (existsSync(calls)) {
      for (const entry of readdirSync(calls)) {
        if (!/^[0-9]+$/.test(entry)) continue;
        const execution = readJson(path.join(calls, entry, "execution.json"), 64 * 1024);
        const session = isRecord(execution) && isRecord(execution["session"]) ? execution["session"] : undefined;
        if (session?.["state"] === "failed:cleanup_unconfirmed") found = Number(entry);
      }
    }
    if (found === undefined) return blockedHomes.has(path.resolve(this.home));
    this.#writeMarker(found);
    return true;
  }

  /** The home block, durable (temp, fsync, rename, fsync of the home). False when it could not be written. */
  #writeMarker(callNumber: number): boolean {
    try {
      writePrivateJson(path.join(this.home, CLEANUP_MARKER_FILE), { version: "subetha-cleanup-unconfirmed-v1", callNumber, at: new Date(this.#now()).toISOString() });
      return true;
    } catch {
      blockedHomes.add(path.resolve(this.home));
      return false;
    }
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
        if (this.#quarantined()) return blocked;
        const until = Date.now() + (this.#options.proveLockWaitMs ?? DEFAULT_PROVE_LOCK_WAIT_MS);
        const lock = await acquireLock(
          path.join(this.home, PROVE_LOCK_FILE),
          () => Date.now() >= until || this.#now() >= returnBundleBy,
          { callNumber: call.callNumber },
          // The previous owner died with a prover recorded: that very group must be gone before another prover starts.
          async (run, owner) => {
            if ((await this.#confirmGone(run)) === "empty") return true;
            this.#writeMarker(typeof owner["callNumber"] === "number" ? owner["callNumber"] : call.callNumber);
            return false;
          },
        );
        if (lock === "blocked") return blocked;
        if (lock === "held") return { earlyReason: "execution_unreachable", detail: "prove_busy" };
        try {
          // Again, now as the owner: the previous owner may have quarantined the home and released the lock while
          // this process was waiting for it (its own prover could not be confirmed gone).
          if (this.#quarantined()) return blocked;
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
        if (!existsSync(path.join(this.home, CLEANUP_MARKER_FILE))) this.#writeMarker(call.callNumber);
        return "cleanup_unconfirmed";
      }
      for (const identity of [session?.supervisor, session?.prove?.supervisor]) {
        if (identity !== undefined && (await this.#confirmGone(identity)) !== "empty") return this.#unconfirmed(callDir, call.callNumber);
      }
      const state = session?.state;
      const published = state === "bundle_ready";
      let removed = false;
      for (const entry of readdirSync(callDir)) {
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
    this.#writeMarker(callNumber);
    this.#save(callDir, { state: "failed:cleanup_unconfirmed" });
    return "cleanup_unconfirmed";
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
      if (!existsSync(path.join(this.home, CLEANUP_MARKER_FILE))) this.#writeMarker(call.callNumber);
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
    if (this.#quarantined()) return "cleanup_unconfirmed";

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

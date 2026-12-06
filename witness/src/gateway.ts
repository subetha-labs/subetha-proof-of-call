/**
 * The witness gateway (design 4): admission of `POST /v1/executions` in the order of 4.2, the execution state machine
 * of 5, idempotency (5.2), restart recovery (5.3), retention (4.7), slots (4.5) and the public description (4.1).
 *
 * It also holds the admission of the Verifier front (specs/requester-executor-design.md 4.2 and 4.3): `attachSession`
 * (steps 2 to 12c: bounds, ownership, the existing-record check, the payer's signature, capacity, the durable claim,
 * the re-check and the dial) and `getSession` (the authenticated view read). The front itself (`verifier-front.ts`)
 * only validates the raw request (3.6), writes the answer and relays bytes.
 *
 * And the worker-executor mode (specs/worker-executor-design.md 5): `registerGrant` (5.1: the purchase's owner
 * registers the grant its payer signed), `readGrant` (3.3: the owner's view of the registration and of what took the
 * purchase's one claim) and `attachGrantee` (5.3 steps G1 to G12: the registered grantee's attach — authenticated
 * from the local registration store before anything about the purchase is read; then the same claim, the same
 * session record, the same dial and the same relay as the payer's attach). `grant-front.ts` is its wire side. The
 * owner's Router credentials used for the grantee's facts read are kept in memory only (`#grantCallers`).
 *
 * HTTP is a thin layer over this class (`http.ts`). Every answer is a fixed reason code; no caller value, no Router
 * answer and no lab output is ever echoed or logged. The final order and the payment header inside it are held only
 * in memory for the comparisons and in the per-execution directory while the session needs them.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { readdirSync, mkdirSync, chmodSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { getAddress, recoverMessageAddress } from "viem";

import {
  canonicalFinalOrder,
  decodeCanonicalBase64,
  EXEC_VIEW_VERSION,
  executionRequestTextOf,
  executionSignatureFresh,
  GATEWAY_ERRORS,
  isWitnessOrigin,
  isChecksumAddress,
  MAX_BUNDLE_BYTES,
  MAX_EXECUTION_SIGNATURE_AHEAD_MS,
  MAX_FINAL_ORDER_BYTES,
  MAX_GATEWAY_BODY_BYTES,
  MIN_SESSION_MS,
  parseExecutionRequest,
  parseExecutionSlotRequest,
  parseJsonBody,
  TERMINAL_EXECUTION_STATES,
  type ExecutionFailureStage,
  type ExecutionRequest,
  type ExecutionView,
  type GatewayError,
  type PurchaseFacts,
} from "../../packages/protocol/src/witness.js";
import {
  decodeSessionRequest,
  MAX_RETRY_AFTER_MS,
  MAX_SESSION_BUFFERED_BYTES,
  MAX_SESSION_BYTES_EACH_WAY,
  MAX_SESSION_SIGNATURE_AHEAD_MS,
  MIN_ATTACH_MS,
  MIN_DIAL_MS,
  SESSION_CLOSED_REASONS,
  SESSION_ERRORS,
  SESSION_IDLE_MS,
  SESSION_PATH_PREFIX,
  SESSION_UPGRADE_TOKEN,
  sessionRequestTextOf,
  sessionSignatureFresh,
  type SessionEndReason,
  type SessionError,
  type VerifierSessionRequest,
  type VerifierSessionView,
} from "../../packages/protocol/src/verifier-session.js";
import {
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  decodeGranteeRequest,
  GRANT_ERRORS,
  GRANT_PATH,
  GRANT_UPGRADE_TOKEN,
  GRANT_VIEW_VERSION,
  grantExpiryFresh,
  MAX_GRANT_AHEAD_MS,
  witnessDisclosureWorkerExecutor,
  type BodyPrivacyState,
  granteeSessionText,
  grantSha256,
  grantTextOf,
  parseGrantBody,
  parseGrantView,
  type ExecutionGrant,
  type GranteeSessionRequest,
  type GrantError,
  type GrantView,
} from "../../packages/protocol/src/execution-grant.js";
import type { ContainmentCheck } from "./containment.js";
import type { ExecutorRunner } from "./executor.js";
import { GRANT_LIMITS_V1, GrantLimits, type GrantLimitValues } from "./grant-limits.js";
import { grantRegistrationOf, GrantStore, type GrantRegistration } from "./grant-store.js";
import { SlidingLimiter, SlotBook } from "./limits.js";
import { isLoopbackVerifier, RouterFactsUnavailable, type Caller, type WitnessRouterFacts } from "./router-facts.js";
import type { FifoScheduler } from "./scheduler.js";
import { SESSION_RECORD_VERSION, SessionStore, sessionViewOf, type SessionRecord } from "./session-store.js";
import { PublishUncertain, recordKey, RECORD_VERSION, type ExecutionRecord, type ExecutionStore } from "./store.js";

export const WITNESS_DESCRIPTION_VERSION = "subetha-witness-v1";

const DAY_MS = 86_400_000;
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
/** 409 answers of the T3b facts read: the caller owns the purchase; it is not executable. */
const OWNED_REFUSALS = new Set(["payer_unrecorded", "facts_not_available", "facts_refused"]);

/**
 * The bounds of the Verifier front that are fixed in code (design 4.2 steps 2, 11b, 12c; 4.3's table). One source:
 * the admission below enforces exactly these values, and whatever publishes the front's limits reads them from here.
 * Durations in ms. The total of concurrent sessions is configuration (`GatewayConfig.verifierSessions`).
 */
export const VERIFIER_SESSION_LIMITS = Object.freeze({
  /** Attach requests per minute per client address. */
  attachesPerMinutePerAddress: 12,
  /** Attach requests per minute per principal. */
  attachesPerMinutePerPrincipal: 60,
  /** Attach requests pending authentication at once: in total, per address, per principal. No queue. */
  pendingTotal: 16,
  pendingPerAddress: 2,
  pendingPerPrincipal: 8,
  /** From the start of admission to step 11b; then `503 final_order_unavailable`. */
  authenticationBudgetMs: 15_000,
  /** Concurrent sessions in total when `verifierSessions` is not configured (the Router's `maxConcurrentSessions`). */
  sessionsDefault: 2,
  /** Concurrent sessions per client address and per payer. */
  sessionsPerAddress: 1,
  sessionsPerPayer: 1,
  /** Connect timeout of the dial to the loopback Verifier. */
  dialTimeoutMs: 2_000,
});

/**
 * Forwarding lifetime of one session from its attach, at most, ms (design 4.3: the Router's session timeout, 180 s).
 * The forwarding deadline is the purchase's `sessionBy` or this, whichever comes first. Published as
 * `verifierSessions.maxLifetimeMs`.
 */
export const MAX_SESSION_LIFETIME_MS = 180_000;

/**
 * F-5 as amended: at most this many bytes are retained by the front per direction per session — the source leg's
 * read buffer plus the writes pending on the destination leg. 256 KiB. Enforced by the relay (`verifier-front.ts`)
 * and published as `verifierSessions.maxBufferedBytes`.
 */
export const MAX_SESSION_RETAINED_BYTES = 256 * 1024;

/** The stage of the requester-executor mode (design 7; `WITNESS_REQUESTER_EXECUTOR` = `0` / `restricted` / `1`). */
export type RequesterExecutorStage = "off" | "restricted" | "on";

/**
 * The stage of the worker-executor mode (worker-executor design 5.5; `WITNESS_WORKER_EXECUTOR` = `0` / `restricted` /
 * `1`). The same three stages with the same meaning as the requester-executor mode's, for NEW registrations and NEW
 * grantee attaches; the ONE allow-list and the ONE pause file are shared with that mode.
 */
export type WorkerExecutorStage = RequesterExecutorStage;

/**
 * What the pause file says right now (`WITNESS_SESSION_PAUSE_FILE`): `none` = no file; `withdraw` = the description
 * stops offering the mode, sessions are still admitted; `pause` = as `withdraw`, and new sessions are refused.
 */
export type SessionPause = "none" | "withdraw" | "pause";

/**
 * Reads the pause file. Rules: no path configured, or the file does not exist (`ENOENT`) → `none`; content that is
 * exactly the eight bytes `withdraw`, or those followed by exactly ONE line feed (what `printf 'withdraw\n'` writes)
 * → `withdraw`; EVERYTHING else → `pause` (fail closed): `pause`, any other content — leading or trailing spaces, a
 * carriage return, a second line feed, another case — an empty file, a path that cannot be read. Nothing is trimmed.
 */
export function readSessionPause(file: string | undefined): SessionPause {
  if (file === undefined) return "none";
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "none" : "pause";
  }
  try {
    // One byte more than the longest accepted content: anything longer is not it.
    const buffer = Buffer.alloc(10);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, read).toString("latin1");
    return content === "withdraw" || content === "withdraw\n" ? "withdraw" : "pause";
  } catch {
    return "pause";
  } finally {
    closeSync(fd);
  }
}

/**
 * The Router profile ids a catalogue marks restricted: the `profileId` of every `inbound` entry of every profile that
 * carries `restricted: true` (design 14.4). A catalogue of another shape marks nothing.
 */
export function restrictedCatalogueProfiles(catalogue: unknown): string[] {
  const found = new Set<string>();
  const profiles = typeof catalogue === "object" && catalogue !== null ? (catalogue as { profiles?: unknown }).profiles : undefined;
  if (!Array.isArray(profiles)) return [];
  for (const profile of profiles as readonly unknown[]) {
    const inbound = typeof profile === "object" && profile !== null ? (profile as { inbound?: unknown }).inbound : undefined;
    if (!Array.isArray(inbound)) continue;
    for (const entry of inbound as readonly unknown[]) {
      if (typeof entry !== "object" || entry === null) continue;
      const { restricted, profileId } = entry as { restricted?: unknown; profileId?: unknown };
      if (restricted === true && typeof profileId === "string") found.add(profileId);
    }
  }
  return [...found];
}

/** Whether the catalogue's restricted marks and the configured restricted profiles are the same set (design 7). */
export function restrictionsAgree(catalogue: unknown, restrictedProfiles: readonly string[]): boolean {
  const marked = restrictedCatalogueProfiles(catalogue);
  return marked.length === new Set(restrictedProfiles).size && marked.every((profile) => restrictedProfiles.includes(profile));
}

/**
 * One attach request's place in the count of admissions in progress, together with the pause state it was admitted
 * under. It is taken synchronously when the request's COMPLETE header block has been accepted (the HTTP server's
 * `upgrade` event) — before any session record or capacity unit exists. A connection whose header block is still
 * incomplete is not an admission: it has claimed nothing, so if the service restarts under it the requester sees a
 * failed connection and its view read answers `404 session_not_found` (attempt-neutral); completed under `pause`,
 * it is refused. The place is kept until the request's authentication has SETTLED, also when the authentication
 * budget answered first.
 */
export interface SessionAdmission {
  /** The pause state read in the same synchronous step as the count was taken. `pause` = this request is refused. */
  readonly pause: SessionPause;
  /** Leaves the count. Idempotent. */
  end(): void;
}

/** The drain state an operator reads before a restart (loopback only; counts and fixed codes, nothing of a caller). */
export interface SessionDrainStatus {
  readonly pause: SessionPause;
  /** The stage as configured (the pause file does not change it). */
  readonly stage: RequesterExecutorStage;
  /** Attach requests accepted and not yet answered or attached: from the upgrade request through authentication and dial. */
  readonly admissionsInProgress: number;
  /** Sessions holding capacity: attached streams, until both legs are closed and the record is terminal. */
  readonly activeSessions: number;
  /** `pause` is in force AND no admission is in progress AND no session is active. Only this ends a drain. */
  readonly drainComplete: boolean;
  /** Since this process started: sessions ended by reason, attach refusals by code (O-4). */
  readonly ended: Readonly<Record<string, number>>;
  readonly refused: Readonly<Record<string, number>>;
}

/**
 * High-water mark of both legs of a session (readable and writable side each): half of `MAX_SESSION_BUFFERED_BYTES`,
 * so that the streams' own accounting holds 64 KiB per direction (design 4.3). Set on the witness listener's sockets
 * (`http.ts`) and on the dialed Verifier socket.
 */
export const SESSION_SOCKET_HIGH_WATER_MARK = MAX_SESSION_BUFFERED_BYTES / 2;

export interface GatewayConfig {
  /** The witness origin (D1); part of every 7.3 text the gateway rebuilds. */
  readonly origin: string;
  /** The witness Router's inbound recipient address (EIP-55), stated in views and the description. */
  readonly routerRecipient: string;
  /** Per-execution directories (`WITNESS_TMP_DIR`; tmpfs `RuntimeDirectory=` on the demo host). */
  readonly runDir: string;
  /** `WITNESS_ENABLED`: the global admission switch (4.2 step 6). */
  readonly enabled: boolean;
  /** `WITNESS_CAPACITY`, stated in the description (the scheduler enforces it). */
  readonly capacity: number;
  /** The versioned catalogue of enabled zkTLS profiles (Q-8), served as is. */
  readonly catalogue: unknown;
  /** Principals allowed to reserve slots: principal id → sha256 hex of its token. Slots are refused when empty. */
  readonly slotPrincipals?: Readonly<Record<string, string>>;
  readonly slotTtlMs?: number;
  readonly rate?: { readonly postsPerMinute: number; readonly getsPerMinute: number };
  readonly retention?: { readonly bundleDays: number; readonly bundleMaxBytes: number; readonly tombstoneDays: number };
  /**
   * `WITNESS_REQUESTER_EXECUTOR`: the stage of the mode for NEW Verifier sessions (design 4.2 step 6, section 7).
   * Default `off`. `restricted`: only for a payer on `requesterExecutorPayers`. Existing session records are served
   * and keep their claim at every stage. (`true` / `false` are accepted as `on` / `off`.)
   */
  readonly requesterExecutor?: RequesterExecutorStage | boolean;
  /**
   * `WITNESS_REQUESTER_EXECUTOR_PAYERS`: the ONE allow-list (EIP-55 addresses) for the restricted mode and for
   * restricted profiles. Published as `restricted.payers` whenever a restriction applies. Default: empty.
   */
  readonly requesterExecutorPayers?: readonly string[];
  /**
   * `WITNESS_RESTRICTED_PROFILES`: Router profile ids whose NEW sessions and NEW executions need a payer on the
   * allow-list, whatever the stage (design 14.4). Published as `restricted.profiles`. Default: none.
   */
  readonly restrictedProfiles?: readonly string[];
  /** `WITNESS_VERIFIER_SESSIONS`: concurrent Verifier sessions in total (design 4.2 step 11b). Default 2. */
  readonly verifierSessions?: number;
  /**
   * `WITNESS_SESSION_MAX_BYTES`: a deployment's own cap of the bytes forwarded per direction, 1 to the protocol's
   * 8 MiB (`MAX_SESSION_BYTES_EACH_WAY`); never higher. Default: the protocol's.
   */
  readonly sessionMaxBytesEachWay?: number;
  /** `WITNESS_SESSION_PAUSE_FILE`: the pause file of session admission (see `readSessionPause`). Default: none. */
  readonly sessionPauseFile?: string;
  /**
   * `WITNESS_WORKER_EXECUTOR`: the stage of the worker-executor mode (specs/worker-executor-design.md 5.5) for NEW
   * grant registrations and NEW grantee attaches. Default `off`: both answer `503 mode_off` (a registration after its
   * owner was authenticated, a grantee attach after the grantee was). `restricted`: only for a purchase whose PAYER
   * (from the Router's facts) is on `requesterExecutorPayers` — the one allow-list — checked after authentication;
   * published under `modesRestricted`. `on`: published under `modes`. Registrations on record, their retrieval and
   * the grant view are served at every stage. (`true` / `false` are accepted as `on` / `off`.) The gateway does not
   * check the body-privacy state: the public stage's condition on it is `main.ts`'s, at start.
   */
  readonly workerExecutor?: WorkerExecutorStage | boolean;
}

export interface GatewayDeps {
  readonly config: GatewayConfig;
  readonly store: ExecutionStore;
  readonly facts: WitnessRouterFacts;
  readonly scheduler: FifoScheduler;
  readonly runner: ExecutorRunner;
  readonly containment: ContainmentCheck;
  readonly owner: { readonly pid: number; readonly bootId: string };
  readonly pidAlive: (pid: number) => boolean;
  readonly now?: () => number;
  /** Fixed-field events only (no caller value beyond the record key, no Router answer, no lab output). */
  readonly log?: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  /**
   * Called once on a fatal condition (an executor group not confirmed gone; store durability unknown). The gateway has
   * already fenced the scheduler and turned admission off; the service should then exit so the unit's control-group
   * kill and restart recovery (5.3) take over.
   */
  readonly onFatal?: (reason: string) => void;
  /** The session store of the Verifier front. Default: `<data>/sessions` next to the execution store. */
  readonly sessions?: SessionStore;
  /**
   * Test seam: connects to the Verifier. The address is always the one of the purchase's own facts (`127.0.0.1:<port>`);
   * nothing a caller sends reaches this function. Default: a TCP connection to that loopback address.
   */
  readonly dialVerifier?: (address: string) => Promise<net.Socket>;
  /** Test seam: the authentication budget in ms. Default and published value: `VERIFIER_SESSION_LIMITS.authenticationBudgetMs`. */
  readonly sessionAuthBudgetMs?: number;
  /**
   * Test seam: the idle timeout of a session in ms. Default and published value: `SESSION_IDLE_MS` (30 s; F-6 allows
   * no lower value in a deployment, so this is not configuration).
   */
  readonly sessionIdleMs?: number;
  /**
   * The registration store of the worker-executor mode. Default: `<data>/grants` next to the execution store (the
   * data directory must exist by then: the execution store creates it). When the default cannot be opened the mode
   * is off for this process and every grant path answers a store fault; nothing else is affected.
   */
  readonly grants?: GrantStore;
  /** The per-payer and per-grantee-key limits (design 5.4). Default: `GRANT_LIMITS_V1` on the gateway's clock. */
  readonly grantLimits?: GrantLimits;
  /**
   * The caller tried to open the registration store and could not (`main.ts`): the gateway opens none itself, the
   * mode is off with the reason `grant_store_unavailable`, and everything else runs. Ignored when `grants` is given.
   */
  readonly grantStoreUnavailable?: boolean;
  /** Test seam: a LOWER bound on the owners' credentials kept in memory, 1 to `MAX_GRANT_CREDENTIALS` (the default). */
  readonly grantCredentialsMax?: number;
  /**
   * Test seam: the body-privacy state the description's texts are worded for (WD-7). Default and production value:
   * the release's `BODY_PRIVACY_STATE`; `main.ts` never sets it.
   */
  readonly bodyPrivacyState?: BodyPrivacyState;
}

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface RequestHeaders {
  readonly principal?: string | undefined;
  readonly authorization?: string | undefined;
  readonly ownerKey?: string | undefined;
}

/** What `attachSession` needs of one attach request (design 4.3, the interface frozen for the lanes). */
export interface AttachSessionInput {
  readonly paymentId: string;
  /** The raw `x-subetha-session-request` value. */
  readonly sessionRequestHeader: string | undefined;
  readonly headers: RequestHeaders;
  readonly ip: string;
  /** Whether the client socket is open and writable right now (step 12b). */
  readonly clientAlive: () => boolean;
  /** The front's cancellation flag (the client socket closed). The gateway adds its own: the budget, a fatal stop. */
  readonly cancelled: () => boolean;
  /**
   * When the request's header block ended, as `performance.now()` (monotonic, ms). The authentication budget counts
   * from here. Absent (a direct caller): from the call. A value in the future is ignored.
   */
  readonly receivedAt?: number;
  /**
   * This request's place among the admissions in progress, taken by the front with `beginSessionAdmission()` in the
   * same synchronous step in which the upgrade request was accepted. Absent (a direct caller): taken at the call.
   * `attachSession` ends it when it settles.
   */
  readonly admission?: SessionAdmission;
}

export type AttachSessionResult =
  | {
      readonly ok: true;
      readonly nonce: string;
      /** The one connection to the purchase's Verifier. Nothing was written to it or read from it. */
      readonly verifier: net.Socket;
      /** The forwarding deadline, ms since epoch: the purchase's `sessionBy`. */
      readonly sessionBy: number;
      /**
       * The longest the relay forwards from the moment it starts, ms (the published `verifierSessions.maxLifetimeMs`);
       * the session ends `deadline` at `sessionBy` or after this duration, whichever comes first.
       */
      readonly maxLifetimeMs: number;
      /** The idle timeout the relay enforces, ms (the published `verifierSessions.idleMs`). */
      readonly idleMs: number;
      /** The bytes the relay forwards per direction, at most (the published `verifierSessions.maxBytesEachWay`). */
      readonly maxBytesEachWay: number;
      /** Returns the capacity units of this attach. Idempotent. */
      releaseCapacity(): void;
      /** Writes the terminal record and returns the capacity units; only the first call has an effect. Never throws. */
      onEnd(reason: SessionEndReason, bytes?: { toVerifier: number; fromVerifier: number }): void;
    }
  | { readonly ok: false; readonly answer: Answer };

/**
 * The answer of an attach whose client socket must be destroyed WITHOUT any response (design 4.3's failure table: the
 * claim's durability is unknown, or a write failed after the dial). The front compares by identity; any other caller
 * sees an ordinary `500 internal`.
 */
export const ATTACH_DESTROYED: Answer = Object.freeze({ status: SESSION_ERRORS.internal, body: Object.freeze({ error: "internal" }) });

function sessionRefusal(code: SessionError, extra: { readonly retryAfterMs?: number; readonly view?: VerifierSessionView } = {}): Answer {
  const retryAfterMs = extra.retryAfterMs === undefined ? undefined : Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(extra.retryAfterMs)));
  return { status: SESSION_ERRORS[code], body: { error: code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), ...(extra.view === undefined ? {} : { view: extra.view }) } };
}

/** What `registerGrant` needs of one `POST /v1/verifier-grants` (worker-executor design 3.3, 5.1). */
export interface RegisterGrantInput {
  /** The raw request body: the canonical JSON of the grant, byte for byte (`parseGrantBody`). */
  readonly body: Uint8Array;
  /** The owner's Router credentials, exactly as `POST /v1/executions` takes them. */
  readonly headers: RequestHeaders;
  readonly ip: string;
  /** When the request's header block ended, as `performance.now()`: the start of the authentication budget. */
  readonly receivedAt?: number;
}

/** What `readGrant` needs of one `GET /v1/verifier-grants/{paymentId}`. */
export interface ReadGrantInput {
  readonly paymentId: string;
  readonly headers: RequestHeaders;
  readonly ip: string;
}

/**
 * What `attachGrantee` needs of one grantee attach (worker-executor design 3.4, 5.3). There is no member for a
 * Router credential: a grantee holds none, and a request that carries one never reaches the gateway (the front
 * refuses it, `classifyGrantRequest`).
 */
export interface AttachGranteeInput {
  readonly paymentId: string;
  /** The raw `x-subetha-grant-session-request` value. */
  readonly grantRequestHeader: string | undefined;
  readonly ip: string;
  /** Whether the client socket is open and writable right now (step G12's re-check). */
  readonly clientAlive: () => boolean;
  /** The front's cancellation flag (the client socket closed, or sent a byte early). */
  readonly cancelled: () => boolean;
  /** As `AttachSessionInput.receivedAt`. */
  readonly receivedAt?: number;
  /** As `AttachSessionInput.admission`: the same count of admissions in progress, the same pause read. */
  readonly admission?: SessionAdmission;
}

/**
 * The owner credentials kept in memory for grantee attaches (worker-executor design 5.2), at most this many
 * purchases at once. Each entry lives at most `MAX_GRANT_AHEAD_MS`; a creation that would exceed the bound is
 * refused `429 rate_limited` before anything is charged or published.
 */
export const MAX_GRANT_CREDENTIALS = 1024;

/** An error answer of the grant path family: the code with its own status; `retryAfterMs` clamped to the wire's range. */
function grantRefusal(code: GrantError, extra: { readonly retryAfterMs?: number; readonly view?: GrantView } = {}): Answer {
  const retryAfterMs = extra.retryAfterMs === undefined ? undefined : Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(extra.retryAfterMs)));
  return { status: GRANT_ERRORS[code], body: { error: code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), ...(extra.view === undefined ? {} : { view: extra.view }) } };
}

/** One registration or grantee attach inside the pre-authentication bounds it shares with payer attaches. */
interface GrantBounds {
  /** The budget fired, the client is gone, or the gateway turned fatal. Checked after every awaited step. */
  readonly cancelled: () => boolean;
  /** Resolves when the authentication budget has run out. */
  readonly budget: Promise<"budget">;
  /** Whether the authentication budget has run out (by the timer or by the elapsed time) and was not stopped. */
  readonly overBudget: () => boolean;
  /** Authentication is over: the budget no longer applies. */
  readonly stopBudget: () => void;
  /** Returns the pending-authentication unit. Idempotent. */
  readonly returnPending: () => void;
  /** Ends the budget timer and returns the pending unit. Idempotent. */
  readonly done: () => void;
}

function stageOf(value: RequesterExecutorStage | boolean | undefined): RequesterExecutorStage {
  if (value === true || value === "on") return "on";
  if (value === "restricted") return "restricted";
  if (value === false || value === undefined || value === "off") return "off";
  throw new Error("the requester-executor stage must be off, restricted or on");
}

function workerStageOf(value: WorkerExecutorStage | boolean | undefined): WorkerExecutorStage {
  if (value === true || value === "on") return "on";
  if (value === "restricted") return "restricted";
  if (value === false || value === undefined || value === "off") return "off";
  throw new Error("the worker-executor stage must be off, restricted or on");
}

function bump(counts: Map<string, number>, key: string, by: 1 | -1): void {
  const next = (counts.get(key) ?? 0) + by;
  if (next <= 0) counts.delete(key);
  else counts.set(key, next);
}

/**
 * The production dial: TCP to the loopback address of the facts, and to nothing else, with a connect timeout that
 * CANCELS the attempt — when the timer fires the connecting socket is destroyed, so it can never complete later and
 * consume the Verifier's accept after the failure was recorded. `connect` is a seam for the timeout's own test.
 */
export function dialVerifierSocket(address: string, timeoutMs: number, connect: (options: net.TcpNetConnectOpts) => net.Socket = (options) => net.connect(options)): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (!isLoopbackVerifier(address)) {
      reject(new Error("verifier address is not loopback"));
      return;
    }
    const options: net.TcpNetConnectOpts & { readonly highWaterMark: number } = { host: "127.0.0.1", port: Number(address.slice("127.0.0.1:".length)), highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK };
    const socket = connect(options);
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("verifier dial timeout")), timeoutMs);
    // Stays attached after the timeout as well: the destroyed socket's late error must not be an unhandled event.
    socket.on("error", fail);
    socket.once("close", () => fail(new Error("verifier dial closed")));
    socket.once("connect", () => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
  });
}

function errorAnswer(code: GatewayError, extra: Record<string, unknown> = {}): Answer {
  return { status: GATEWAY_ERRORS[code], body: { error: code, ...extra } };
}

function callerOf(headers: RequestHeaders, needOwnerKey: boolean): Caller | { readonly principalId: string; readonly token: string } | undefined {
  const principal = headers.principal;
  const auth = headers.authorization;
  if (principal === undefined || auth === undefined || !HEADER_VALUE.test(principal) || !auth.startsWith("Bearer ")) return undefined;
  const token = auth.slice("Bearer ".length);
  if (!HEADER_VALUE.test(token)) return undefined;
  if (!needOwnerKey) return { principalId: principal, token };
  const ownerKey = headers.ownerKey;
  if (ownerKey === undefined || !HEADER_VALUE.test(ownerKey)) return undefined;
  return { principalId: principal, token, ownerKey };
}

/** One attach request on its way through admission. */
interface SessionAttempt {
  readonly request: VerifierSessionRequest;
  readonly caller: Caller;
  readonly input: AttachSessionInput;
  /** The budget fired, the client socket closed, or the gateway turned fatal. Checked after every awaited step. */
  readonly cancelled: () => boolean;
  /** Called at step 11b: authentication is over. */
  readonly stopBudget: () => void;
  /** Returns the pending-authentication unit. Idempotent. */
  readonly returnPending: () => void;
}

const isTerminal = (record: ExecutionRecord): boolean => TERMINAL_EXECUTION_STATES.includes(record.state);

/** `PLAINTEXT_DISCLOSURE` and `PERMANENT_FAILURE_DISCLOSURE` are stated in `GET /v1/witness` (Q-8, X-4, X-8). */
export const DISCLOSURES = Object.freeze({
  plaintext:
    "The executor on the witness host sees the provider's response in plaintext while it runs the session and the proof. It is kept only in a per-execution temporary directory, never logged, and removed on success, failure and restart. This is an operational control, not a cryptographic or secure-erasure guarantee.",
  permanentFailure:
    "A paid execution can end failed without a bundle (session or proof failure, a restart during the session, a deadline). Nothing is refunded; the call is then not verified.",
  commonOperator: "The witness gateway and the witness Router are run by the same operator (SubEtha).",
});

/**
 * `disclosures.requesterExecutor` (requester-executor design 8.3), with its body-privacy sentence conditional on the
 * body-privacy state (worker-executor requirement WD-7, design 11): the third sentence is `bodyPrivacySentence(state)`
 * of the protocol module, never typed here. Every other sentence is design 8.3's, verbatim.
 */
export function requesterExecutorWitnessDisclosure(state: BodyPrivacyState = BODY_PRIVACY_STATE): string {
  return `In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. ${bodyPrivacySentence(state)} The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.`;
}

/**
 * The disclosures of the requester-executor mode (requester-executor design 8.3), for the release's body-privacy
 * state. Published in the description's `disclosures` at every stage, `off` included: a session admitted before a
 * switch-off is still running under them.
 */
export const SESSION_DISCLOSURES = Object.freeze({
  requesterExecutor: requesterExecutorWitnessDisclosure(BODY_PRIVACY_STATE),
  sessionOnce: "A purchase's Verifier accepts one session. A dropped or interrupted session is not repeated; the call is then not verified and nothing is refunded.",
});


/**
 * Whether a slot caller's token hashes to the configured sha256 (hex). The two 32-byte digests are compared in
 * constant time; a configured value that is not 64 hex characters never matches.
 */
export function slotTokenMatches(token: string, expectedSha256Hex: string): boolean {
  if (typeof expectedSha256Hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(expectedSha256Hex)) return false;
  const actual = createHash("sha256").update(token).digest();
  return timingSafeEqual(actual, Buffer.from(expectedSha256Hex, "hex"));
}
export class WitnessGateway {
  readonly #deps: GatewayDeps;
  readonly #config: GatewayConfig;
  readonly #now: () => number;
  readonly #log: NonNullable<GatewayDeps["log"]>;
  readonly #postLimiter: SlidingLimiter;
  readonly #getLimiter: SlidingLimiter;
  readonly #slots: SlotBook;
  readonly #locks = new Map<string, Promise<unknown>>();
  /** Tickets held by this process per non-terminal record, independent of what a record re-read says. */
  readonly #held = new Map<string, string>();
  #fatalReason: string | undefined;
  /** In memory only, never written: the owner's credentials for the session-start facts read of a queued record. */
  readonly #callers = new Map<string, Caller>();
  /** Recovered `admitted` records waiting for their owner's credentials. */
  readonly #awaiting = new Set<string>();
  #ready = false;
  #admission: boolean;
  #trouble: string | undefined;
  // ---- the Verifier front (requester-executor design 4.2, 4.3) ----
  readonly #sessions: SessionStore;
  readonly #attachAddressLimiter = new SlidingLimiter(VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress, 60_000);
  readonly #attachPrincipalLimiter = new SlidingLimiter(VERIFIER_SESSION_LIMITS.attachesPerMinutePerPrincipal, 60_000);
  /** Attach requests between step 2 and step 12a (or their answer). */
  readonly #pending = { total: 0, byAddress: new Map<string, number>(), byPrincipal: new Map<string, number>() };
  /** Session capacity units taken at step 11b and not yet returned. */
  readonly #sessionUnits = { total: 0, byAddress: new Map<string, number>(), byPayer: new Map<string, number>() };
  readonly #stopHooks: (() => void | Promise<void>)[] = [];
  #stage: RequesterExecutorStage;
  /** The one allow-list and the restricted profiles, as configured (the enforced and the published ones). */
  readonly #payers: readonly string[];
  readonly #restrictedProfiles: readonly string[];
  /** Attach requests accepted and not yet answered or attached (the drain's "admissions in progress"). */
  #admissionsInProgress = 0;
  /** Since start: sessions ended by reason, attach refusals by code (O-4; fixed codes only). */
  readonly #endedCounts = new Map<string, number>();
  readonly #refusedCounts = new Map<string, number>();
  // ---- the worker-executor mode (worker-executor design 5) ----
  /** The registration store; `undefined` when the default one could not be opened (every grant path then fails closed). */
  readonly #grants: GrantStore | undefined;
  readonly #grantLimits: GrantLimits;
  /** The worker-executor stage in force (design 5.5); the pause file does not change it. */
  #workerStage: WorkerExecutorStage;
  /** The body-privacy state the description is worded for (the release's constant; a test seam). */
  readonly #bodyPrivacy: BodyPrivacyState;
  /** Set when the registrations on disk could not be taken into account at start: the mode is off for this process. */
  #grantTrouble: string | undefined;
  /**
   * Set synchronously at the very start of `stop()`, before the credentials are cleared, and never unset: from then
   * on no registration is created, no grantee claim is published and no credential is stored — also not by a request
   * that was already waiting for the Router when the shutdown began. Reads (the view, an identical replay) go on.
   */
  #grantStopping = false;
  readonly #grantCredentialsMax: number;
  /**
   * IN MEMORY ONLY, never written, never logged (design 5.2): the credentials the purchase's owner presented when it
   * registered the grant, by payment id. An entry is read for one thing — the facts read of THAT purchase at its
   * grantee's attach — and is removed at the first of: the grant's expiry, a claim of the purchase by any path, a
   * terminal refusal of its grantee's attach, a fatal stop, `stop()`. A retrieval never adds or renews one.
   */
  readonly #grantCallers = new Map<string, { readonly caller: Caller; readonly expiresAtMs: number }>();
  /** The registrations counted as open by the limits (unclaimed, unexpired), by payment id: who to release at a claim. */
  readonly #openGrants = new Map<string, { readonly payer: string; readonly grantee: string; readonly expiresAtMs: number }>();

  constructor(deps: GatewayDeps) {
    if (!isWitnessOrigin(deps.config.origin)) throw new Error("the witness origin is not a serialized origin");
    if (!isChecksumAddress(deps.config.routerRecipient)) throw new Error("the Router recipient must be an EIP-55 address");
    const verifierSessions = deps.config.verifierSessions;
    if (verifierSessions !== undefined && (!Number.isSafeInteger(verifierSessions) || verifierSessions < 1)) throw new Error("the number of Verifier sessions must be a positive integer");
    const payers = deps.config.requesterExecutorPayers ?? [];
    if (!Array.isArray(payers) || payers.length > 64 || !payers.every((payer) => isChecksumAddress(payer)) || new Set(payers).size !== payers.length) throw new Error("the allow-list must be at most 64 distinct EIP-55 addresses");
    const profiles = deps.config.restrictedProfiles ?? [];
    if (!Array.isArray(profiles) || profiles.length > 64 || !profiles.every((profile) => typeof profile === "string" && ID.test(profile)) || new Set(profiles).size !== profiles.length) throw new Error("the restricted profiles must be at most 64 distinct profile ids");
    const maxBytes = deps.config.sessionMaxBytesEachWay;
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SESSION_BYTES_EACH_WAY)) throw new Error("the session byte cap must be 1 to the protocol's maximum");
    // Design 7's consistency contract, enforced at start: a profile the catalogue marks restricted must be one the
    // gateway restricts, and the reverse — otherwise the description would disagree with itself, and a profile
    // published as restricted would be open to every payer.
    if (!restrictionsAgree(deps.config.catalogue, profiles)) throw new Error("the catalogue's restricted entries and the restricted profiles are not the same set");
    this.#payers = Object.freeze([...payers]);
    this.#restrictedProfiles = Object.freeze([...profiles]);
    this.#deps = deps;
    this.#config = deps.config;
    this.#now = deps.now ?? Date.now;
    this.#log = deps.log ?? (() => undefined);
    this.#sessions = deps.sessions ?? new SessionStore(deps.store.dataDir);
    this.#stage = stageOf(deps.config.requesterExecutor);
    this.#admission = deps.config.enabled;
    const rate = deps.config.rate ?? { postsPerMinute: 30, getsPerMinute: 600 };
    this.#postLimiter = new SlidingLimiter(rate.postsPerMinute, 60_000);
    this.#getLimiter = new SlidingLimiter(rate.getsPerMinute, 60_000);
    this.#slots = new SlotBook((ticket) => deps.scheduler.release(ticket));
    this.#workerStage = workerStageOf(deps.config.workerExecutor);
    const bodyPrivacy = deps.bodyPrivacyState ?? BODY_PRIVACY_STATE;
    // Throws for anything that is not one of the three states: no text is published from an unknown one.
    bodyPrivacySentence(bodyPrivacy);
    this.#bodyPrivacy = bodyPrivacy;
    this.#grantLimits = deps.grantLimits ?? new GrantLimits(GRANT_LIMITS_V1, this.#now);
    const credentialsMax = deps.grantCredentialsMax ?? MAX_GRANT_CREDENTIALS;
    if (!Number.isSafeInteger(credentialsMax) || credentialsMax < 1 || credentialsMax > MAX_GRANT_CREDENTIALS) throw new Error("the grant credential bound must be 1 to its maximum");
    this.#grantCredentialsMax = credentialsMax;
    let grants = deps.grants;
    if (grants === undefined && deps.grantStoreUnavailable === true) {
      this.#grantTrouble = "grant_store_unavailable";
    } else if (grants === undefined) {
      try {
        grants = new GrantStore(deps.store.dataDir);
      } catch {
        // Never the error itself: it may name a path. The payer path and executions do not depend on this store.
        this.#grantTrouble = "grant_store_unavailable";
      }
    }
    this.#grants = grants;
  }

  get admissionOn(): boolean {
    return this.#ready && this.#admission && this.#trouble === undefined;
  }
  get trouble(): string | undefined {
    return this.#trouble;
  }

  /** Rollback / operator switch (design 12 step 6): new admissions and slots off; started executions finish. */
  setAdmission(on: boolean): void {
    this.#admission = on;
  }

  /** A process group of an executor could not be confirmed gone: nothing new starts next to it (live/src/steps.ts). */
  cleanupFailed(): void {
    this.#fatal("executor_cleanup_failed");
  }

  get fatal(): string | undefined {
    return this.#fatalReason;
  }

  /** Stops everything new: admission off, the scheduler fenced (no queued job runs), the service told to exit. */
  #fatal(reason: string): void {
    if (this.#fatalReason !== undefined) return;
    this.#fatalReason = reason;
    this.#trouble = reason;
    this.#admission = false;
    // Nothing is admitted from here on: the owners' credentials kept for grantee attaches are of no further use.
    this.#grantCallers.clear();
    this.#deps.scheduler.fence();
    this.#log("fatal", { reason });
    this.#deps.onFatal?.(reason);
  }

  /** Releases the ticket this process holds for a purchase, if any (tickets of a previous process mean nothing). */
  #releaseHeld(paymentId: string): void {
    const ticket = this.#held.get(paymentId);
    if (ticket === undefined) return;
    this.#held.delete(paymentId);
    this.#deps.scheduler.release(ticket);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Startup: containment, owner lock, recovery (5.3)
  // ---------------------------------------------------------------------------------------------------------------

  async start(): Promise<{ readonly ok: true; readonly recovered: Readonly<Record<string, number>> } | { readonly ok: false; readonly reason: string }> {
    const { store, scheduler, owner } = this.#deps;
    // Step 1 comes first: no recovery action and no cleanup unless no process of a previous instance is alive.
    const containment = this.#deps.containment();
    if (!containment.ok) {
      this.#trouble = containment.reason;
      this.#log("startup_refused", { reason: containment.reason });
      return { ok: false, reason: containment.reason };
    }
    if (!store.tryLock(owner)) {
      const held = store.readLock();
      if (held === undefined || (held.bootId === owner.bootId && this.#deps.pidAlive(held.pid))) {
        this.#trouble = "owner_lock_held";
        this.#log("startup_refused", { reason: "owner_lock_held" });
        return { ok: false, reason: "owner_lock_held" };
      }
      store.replaceLock(owner);
      this.#log("owner_lock_taken_over", { previousPid: held.pid });
    }

    const counts: Record<string, number> = { temps: store.removeTemps(), requeued: 0, reprove: 0, interrupted: 0, published: 0, expired: 0, kept: 0, unreadable: 0 };
    mkdirSync(this.#config.runDir, { recursive: true, mode: 0o700 });
    chmodSync(this.#config.runDir, 0o700);
    const keepDirs = new Set<string>();
    const { records, unreadable } = store.list();
    counts["unreadable"] = unreadable.length;
    if (unreadable.length > 0) this.#log("records_unreadable", { count: unreadable.length });
    const now = this.#now();

    for (const record of records) {
      const dir = this.#dirOf(record.paymentId);
      switch (record.state) {
        case "admitted": {
          if (record.sessionBy - now < MIN_SESSION_MS) {
            this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
            counts["expired"]! += 1;
            break;
          }
          const ticket = scheduler.reserveRecovered();
          if (ticket === "full") {
            this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "no_capacity" } });
            counts["interrupted"]! += 1;
            break;
          }
          store.write({ ...record, ticket: ticket.ticket });
          this.#held.set(record.paymentId, ticket.ticket);
          // Nothing ran for an admitted record: any leftover directory is removed; the session starts from a fresh one,
          // once its owner's credentials are back (see #attachCaller).
          this.#awaiting.add(record.paymentId);
          counts["requeued"]! += 1;
          break;
        }
        case "started":
          // The session may have used the credential: never re-run against the provider (X-4).
          this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "session_may_have_run" } });
          counts["interrupted"]! += 1;
          break;
        case "session_done":
        case "proving": {
          const stored = store.readBundle(record.paymentId);
          if (stored !== undefined) {
            // Publication recovery: the bundle and its digest were saved; no re-prove.
            this.#terminal(record, { state: "bundle_ready", bundle: { sha256: stored.sha256, bytes: stored.bytes.length } });
            counts["published"]! += 1;
            break;
          }
          if (!this.#deps.runner.sessionOutputComplete(dir)) {
            this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "session_output_missing" } });
            counts["interrupted"]! += 1;
            break;
          }
          const ticket = scheduler.reserveRecovered();
          if (ticket === "full") {
            this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "no_capacity" } });
            counts["interrupted"]! += 1;
            break;
          }
          store.write({ ...record, ticket: ticket.ticket });
          this.#held.set(record.paymentId, ticket.ticket);
          keepDirs.add(path.basename(dir));
          scheduler.enqueue(ticket.ticket, () => this.#guarded(record.paymentId, () => this.#prove(record.paymentId)));
          counts["reprove"]! += 1;
          break;
        }
        default:
          counts["kept"]! += 1;
      }
    }
    // 5.3 step 4: every per-execution directory not belonging to a re-proving record.
    for (const name of readdirSync(this.#config.runDir)) {
      if (!keepDirs.has(name)) this.#deps.runner.remove(path.join(this.#config.runDir, name));
    }
    this.#recoverSessions(counts, now);
    this.#recoverGrants(counts, now);
    this.evict();
    this.#ready = true;
    this.#log("started", counts);
    return { ok: true, recovered: counts };
  }

  /** Stops new admissions, lets started executions finish, then releases the owner lock. */
  async stop(): Promise<void> {
    this.#admission = false;
    // Shutdown: grant admission is fenced first — synchronously, so that nothing awaited can publish a registration
    // or a grantee claim, or store a credential, after this line — and then the in-memory owner credentials of
    // registered grants go (worker-executor design 5.2).
    this.#grantStopping = true;
    this.#grantCallers.clear();
    this.#deps.scheduler.stopAdmission();
    await this.#deps.scheduler.drain();
    this.#deps.store.unlock(this.#deps.owner);
    // What was started for this gateway and lives as long as it does (the drain-status listener of `main.ts`).
    for (const hook of this.#stopHooks.splice(0)) {
      try {
        await hook();
      } catch {
        // A closer that fails must not keep the others, or the caller's shutdown, from running.
      }
    }
  }

  /** Registers something to close when this gateway stops (run once, in order, after the store is unlocked). */
  onStop(hook: () => void | Promise<void>): void {
    this.#stopHooks.push(hook);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // POST /v1/executions (4.2)
  // ---------------------------------------------------------------------------------------------------------------

  async postExecution(body: Uint8Array, headers: RequestHeaders, ip: string): Promise<Answer> {
    // 1. Strict body, principal headers.
    const json = parseJsonBody(body, MAX_GATEWAY_BODY_BYTES);
    if (!json.ok) return errorAnswer(json.reason === "body_too_large" ? "body_too_large" : "bad_request");
    const parsed = parseExecutionRequest(json.value);
    if (!parsed.ok) return errorAnswer("bad_request");
    const request = parsed.value;
    const caller = callerOf(headers, true) as Caller | undefined;
    if (caller === undefined) return errorAnswer("unauthorized");
    // 2. Rate limits per principal and per IP.
    const limited = this.#postLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], this.#now());
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    if (!this.#ready) return errorAnswer("admission_off");
    // 3. Ownership through the Router's own purchase-read rule; unknown and unauthorized alike.
    let facts: PurchaseFacts | "not_found" | "refused";
    try {
      facts = await this.#deps.facts.purchase(request.paymentId, caller);
    } catch (error) {
      const code = error instanceof RouterFactsUnavailable ? error.code : "error";
      this.#log("router_facts_unavailable", { code });
      // 409 from the facts read: the caller owns the purchase but it is not executable (T3b). An existing record is
      // still returned (step 4); a new admission is refused.
      if (!OWNED_REFUSALS.has(code)) return errorAnswer("final_order_unavailable");
      facts = "refused";
    }
    if (facts === "not_found" || (facts !== "refused" && facts.paymentId !== request.paymentId)) return errorAnswer("purchase_not_found");
    const owned = facts;
    // 4–12: one admission transaction per purchase.
    return this.#withLock(request.paymentId, () => this.#admit(request, owned, caller));
  }

  async #admit(request: ExecutionRequest, facts: PurchaseFacts | "refused", caller: Caller): Promise<Answer> {
    const { store, scheduler } = this.#deps;
    const principalId = caller.principalId;
    const now = this.#now();
    // 4. Existing execution: before any new-admission check (retries work while admission is off, the queue is
    //    full or the original signature has expired).
    //    An execution store that cannot be looked up is not "no execution": refused, never admitted (M-3).
    let existing: ExecutionRecord | undefined;
    try {
      existing = store.read(request.paymentId);
    } catch {
      this.#log("execution_record_unreadable", { key: recordKey(request.paymentId).slice(0, 16) });
      return errorAnswer("admission_off");
    }
    if (existing !== undefined) {
      this.#attachCaller(existing, caller);
      const view = this.#view(existing);
      const same = existing.idempotencyKey === request.idempotencyKey && existing.finalOrderSha256 === request.finalOrderSha256;
      return same ? { status: 200, body: view } : errorAnswer("execution_exists", { view });
    }
    // 4 (M-3): a Verifier session holds this purchase's claim. A session record that exists but cannot be read is a
    // claim too: refused, never admitted. While fatal the store is not consulted; step 6 refuses every new admission.
    if (this.#fatalReason === undefined) {
      let session: SessionRecord | undefined;
      try {
        session = this.#sessions.read(request.paymentId);
      } catch {
        this.#log("session_record_unreadable", { key: recordKey(request.paymentId).slice(0, 16) });
        return errorAnswer("admission_off");
      }
      if (session !== undefined) return errorAnswer("session_exists", { view: this.#sessionView(session) });
    }
    if (facts === "refused") return errorAnswer("final_order_unavailable");
    // 5. Payer signature not expired (and at most 5 min ahead).
    if (!executionSignatureFresh(request.expiresAtMs, now)) return errorAnswer("signature_expired");
    // 6. Global admission switch.
    if (!this.admissionOn) return errorAnswer("admission_off");
    // 7. Purchase executable, session deadline far enough.
    //    The witness runs GET (X-9; the facts parser refuses any other method) in proxy TLS mode only.
    if (facts.status !== "awaiting_session" || facts.tlsMode !== "proxy") return errorAnswer("purchase_not_executable");
    if (facts.deadlines.sessionBy - now < MIN_SESSION_MS) return errorAnswer("deadline_too_close");
    // 8. Order and intent of this purchase.
    if (request.orderId !== facts.orderId || request.intentSha256 !== facts.intentSha256) return errorAnswer("order_mismatch");
    // 9. The payer: the EIP-191 signer of the 7.3 text the GATEWAY builds, equal to the purchase's inbound payer.
    //    A purchase without a recorded payer (bought before T3b) is refused, never matched against anything else.
    if (facts.payer === undefined) return errorAnswer("final_order_unavailable");
    let signer: string;
    try {
      signer = getAddress(await recoverMessageAddress({ message: executionRequestTextOf(request, this.#config.origin), signature: request.payerSignature as `0x${string}` }));
    } catch {
      return errorAnswer("payer_mismatch");
    }
    if (signer !== getAddress(facts.payer)) return errorAnswer("payer_mismatch");
    // 9a. A restricted profile (requester-executor design 14.4): a NEW execution only for a payer on the allow-list,
    //     answered as when admission is off. An additional condition, on the trusted facts and the payer just
    //     established; after step 4, so an existing execution is still returned, and never consulted on retrieval.
    if (this.#restrictedProfiles.includes(facts.profileId) && !this.#payers.includes(signer)) {
      this.#log("execution_refused_restricted", { key: recordKey(request.paymentId).slice(0, 16) });
      return errorAnswer("admission_off");
    }
    // 10. The final order from S's own purchase state, compared by digest; fail closed when unavailable.
    const order = this.#finalOrderOf(facts);
    if (order === undefined) return errorAnswer("final_order_unavailable");
    if (order.sha256 !== request.finalOrderSha256) return errorAnswer("final_order_mismatch");
    // (The bytes are dropped here; the session re-acquires them, 4.4.)
    // 11. Capacity: the caller's slot (bound to principal, profile, request id) or a free unit.
    let ticket: string;
    if (request.slotId !== undefined) {
      const slot = this.#slots.peek(request.slotId, now);
      if (slot === undefined || slot.principalId !== principalId || slot.profileId !== facts.profileId || slot.requestId !== facts.requestId) return errorAnswer("slot_mismatch");
      ticket = this.#slots.consume(request.slotId)!.ticket;
    } else {
      const reserved = scheduler.reserve("witness");
      if (reserved === "full") return errorAnswer("no_capacity", { retryAfterMs: 30_000 });
      ticket = reserved.ticket;
    }
    // 12. Publish the record (single file, atomic), then hand the ticket's job to the scheduler.
    const record: ExecutionRecord = {
      version: RECORD_VERSION,
      paymentId: request.paymentId,
      state: "admitted",
      idempotencyKey: request.idempotencyKey,
      finalOrderSha256: request.finalOrderSha256,
      orderId: facts.orderId,
      intentSha256: facts.intentSha256,
      sessionBy: facts.deadlines.sessionBy,
      ticket,
      createdAtMs: now,
    };
    try {
      store.write(record);
    } catch (error) {
      if (error instanceof PublishUncertain) {
        // The record may be visible and may survive: it is neither "nothing published" nor a usable admission.
        // Stop; restart recovery finds the record (or not) and decides. R's GET then answers authoritatively.
        this.#held.set(request.paymentId, ticket);
        this.#fatal("store_durability_unknown");
        return errorAnswer("admission_off");
      }
      // Nothing was published: the unit goes back, no signature is marked used, the caller may retry.
      scheduler.release(ticket);
      throw error;
    }
    this.#held.set(request.paymentId, ticket);
    this.#callers.set(request.paymentId, caller);
    // The purchase's one claim is taken: a registered grant of it is no longer open (accounting in memory only).
    this.#grantClaimed(request.paymentId);
    scheduler.enqueue(ticket, () => this.#runExecution(request.paymentId));
    this.#log("admitted", { key: recordKey(request.paymentId).slice(0, 16) });
    return { status: 202, body: this.#view(record) };
  }

  /** The canonical final order from the facts read, checked against the purchase's order id and target. */
  #finalOrderOf(facts: PurchaseFacts): { readonly bytes: Buffer; readonly sha256: string } | undefined {
    if (facts.finalOrderB64 === undefined) return undefined;
    const raw = decodeCanonicalBase64(facts.finalOrderB64, MAX_FINAL_ORDER_BYTES);
    if (raw === undefined) return undefined;
    const canonical = canonicalFinalOrder(raw, "exact");
    if (!canonical.ok) return undefined;
    const { order } = canonical.value;
    if (order.order_id !== facts.orderId || order.target.host !== facts.target.host || order.target.path !== facts.target.path || order.target.port !== facts.target.port) return undefined;
    return { bytes: canonical.value.bytes, sha256: canonical.value.sha256 };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GET /v1/executions/{paymentId}
  // ---------------------------------------------------------------------------------------------------------------

  async getExecution(paymentId: string, headers: RequestHeaders, ip: string): Promise<Answer> {
    if (!ID.test(paymentId)) return errorAnswer("bad_request");
    const caller = callerOf(headers, true) as Caller | undefined;
    if (caller === undefined) return errorAnswer("unauthorized");
    const limited = this.#getLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], this.#now());
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    let owns: boolean;
    try {
      owns = await this.#deps.facts.owns(paymentId, caller);
    } catch (error) {
      this.#log("router_facts_unavailable", { code: error instanceof RouterFactsUnavailable ? error.code : "error" });
      return errorAnswer("final_order_unavailable");
    }
    if (!owns) return errorAnswer("purchase_not_found");
    const record = this.#deps.store.read(paymentId);
    // Authoritative: the caller owns the purchase and no record is published (5.2, 6.1).
    if (record === undefined) return errorAnswer("execution_not_found");
    this.#attachCaller(record, caller);
    return { status: 200, body: this.#view(record) };
  }

  /**
   * T3b's facts read is authorized by the CALLER's principal, token and owner key, and the gateway never stores those
   * (they are capabilities). So an `admitted` record recovered after a restart waits, holding its ticket, until its
   * owner's next authenticated POST or GET (R polls with GET, 6.1); then it is queued with those credentials, kept in
   * memory only. Past its session deadline it expires instead (`expireAwaiting`).
   */
  #attachCaller(record: ExecutionRecord, caller: Caller): void {
    if (record.state !== "admitted" || !this.#awaiting.has(record.paymentId) || this.#fatalReason !== undefined) return;
    const ticket = this.#held.get(record.paymentId);
    if (ticket === undefined) return;
    this.#awaiting.delete(record.paymentId);
    this.#callers.set(record.paymentId, caller);
    this.#deps.scheduler.enqueue(ticket, () => this.#runExecution(record.paymentId));
  }

  /** Recovered `admitted` records no owner came back for before the session deadline: `expired`, ticket released. */
  expireAwaiting(): void {
    const now = this.#now();
    for (const paymentId of [...this.#awaiting]) {
      const record = this.#deps.store.read(paymentId);
      if (record === undefined || record.state !== "admitted") {
        this.#awaiting.delete(paymentId);
        continue;
      }
      if (record.sessionBy - now < MIN_SESSION_MS) {
        this.#awaiting.delete(paymentId);
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // POST /v1/execution-slots (4.5, cut-able)
  // ---------------------------------------------------------------------------------------------------------------

  postSlot(body: Uint8Array, headers: RequestHeaders, ip: string): Answer {
    const json = parseJsonBody(body, MAX_GATEWAY_BODY_BYTES);
    if (!json.ok) return errorAnswer(json.reason === "body_too_large" ? "body_too_large" : "bad_request");
    const parsed = parseExecutionSlotRequest(json.value);
    if (!parsed.ok) return errorAnswer("bad_request");
    const caller = callerOf(headers, false);
    const principals = this.#config.slotPrincipals ?? {};
    const expected = caller === undefined ? undefined : principals[caller.principalId];
    if (caller === undefined || expected === undefined || Object.hasOwn(principals, caller.principalId) === false) return errorAnswer("unauthorized");
    if (!slotTokenMatches(caller.token, expected)) return errorAnswer("unauthorized");
    const now = this.#now();
    const limited = this.#postLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], now);
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    if (!this.admissionOn) return errorAnswer("admission_off");
    if (this.#slots.hasOutstanding(caller.principalId, now)) return errorAnswer("no_capacity", { retryAfterMs: 10_000 });
    const reserved = this.#deps.scheduler.reserve("witness");
    if (reserved === "full") return errorAnswer("no_capacity", { retryAfterMs: 30_000 });
    const slot = this.#slots.add({ principalId: caller.principalId, profileId: parsed.value.profileId, requestId: parsed.value.requestId, ticket: reserved.ticket, expiresAtMs: now + (this.#config.slotTtlMs ?? 180_000) });
    return { status: 201, body: { slotId: slot.slotId, expiresAtMs: slot.expiresAtMs } };
  }

  /** Releases the tickets of expired slots (called by `startMaintenance` and by tests). */
  sweepSlots(): void {
    this.#slots.sweep(this.#now());
  }

  /**
   * Periodic upkeep while running: slot expiry every 5 s, retention (4.7) every `retentionEveryMs` (default hourly).
   * Returns the function that stops it. Whoever mounts the gateway (standalone server or the live service) calls it.
   */
  startMaintenance(retentionEveryMs = 3_600_000): () => void {
    const slots = setInterval(() => {
      this.sweepSlots();
      this.sweepGrants();
      if (this.#fatalReason !== undefined) return;
      try {
        this.expireAwaiting();
      } catch {
        this.#fatal("store_durability_unknown");
      }
    }, 5_000);
    const retention = setInterval(() => {
      if (this.#fatalReason !== undefined) return;
      try {
        this.evict();
      } catch {
        this.#fatal("store_durability_unknown");
      }
    }, retentionEveryMs);
    slots.unref();
    retention.unref();
    return () => {
      clearInterval(slots);
      clearInterval(retention);
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The Verifier front: GET /v1/verifier-sessions/{paymentId} (requester-executor design 4.2, 4.3)
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Whether new Verifier sessions can be admitted at all (design 4.2 step 6): the stage is `restricted` or `on`,
   * recovery is done, nothing is wrong. At `restricted` a session still needs its payer on the allow-list.
   */
  get requesterExecutorOn(): boolean {
    return this.#stage !== "off" && this.#ready && this.#fatalReason === undefined && this.#trouble === undefined;
  }

  /** The stage in force (the pause file does not change it). */
  get requesterExecutorStage(): RequesterExecutorStage {
    return this.#stage;
  }

  /**
   * The stage, changed in a running process (tests; the deployment's switch is the environment variable and, for a
   * running service, the pause file). Attached sessions finish; views and claims are kept. `true` / `false` are
   * `on` / `off`.
   */
  setRequesterExecutor(stage: RequesterExecutorStage | boolean): void {
    this.#stage = stageOf(stage);
  }

  /** Attach requests pending authentication and session capacity units held, right now (monitoring and tests). */
  get sessionLoad(): { readonly pending: number; readonly sessions: number } {
    return { pending: this.#pending.total, sessions: this.#sessionUnits.total };
  }

  /** What the pause file says right now. Read from the file every time: nothing is cached. */
  get sessionPause(): SessionPause {
    return readSessionPause(this.#config.sessionPauseFile);
  }

  /**
   * Takes one place among the admissions in progress and reads the pause file, in ONE synchronous step. The front
   * calls it in the same turn in which an upgrade request to the session route is accepted, so a request is either
   * counted before any later read of the drain state, or sees the pause. The caller must `end()` it (passing it to
   * `attachSession` does that).
   */
  beginSessionAdmission(): SessionAdmission {
    const pause = this.sessionPause;
    this.#admissionsInProgress += 1;
    let open = true;
    return {
      pause,
      end: () => {
        if (!open) return;
        open = false;
        this.#admissionsInProgress -= 1;
      },
    };
  }

  /**
   * The drain state (design 11, O-2; `live/DEPLOY.md` "Before restarting the live service"). A session is counted
   * without a gap: it holds a capacity unit (taken at step 11b) before its admission ends, and until its record is
   * terminal. For an operator on the host only: it is served on the loopback status listener (`main.ts`), never on a
   * public route.
   */
  sessionDrainStatus(): SessionDrainStatus {
    const pause = this.sessionPause;
    const admissionsInProgress = this.#admissionsInProgress;
    const activeSessions = this.#sessionUnits.total;
    return {
      pause,
      stage: this.#stage,
      admissionsInProgress,
      activeSessions,
      drainComplete: pause === "pause" && admissionsInProgress === 0 && activeSessions === 0,
      ended: Object.fromEntries(this.#endedCounts),
      refused: Object.fromEntries(this.#refusedCounts),
    };
  }

  /** The limits of the Verifier front as enforced: the one source of `describe()` and of every check below. */
  #sessionLimits() {
    const limits = VERIFIER_SESSION_LIMITS;
    return {
      path: `${SESSION_PATH_PREFIX}{paymentId}`,
      upgrade: SESSION_UPGRADE_TOKEN,
      maxLifetimeMs: MAX_SESSION_LIFETIME_MS,
      idleMs: this.#deps.sessionIdleMs ?? SESSION_IDLE_MS,
      maxBytesEachWay: this.#config.sessionMaxBytesEachWay ?? MAX_SESSION_BYTES_EACH_WAY,
      maxBufferedBytes: MAX_SESSION_RETAINED_BYTES,
      signatureMaxAheadMs: MAX_SESSION_SIGNATURE_AHEAD_MS,
      concurrent: { total: this.#config.verifierSessions ?? limits.sessionsDefault, perAddress: limits.sessionsPerAddress, perPayer: limits.sessionsPerPayer },
      pending: { total: limits.pendingTotal, perAddress: limits.pendingPerAddress, perPrincipal: limits.pendingPerPrincipal },
      authenticationBudgetMs: this.#deps.sessionAuthBudgetMs ?? limits.authenticationBudgetMs,
      attachesPerMinute: { perAddress: limits.attachesPerMinutePerAddress, perPrincipal: limits.attachesPerMinutePerPrincipal },
    };
  }

  #sessionView(record: SessionRecord): VerifierSessionView {
    return sessionViewOf(record, { origin: this.#config.origin, routerRecipient: this.#config.routerRecipient });
  }

  /**
   * Restart recovery of the session store (design 4.3): what survived is read and handled by its actual state.
   * `closed` / `failed` are kept as they are; `attaching` / `attached` become `failed{interrupted}` (nothing is
   * re-dialed; live byte counts died with the process and are not invented); an unreadable file is kept and counted,
   * and its purchase stays claimed.
   */
  #recoverSessions(counts: Record<string, number>, now: number): void {
    const sessions = this.#sessions;
    counts["sessionTemps"] = sessions.removeTemps();
    counts["sessionsInterrupted"] = 0;
    counts["sessionsKept"] = 0;
    const { records, unreadable } = sessions.list();
    counts["sessionsUnreadable"] = unreadable.length;
    if (unreadable.length > 0) this.#log("session_records_unreadable", { count: unreadable.length });
    for (const record of records) {
      if (record.state !== "attaching" && record.state !== "attached") {
        counts["sessionsKept"]! += 1;
        continue;
      }
      const { bytes: _bytes, end: _end, endedAtMs: _endedAtMs, ...rest } = record;
      sessions.write({ ...rest, state: "failed", endedAtMs: Math.max(now, record.attachedAtMs ?? record.createdAtMs), end: { reason: "interrupted" } });
      counts["sessionsInterrupted"]! += 1;
      this.#log("session_end", { key: recordKey(record.paymentId).slice(0, 16), state: "failed", reason: "interrupted" });
    }
  }

  /**
   * The authenticated view read (design 3.6 step 8). `404 session_not_found` is authoritative: the caller owns the
   * purchase and no session record exists. While the gateway is fatal or not yet recovered, or when the record file
   * exists but cannot be read, the answer is `500 internal` — never "not found".
   */
  async getSession(paymentId: string, headers: RequestHeaders, ip: string): Promise<Answer> {
    const caller = callerOf(headers, true) as Caller | undefined;
    if (caller === undefined) return sessionRefusal("unauthorized");
    const limited = this.#getLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], this.#now());
    if (!limited.ok) return sessionRefusal("rate_limited", { retryAfterMs: limited.retryAfterMs });
    let owns: boolean;
    try {
      owns = await this.#deps.facts.owns(paymentId, caller);
    } catch (error) {
      this.#log("router_facts_unavailable", { code: error instanceof RouterFactsUnavailable ? error.code : "error" });
      return sessionRefusal("final_order_unavailable");
    }
    if (!owns) return sessionRefusal("purchase_not_found");
    if (!this.#ready || this.#fatalReason !== undefined) return sessionRefusal("internal");
    let record: SessionRecord | undefined;
    try {
      record = this.#sessions.read(paymentId);
    } catch {
      this.#log("session_record_unreadable", { key: recordKey(paymentId).slice(0, 16) });
      return sessionRefusal("internal");
    }
    if (record === undefined) return sessionRefusal("session_not_found");
    return { status: 200, body: this.#sessionView(record) };
  }

  /**
   * Admission of one attach, design 4.2 steps 2 to 12c (step 1, the raw request's validation by 3.6, is the front's;
   * the two things this method needs from it are checked again). Resolves to the connected Verifier socket, or to
   * the fixed answer. Nothing is durable before step 12a; nothing connects before the claim is durable and re-checked.
   */
  async attachSession(input: AttachSessionInput): Promise<AttachSessionResult> {
    // The pause file is checked at every admission, at its very start. An admission that began before `pause` was
    // written is in progress and completes; one that begins under `pause` is refused as when the mode is off —
    // before anything is looked up, so the answer says nothing about the purchase.
    const admission = input.admission ?? this.beginSessionAdmission();
    const outstanding: { work?: Promise<unknown> } = {};
    try {
      if (admission.pause === "pause") return this.#refuseSession("mode_off");
      return await this.#admitSession(input, outstanding);
    } finally {
      // The admission is in progress until its authentication has settled — not merely until it was answered: when
      // the budget answers first, the facts read (and whatever follows it) is still in flight, and the drain state
      // must not say otherwise. A session that was attached holds its capacity unit by now: there is never a gap.
      const end = (): void => admission.end();
      if (outstanding.work === undefined) end();
      else void outstanding.work.then(end, end);
    }
  }

  async #admitSession(input: AttachSessionInput, outstanding: { work?: Promise<unknown> }): Promise<AttachSessionResult> {
    const limits = VERIFIER_SESSION_LIMITS;
    const caller = callerOf(input.headers, true) as Caller | undefined;
    if (caller === undefined) return this.#refuseSession("unauthorized");
    const decoded = decodeSessionRequest(input.sessionRequestHeader, input.paymentId);
    if (!decoded.ok) return this.#refuseSession("session_request_invalid");
    const request = decoded.value;

    // 2. Pre-authentication bounds. None of them touches session capacity or the Verifier. No queue.
    const now = this.#now();
    const byAddress = this.#attachAddressLimiter.take([`ip:${input.ip}`], now);
    if (!byAddress.ok) return this.#refuseSession("rate_limited", { retryAfterMs: byAddress.retryAfterMs });
    const byPrincipal = this.#attachPrincipalLimiter.take([`p:${caller.principalId}`], now);
    if (!byPrincipal.ok) return this.#refuseSession("rate_limited", { retryAfterMs: byPrincipal.retryAfterMs });
    const pending = this.#pending;
    if (pending.total >= limits.pendingTotal || (pending.byAddress.get(input.ip) ?? 0) >= limits.pendingPerAddress || (pending.byPrincipal.get(caller.principalId) ?? 0) >= limits.pendingPerPrincipal) {
      return this.#refuseSession("rate_limited", { retryAfterMs: 1_000 });
    }
    pending.total += 1;
    bump(pending.byAddress, input.ip, 1);
    bump(pending.byPrincipal, caller.principalId, 1);
    let pendingHeld = true;
    const returnPending = (): void => {
      if (!pendingHeld) return;
      pendingHeld = false;
      pending.total -= 1;
      bump(pending.byAddress, input.ip, -1);
      bump(pending.byPrincipal, caller.principalId, -1);
    };

    // The cancellation flag: the budget fired, the client socket closed, or the gateway turned fatal.
    // The budget is an absolute deadline on the monotonic clock, counted from the end of the header block when the
    // front says when that was. It is enforced twice: by the timer, and by the elapsed time at every check (a timer
    // that fires late on a busy loop cannot let an over-budget authentication through).
    const budgetMs = this.#deps.sessionAuthBudgetMs ?? limits.authenticationBudgetMs;
    const startedAt = performance.now();
    const receivedAt = input.receivedAt !== undefined && Number.isFinite(input.receivedAt) && input.receivedAt <= startedAt ? input.receivedAt : startedAt;
    const budgetDeadline = receivedAt + budgetMs;
    let budgetFired = false;
    let budgetStopped = false;
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"budget">((resolve) => {
      budgetTimer = setTimeout(
        () => {
          budgetFired = true;
          resolve("budget");
        },
        Math.max(0, budgetDeadline - startedAt),
      );
    });
    const attempt: SessionAttempt = {
      request,
      caller,
      input,
      cancelled: () => budgetFired || (!budgetStopped && performance.now() >= budgetDeadline) || this.#fatalReason !== undefined || input.cancelled(),
      stopBudget: () => {
        budgetStopped = true;
        clearTimeout(budgetTimer);
      },
      returnPending,
    };
    const work = this.#authenticateSession(attempt);
    outstanding.work = work;
    // After the budget has answered, whatever the late authentication resolves or rejects to is discarded.
    work.catch(() => undefined);
    try {
      const first = await Promise.race([work, budget]);
      if (first !== "budget") return first;
      this.#log("session_authentication_budget", { key: recordKey(request.paymentId).slice(0, 16) });
      return this.#refuseSession("final_order_unavailable");
    } catch {
      // Never the error itself: it may name a path.
      this.#log("session_error", { key: recordKey(request.paymentId).slice(0, 16) });
      return this.#refuseSession("internal");
    } finally {
      clearTimeout(budgetTimer);
      returnPending();
    }
  }

  #refuseSession(code: SessionError, extra: { readonly retryAfterMs?: number; readonly view?: VerifierSessionView } = {}): { readonly ok: false; readonly answer: Answer } {
    this.#log("session_refused", { code });
    this.#refusedCounts.set(code, (this.#refusedCounts.get(code) ?? 0) + 1);
    return { ok: false, answer: sessionRefusal(code, extra) };
  }

  /** The answer of an attach found cancelled. It reaches nobody (the budget answered, or the client is gone) unless fatal. */
  #cancelledSession(): { readonly ok: false; readonly answer: Answer } {
    return this.#refuseSession(this.#fatalReason !== undefined ? "mode_off" : "final_order_unavailable");
  }

  /** Step 3, then steps 4 to 12c under the purchase's mutex. */
  async #authenticateSession(attempt: SessionAttempt): Promise<AttachSessionResult> {
    const { request, caller } = attempt;
    if (!this.#ready) return this.#refuseSession("mode_off");
    // 3. Ownership through the Router's own purchase-read rule; unknown and unauthorized alike.
    let facts: PurchaseFacts | "not_found" | "refused";
    try {
      facts = await this.#deps.facts.purchase(request.paymentId, caller);
    } catch (error) {
      const code = error instanceof RouterFactsUnavailable ? error.code : "error";
      this.#log("router_facts_unavailable", { code });
      // Owned but not executable: step 4 is still evaluated first (an existing record is still reported).
      if (!OWNED_REFUSALS.has(code)) return attempt.cancelled() ? this.#cancelledSession() : this.#refuseSession("final_order_unavailable");
      facts = "refused";
    }
    if (attempt.cancelled()) return this.#cancelledSession();
    if (facts === "not_found" || (facts !== "refused" && facts.paymentId !== request.paymentId)) return this.#refuseSession("purchase_not_found");
    const owned = facts;
    return this.#withLock(request.paymentId, () => this.#claimSession(attempt, owned));
  }

  /** Steps 4 to 12c. Runs under the same per-purchase mutex as `#admit`. */
  async #claimSession(attempt: SessionAttempt, facts: PurchaseFacts | "refused"): Promise<AttachSessionResult> {
    const { request, input } = attempt;
    const limits = VERIFIER_SESSION_LIMITS;
    const key = recordKey(request.paymentId).slice(0, 16);
    // The wait for the mutex was an awaited step. A fatal stop while waiting: refused, nothing started.
    if (attempt.cancelled()) return this.#cancelledSession();
    // 4. One claim per purchase (M-3): an execution or a session holds it. A record file that cannot be read is a
    //    claim as well: refused, never admitted.
    let execution: ExecutionRecord | undefined;
    let session: SessionRecord | undefined;
    try {
      execution = this.#deps.store.read(request.paymentId);
      session = this.#sessions.read(request.paymentId);
    } catch {
      this.#log("session_record_unreadable", { key });
      return this.#refuseSession("mode_off");
    }
    if (execution !== undefined) return this.#refuseSession("execution_exists");
    if (session !== undefined) return this.#refuseSession("session_exists", { view: this.#sessionView(session) });
    if (facts === "refused") return this.#refuseSession("final_order_unavailable");
    // 5. The payer's signature not expired, at most 120 s ahead.
    if (!sessionSignatureFresh(request.expiresAtMs, this.#now())) return this.#refuseSession("signature_expired");
    // 6. The mode's stage: `off` refuses here. Restricted membership — an ADDITIONAL condition, never a substitute for
    //    authentication — is checked after step 9, on the payer established there and on the trusted facts.
    if (!this.requesterExecutorOn) return this.#refuseSession("mode_off");
    // 7. Purchase executable, proxy TLS mode, session deadline far enough.
    if (facts.status !== "awaiting_session" || facts.tlsMode !== "proxy") return this.#refuseSession("purchase_not_executable");
    if (facts.deadlines.sessionBy - this.#now() < MIN_ATTACH_MS) return this.#refuseSession("deadline_too_close");
    // 8. Order and intent of this purchase.
    if (request.orderId !== facts.orderId || request.intentSha256 !== facts.intentSha256) return this.#refuseSession("order_mismatch");
    // 9. The EIP-191 signer of the 3.1 text the GATEWAY builds = the purchase's recorded inbound payer.
    if (facts.payer === undefined) return this.#refuseSession("final_order_unavailable");
    let payer: string;
    let signer: string;
    try {
      payer = getAddress(facts.payer);
      signer = getAddress(await recoverMessageAddress({ message: sessionRequestTextOf(request, this.#config.origin), signature: request.payerSignature as `0x${string}` }));
    } catch {
      return attempt.cancelled() ? this.#cancelledSession() : this.#refuseSession("payer_mismatch");
    }
    if (attempt.cancelled()) return this.#cancelledSession();
    if (signer !== payer) return this.#refuseSession("payer_mismatch");
    // 6 (membership). Required when the mode is restricted OR the purchase's profile is a restricted one; then the
    //    payer must be on the one allow-list, else the same answer as when the mode is off. New sessions only: step
    //    4 came first, and the view read never consults the list.
    if ((this.#stage === "restricted" || this.#restrictedProfiles.includes(facts.profileId)) && !this.#payers.includes(payer)) return this.#refuseSession("mode_off");
    // 10. The final order from S's own purchase state, compared by digest; fail closed when unavailable.
    const order = this.#finalOrderOf(facts);
    if (order === undefined) return this.#refuseSession("final_order_unavailable");
    if (order.sha256 !== request.finalOrderSha256) return this.#refuseSession("final_order_mismatch");
    // 11. The dial target: only the facts' address, and only a loopback one (F-3). The request has no field for it.
    const verifierAddress = facts.verifierAddress;
    if (!isLoopbackVerifier(verifierAddress)) return this.#refuseSession("final_order_unavailable");
    // 11a. Deadlines again: authentication awaited the Router.
    const { sessionBy, credentialExpiresAt } = facts.deadlines;
    const marginsHold = (at: number): boolean => sessionBy - at >= MIN_DIAL_MS && credentialExpiresAt - at >= MIN_DIAL_MS;
    if (!marginsHold(this.#now())) return this.#refuseSession("deadline_too_close");

    // 11b. Capacity, atomically: no await between the check and the increments. Cancellation first.
    if (attempt.cancelled()) return this.#cancelledSession();
    const units = this.#sessionUnits;
    const concurrent = this.#sessionLimits().concurrent;
    if (units.total >= concurrent.total || (units.byAddress.get(input.ip) ?? 0) >= concurrent.perAddress || (units.byPayer.get(payer) ?? 0) >= concurrent.perPayer) {
      return this.#refuseSession("no_capacity", { retryAfterMs: 10_000 });
    }
    units.total += 1;
    bump(units.byAddress, input.ip, 1);
    bump(units.byPayer, payer, 1);
    let capacityHeld = true;
    const releaseCapacity = (): void => {
      if (!capacityHeld) return;
      capacityHeld = false;
      units.total -= 1;
      bump(units.byAddress, input.ip, -1);
      bump(units.byPayer, payer, -1);
    };
    // Authentication is over: the budget no longer applies (the dial has its own timeout).
    attempt.stopBudget();

    let verifier: net.Socket | undefined;
    let handedOver = false;
    try {
      // 12a. The claim. Cancellation first; then the pending unit goes back and the record is published.
      if (attempt.cancelled()) return this.#cancelledSession();
      attempt.returnPending();
      const claimed: SessionRecord = { version: SESSION_RECORD_VERSION, paymentId: request.paymentId, nonce: request.nonce, finalOrderSha256: request.finalOrderSha256, state: "attaching", createdAtMs: this.#now() };
      try {
        this.#sessions.write(claimed);
      } catch (error) {
        if (error instanceof PublishUncertain) {
          // Visible, durability unknown: neither "no claim" nor a usable one. Stop; recovery reads what survived.
          this.#fatal("store_durability_unknown");
          return { ok: false, answer: ATTACH_DESTROYED };
        }
        // Before the rename: nothing was published and the temp file is gone. Not fatal; no claim exists.
        this.#log("session_claim_not_published", { key });
        return this.#refuseSession("internal");
      }
      this.#log("session_claimed", { key });
      // The purchase's one claim is taken: a registered grant of it is no longer open (accounting in memory only).
      this.#grantClaimed(request.paymentId);

      // 12b. After the durable publication, immediately before dialing. A failure keeps the claim and dials nothing.
      const at = this.#now();
      if (request.expiresAtMs <= at || !marginsHold(at) || !input.clientAlive() || attempt.cancelled()) {
        if (!this.#endSession(claimed, "lapsed_before_dial")) return { ok: false, answer: ATTACH_DESTROYED };
        return this.#refuseSession("claim_lapsed");
      }

      // 12c. The one connection to the Verifier.
      try {
        verifier = await this.#dialVerifier(verifierAddress);
      } catch {
        if (!this.#endSession(claimed, "verifier_unreachable")) return { ok: false, answer: ATTACH_DESTROYED };
        return this.#refuseSession("verifier_unreachable");
      }
      // Until the front takes it over, an error on this socket must not be an unhandled event.
      verifier.on("error", () => undefined);
      // A fatal stop while dialing: the accept is consumed, the record stays `attaching` for recovery.
      if (this.#fatalReason !== undefined) return { ok: false, answer: ATTACH_DESTROYED };
      const attached: SessionRecord = { ...claimed, state: "attached", attachedAtMs: Math.max(this.#now(), claimed.createdAtMs) };
      try {
        this.#sessions.write(attached);
      } catch {
        // Either state may be what survives. Fatal; both sockets go, no 101.
        this.#fatal("store_durability_unknown");
        return { ok: false, answer: ATTACH_DESTROYED };
      }
      this.#log("session_attached", { key });
      let ended = false;
      const dialed = verifier;
      handedOver = true;
      const enforced = this.#sessionLimits();
      return {
        ok: true,
        nonce: request.nonce,
        verifier: dialed,
        sessionBy,
        maxLifetimeMs: enforced.maxLifetimeMs,
        idleMs: enforced.idleMs,
        maxBytesEachWay: enforced.maxBytesEachWay,
        releaseCapacity,
        onEnd: (reason, bytes) => {
          if (ended) return;
          ended = true;
          try {
            dialed.destroy();
            this.#endSession(attached, reason, bytes);
          } finally {
            releaseCapacity();
          }
        },
      };
    } finally {
      // Every exit that does not hand the session to the front: the Verifier socket (if any) and the units go back,
      // whatever the store did.
      if (!handedOver) {
        verifier?.destroy();
        releaseCapacity();
      }
    }
  }

  /**
   * The dial of step 12c with its connect timeout. The production dial cancels its own socket at the timeout; for an
   * injected dial, which cannot be cancelled from here, a connection that arrives after the timeout is destroyed.
   */
  async #dialVerifier(address: string): Promise<net.Socket> {
    const injected = this.#deps.dialVerifier;
    if (injected === undefined) {
      const socket = await dialVerifierSocket(address, VERIFIER_SESSION_LIMITS.dialTimeoutMs);
      socket.setNoDelay(true);
      return socket;
    }
    const dial = injected;
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connecting = dial(address);
    connecting.then(
      (socket) => {
        if (late) socket.destroy();
      },
      () => undefined,
    );
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        late = true;
        reject(new Error("verifier dial timeout"));
      }, VERIFIER_SESSION_LIMITS.dialTimeoutMs);
    });
    try {
      const socket = await Promise.race([connecting, timeout]);
      socket.setNoDelay(true);
      return socket;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Writes a session's terminal record (design 3.5's combinations). Returns false when the record could not be made
   * terminal here: the gateway is (or thereby turns) fatal, and restart recovery decides from what survived. Never
   * throws. Byte counts are written only for a session that had been attached, and only as counted by the front.
   */
  #endSession(record: SessionRecord, reason: SessionEndReason, bytes?: { readonly toVerifier: number; readonly fromVerifier: number }): boolean {
    if (this.#fatalReason !== undefined) return false;
    const key = recordKey(record.paymentId).slice(0, 16);
    const wasAttached = record.attachedAtMs !== undefined;
    const counts = { toVerifier: bytes?.toVerifier ?? 0, fromVerifier: bytes?.fromVerifier ?? 0 };
    const countsValid = [counts.toVerifier, counts.fromVerifier].every((count) => Number.isSafeInteger(count) && count >= 0 && count <= MAX_SESSION_BYTES_EACH_WAY);
    // A reason that does not fit what happened (a closed reason without an attach, a pre-dial reason after one) is
    // recorded as `internal_error`, never forced into a combination the view rules refuse.
    const fits = SESSION_CLOSED_REASONS.includes(reason) ? wasAttached : reason === "internal_error" || reason === "interrupted" || !wasAttached;
    const recorded: SessionEndReason = fits ? reason : "internal_error";
    if (wasAttached && recorded !== "interrupted" && !countsValid) {
      // Counts the contract cannot carry are not clamped into a value nobody measured: recovery records `interrupted`.
      this.#fatal("session_record_invalid");
      return false;
    }
    const next: SessionRecord = {
      ...record,
      state: SESSION_CLOSED_REASONS.includes(recorded) ? "closed" : "failed",
      endedAtMs: Math.max(this.#now(), record.attachedAtMs ?? record.createdAtMs),
      end: { reason: recorded },
      ...(wasAttached && recorded !== "interrupted" ? { bytes: counts } : {}),
    };
    try {
      this.#sessions.write(next);
    } catch {
      // The previous state is durable, or the terminal one may survive instead: recovery reads what is there.
      this.#fatal("store_durability_unknown");
      return false;
    }
    this.#endedCounts.set(recorded, (this.#endedCounts.get(recorded) ?? 0) + 1);
    this.#log("session_end", { key, state: next.state, reason: recorded, toVerifier: next.bytes?.toVerifier ?? 0, fromVerifier: next.bytes?.fromVerifier ?? 0, durationMs: next.endedAtMs! - record.createdAtMs });
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The worker-executor mode (specs/worker-executor-design.md 3.3, 3.4, 5): registration, the grant view, and the
  // grantee's attach. The payer's attach above is not changed by any of this; the two paths share the per-purchase
  // mutex, the session store (one record per purchase = one claim), the pre-authentication pools and the session
  // capacity units.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Whether NEW registrations and NEW grantee attaches can be admitted at all (design 5.1 step 6, 5.3 step G6): the
   * stage is `restricted` or `on`, the gateway is not stopping, the registration store is usable, recovery is done,
   * nothing is wrong. At `restricted` a registration or attach still needs its payer on the allow-list. This is the
   * EFFECTIVE state `describe()` publishes: the mode is offered only while this is true (and no pause file is in place).
   */
  get workerExecutorOn(): boolean {
    return this.#workerStage !== "off" && !this.#grantStopping && this.#grants !== undefined && this.#grantTrouble === undefined && this.#ready && this.#fatalReason === undefined && this.#trouble === undefined;
  }

  /** The worker-executor stage in force (the pause file does not change it). */
  get workerExecutorStage(): WorkerExecutorStage {
    return this.#workerStage;
  }

  /**
   * The worker-executor stage, changed in a running process (tests; the deployment's switch is the environment
   * variable, read at start, and, for a running service, the pause file). Attached grantee sessions finish;
   * registrations, their retrieval and the grant view are kept. `true` / `false` are `on` / `off`.
   */
  setWorkerExecutor(stage: WorkerExecutorStage | boolean): void {
    this.#workerStage = workerStageOf(stage);
  }

  /**
   * Restricted acceptance of the worker-executor mode (design 5.5, WF-7, WDD-9), on the PAYER the Router's facts name:
   * a NEW registration or grantee attach needs that payer on the one allow-list when the stage is `restricted` OR the
   * purchase's profile is a restricted one. An additional condition, applied after authentication and after the
   * existing-record checks; never to a retrieval, a view or a stream already admitted. The grantee needs no listing.
   */
  #grantMembershipMissing(payer: string, profileId: string): boolean {
    return (this.#workerStage === "restricted" || this.#restrictedProfiles.includes(profileId)) && !this.#payers.includes(payer);
  }

  /**
   * The published limits of the worker-executor mode (design 5.4: `verifierGrants`), built from the objects the
   * checks read — the grant limits' `published()` (the per-payer and per-grantee-key values every charge reads) and
   * `#sessionLimits()` (the pools shared with payer attaches: the per-address and per-principal rates, the session
   * units per payer, per address and in total) — and the protocol's path, token and grant horizon. One source.
   */
  #grantLimitsPublished() {
    const sessions = this.#sessionLimits();
    const grants = this.#grantLimits.published();
    return {
      registerPath: GRANT_PATH,
      sessionPath: `${GRANT_PATH}/{paymentId}/session`,
      upgrade: GRANT_UPGRADE_TOKEN,
      grantMaxAheadMs: MAX_GRANT_AHEAD_MS,
      registrationsPerMinute: { perAddress: sessions.attachesPerMinute.perAddress, perPrincipal: sessions.attachesPerMinute.perPrincipal, perPayer: grants.registrationsPerMinute.perPayer, perGranteeKey: grants.registrationsPerMinute.perGranteeKey },
      openRegistrations: { perPayer: grants.openRegistrations.perPayer, perGranteeKey: grants.openRegistrations.perGranteeKey },
      attachesPerMinute: { perAddress: sessions.attachesPerMinute.perAddress, perGranteeKey: grants.attachesPerMinute.perGranteeKey },
      concurrent: { perGranteeKey: grants.concurrent.perGranteeKey, perPayer: sessions.concurrent.perPayer, perAddress: sessions.concurrent.perAddress, total: sessions.concurrent.total },
    };
  }

  /**
   * Why the registration store is not in use by this process (`grant_store_unavailable`: it could not be opened;
   * `grant_recovery_failed`: what is on disk could not be taken into account), or `undefined`. While it is set the
   * mode is off and every grant route fails closed; nothing else of the gateway depends on it.
   */
  get grantTrouble(): string | undefined {
    return this.#grantTrouble;
  }

  /** The per-payer and per-grantee-key limits as enforced (design 5.4): the object every charge below reads. */
  get grantLimitValues(): GrantLimitValues {
    return this.#grantLimits.published();
  }

  /**
   * What the mode holds right now (monitoring and tests; counts only): purchases whose owner credentials are in
   * memory, registrations counted as open, grantee sessions holding their key's unit.
   */
  get grantLoad(): { readonly credentials: number; readonly openRegistrations: number; readonly granteeSessions: number } {
    this.sweepGrants();
    const load = this.#grantLimits.load();
    return { credentials: this.#grantCallers.size, openRegistrations: load.openRegistrations, granteeSessions: load.granteeSessions };
  }

  /**
   * Drops what a grant's expiry ends: the owner's credentials kept for its grantee's attach, and the note of its
   * open registration (the limits release that by their own clock). Called at the start of every grant request and
   * by `startMaintenance`, so a credential outlives its grant's expiry by at most the maintenance period.
   */
  sweepGrants(): void {
    const now = this.#now();
    for (const [paymentId, held] of this.#grantCallers) if (held.expiresAtMs <= now) this.#grantCallers.delete(paymentId);
    for (const [paymentId, open] of this.#openGrants) if (open.expiresAtMs <= now) this.#openGrants.delete(paymentId);
  }

  /**
   * The purchase's one claim was taken — by a payer attach, a grantee attach or `POST /v1/executions`. Its registered
   * grant, if any, is no longer open (the payer's and the grantee key's open-registration counts go back), and the
   * owner's credentials kept for a grantee attach are dropped: no later attach can be admitted. Memory only; reads
   * no store; never throws (the three callers' own behaviour must not depend on it).
   */
  #grantClaimed(paymentId: string): void {
    this.#grantCallers.delete(paymentId);
    const open = this.#openGrants.get(paymentId);
    if (open === undefined) return;
    this.#openGrants.delete(paymentId);
    try {
      this.#grantLimits.closeRegistration(open.payer, open.grantee, paymentId);
    } catch {
      // Accounting only: an entry the limits could not release is released by its expiry.
    }
  }

  /**
   * Restart recovery of the registration store (design 5.2, 5.5; tasks 10 "From WS0"): temp files removed; what
   * survived is listed; an unreadable file is kept and counted (its purchase's grant paths fail closed on every
   * read); every registration that is unclaimed and not lapsed is counted as open again. The owners' credentials do
   * NOT come back: they were in memory only, so a grantee attach of a registration from before the restart is
   * answered `503 final_order_unavailable` (design 5.2). If the store cannot be listed, or the limits cannot take
   * what is on disk (a clock that went back), the mode is off for this process; nothing else is affected.
   */
  #recoverGrants(counts: Record<string, number>, now: number): void {
    counts["grantTemps"] = 0;
    counts["grantsOpen"] = 0;
    counts["grantsKept"] = 0;
    counts["grantsUnreadable"] = 0;
    const grants = this.#grants;
    if (grants === undefined) {
      // In the start log, by its fixed name: the mode is off, the rest of the service runs.
      this.#grantTrouble ??= "grant_store_unavailable";
      this.#log("grant_mode_off", { reason: this.#grantTrouble });
      return;
    }
    try {
      counts["grantTemps"] = grants.removeTemps();
      const { records, unreadable } = grants.list();
      counts["grantsUnreadable"] = unreadable.length;
      if (unreadable.length > 0) this.#log("grant_records_unreadable", { count: unreadable.length });
      for (const record of records) {
        let open = record.expiresAtMs > now;
        if (open) {
          try {
            open = this.#deps.store.read(record.paymentId) === undefined && this.#sessions.read(record.paymentId) === undefined;
          } catch {
            // A claim record that cannot be read is a claim.
            open = false;
          }
        }
        if (open && this.#grantLimits.restoreRegistration(record.payer, record.grantee, { paymentId: record.paymentId, expiresAtMs: record.expiresAtMs })) {
          this.#openGrants.set(record.paymentId, { payer: record.payer, grantee: record.grantee, expiresAtMs: record.expiresAtMs });
          counts["grantsOpen"]! += 1;
        } else {
          counts["grantsKept"]! += 1;
        }
      }
    } catch {
      this.#grantTrouble = "grant_recovery_failed";
      this.#log("grant_recovery_failed");
      this.#log("grant_mode_off", { reason: this.#grantTrouble });
    }
  }

  #refuseGrant(code: GrantError, extra: { readonly retryAfterMs?: number; readonly view?: GrantView } = {}): Answer {
    this.#log("grant_refused", { code });
    return grantRefusal(code, extra);
  }

  #refuseGrantee(code: GrantError, extra: { readonly retryAfterMs?: number } = {}): { readonly ok: false; readonly answer: Answer } {
    this.#log("grant_attach_refused", { code });
    this.#refusedCounts.set(code, (this.#refusedCounts.get(code) ?? 0) + 1);
    return { ok: false, answer: grantRefusal(code, extra) };
  }

  /**
   * The pre-authentication bounds of design 5.1 step 2 and 5.3 step G2 — the SAME pools as a payer attach's step 2
   * (design 5.4): the attach rate per address, the rate per claimed principal (a registration has one, a grantee
   * attach has none), the pending-authentication units, and the authentication budget. Nothing here touches session
   * capacity, a store or the Router. A refusal has charged the address (and, when it got that far, the principal)
   * and nothing else.
   */
  #grantBounds(ip: string, principalId: string | undefined, receivedAt: number | undefined, clientGone: () => boolean): ({ readonly ok: true } & GrantBounds) | { readonly ok: false; readonly retryAfterMs: number } {
    const limits = VERIFIER_SESSION_LIMITS;
    const now = this.#now();
    const byAddress = this.#attachAddressLimiter.take([`ip:${ip}`], now);
    if (!byAddress.ok) return { ok: false, retryAfterMs: byAddress.retryAfterMs };
    if (principalId !== undefined) {
      const byPrincipal = this.#attachPrincipalLimiter.take([`p:${principalId}`], now);
      if (!byPrincipal.ok) return { ok: false, retryAfterMs: byPrincipal.retryAfterMs };
    }
    const pending = this.#pending;
    if (pending.total >= limits.pendingTotal || (pending.byAddress.get(ip) ?? 0) >= limits.pendingPerAddress || (principalId !== undefined && (pending.byPrincipal.get(principalId) ?? 0) >= limits.pendingPerPrincipal)) {
      return { ok: false, retryAfterMs: 1_000 };
    }
    pending.total += 1;
    bump(pending.byAddress, ip, 1);
    if (principalId !== undefined) bump(pending.byPrincipal, principalId, 1);
    let pendingHeld = true;
    const returnPending = (): void => {
      if (!pendingHeld) return;
      pendingHeld = false;
      pending.total -= 1;
      bump(pending.byAddress, ip, -1);
      if (principalId !== undefined) bump(pending.byPrincipal, principalId, -1);
    };
    // The budget, exactly as a payer attach's: an absolute deadline on the monotonic clock, enforced by the timer and
    // by the elapsed time at every check.
    const budgetMs = this.#deps.sessionAuthBudgetMs ?? limits.authenticationBudgetMs;
    const startedAt = performance.now();
    const from = receivedAt !== undefined && Number.isFinite(receivedAt) && receivedAt <= startedAt ? receivedAt : startedAt;
    const budgetDeadline = from + budgetMs;
    let budgetFired = false;
    let budgetStopped = false;
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<"budget">((resolve) => {
      budgetTimer = setTimeout(
        () => {
          budgetFired = true;
          resolve("budget");
        },
        Math.max(0, budgetDeadline - startedAt),
      );
    });
    return {
      ok: true,
      cancelled: () => budgetFired || (!budgetStopped && performance.now() >= budgetDeadline) || this.#fatalReason !== undefined || clientGone(),
      budget,
      overBudget: () => budgetFired || (!budgetStopped && performance.now() >= budgetDeadline),
      stopBudget: () => {
        budgetStopped = true;
        clearTimeout(budgetTimer);
      },
      returnPending,
      done: () => {
        clearTimeout(budgetTimer);
        returnPending();
      },
    };
  }

  /**
   * The grant view of a registration (design 3.3): the registration, and whichever path took the purchase's one
   * claim, read from the claim's own record — the grant digest and the attaching key of a grantee claim are the
   * SESSION record's, never copied from the registration. Throws when a claim record cannot be read, when two claims
   * exist, or when the result is not a view the protocol's own parser accepts (for example a session record older
   * than the registration, after a clock that went back): the caller answers a fault, never "no claim".
   */
  #grantView(registration: GrantRegistration): GrantView {
    const execution = this.#deps.store.read(registration.paymentId);
    const session = this.#sessions.read(registration.paymentId);
    if (execution !== undefined && session !== undefined) throw new Error("two claims");
    let claim: GrantView["claim"];
    if (session !== undefined) {
      const state = {
        state: session.state,
        ...(session.attachedAtMs === undefined ? {} : { attachedAtMs: session.attachedAtMs }),
        ...(session.endedAtMs === undefined ? {} : { endedAtMs: session.endedAtMs }),
        ...(session.bytes === undefined ? {} : { bytes: { toVerifier: session.bytes.toVerifier, fromVerifier: session.bytes.fromVerifier } }),
        ...(session.end === undefined ? {} : { end: { reason: session.end.reason } }),
      };
      if (session.path === "grantee") {
        if (session.grantSha256 === undefined || session.attachedBy === undefined) throw new Error("grantee record incomplete");
        claim = { path: "grantee", grantSha256: session.grantSha256, attachedBy: session.attachedBy, nonce: session.nonce, ...state };
      } else {
        claim = { path: "payer", ...state };
      }
    } else if (execution !== undefined) {
      claim = { path: "witness-executor" };
    }
    const parsed = parseGrantView({
      version: GRANT_VIEW_VERSION,
      paymentId: registration.paymentId,
      grantSha256: registration.grantSha256,
      grantee: registration.grantee,
      expiresAtMs: registration.expiresAtMs,
      status: claim !== undefined ? "claimed" : registration.expiresAtMs <= this.#now() ? "lapsed" : "registered",
      registeredAtMs: registration.registeredAtMs,
      ...(claim === undefined ? {} : { claim }),
      witness: { origin: this.#config.origin, routerRecipient: this.#config.routerRecipient },
    });
    if (!parsed.ok) throw new Error("grant view invalid");
    return parsed.value;
  }

  /**
   * `POST /v1/verifier-grants` (design 3.3, 5.1): the purchase's owner registers the grant it signed. A creation
   * publishes one registration record and keeps the caller's credentials in memory for the grantee's attach; an
   * identical replay is a retrieval (the registration on record with its CURRENT status: nothing renewed, nothing
   * stored, no credential re-supplied). Registration takes no session capacity, no claim and dials nothing.
   */
  async registerGrant(input: RegisterGrantInput): Promise<Answer> {
    this.sweepGrants();
    // The pause file, read once, when the request arrives (design 5.5); it is applied at step 6 — after ownership
    // and after the existing-registration check, so a retrieval is never refused by it.
    const pause = this.sessionPause;
    // 1. Credential headers, strict body. (On the wire the front has already answered both, in this order.)
    const caller = callerOf(input.headers, true) as Caller | undefined;
    if (caller === undefined) return this.#refuseGrant("unauthorized");
    const parsed = parseGrantBody(input.body);
    if (!parsed.ok) return this.#refuseGrant("grant_invalid");
    const grant = parsed.value;
    // 2. Pre-authentication bounds, in the pools of the session attaches.
    const bounds = this.#grantBounds(input.ip, caller.principalId, input.receivedAt, () => false);
    if (!bounds.ok) return this.#refuseGrant("rate_limited", { retryAfterMs: bounds.retryAfterMs });
    const work = this.#authenticateRegistration(grant, caller, pause, bounds);
    // After the budget has answered, whatever the late work resolves or rejects to is discarded.
    work.catch(() => undefined);
    try {
      const first = await Promise.race([work, bounds.budget]);
      if (first !== "budget") return first;
      this.#log("grant_authentication_budget", { key: recordKey(grant.paymentId).slice(0, 16) });
      return this.#refuseGrant("final_order_unavailable");
    } catch {
      // Never the error itself: it may name a path.
      this.#log("grant_error", { key: recordKey(grant.paymentId).slice(0, 16) });
      return this.#refuseGrant("internal");
    } finally {
      bounds.done();
    }
  }

  /** The answer of a registration found cancelled: it reaches nobody (the budget answered) unless fatal. */
  #cancelledGrant(): Answer {
    return this.#refuseGrant(this.#fatalReason !== undefined ? "mode_off" : "final_order_unavailable");
  }

  /** Step 3, then steps 4 to 12 under the purchase's mutex. */
  async #authenticateRegistration(grant: ExecutionGrant, caller: Caller, pause: SessionPause, bounds: GrantBounds): Promise<Answer> {
    if (!this.#ready) return this.#refuseGrant("mode_off");
    // 3. Ownership through the Router's own purchase-read rule; unknown and unauthorized alike.
    let facts: PurchaseFacts | "not_found" | "refused";
    try {
      facts = await this.#deps.facts.purchase(grant.paymentId, caller);
    } catch (error) {
      const code = error instanceof RouterFactsUnavailable ? error.code : "error";
      this.#log("router_facts_unavailable", { code });
      // Owned but not executable: step 4 is still evaluated first (a registration on record is still returned).
      if (!OWNED_REFUSALS.has(code)) return this.#refuseGrant("final_order_unavailable");
      facts = "refused";
    }
    if (bounds.cancelled()) return this.#cancelledGrant();
    if (facts === "not_found" || (facts !== "refused" && facts.paymentId !== grant.paymentId)) return this.#refuseGrant("purchase_not_found");
    const owned = facts;
    return this.#withLock(grant.paymentId, () => this.#registerOwned(grant, caller, owned, pause, bounds));
  }

  /** Steps 4 to 12 of design 5.1. Runs under the same per-purchase mutex as `#admit` and `#claimSession`. */
  async #registerOwned(grant: ExecutionGrant, caller: Caller, facts: PurchaseFacts | "refused", pause: SessionPause, bounds: GrantBounds): Promise<Answer> {
    const { paymentId } = grant;
    const key = recordKey(paymentId).slice(0, 16);
    // The wait for the mutex was an awaited step.
    if (bounds.cancelled()) return this.#cancelledGrant();
    const grants = this.#grants;
    if (grants === undefined) return this.#refuseGrant("mode_off");
    // 4. A registration on record. A store that cannot be read is a fault, never "no registration".
    let existing: GrantRegistration | undefined;
    try {
      existing = grants.read(paymentId);
    } catch {
      this.#log("grant_record_unreadable", { key });
      return this.#refuseGrant("mode_off");
    }
    // The digest of the 7.5 text the GATEWAY builds, with its own origin.
    const digest = grantSha256(grantTextOf(grant, this.#config.origin));
    if (existing !== undefined) {
      let view: GrantView;
      try {
        view = this.#grantView(existing);
      } catch {
        this.#log("grant_view_unavailable", { key });
        return this.#refuseGrant("internal");
      }
      // The same grant: a retrieval, in every later state. Nothing is renewed, charged, stored or re-supplied.
      if (existing.grantSha256 === digest) return { status: 200, body: view };
      return this.#refuseGrant("grant_exists", { view });
    }
    // 4 (no registration). The purchase's one claim is already taken: nothing can be attached under a new grant.
    let execution: ExecutionRecord | undefined;
    let session: SessionRecord | undefined;
    try {
      execution = this.#deps.store.read(paymentId);
      session = this.#sessions.read(paymentId);
    } catch {
      this.#log("session_record_unreadable", { key });
      return this.#refuseGrant("mode_off");
    }
    if (execution !== undefined) return this.#refuseGrant("execution_exists");
    if (session !== undefined) return this.#refuseGrant("session_exists");
    if (facts === "refused") return this.#refuseGrant("final_order_unavailable");
    // 5. The grant's expiry: in the future, at most 120 s ahead.
    const now = this.#now();
    if (!grantExpiryFresh(grant.expiresAtMs, now)) return this.#refuseGrant("signature_expired");
    // 6. The mode and the pause file (new registrations only: steps 3 and 4 came first). Membership of a restricted
    //    profile is checked after step 9, on the payer established there.
    if (!this.workerExecutorOn || pause === "pause") return this.#refuseGrant("mode_off");
    // 7. Purchase executable, proxy TLS mode; both deadlines far enough; the grant ends before either.
    if (facts.status !== "awaiting_session" || facts.tlsMode !== "proxy") return this.#refuseGrant("purchase_not_executable");
    const { sessionBy, credentialExpiresAt } = facts.deadlines;
    if (sessionBy - now < MIN_ATTACH_MS || credentialExpiresAt - now < MIN_ATTACH_MS) return this.#refuseGrant("deadline_too_close");
    if (grant.expiresAtMs > sessionBy || grant.expiresAtMs > credentialExpiresAt) return this.#refuseGrant("deadline_too_close");
    // 8. Order and intent of this purchase. (The witness line is this origin: the text of step 9 is built with it.)
    if (grant.orderId !== facts.orderId || grant.intentSha256 !== facts.intentSha256) return this.#refuseGrant("order_mismatch");
    // 9. The EIP-191 signer of the 7.5 text the GATEWAY builds = the purchase's recorded inbound payer.
    if (facts.payer === undefined) return this.#refuseGrant("final_order_unavailable");
    let payer: string;
    let signer: string;
    try {
      payer = getAddress(facts.payer);
      signer = getAddress(await recoverMessageAddress({ message: grantTextOf(grant, this.#config.origin), signature: grant.payerSignature as `0x${string}` }));
    } catch {
      return bounds.cancelled() ? this.#cancelledGrant() : this.#refuseGrant("payer_mismatch");
    }
    if (bounds.cancelled()) return this.#cancelledGrant();
    // The recovery was awaited: a shutdown that began meanwhile ends this creation here.
    if (this.#grantStopping) return this.#refuseGrant("mode_off");
    if (signer !== payer) return this.#refuseGrant("payer_mismatch");
    // 6 (membership). The stage `restricted` or a restricted profile: a NEW registration only for a payer on the one
    //    allow-list — the payer established by the trusted facts and the verified signature (design 5.5, WF-7).
    if (this.#grantMembershipMissing(payer, facts.profileId)) return this.#refuseGrant("mode_off");
    // 10. The final order from S's own purchase state, compared by digest; fail closed when unavailable.
    const order = this.#finalOrderOf(facts);
    if (order === undefined) return this.#refuseGrant("final_order_unavailable");
    if (order.sha256 !== grant.finalOrderSha256) return this.#refuseGrant("final_order_mismatch");

    // 4a, 11 and 12: ONE synchronous step — no await from here to the answer. The clock is read again (step 9
    // awaited): this value is the one the expiry check of the registration is made with, and the one recorded.
    const registeredAtMs = this.#now();
    if (!grantExpiryFresh(grant.expiresAtMs, registeredAtMs)) return this.#refuseGrant("signature_expired");
    // Immediately before anything is charged, published or kept: not once the gateway is stopping or cancelled.
    if (this.#grantStopping || !this.workerExecutorOn) return this.#refuseGrant("mode_off");
    if (bounds.cancelled()) return this.#cancelledGrant();
    if (this.#grantCallers.size >= this.#grantCredentialsMax) return this.#refuseGrant("rate_limited", { retryAfterMs: 1_000 });
    let record: GrantRegistration;
    try {
      record = grantRegistrationOf(grant, { witnessOrigin: this.#config.origin, payer, registeredAtMs });
    } catch {
      return this.#refuseGrant("internal");
    }
    // 4a. The payer's and the grantee key's budgets, charged only now: the payer is the one the trusted facts name
    //     and the grant is authentic, so nobody but a real payer can spend a grantee key's budget.
    let charge: { ok: true } | { ok: false; retryAfterMs: number };
    try {
      charge = this.#grantLimits.chargeRegistration(payer, grant.grantee, { paymentId, expiresAtMs: grant.expiresAtMs });
    } catch {
      this.#log("grant_limits_error", { key });
      return this.#refuseGrant("internal");
    }
    if (!charge.ok) return this.#refuseGrant("rate_limited", { retryAfterMs: charge.retryAfterMs });
    // 11. The registration record: the grant's bound fields, digest, grantee, payer, expiry and `registeredAtMs` —
    //     never the signature, never a credential.
    try {
      grants.register(record);
    } catch (error) {
      if (error instanceof PublishUncertain) {
        // Visible, durability unknown: neither "no registration" nor a usable one. The charge stays. Stop;
        // recovery reads what survived.
        this.#fatal("store_durability_unknown");
        return this.#refuseGrant("mode_off");
      }
      // Before the rename: nothing was published. The charge is undone exactly.
      try {
        this.#grantLimits.cancelRegistration(payer, grant.grantee, paymentId);
      } catch {
        // Accounting only.
      }
      this.#log("grant_not_published", { key });
      return this.#refuseGrant("internal");
    }
    // 12. The caller's credentials: in memory only, for this purchase's facts read at its grantee's attach.
    this.#openGrants.set(paymentId, { payer, grantee: grant.grantee, expiresAtMs: grant.expiresAtMs });
    this.#grantCallers.set(paymentId, { caller: { principalId: caller.principalId, token: caller.token, ownerKey: caller.ownerKey }, expiresAtMs: grant.expiresAtMs });
    this.#log("grant_registered", { key });
    try {
      return { status: 201, body: this.#grantView(record) };
    } catch {
      // The registration stands; the identical request, sent again, is a retrieval.
      this.#log("grant_view_unavailable", { key });
      return this.#refuseGrant("internal");
    }
  }

  /**
   * `GET /v1/verifier-grants/{paymentId}` (design 3.3): the owner's read of the registration and of what took the
   * purchase's claim. `404 grant_not_found` is authoritative: the caller owns the purchase and no registration
   * exists. While the gateway is fatal or not yet recovered, or when a record exists but cannot be read, the answer
   * is `500 internal` — never "not found". Served at every stage and under every pause state; stores nothing.
   */
  async readGrant(input: ReadGrantInput): Promise<Answer> {
    this.sweepGrants();
    const caller = callerOf(input.headers, true) as Caller | undefined;
    if (caller === undefined) return this.#refuseGrant("unauthorized");
    if (typeof input.paymentId !== "string" || !ID.test(input.paymentId)) return this.#refuseGrant("grant_invalid");
    const limited = this.#getLimiter.take([`p:${caller.principalId}`, `ip:${input.ip}`], this.#now());
    if (!limited.ok) return this.#refuseGrant("rate_limited", { retryAfterMs: limited.retryAfterMs });
    let owns: boolean;
    try {
      owns = await this.#deps.facts.owns(input.paymentId, caller);
    } catch (error) {
      this.#log("router_facts_unavailable", { code: error instanceof RouterFactsUnavailable ? error.code : "error" });
      return this.#refuseGrant("final_order_unavailable");
    }
    if (!owns) return this.#refuseGrant("purchase_not_found");
    if (!this.#ready || this.#fatalReason !== undefined || this.#grants === undefined) return this.#refuseGrant("internal");
    const key = recordKey(input.paymentId).slice(0, 16);
    let registration: GrantRegistration | undefined;
    try {
      registration = this.#grants.read(input.paymentId);
    } catch {
      this.#log("grant_record_unreadable", { key });
      return this.#refuseGrant("internal");
    }
    if (registration === undefined) return this.#refuseGrant("grant_not_found");
    try {
      return { status: 200, body: this.#grantView(registration) };
    } catch {
      this.#log("grant_view_unavailable", { key });
      return this.#refuseGrant("internal");
    }
  }

  /**
   * Admission of one grantee attach, design 5.3 steps G1 to G12 in that order (the raw request's validation by 3.4
   * is the front's; what this method needs from it is checked again). Resolves to the connected Verifier socket, or
   * to the fixed answer.
   *
   * THE GRANTEE IS AUTHENTICATED BEFORE ANYTHING ABOUT THE PURCHASE IS READ OR DISCLOSED: until step G4 has passed,
   * only the request itself, the clock, the caller's address and the LOCAL registration store are consulted — no
   * Router read, no session or execution record — and every failure that depends on the purchase or the registration
   * is the one answer `404 grant_not_registered`. After G4 the answers are codes only, never a view.
   */
  async attachGrantee(input: AttachGranteeInput): Promise<AttachSessionResult> {
    this.sweepGrants();
    // The same count of admissions in progress and the same pause read as a payer attach, so the drain state counts
    // grantee work. The pause is APPLIED at step G6, after authentication (design 5.3): before it, nothing but the
    // answers of 3.4's first class is given.
    const admission = input.admission ?? this.beginSessionAdmission();
    const outstanding: { work?: Promise<unknown> } = {};
    try {
      return await this.#admitGrantee(input, admission.pause, outstanding);
    } finally {
      const end = (): void => admission.end();
      if (outstanding.work === undefined) end();
      else void outstanding.work.then(end, end);
    }
  }

  async #admitGrantee(input: AttachGranteeInput, pause: SessionPause, outstanding: { work?: Promise<unknown> }): Promise<AttachSessionResult> {
    // G1. The request (the front has classified the raw request; a direct caller has no way to pass a credential).
    const decoded = decodeGranteeRequest(input.grantRequestHeader, input.paymentId);
    if (!decoded.ok) return this.#refuseGrantee("session_request_invalid");
    const request = decoded.value;
    // G2. Pre-authentication bounds: the shared pools, charged to the address only.
    const bounds = this.#grantBounds(input.ip, undefined, input.receivedAt, input.cancelled);
    if (!bounds.ok) return this.#refuseGrantee("rate_limited", { retryAfterMs: bounds.retryAfterMs });
    const progress = { authenticated: false };
    const work = this.#authenticateGrantee(request, input, pause, bounds, progress);
    outstanding.work = work;
    work.catch(() => undefined);
    try {
      const first = await Promise.race([work, bounds.budget]);
      if (first !== "budget") return first;
      this.#log("grant_attach_authentication_budget");
      // Before authentication only an answer of 3.4's first class may be given.
      return progress.authenticated ? this.#refuseGrantee("final_order_unavailable") : this.#refuseGrantee("rate_limited", { retryAfterMs: 1_000 });
    } catch {
      // Never the error itself. Before authentication: a fault that says nothing about any purchase.
      this.#log("grant_attach_error");
      return this.#refuseGrantee(progress.authenticated ? "internal" : "mode_off");
    } finally {
      bounds.done();
    }
  }

  /** The answer of a grantee attach found cancelled AFTER authentication. It reaches nobody unless fatal. */
  #cancelledGrantee(): { readonly ok: false; readonly answer: Answer } {
    return this.#refuseGrantee(this.#fatalReason !== undefined ? "mode_off" : "final_order_unavailable");
  }

  /** Steps G3, G4 and G4a; then G5 to G12 under the purchase's mutex. */
  async #authenticateGrantee(request: GranteeSessionRequest, input: AttachGranteeInput, pause: SessionPause, bounds: GrantBounds, progress: { authenticated: boolean }): Promise<AttachSessionResult> {
    // G3. The request's own expiry against the clock: in the future, at most 120 s ahead.
    if (!grantExpiryFresh(request.expiresAtMs, this.#now())) return this.#refuseGrantee("signature_expired");
    // A gateway that cannot look registrations up says so to every caller alike: a fault, never "not registered".
    const grants = this.#grants;
    if (!this.#ready || this.#fatalReason !== undefined || grants === undefined) return this.#refuseGrantee("mode_off");
    // G4. Authentication, from the LOCAL registration store only.
    let registration: GrantRegistration | undefined;
    try {
      registration = grants.read(request.paymentId);
    } catch {
      this.#log("grant_record_unreadable", { key: recordKey(request.paymentId).slice(0, 16) });
      return this.#refuseGrantee("mode_off");
    }
    // The registration names this grant, and the request does not outlive it.
    const named = registration !== undefined && registration.grantSha256 === request.grantSha256 && request.expiresAtMs <= registration.expiresAtMs;
    // The recovery runs in EVERY case, over the 7.6 text the GATEWAY builds with its own origin (without a
    // registration that is the request's own text), so the work done does not tell the cases apart.
    let signer: string | undefined;
    try {
      const text = granteeSessionText({ witnessOrigin: this.#config.origin, paymentId: request.paymentId, grantSha256: request.grantSha256, nonce: request.nonce, expiresAtMs: request.expiresAtMs });
      signer = getAddress(await recoverMessageAddress({ message: text, signature: request.granteeSignature as `0x${string}` }));
    } catch {
      signer = undefined;
    }
    // The budget ran out before authentication was decided: one answer of 3.4's first class for EVERY caller,
    // whatever the store and the recovery said (decided here as well as by the timer, so that it does not depend on
    // which of the two is noticed first).
    if (bounds.overBudget()) return this.#refuseGrantee("rate_limited", { retryAfterMs: 1_000 });
    // ONE answer for: no registration (an unknown purchase included), another digest, a request that outlives the
    // grant, a signer that is not the registered grantee.
    if (registration === undefined || !named || signer === undefined || signer !== registration.grantee) return this.#refuseGrantee("grant_not_registered");
    // From here the caller is the registered grantee of this grant. Answers are codes only.
    progress.authenticated = true;
    if (bounds.cancelled()) return this.#cancelledGrantee();
    // G4a. The grantee key's attach rate, charged now that the key is authenticated.
    let charge: { ok: true } | { ok: false; retryAfterMs: number };
    try {
      charge = this.#grantLimits.chargeAttach(registration.grantee);
    } catch {
      return this.#refuseGrantee("internal");
    }
    if (!charge.ok) return this.#refuseGrantee("rate_limited", { retryAfterMs: charge.retryAfterMs });
    const authenticated = registration;
    const attachedBy = signer;
    return this.#withLock(request.paymentId, () => this.#claimGrantee(request, authenticated, attachedBy, input, pause, bounds));
  }

  /**
   * Steps G5 to G12. Runs under the same per-purchase mutex as `#admit`, `#claimSession` and `#registerOwned`. From
   * G10 on it is `#claimSession`'s steps 11 to 12c with the grantee's values: the same record store, the same units,
   * the same order — the durable claim, the re-check, the dial, the durable `attached` record, and only then the
   * result the front answers `101` for. S starts no executor and no prover here [WO-1].
   */
  async #claimGrantee(request: GranteeSessionRequest, registration: GrantRegistration, attachedBy: string, input: AttachGranteeInput, pause: SessionPause, bounds: GrantBounds): Promise<AttachSessionResult> {
    const { paymentId } = request;
    const key = recordKey(paymentId).slice(0, 16);
    // A refusal after which no attach under this grant can be admitted: the owner's credentials are dropped.
    const terminal = (code: GrantError): { readonly ok: false; readonly answer: Answer } => {
      this.#grantCallers.delete(paymentId);
      return this.#refuseGrantee(code);
    };
    // The wait for the mutex was an awaited step.
    if (bounds.cancelled()) return this.#cancelledGrantee();
    // G5. One claim per purchase: an execution or a session holds it. A record that cannot be read is a claim too.
    let execution: ExecutionRecord | undefined;
    let session: SessionRecord | undefined;
    try {
      execution = this.#deps.store.read(paymentId);
      session = this.#sessions.read(paymentId);
    } catch {
      this.#log("session_record_unreadable", { key });
      return this.#refuseGrantee("mode_off");
    }
    if (execution !== undefined) return terminal("execution_exists");
    if (session !== undefined) return terminal("session_exists");
    // G6. The grant not expired; the mode and the pause file; the gateway ready.
    if (registration.expiresAtMs <= this.#now()) return terminal("claim_lapsed");
    if (!this.workerExecutorOn || pause === "pause") return this.#refuseGrantee("mode_off");
    // G7. The facts read, with the owner's credentials kept in memory since registration — for THIS purchase only.
    //     Never from registration time: status, deadlines, the Verifier address and the order are read now.
    const held = this.#grantCallers.get(paymentId);
    if (held === undefined || held.expiresAtMs <= this.#now()) return this.#refuseGrantee("final_order_unavailable");
    let facts: PurchaseFacts | "not_found";
    try {
      facts = await this.#deps.facts.purchase(paymentId, held.caller);
    } catch (error) {
      this.#log("router_facts_unavailable", { code: error instanceof RouterFactsUnavailable ? error.code : "error" });
      return bounds.cancelled() ? this.#cancelledGrantee() : this.#refuseGrantee("final_order_unavailable");
    }
    if (bounds.cancelled()) return this.#cancelledGrantee();
    // The facts read was awaited: a shutdown that began meanwhile ends this admission here, before any claim.
    if (this.#grantStopping) return this.#refuseGrantee("mode_off");
    // The credentials no longer read this purchase: nothing can be attached with them.
    if (facts === "not_found" || facts.paymentId !== paymentId) return terminal("final_order_unavailable");
    // G8. The facts against the registration, and the purchase's state. The payer is the facts' payer.
    if (facts.payer === undefined) return terminal("final_order_unavailable");
    let payer: string;
    try {
      payer = getAddress(facts.payer);
    } catch {
      return terminal("final_order_unavailable");
    }
    if (payer !== registration.payer) return terminal("final_order_unavailable");
    // Restricted membership (the stage `restricted` or a restricted profile): an ADDITIONAL condition, on the
    // trusted facts' payer, for new work only. Not terminal: the credentials are kept.
    if (this.#grantMembershipMissing(payer, facts.profileId)) return this.#refuseGrantee("mode_off");
    if (facts.status !== "awaiting_session" || facts.tlsMode !== "proxy") return terminal("purchase_not_executable");
    const { sessionBy, credentialExpiresAt } = facts.deadlines;
    if (sessionBy - this.#now() < MIN_ATTACH_MS || credentialExpiresAt - this.#now() < MIN_ATTACH_MS) return terminal("deadline_too_close");
    if (registration.orderId !== facts.orderId || registration.intentSha256 !== facts.intentSha256) return terminal("order_mismatch");
    // G9. The registration's final-order digest equals the digest S derives NOW; fail closed when unavailable.
    const order = this.#finalOrderOf(facts);
    if (order === undefined) return this.#refuseGrantee("final_order_unavailable");
    if (order.sha256 !== registration.finalOrderSha256) return terminal("final_order_mismatch");
    // G10 (RE 11). The dial target: only the facts' address, and only a loopback one. The request has no field for it.
    const verifierAddress = facts.verifierAddress;
    if (!isLoopbackVerifier(verifierAddress)) return this.#refuseGrantee("final_order_unavailable");
    // G10 (RE 11a). Deadlines again: authentication awaited the Router.
    const marginsHold = (at: number): boolean => sessionBy - at >= MIN_DIAL_MS && credentialExpiresAt - at >= MIN_DIAL_MS;
    if (!marginsHold(this.#now())) return terminal("deadline_too_close");

    // G10 (RE 11b). Capacity, atomically: no await between the checks and the increments. One unit each of the
    // total, the attaching address, the PAYER and the GRANTEE KEY. Cancellation first.
    if (bounds.cancelled()) return this.#cancelledGrantee();
    // Immediately before capacity is taken and the claim is published (no await from here to that publication).
    if (this.#grantStopping) return this.#refuseGrantee("mode_off");
    const units = this.#sessionUnits;
    const concurrent = this.#sessionLimits().concurrent;
    if (units.total >= concurrent.total || (units.byAddress.get(input.ip) ?? 0) >= concurrent.perAddress || (units.byPayer.get(payer) ?? 0) >= concurrent.perPayer) {
      return this.#refuseGrantee("no_capacity", { retryAfterMs: 10_000 });
    }
    let keyTaken: boolean;
    try {
      keyTaken = this.#grantLimits.takeGranteeSession(attachedBy);
    } catch {
      return this.#refuseGrantee("internal");
    }
    if (!keyTaken) return this.#refuseGrantee("no_capacity", { retryAfterMs: 10_000 });
    units.total += 1;
    bump(units.byAddress, input.ip, 1);
    bump(units.byPayer, payer, 1);
    let capacityHeld = true;
    const releaseCapacity = (): void => {
      if (!capacityHeld) return;
      capacityHeld = false;
      units.total -= 1;
      bump(units.byAddress, input.ip, -1);
      bump(units.byPayer, payer, -1);
      try {
        this.#grantLimits.releaseGranteeSession(attachedBy);
      } catch {
        // Accounting only: the shared units above are back whatever this did.
      }
    };
    // Authentication is over: the budget no longer applies (the dial has its own timeout).
    bounds.stopBudget();

    let verifier: net.Socket | undefined;
    let handedOver = false;
    try {
      // G11. The claim: the SAME session record as a payer attach, with the three grantee members — the grant digest
      // the admitted request named and the key whose signature was verified for it. Cancellation first; then the
      // pending unit goes back and the record is published.
      if (bounds.cancelled()) return this.#cancelledGrantee();
      bounds.returnPending();
      const claimed: SessionRecord = {
        version: SESSION_RECORD_VERSION,
        paymentId,
        nonce: request.nonce,
        finalOrderSha256: registration.finalOrderSha256,
        state: "attaching",
        // Never before the registration it was admitted under (the grant view orders its times from there).
        createdAtMs: Math.max(this.#now(), registration.registeredAtMs),
        path: "grantee",
        attachedBy,
        grantSha256: request.grantSha256,
      };
      try {
        this.#sessions.write(claimed);
      } catch (error) {
        if (error instanceof PublishUncertain) {
          // Visible, durability unknown: neither "no claim" nor a usable one. Stop; recovery reads what survived.
          this.#fatal("store_durability_unknown");
          return { ok: false, answer: ATTACH_DESTROYED };
        }
        // Before the rename: nothing was published and the temp file is gone. Not fatal; no claim exists.
        this.#log("session_claim_not_published", { key });
        return this.#refuseGrantee("internal");
      }
      this.#log("grant_session_claimed", { key });
      // The claim is taken: the registration is no longer open, and the owner's credentials are not needed again
      // (step G12 reads no facts a second time).
      this.#grantClaimed(paymentId);

      // G12 (RE 12b). After the durable publication, immediately before dialing: the client still there, the margins
      // on the facts already read against the current clock. A failure keeps the claim and dials nothing.
      const at = this.#now();
      if (request.expiresAtMs <= at || registration.expiresAtMs <= at || !marginsHold(at) || !input.clientAlive() || bounds.cancelled()) {
        if (!this.#endSession(claimed, "lapsed_before_dial")) return { ok: false, answer: ATTACH_DESTROYED };
        return this.#refuseGrantee("claim_lapsed");
      }

      // G12 (RE 12c). The one connection to the Verifier.
      try {
        verifier = await this.#dialVerifier(verifierAddress);
      } catch {
        if (!this.#endSession(claimed, "verifier_unreachable")) return { ok: false, answer: ATTACH_DESTROYED };
        return this.#refuseGrantee("verifier_unreachable");
      }
      // Until the front takes it over, an error on this socket must not be an unhandled event.
      verifier.on("error", () => undefined);
      // A fatal stop while dialing: the accept is consumed, the record stays `attaching` for recovery.
      if (this.#fatalReason !== undefined) return { ok: false, answer: ATTACH_DESTROYED };
      // The durable `attached` record, BEFORE the result the front writes the `101` for (B1's order).
      const attached: SessionRecord = { ...claimed, state: "attached", attachedAtMs: Math.max(this.#now(), claimed.createdAtMs) };
      try {
        this.#sessions.write(attached);
      } catch {
        // Either state may be what survives. Fatal; both sockets go, no 101.
        this.#fatal("store_durability_unknown");
        return { ok: false, answer: ATTACH_DESTROYED };
      }
      this.#log("grant_session_attached", { key });
      let ended = false;
      const dialed = verifier;
      handedOver = true;
      const enforced = this.#sessionLimits();
      return {
        ok: true,
        nonce: request.nonce,
        verifier: dialed,
        sessionBy,
        maxLifetimeMs: enforced.maxLifetimeMs,
        idleMs: enforced.idleMs,
        maxBytesEachWay: enforced.maxBytesEachWay,
        releaseCapacity,
        onEnd: (reason, bytes) => {
          if (ended) return;
          ended = true;
          try {
            dialed.destroy();
            this.#endSession(attached, reason, bytes);
          } finally {
            releaseCapacity();
          }
        },
      };
    } finally {
      // Every exit that does not hand the session to the front: the Verifier socket (if any) and the units go back,
      // whatever the store did.
      if (!handedOver) {
        verifier?.destroy();
        releaseCapacity();
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GET /v1/witness (4.1, Q-8)
  // ---------------------------------------------------------------------------------------------------------------

  describe(): Answer {
    const retention = this.#retention();
    // Requester-executor design 7. The mode is offered only while new sessions can actually be admitted for it: the
    // stage says so, the gateway is ready and not fatal, and no pause file is in place (`withdraw` and `pause` both
    // publish the mode as at stage off, so a toolkit that reads this before quoting buys nothing more for it).
    // The pause file is read ONCE for the whole description, so its two modes are published from the same state.
    const pause = this.sessionPause;
    const offered = this.requesterExecutorOn && pause === "none";
    // Worker-executor design 5.5 and 12, the same rule: offered only while NEW registrations and grantee attaches can
    // actually be admitted (`workerExecutorOn`: the stage, the registration store usable, ready, not fatal, not
    // stopping) and no pause file is in place (`withdraw` and `pause` both publish it as at stage off).
    const workerOffered = this.workerExecutorOn && pause === "none";
    const restrictedModes = [...(offered && this.#stage === "restricted" ? ["requester-executor"] : []), ...(workerOffered && this.#workerStage === "restricted" ? ["worker-executor"] : [])];
    // The publication contract: one allow-list, published exactly when a mode or at least one profile is restricted
    // (also at stage off, where a restricted profile is used through witness-executor). What is published here is
    // what the membership checks of both modes and step 9a enforce: the same two arrays.
    const restriction = restrictedModes.length > 0 || this.#restrictedProfiles.length > 0;
    return {
      status: 200,
      body: {
        version: WITNESS_DESCRIPTION_VERSION,
        origin: this.#config.origin,
        routerRecipient: this.#config.routerRecipient,
        executorVersion: this.#deps.runner.version,
        admission: this.admissionOn ? "on" : "off",
        catalogue: this.#config.catalogue,
        limits: {
          capacity: this.#config.capacity,
          proofsAtOnce: 1,
          maxRequestBytes: MAX_GATEWAY_BODY_BYTES,
          maxBundleBytes: MAX_BUNDLE_BYTES,
          signatureMaxAheadMs: MAX_EXECUTION_SIGNATURE_AHEAD_MS,
          minSessionMs: MIN_SESSION_MS,
          postsPerMinute: (this.#config.rate ?? { postsPerMinute: 30 }).postsPerMinute,
          slotTtlMs: this.#config.slotTtlMs ?? 180_000,
          method: "GET",
        },
        // Witness design 4.7 (amended 2026-12-06): `bundleDays` / `bundleMaxBytes` are enforced bounds (`evict`).
        // Session, execution and grant records are kept AT LEAST `recordMinDays` and are not deleted by this code at
        // all (`recordsEvicted: false`): no maximum is promised. `recordDays` (the same number) stays for older readers.
        retention: {
          bundleDays: retention.bundleDays,
          bundleMaxBytes: retention.bundleMaxBytes,
          recordDays: retention.tombstoneDays,
          recordMinDays: retention.tombstoneDays,
          recordsEvicted: false,
          nonTerminalRecordsEvicted: false,
        },
        modes: ["witness-executor", ...(offered && this.#stage === "on" ? ["requester-executor"] : []), ...(workerOffered && this.#workerStage === "on" ? ["worker-executor"] : [])],
        ...(restriction ? { modesRestricted: [...restrictedModes], restricted: { modes: [...restrictedModes], profiles: [...this.#restrictedProfiles], payers: [...this.#payers] } } : {}),
        verifierSessions: this.#sessionLimits(),
        // Design 5.4: at every stage, next to `verifierSessions` (the numbers are enforced whatever the stage).
        verifierGrants: this.#grantLimitsPublished(),
        disclosures: {
          ...DISCLOSURES,
          // WD-7: the body-privacy sentence of the state, from the protocol module.
          requesterExecutor: requesterExecutorWitnessDisclosure(this.#bodyPrivacy),
          sessionOnce: SESSION_DISCLOSURES.sessionOnce,
          // Design 11.3, published at EVERY stage, `0` included, as the requester-executor mode's: a grantee session
          // admitted before a switch-off is still running under it.
          workerExecutor: witnessDisclosureWorkerExecutor(this.#bodyPrivacy),
        },
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Execution (4.4 session start, 4.6, 5.1)
  // ---------------------------------------------------------------------------------------------------------------

  #dirOf(paymentId: string): string {
    return path.join(this.#config.runDir, recordKey(paymentId));
  }

  /** Publishes a terminal state, releases the ticket and removes the execution directory, in that order. */
  #terminal(record: ExecutionRecord, patch: { readonly state: "bundle_ready" | "failed" | "expired"; readonly failure?: { readonly stage: ExecutionFailureStage; readonly reason: string }; readonly bundle?: { readonly sha256: string; readonly bytes: number } }): void {
    // Fatal: the record, its ticket and its directory (an executor group may still be alive in it) are left exactly
    // as they are for containment-checked restart recovery (5.3).
    if (this.#fatalReason !== undefined) return;
    const { ticket: _ticket, ...rest } = record;
    const next: ExecutionRecord = { ...rest, state: patch.state, endedAtMs: Math.max(this.#now(), record.createdAtMs), ...(patch.failure === undefined ? {} : { failure: patch.failure }), ...(patch.bundle === undefined ? {} : { bundle: patch.bundle }) };
    this.#write(next);
    this.#releaseHeld(record.paymentId);
    this.#deps.runner.remove(this.#dirOf(record.paymentId));
    this.#log("terminal", { key: recordKey(record.paymentId).slice(0, 16), state: patch.state, ...(patch.failure === undefined ? {} : { stage: patch.failure.stage, reason: patch.failure.reason }) });
  }

  #advance(record: ExecutionRecord, state: "started" | "session_done" | "proving"): ExecutionRecord {
    // No state change (and so no spawn after `started`) once fatal; `#guarded` then leaves everything as it is.
    if (this.#fatalReason !== undefined) throw new Error("fatal");
    const next: ExecutionRecord = { ...record, state, ...(state === "started" ? { startedAtMs: Math.max(this.#now(), record.createdAtMs) } : {}) };
    this.#write(next);
    return next;
  }

  /** A state write during execution. Any store failure is fatal: durability is unknown, recovery decides (5.3). */
  #write(record: ExecutionRecord): void {
    try {
      this.#deps.store.write(record);
    } catch (error) {
      this.#fatal("store_durability_unknown");
      throw error;
    }
  }

  /**
   * Any unexpected error ends the execution terminally (never leaves a ticket held or plaintext behind), unless the
   * gateway is in a fatal state: then the record and its directory are left exactly as they are for restart recovery.
   */
  async #guarded(paymentId: string, body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch {
      this.#log("execution_error", { key: recordKey(paymentId).slice(0, 16) });
      if (this.#fatalReason !== undefined) return;
      try {
        const record = this.#deps.store.read(paymentId);
        if (record !== undefined && !isTerminal(record)) {
          const stage: ExecutionFailureStage = record.state === "admitted" ? "admission" : record.state === "started" ? "session" : "prove";
          this.#terminal(record, { state: "failed", failure: { stage, reason: "internal_error" } });
        } else {
          // Already terminal (or gone): the ticket this process holds still goes back.
          this.#releaseHeld(paymentId);
        }
      } catch {
        // The store itself fails: fatal; leave the record and the directory for recovery.
        this.#fatal("store_durability_unknown");
        return;
      }
      this.#deps.runner.remove(this.#dirOf(paymentId));
    }
  }

  #runExecution(paymentId: string): Promise<void> {
    return this.#guarded(paymentId, async () => {
      const { store, runner, facts: port } = this.#deps;
      let record = store.read(paymentId);
      if (record === undefined || record.state !== "admitted") return;
      const now = this.#now();
      if (record.sessionBy - now < MIN_SESSION_MS) {
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
        return;
      }
      // Session start (4.4): re-read the facts with the owner's credentials (memory only), re-check, re-acquire.
      const caller = this.#callers.get(paymentId);
      this.#callers.delete(paymentId);
      let facts: PurchaseFacts | "not_found" = "not_found";
      if (caller !== undefined) {
        try {
          facts = await port.purchase(paymentId, caller);
        } catch {
          facts = "not_found";
        }
      }
      if (facts === "not_found" || facts.status !== "awaiting_session" || facts.tlsMode !== "proxy" || facts.orderId !== record.orderId || facts.intentSha256 !== record.intentSha256) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "final_order_unavailable" } });
        return;
      }
      if (facts.deadlines.sessionBy - this.#now() < MIN_SESSION_MS) {
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
        return;
      }
      const order = this.#finalOrderOf(facts);
      if (order === undefined || order.sha256 !== record.finalOrderSha256) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "final_order_unavailable" } });
        return;
      }
      // A fatal stop may have happened while the facts read was pending: touch nothing, spawn nothing.
      if (this.#fatalReason !== undefined) return;
      const dir = this.#dirOf(paymentId);
      // Before `started` nothing ran: a leftover directory holds nothing of value.
      runner.remove(dir);
      const prepared = runner.prepare(dir, order.bytes);
      if (!prepared.ok) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: prepared.reason } });
        return;
      }
      // The latch (X-4): "started" is durable BEFORE the executor is spawned.
      record = this.#advance(record, "started");
      const session = await runner.session(dir, facts, this.#now());
      // Cleanup failure (reported by the runner before it resolves) or any other fatal stop: leave everything.
      if (this.#fatalReason !== undefined) return;
      if (!session.ok) {
        this.#terminal(record, { state: "failed", failure: { stage: "session", reason: session.reason } });
        return;
      }
      this.#advance(record, "session_done");
      await this.#prove(paymentId);
    });
  }

  async #prove(paymentId: string): Promise<void> {
    const { store, runner } = this.#deps;
    let record = store.read(paymentId);
    if (record === undefined || (record.state !== "session_done" && record.state !== "proving")) return;
    if (record.state === "session_done") record = this.#advance(record, "proving");
    const proved = await runner.prove(this.#dirOf(paymentId));
    if (this.#fatalReason !== undefined) return;
    if (!proved.ok) {
      this.#terminal(record, { state: "failed", failure: { stage: "prove", reason: proved.reason } });
      return;
    }
    // Bundle and digest durable first, then the state, then the directory goes (4.6).
    let sha256: string;
    try {
      sha256 = store.writeBundle(paymentId, proved.bundle);
    } catch (error) {
      // Durability of the bundle unknown: recovery publishes it (complete digest) or re-proves (5.3).
      this.#fatal("store_durability_unknown");
      throw error;
    }
    this.#terminal(record, { state: "bundle_ready", bundle: { sha256, bytes: proved.bundle.length } });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Views, retention, locks
  // ---------------------------------------------------------------------------------------------------------------

  #view(record: ExecutionRecord): ExecutionView {
    let bundle: ExecutionView["bundle"];
    if (record.state === "bundle_ready" && record.bundle !== undefined) {
      if (record.bundle.evictedAtMs !== undefined) {
        bundle = { kept: false, sha256: record.bundle.sha256, bytes: record.bundle.bytes, evictedAtMs: record.bundle.evictedAtMs };
      } else {
        const stored = this.#deps.store.readBundle(record.paymentId);
        if (stored === undefined || stored.sha256 !== record.bundle.sha256) throw new Error("stored bundle does not match its record");
        bundle = { kept: true, sha256: stored.sha256, bytes: stored.bytes.length, b64: stored.bytes.toString("base64") };
      }
    }
    return {
      version: EXEC_VIEW_VERSION,
      paymentId: record.paymentId,
      state: record.state,
      idempotencyKey: record.idempotencyKey,
      finalOrderSha256: record.finalOrderSha256,
      createdAtMs: record.createdAtMs,
      ...(record.startedAtMs === undefined ? {} : { startedAtMs: record.startedAtMs }),
      ...(record.endedAtMs === undefined ? {} : { endedAtMs: record.endedAtMs }),
      ...(record.failure === undefined ? {} : { failure: record.failure }),
      ...(bundle === undefined ? {} : { bundle }),
      witness: { origin: this.#config.origin, routerRecipient: this.#config.routerRecipient, executorVersion: this.#deps.runner.version },
    };
  }

  #retention(): { readonly bundleDays: number; readonly bundleMaxBytes: number; readonly tombstoneDays: number } {
    return this.#config.retention ?? { bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, tombstoneDays: 90 };
  }

  /**
   * Retention (4.7): a terminal record's bundle is evicted after `bundleDays`, or oldest first while the kept bundles
   * exceed `bundleMaxBytes`. The record stays as a tombstone (the replay latch outlives the bundle); records are not
   * deleted by this code at all (so they outlive the stated minimum `recordMinDays`, and the description says
   * `recordsEvicted: false`). Non-terminal records are never touched. Session and grant records are not read here.
   */
  evict(): number {
    const { store } = this.#deps;
    const retention = this.#retention();
    const now = this.#now();
    const all = store.list().records;
    // Completes an eviction interrupted between the tombstone and the unlink (the tombstone is written first), and
    // removes bundle files of failed / expired records (a crash between the bundle and its digest publication).
    for (const record of all) {
      const orphan = record.bundle?.evictedAtMs !== undefined || record.state === "failed" || record.state === "expired";
      if (orphan && store.hasBundleFiles(record.paymentId)) store.removeBundle(record.paymentId);
    }
    const kept = all
      .filter((record) => record.state === "bundle_ready" && record.bundle !== undefined && record.bundle.evictedAtMs === undefined)
      .sort((a, b) => (a.endedAtMs ?? a.createdAtMs) - (b.endedAtMs ?? b.createdAtMs));
    let total = kept.reduce((sum, record) => sum + record.bundle!.bytes, 0);
    let evicted = 0;
    for (const record of kept) {
      const old = (record.endedAtMs ?? record.createdAtMs) + retention.bundleDays * DAY_MS <= now;
      if (!old && total <= retention.bundleMaxBytes) continue;
      // Tombstone first, then the bundle file: a crash in between leaves an orphan file, never a dangling view.
      store.write({ ...record, bundle: { sha256: record.bundle!.sha256, bytes: record.bundle!.bytes, evictedAtMs: now } });
      store.removeBundle(record.paymentId);
      total -= record.bundle!.bytes;
      evicted += 1;
    }
    return evicted;
  }

  /** The per-payment mutex of 4.2 (single owner process, 4.7). */
  async #withLock<T>(paymentId: string, body: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(paymentId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => mine);
    this.#locks.set(paymentId, chained);
    await previous;
    try {
      return await body();
    } finally {
      release();
      if (this.#locks.get(paymentId) === chained) this.#locks.delete(paymentId);
    }
  }
}

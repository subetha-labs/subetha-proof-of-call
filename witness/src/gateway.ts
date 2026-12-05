/**
 * The witness gateway (design 4): admission of `POST /v1/executions` in the order of 4.2, the execution state machine
 * of 5, idempotency (5.2), restart recovery (5.3), retention (4.7), slots (4.5) and the public description (4.1).
 *
 * It also holds the admission of the Verifier front (specs/requester-executor-design.md 4.2 and 4.3): `attachSession`
 * (steps 2 to 12c: bounds, ownership, the existing-record check, the payer's signature, capacity, the durable claim,
 * the re-check and the dial) and `getSession` (the authenticated view read). The front itself (`verifier-front.ts`)
 * only validates the raw request (3.6), writes the answer and relays bytes.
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
import type { ContainmentCheck } from "./containment.js";
import type { ExecutorRunner } from "./executor.js";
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

function stageOf(value: RequesterExecutorStage | boolean | undefined): RequesterExecutorStage {
  if (value === true || value === "on") return "on";
  if (value === "restricted") return "restricted";
  if (value === false || value === undefined || value === "off") return "off";
  throw new Error("the requester-executor stage must be off, restricted or on");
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
 * The disclosures of the requester-executor mode (requester-executor design 8.3, verbatim). Published in the
 * description's `disclosures` at every stage, `off` included: a session admitted before a switch-off is still
 * running under them.
 */
export const SESSION_DISCLOSURES = Object.freeze({
  requesterExecutor:
    "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. The execution protocol does not disclose the response body to the Verifier or the front. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.",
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
    this.evict();
    this.#ready = true;
    this.#log("started", counts);
    return { ok: true, recovered: counts };
  }

  /** Stops new admissions, lets started executions finish, then releases the owner lock. */
  async stop(): Promise<void> {
    this.#admission = false;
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
  // GET /v1/witness (4.1, Q-8)
  // ---------------------------------------------------------------------------------------------------------------

  describe(): Answer {
    const retention = this.#retention();
    // Requester-executor design 7. The mode is offered only while new sessions can actually be admitted for it: the
    // stage says so, the gateway is ready and not fatal, and no pause file is in place (`withdraw` and `pause` both
    // publish the mode as at stage off, so a toolkit that reads this before quoting buys nothing more for it).
    const offered = this.requesterExecutorOn && this.sessionPause === "none";
    const restrictedModes = offered && this.#stage === "restricted" ? ["requester-executor"] : [];
    // The publication contract: one allow-list, published exactly when the mode or at least one profile is
    // restricted (also at stage off, where a restricted profile is used through witness-executor). What is published
    // here is what steps 6 and 9a enforce: the same two arrays.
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
        retention: { bundleDays: retention.bundleDays, bundleMaxBytes: retention.bundleMaxBytes, recordDays: retention.tombstoneDays, nonTerminalRecordsEvicted: false },
        modes: ["witness-executor", ...(offered && this.#stage === "on" ? ["requester-executor"] : [])],
        ...(restriction ? { modesRestricted: [...restrictedModes], restricted: { modes: [...restrictedModes], profiles: [...this.#restrictedProfiles], payers: [...this.#payers] } } : {}),
        verifierSessions: this.#sessionLimits(),
        disclosures: { ...DISCLOSURES, ...SESSION_DISCLOSURES },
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
   * deleted by this code at all (so they outlive the stated minimum). Non-terminal records are never touched.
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

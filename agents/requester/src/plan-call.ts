import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, chmodSync } from "node:fs";
import path from "node:path";

import {
  ATTEMPT_NEUTRAL_SESSION_ERRORS,
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  canonicalFinalOrder,
  deriveOrderId,
  inboundAssetOf,
  isWitnessOrigin,
  MAX_FINAL_ORDER_BYTES,
  MIN_SESSION_MS,
  parseInboundRecord,
  parseMandate,
  witnessRequestId,
  WORKER_EXECUTOR_THRESHOLDS,
  workerExecutorDisclosures,
  ZUSDC_PIN,
  type BodyPrivacyState,
  type ExecutionTransportKind,
  type InboundRecord,
  type Mandate,
  type RecipientCheck,
  type TlsMode,
  type TransportStartResult,
  type Trust,
} from "../../../packages/protocol/src/index.js";
import { fsHooks, privateDir, readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { acquire, inspect } from "../../../packages/runtime/src/owner-lock.js";
import { testPausePoint } from "../../../packages/runtime/src/test-pause.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { checkInboundPin, checkQuote, expiryRefusal, plainDataSnapshot, precheck, profileOf, type IntentFacts } from "./policy.js";
import type { Handover, PrivateQuote, RouterPort } from "./router.js";
import { EXECUTION_RECORD_VERSION, LocalHandoffTransport, localHandoffFile, readExecution, readLocalHandoff, updateExecution, writeExecution, type RequesterTransport } from "./transport-local.js";
import { RequesterExecutorTransport, resumeSession, SESSION_REFUSAL_MESSAGES } from "./transport-requester-executor.js";

/** What the requester tells the human before it signs anything (requirements FR-D9). */
export const DISCLOSURES: readonly string[] = Object.freeze([
  "No refund: once the payment is signed, the amount counts as spent whatever happens afterwards.",
  "The outcome can be 'unknown': the upstream API may or may not have been paid.",
  "Proxy TLS mode: the Router connects to the Provider and relays ciphertext; the claim trusts the network path between the Router and the Provider.",
  "The worker reads the API's plaintext response.",
  "The worker holds the released payment header; it could use it outside the verified session (the loss is bounded to this one call).",
]);

/**
 * The same, for a call executed by a witness (witness design: the witness's executor runs the TLS session; the worker
 * only names the API it wants). The first two lines are unchanged; the last three say who connects, who reads the
 * plaintext and who holds the payment header in this mode.
 */
export const WITNESS_DISCLOSURES: readonly string[] = Object.freeze([
  DISCLOSURES[0]!,
  DISCLOSURES[1]!,
  "Proxy TLS mode: the witness's Verifier connects to the Provider and relays ciphertext between the witness's executor and the Provider; the claim trusts the witness and its network path to the Provider.",
  "The witness's executor reads the API request and its plaintext response while it runs the session. The worker receives nothing during the session; it receives the response afterwards, once this requester has verified the proof and decrypted its own copy.",
  "The witness holds the released payment header for this one call; the worker never receives it.",
]);

/**
 * The same, for a call this requester executes itself (requester-executor design 8.1): the requester runs the TLS
 * session and the proof on this machine, through SubEtha's Verifier. Lines 1 and 2 are unchanged.
 *
 * The fourth line speaks of body privacy and follows the release's body-privacy state (worker-executor requirements
 * WM-7, WD-7): demonstrated — the design's line, verbatim; inconclusive and contrary — the same line with the state's
 * sentence (`bodyPrivacySentence`) in place of the unconditional clause, so that it reads "... has not been
 * demonstrated", or that the Verifier or front can obtain the response body. Throws for an unknown state.
 */
export function requesterExecutorDisclosures(state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  const sentence = bodyPrivacySentence(state);
  const session =
    state === "demonstrated"
      ? "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used, and the execution protocol does not disclose the response body to SubEtha's Verifier or front. The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header."
      : `This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used. ${sentence} The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header.`;
  return Object.freeze([
    DISCLOSURES[0]!,
    DISCLOSURES[1]!,
    "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between this requester's own TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The Provider sees SubEtha's address, not yours.",
    session,
    "The worker receives nothing during the session. Afterwards this requester supplies it the response of a verified call; whoever operates that worker, or the Provider, learns that data. SubEtha learns it if it operates either.",
    "This requester holds the released payment header for this one call. SubEtha's Router issued it and keeps the request, including that header, on the witness host; the worker never receives it.",
    "The session cannot be repeated: if the connection to SubEtha's Verifier drops, or this machine stops, after the attach was sent, the call ends not verified although the Provider may have been paid. On a slow connection (around 1 Mbit/s or below) the session can take longer than the payment credential lasts, with the same result. Nothing is refunded.",
  ]);
}

/** `requesterExecutorDisclosures()` for the release's body-privacy state: what this mode logs before signing. */
export const REQUESTER_EXECUTOR_DISCLOSURES: readonly string[] = requesterExecutorDisclosures();

/**
 * The same, for a call the hired worker executes (worker-executor design 11.1): lines 1 and 2 unchanged, then the
 * five lines of that mode for the body-privacy state (`workerExecutorDisclosures`, the protocol's text).
 */
export function workerExecutorDisclosureLines(state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  return Object.freeze([DISCLOSURES[0]!, DISCLOSURES[1]!, ...workerExecutorDisclosures(state)]);
}

/** `workerExecutorDisclosureLines()` for the release's body-privacy state. */
export const WORKER_EXECUTOR_DISCLOSURES: readonly string[] = workerExecutorDisclosureLines();

/**
 * The disclosure lines of a transport kind: what is logged before anything is signed. `state`: the body-privacy state
 * the two modes that speak of it are worded for (default: the release's); `local` and `witness` do not depend on it.
 */
export function disclosuresFor(kind: RequesterTransport["kind"], state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  if (kind === "worker-executor") return state === BODY_PRIVACY_STATE ? WORKER_EXECUTOR_DISCLOSURES : workerExecutorDisclosureLines(state);
  if (kind === "requester-executor") return state === BODY_PRIVACY_STATE ? REQUESTER_EXECUTOR_DISCLOSURES : requesterExecutorDisclosures(state);
  return kind === "witness" ? WITNESS_DISCLOSURES : DISCLOSURES;
}

/**
 * The two further lines logged before a call paid in zUSDC is signed, in every execution mode, after the lines of the
 * call's transport kind (requester-executor design 14.6, requirement D-6; verbatim). They speak of the payment only:
 * nothing in them depends on the body-privacy state. Never logged for a USDC call.
 */
export const ZUSDC_DISCLOSURES: readonly string[] = Object.freeze([
  "This call is paid in test zUSDC. The receiving address differs per order and this requester cannot check it against a pinned value; it trusts the witness Router's quote for the recipient, bounded by your mandate. At most 0.02 zUSDC per payment.",
  "A malicious or compromised Router could direct these payments to an address of its choosing: this requester cannot establish that an address was prepared by the Coordinator. What it pins (network, token, amount cap, nonce, validity) bounds the spending but does not authenticate the destination. The loss can add up to your mandate's total, within your existing ceilings. With USDC the recipient is pinned. Neither asset guarantees delivery.",
]);

/**
 * What the user is told when this data directory is quarantined (requirements E-5, as amended): something a previous
 * run started here could not be confirmed stopped. Logged whenever that state refuses or holds back a call.
 */
export const QUARANTINE_MESSAGE =
  "This data directory is quarantined: a process started by an earlier run here could not be confirmed stopped, so nothing of that run was deleted. Until a person has resolved it, no new paid call starts here, and no session or proof of a call already paid for is run; their deadlines keep running, so such a call can end paid, not verified and not refunded. To resolve it, stop the requester, end any process that earlier run left behind, and run: poc quarantine-resolve <taskId>";

/**
 * Requester-executor transport: where a call's session stands, from the transport's own durable state
 * (`execution.json` `session.state`, the authority), and until when (ms since epoch) that can still change by itself
 * or by a later attempt. After `until` nothing can verify the call any more.
 *  - `not_started` (no state, `prepared`, `supervised`, `attach_sent`, `unknown`, an attempt-neutral refusal): an
 *    attach may still be sent while both the credential and the session deadline are ahead (design 5.2 step 1);
 *  - `running` (`attached`, `gate_opened`): the binary may be running, here or under another process; its supervisor
 *    ends it at `sessionBy` plus a minute at the latest, and the state then becomes `session_done` or a failure;
 *  - `finished` (`session_done`): a proof may be run until the attest deadline `returnBundleBy`;
 *  - `published` (`bundle_ready`): the bundle exists and only has to be collected and attested; the Router takes an
 *    attest up to its own timeout, which `returnBundleBy` precedes by a minute;
 *  - `ended` (a terminal refusal or failure): nothing changes any more.
 */
export type SessionPhase = "not_started" | "running" | "finished" | "published" | "ended";
const neutralRefusal = (state: string): boolean => state.startsWith("refused:") && (ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(state.slice("refused:".length));
/** After `sessionBy`: the supervisor's own grace for the binary (a minute) and the time stopping it may take. */
const SESSION_RUNNING_GRACE_MS = 90_000;
export function sessionPhase(callDir: string, deadlines: NonNullable<CallRecord["deadlines"]>): { readonly phase: SessionPhase; readonly until: number; readonly state: string | undefined } {
  const state = readExecution(callDir)?.session?.state;
  if (state === "bundle_ready") return { phase: "published", until: deadlines.returnBundleBy + ATTEST_MARGIN_MS, state };
  if (state === "session_done") return { phase: "finished", until: deadlines.returnBundleBy, state };
  if (state === "attached" || state === "gate_opened") return { phase: "running", until: deadlines.sessionBy + SESSION_RUNNING_GRACE_MS, state };
  if (state === undefined || state === "prepared" || state === "supervised" || state === "attach_sent" || state === "unknown" || neutralRefusal(state)) {
    return { phase: "not_started", until: Math.min(deadlines.credentialExpiresAt, deadlines.sessionBy), state };
  }
  return { phase: "ended", until: 0, state };
}

/** The requester's private record of one call. Holds no key and no bearer; `random16Hex` is the order_id preimage part. */
export interface CallRecord {
  readonly version: "subetha-call-v1";
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly random16Hex: string;
  readonly requestId: string;
  readonly api: { readonly method: "GET"; readonly host: string; readonly port: 443; readonly path: string };
  readonly intentSha256: string;
  readonly quoteId: string;
  readonly paymentId: string;
  readonly tls: { readonly mode: TlsMode; readonly trust: Trust };
  readonly amounts: { readonly total: string; readonly upstream: string; readonly routerFee: string; readonly asset: string; readonly network: string };
  readonly deadlines?: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
  /** sha256 of the canonical final-order bytes (design 4.4); set when the final order is published. */
  readonly finalOrderSha256?: string;
  readonly execution?: { readonly transport: ExecutionTransportKind; readonly idempotencyKey: string; readonly witnessOrigin?: string };
  /**
   * Worker-executor calls only (absent for every other kind, whose records are unchanged): the mode this call was
   * PLANNED in and the witness origin of its transport, written with the first `call.json` — before the ledger
   * reservation, so before anything is signed. `execution` appears only once the execution is requested; a call that
   * ends earlier (the stop before finalize, a failed finalize, a lost purchase answer) would otherwise carry nothing
   * that says which mode's rules its verdict follows. Read through `callKindOf` / `callWitnessOriginOf`.
   */
  readonly planned?: { readonly transport: "worker-executor"; readonly witnessOrigin: string };
  /**
   * A call paid in zUSDC only (absent for a USDC call, whose record is unchanged): the payment record of the call
   * (requester-executor design 6, 14.3) — the asset, the recipient the QUOTE named for this one order (there is no
   * pinned recipient to compare it with) and the result of the recipient check. Written with the first `call.json`,
   * before the ledger reservation and before anything is signed. This record is the authority: the purchase lines of
   * the ledger and the verdict repeat it, and verification and the audit compare them with it (`inboundPaymentOf`).
   */
  readonly inboundPayment?: InboundRecord;
}

/**
 * The payment record of a call as its own record holds it. `{ ok: true }` without `payment`: a USDC call (no member).
 * `{ ok: false }`: the member is there and is not a payment record — such a call is neither treated as a USDC call
 * nor given a record made up here; its callers refuse it.
 */
export function inboundPaymentOf(call: { readonly inboundPayment?: unknown }): { readonly ok: true; readonly payment?: InboundRecord } | { readonly ok: false } {
  const recorded: unknown = call.inboundPayment;
  if (recorded === undefined) return Object.hasOwn(call, "inboundPayment") ? { ok: false } : { ok: true };
  const payment = parseInboundRecord(recorded);
  return payment === undefined ? { ok: false } : { ok: true, payment };
}

/**
 * The transport kind of a call from its own record: the kind its execution was requested with; for a worker-executor
 * call that has no execution request yet, the mode it was planned in. `undefined`: a call without either (local, or
 * from before the transports).
 */
export function callKindOf(call: Pick<CallRecord, "execution" | "planned">): ExecutionTransportKind | undefined {
  if (call.execution !== undefined) return call.execution.transport;
  return call.planned?.transport === "worker-executor" ? "worker-executor" : undefined;
}

/**
 * Whether what a call's records say about its mode agrees — checked before `callKindOf` is relied on (verification
 * refuses with `call_record_inconsistent`, the audit reports it; neither ever chooses between two answers):
 *  - `planned`, when present, is exactly `{ transport: "worker-executor", witnessOrigin: <witness origin> }`;
 *  - the ledger's reservation line of the call says `planned: "worker-executor"` exactly when the call record has
 *    `planned` (the line is written, fsynced, before anything is signed, by the same planner): a `planned` member
 *    added to a record afterwards has no such line, and a line without the member is equally a disagreement;
 *  - with an execution request: a worker-executor execution exactly when `planned` is present, for the same origin.
 * A call of the three other kinds has no `planned` in either place and is consistent as before.
 */
export function callModeConsistent(call: Pick<CallRecord, "execution" | "planned">, reservation: { readonly planned?: unknown } | undefined): boolean {
  const planned: unknown = call.planned;
  if (planned !== undefined) {
    if (!isRecord(planned) || Object.keys(planned).length !== 2 || planned["transport"] !== "worker-executor" || !isWitnessOrigin(planned["witnessOrigin"])) return false;
  }
  // No reservation line: an unreserved call (the planner writes `call.json` first and reserves right after). There is
  // nothing for `planned` to disagree with; the callers treat such a call as not reserved, not as inconsistent.
  if (reservation === undefined) return true;
  if ((reservation.planned === undefined) !== (planned === undefined)) return false;
  if (reservation.planned !== undefined && reservation.planned !== "worker-executor") return false;
  const execution = call.execution;
  if (execution === undefined) return true;
  if ((execution.transport === "worker-executor") !== (planned !== undefined)) return false;
  return planned === undefined || execution.witnessOrigin === (planned as { witnessOrigin: string }).witnessOrigin;
}

/** The witness origin a call is bound to, from the same two members and in the same order as `callKindOf`. */
export function callWitnessOriginOf(call: Pick<CallRecord, "execution" | "planned">): string | undefined {
  if (call.execution !== undefined) return call.execution.witnessOrigin;
  return call.planned?.transport === "worker-executor" && typeof call.planned.witnessOrigin === "string" ? call.planned.witnessOrigin : undefined;
}

export interface PlanCallDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  /** Design 6.1. Default: the local hand-off to a worker on this machine (`options.handoffDir`). */
  readonly transport?: RequesterTransport;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
  /**
   * The recipient check of a zUSDC payment through the Coordinator (requester-executor design 14.9, task CZ3).
   * DECLARED HERE AND NOT CALLED YET: until that task wires it between the signature and the purchase, every zUSDC
   * call is recorded with `recipientCheck: "not_configured"` and nothing is asked of anyone. The toolkit leaves it
   * unset. (The name is a callable only here; the per-call result is `inboundPayment.recipientCheck`.)
   */
  readonly recipientCheck?: (input: { readonly credential: string; readonly offer: unknown }) => Promise<RecipientCheck>;
}

export interface PlanCallOptions {
  /** The requester's private home (0700): mandate.json, ledger.jsonl, calls/. */
  readonly home: string;
  /** The directory shared with the worker (local transport). */
  readonly handoffDir: string;
  readonly target: { readonly method: string; readonly host: string; readonly path: string };
  readonly trust: Trust;
  /** The hire orchestrator's persisted `planning.callNumber` (design 6.2): asserted under the plan lock before any reservation. */
  readonly expectCallNumber?: number;
  /**
   * Delegated mode only (specs/delegated-d.md DB-2, DB-5): the budget-tree check of this quoted call against every
   * ancestor and its fsynced `tree_reserved` line, in one synchronous call. It runs after the node's own `checkQuote`
   * and immediately before the per-home `call_reserved` (order: tree_reserved → call_reserved → sign). A refusal
   * ends the call before anything is reserved or signed; a throw (the journal could not be written or is corrupt)
   * propagates and nothing is signed. Absent: the default path, unchanged.
   */
  readonly treeReserve?: (call: { readonly callNumber: number; readonly orderId: string; readonly intentSha256: string; readonly quoteId: string; readonly paymentId: string; readonly total: string }) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /**
   * Worker-executor mode (design 9): the hire's seq this call answers. When set it is passed to the transport's
   * `reserve` as `worker: { seq }`; absent, `reserve` is called exactly as before.
   */
  readonly workerSeq?: number;
}

export type PlanCallStage = "mandate" | "lock" | "internal" | "policy" | "capacity" | "keygen" | "quote" | "sign" | "purchase" | "finalize" | "execution";

export type PlanCallResult =
  | { readonly ok: true; readonly callNumber: number; readonly paymentId: string; readonly handoffCallDir: string; readonly call: CallRecord; readonly execution: "started" | "exists" | "unknown" }
  | { readonly ok: false; readonly stage: PlanCallStage; readonly reason: string; readonly signed: boolean; readonly callNumber?: number; readonly paymentId?: string; /** What to tell the user, where the reason has a fixed text (requester-executor design 5.2). */ readonly message?: string };

const ATTEST_MARGIN_MS = 60_000;
/** `payer-finalize-order`: the shared wait (ms) of every transport kind but worker-executor. */
const FINALIZE_TIMEOUT_MS = 60_000;
/**
 * Worker-executor only: a `call_purchase` outcome written AFTER `awaiting_session` when R stopped before finalize
 * (design 2). Terminal for the call: a resume ends it with the line's reason and never finalizes.
 */
const NOT_FINALIZED = "not_finalized";
const CREDENTIAL_LIFETIME_TOO_SHORT = "credential_lifetime_too_short";

/** Worker-executor design 2: less than `T_register` left of the credential or of the session window. */
function tooLateToRegister(deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number }, nowMs: number): boolean {
  return !(Math.min(deadlines.credentialExpiresAt, deadlines.sessionBy) - nowMs >= WORKER_EXECUTOR_THRESHOLDS.tRegisterMs);
}

/** This kind's own finalize timeout (worker-executor design 2); `undefined` for every other kind: the shared default. */
function finalizeTimeoutFor(kind: ExecutionTransportKind): number | undefined {
  return kind === "worker-executor" ? WORKER_EXECUTOR_THRESHOLDS.finalizeTimeoutMs : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadMandate(home: string): Mandate | undefined {
  const parsed = parseMandate(readJson(path.join(home, "mandate.json")));
  return parsed.ok ? parsed.value : undefined;
}

export function callDirOf(home: string, callNumber: number): string {
  return path.join(home, "calls", String(callNumber));
}

export function transportOf(deps: { readonly transport?: RequesterTransport }, options: { readonly home: string; readonly handoffDir: string }): RequesterTransport {
  return deps.transport ?? new LocalHandoffTransport({ home: options.home, handoffDir: options.handoffDir });
}

/**
 * The call's DECISION lock (`calls/<n>/verify.lock`): whoever decides a call's verdict holds it. The ONE place this
 * lock is acquired — verification (`verifyCall`) and terminal recording (`recordUnverified`) both come through here.
 *
 * The lock names its owner and follows specs/requester-crash-recovery.md (`packages/runtime/src/owner-lock.ts`): it
 * is taken over only from an owner that is confirmed dead, by the module, and that takeover is logged once by the
 * process that made it. A try-lock with three answers:
 *  - `held`: this call holds it; `release` gives it back;
 *  - `busy`: a live owner holds it (the caller decides whether to wait and ask again);
 *  - `blocked`: it is held and its owner cannot be confirmed gone (an owner whose identity cannot be checked, a lock
 *    file of an older build, an I/O failure): nothing was taken over, and asking again does not help. The module
 *    logs the reason once per process.
 * Callers answer `verification_in_progress` for both `busy` and `blocked`, as before this lock named its owner.
 * `log` receives the module's lines (takeover, block); without it they go to standard error.
 *
 * A takeover grants only what the lock granted: whoever holds it reads the call's record and ledger as they are and
 * validates any saved verdict before using it (`verifyLocked`, `existingVerdict`); nothing is decided twice.
 *
 * THE PLANNER DOES NOT TAKE THIS LOCK. Planning and deciding cannot conflict over a call, by a rule over the ledger
 * instead of a lock: a verdict is recorded only for a call whose ledger has BOTH its reservation line and a
 * `call_purchase` line (`recordUnverified` answers `call_not_reserved` / `call_still_being_planned` otherwise;
 * `verifyCall` needs the deadlines of a purchase that was answered). The planner signs and buys only between those
 * two lines, and after the second nothing signs or buys for the call again. So no verdict exists for a call the
 * planner has yet to reserve, and no call with a recorded ending is paid for afterwards; a recorder either finds
 * the lines or records nothing. The planner therefore never refuses, waits or dies holding this lock, and a
 * reservation interrupted between the tree's charge and the home's line is repaired as before.
 *
 * LOCK ORDER: `verify.lock` (one call's decision) BEFORE a transport's own per-call locks. Nothing that holds
 * `verify.lock` takes `plan.lock` (the home's planner), and the planner takes no decision lock.
 */
/** The name of a call's decision lock inside its call directory. */
export const DECISION_LOCK_FILE = "verify.lock";

export type DecisionLock ={ readonly status: "held"; readonly release: () => void } | { readonly status: "busy" } | { readonly status: "blocked" };

export function tryDecisionLock(callDir: string, log?: (line: string) => void, budgetMs?: number): DecisionLock {
  let result: ReturnType<typeof acquire>;
  try {
    // `budgetMs`: what the caller has left of a bounded wait; the module then takes no longer than that for this
    // acquisition (absent: the module's own budget).
    result = acquire(path.join(callDir, DECISION_LOCK_FILE), { ...(log === undefined ? {} : { log }), ...(budgetMs === undefined ? {} : { budgetMs }) });
  } catch {
    // The module answers every failure it knows as `blocked`; anything else is not a held lock either.
    return { status: "blocked" };
  }
  if (result.status !== "held") return { status: result.status };
  const held = result.lock;
  // A lock this owner lost meanwhile is logged by the module (`lock_lost`) and never repaired.
  return { status: "held", release: (): void => void held.release() };
}

/**
 * Takes the planner lock (`<home>/plan.lock`) through the lock module: taken over only from an owner that is
 * confirmed dead (specs/requester-crash-recovery.md 3.2). `undefined` for a live owner (`busy`) and for an owner that
 * cannot be confirmed gone (`blocked`; the module logs the reason once per process): the callers answer
 * `another_call_is_being_planned` for both. A takeover changes nothing else: the caller runs what it ran before.
 */
function takePlanLock(home: string, log?: (line: string) => void): (() => void) | undefined {
  privateDir(home);
  try {
    const result = acquire(path.join(home, "plan.lock"), log === undefined ? {} : { log });
    if (result.status !== "held") return undefined;
    const held = result.lock;
    return (): void => void held.release();
  } catch {
    return undefined;
  }
}

/**
 * Steps 1–8 of one API call (design section 6, witness design 6.1): keygen, intent, capacity, quote, mandate check,
 * ledger reservation, signing the inbound payment, purchase, final order, execution start. Nothing is retried. After
 * the ledger reservation exists the amount stays spent on every path, and the purchase is never repeated.
 */
export async function planCall(deps: PlanCallDeps, options: PlanCallOptions): Promise<PlanCallResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const transport = transportOf(deps, options);
  const ledgerFile = path.join(options.home, "ledger.jsonl");

  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, stage: "mandate", reason: "mandate_missing_or_invalid", signed: false };
  // The asset this task pays in is the mandate's (its `inbound` address; never changed for a task, never taken from
  // a quote). zUSDC: the pin of design 14.3 applies at the policy check and again before the signer, the payment
  // record is written, and two more lines are disclosed. Anything else: exactly the path before zUSDC existed.
  const paysZusdc = inboundAssetOf(mandate.inbound)?.asset === "zusdc";

  // One planner at a time: reserve -> sign must not race another call on the same budget.
  const unlock = takePlanLock(options.home, deps.log);
  if (unlock === undefined) return { ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false };

  try {
    // 0. Checks that need no I/O at all: expiry, the API allowlist, exhausted count or total.
    const before = summarize(readLedger(ledgerFile));
    const pre = precheck(mandate, before, options.target, now());
    if (!pre.ok) {
      appendLedger(ledgerFile, { type: "call_refused", reason: pre.reason, host: options.target.host, path: options.target.path }, now);
      log(`requester: refused before any payment: ${pre.reason}`);
      return { ok: false, stage: "policy", reason: pre.reason, signed: false };
    }
    const api = pre.api;
    const callNumber = before.calls + 1;
    if (options.expectCallNumber !== undefined && options.expectCallNumber !== callNumber) return { ok: false, stage: "internal", reason: "call_number_mismatch", signed: false };
    const callDir = privateDir(callDirOf(options.home, callNumber));
    const keys = path.join(callDir, "keys");
    // A call number that was never reserved is used again, and its directory with it. That directory may hold the
    // call's decision lock: a recorder that came for the unreserved call made it (and was answered
    // `call_not_reserved`), or an older build left a lock file there. The planner takes no decision lock (see
    // `tryDecisionLock`), but it does not plan into a call directory whose decision lock somebody holds: a live
    // owner, an owner that cannot be confirmed gone, or a lock file of an older build refuse this call with the
    // planner's own busy reason, before anything is generated, quoted or reserved — and nothing there is touched.
    // A free lock directory, or one left by an owner that is confirmed dead, does not refuse (nothing is taken over
    // here: whoever decides the call later acquires it). Looked at through the lock module's `inspect` only.
    const decisionLock = path.join(callDir, DECISION_LOCK_FILE);
    if (existsSync(decisionLock)) {
      let held = true;
      try {
        // A lock that refuses the call is reported (the module: once per process for each lock entry) to the
        // caller's log, or — as the acquisitions do without one — to standard error; `inspect` alone reports nowhere.
        const found = inspect(decisionLock, { log: deps.log ?? ((line: string): void => void process.stderr.write(`${line}\n`)) });
        held = found.status === "busy" || found.status === "blocked";
      } catch {
        held = true;
      }
      if (held) return { ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false };
    }
    // Gives up this unreserved call: everything the planner wrote in its directory goes — but never the decision
    // lock (its directory stays for good, and a lock file of an older build is never removed), nor a first use of it
    // that is still under way; those belong to the lock module. The directory itself goes only when it is empty.
    const discard = (): void => {
      for (const entry of readdirSync(callDir)) {
        if (entry === DECISION_LOCK_FILE || entry.startsWith(`${DECISION_LOCK_FILE}.init-`)) continue;
        rmSync(path.join(callDir, entry), { recursive: true, force: true });
      }
      try {
        rmdirSync(callDir);
      } catch {
        // Not empty (the lock is there) or already gone.
      }
    };

    // 1. Key generation with the task-bound order_id. The Grumpkin secret stays in `keys/` (written by the lab binary).
    const random16 = random(16);
    const orderId = deriveOrderId(mandate.taskId, callNumber, random16);
    const keygen = await deps.lab.run(["payer-keygen", "--payer-dir", keys, "--order-id", orderId, "--host", api.host, "--port", "443", "--path", api.path, "--method", "GET"], 60_000, path.join(callDir, "lab-keygen.log"));
    const order = keygen.code === 0 ? readJson(path.join(keys, "order.json")) : undefined;
    const payerPk = isRecord(order) && isRecord(order["payer_pk"]) ? order["payer_pk"] : undefined;
    if (!isRecord(order) || payerPk === undefined || typeof payerPk["x"] !== "string" || typeof payerPk["y"] !== "string" || order["order_id"] !== orderId) {
      discard();
      return { ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false };
    }

    // 2. Intent: the requester alone decides host, path, method and the amount limits.
    const intentBytes = deps.router.envelopeBytes(order, api.upstream, { network: mandate.inbound.network, asset: mandate.inbound.asset, maxTotal: mandate.perCallMaxTotal });
    const intentSha256 = sha256Hex(intentBytes);
    writePrivate(path.join(callDir, "intent.json"), intentBytes);
    // The witness principal is shared (C6) and the Router keys quotes by principal and request id: 128 random bits.
    const requestId = transport.kind !== "local" ? witnessRequestId(mandate.taskId, callNumber, random(16)) : `dlg-${mandate.taskId}-${callNumber}-${Buffer.from(random(4)).toString("hex")}`;
    const profileId = profileOf(mandate, api);

    // 2a. Executor capacity before buying (design 4.5). Nothing has been quoted or signed.
    // Requester-executor: before the capacity check (so before any quote), decided calls of this home that still hold
    // session output are cleaned. A busy lock there is skipped; it is never a reason to refuse this call.
    await sweepDecidedCalls(transport, options.home);
    const capacity = await transport.reserve({ profileId, requestId, ...(options.workerSeq === undefined ? {} : { worker: { seq: options.workerSeq } }) });
    if (!capacity.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: `execution_capacity:${capacity.reason}`, host: api.host, path: api.path }, now);
      const quarantined = transport.kind === "requester-executor" && capacity.reason === "cleanup_unconfirmed";
      if (quarantined) log(`requester: ${QUARANTINE_MESSAGE}`);
      return { ok: false, stage: "capacity", reason: `execution_capacity:${capacity.reason}`, signed: false, ...(quarantined ? { message: QUARANTINE_MESSAGE } : {}) };
    }

    // 3. Quote. The Router reads the upstream price without paying.
    const quoted = await deps.router.privateQuote({ profileId, requestId, intentB64: intentBytes.toString("base64") });
    if (!quoted.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: `quote_failed:${quoted.error}`, host: api.host, path: api.path }, now);
      return { ok: false, stage: "quote", reason: `quote_failed:${quoted.error}${quoted.reason === undefined ? "" : `:${quoted.reason}`}`, signed: false };
    }
    // zUSDC: from here on the quote is ONE plain-data copy of what the Router port returned (`plainDataSnapshot`: own
    // data properties only). The policy check, the check before the signer, the offer handed to the signer, the
    // purchase and the saved quote all use that copy, so what is checked is what is signed; a quote that is not plain
    // data is refused like any malformed quote. A USDC call uses the port's object as it always did.
    let quote: PrivateQuote = quoted.quote;
    if (paysZusdc) {
      const copy = plainDataSnapshot(quoted.quote);
      if (!isRecord(copy) || !isRecord(copy["source"]) || !isRecord(copy["private"]) || !isRecord(copy["pricing"]) || !isRecord(copy["approval"]) || typeof copy["paymentId"] !== "string" || typeof copy["ownerKey"] !== "string") {
        discard();
        appendLedger(ledgerFile, { type: "call_refused", reason: "quote_malformed", host: api.host, path: api.path }, now);
        log("requester: refused before any payment: quote_malformed");
        return { ok: false, stage: "policy", reason: "quote_malformed", signed: false };
      }
      quote = copy as unknown as PrivateQuote;
    }

    // 4. Mandate check on the quote. Nothing has been signed; the Router has seen no payment.
    const facts: IntentFacts = { taskId: mandate.taskId, callNumber, random16, method: "GET", host: api.host, path: api.path, orderId, payerPk: { x: payerPk["x"], y: payerPk["y"] }, intentSha256, outboundMaxAmount: api.upstream.maxAmount, inboundMaxTotal: mandate.perCallMaxTotal };
    const decision = checkQuote(mandate, before, facts, quote, now());
    if (!decision.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: decision.reason, host: api.host, path: api.path }, now);
      log(`requester: refused before any payment: ${decision.reason}`);
      return { ok: false, stage: "policy", reason: decision.reason, signed: false };
    }
    // 4b. Worker-executor only (design 2 and 9, "Credential floor"): the lifetime the Router guarantees an issued
    // credential must leave room for this mode's path to the worker. R cannot see the offer's lifetime before paying,
    // so the Router's published floor is what it requires. Refused like a policy refusal: nothing reserved or signed.
    if (transport.kind === "worker-executor") {
      const floor = isRecord(quote.private["policy"]) ? quote.private["policy"]["minCredentialLifetimeMs"] : undefined;
      if (typeof floor !== "number" || !Number.isFinite(floor) || floor < WORKER_EXECUTOR_THRESHOLDS.minIssuedCredentialLifetimeMs) {
        discard();
        appendLedger(ledgerFile, { type: "call_refused", reason: "credential_floor_too_low", host: api.host, path: api.path }, now);
        log("requester: refused before any payment: credential_floor_too_low");
        return { ok: false, stage: "policy", reason: "credential_floor_too_low", signed: false };
      }
    }
    // 4c. A reservation with an end (worker-executor design 9; the other transports return none): it must still be
    // usable when the hand-over can reach the worker. Checked here, before anything is reserved in the ledger, written
    // or signed: the call is refused and costs nothing. Without `expiresAtMs` this check does not exist.
    if (capacity.expiresAtMs !== undefined && !(capacity.expiresAtMs - now() >= WORKER_EXECUTOR_THRESHOLDS.minReservationRemainingMs)) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: "execution_capacity:reservation_expiring", host: api.host, path: api.path }, now);
      log("requester: refused before any payment: execution_capacity:reservation_expiring");
      return { ok: false, stage: "capacity", reason: "execution_capacity:reservation_expiring", signed: false };
    }
    // 4d. zUSDC only: the payment record of this call. The recipient is the one the QUOTE names for this order (the
    // policy check above required the offer to pay exactly it); it is compared with no pinned value. The recipient
    // check through the Coordinator is not configured in this build (`PlanCallDeps.recipientCheck`). A recipient that
    // is not an address cannot pass the pin; should it get here, the call is refused like any policy refusal.
    let inboundPayment: InboundRecord | undefined;
    if (paysZusdc) {
      const declared = isRecord(quote.private["inbound"]) ? quote.private["inbound"]["payTo"] : undefined;
      inboundPayment = parseInboundRecord({ asset: "zusdc", recipient: declared, recipientCheck: "not_configured" });
      if (inboundPayment === undefined) {
        discard();
        appendLedger(ledgerFile, { type: "call_refused", reason: "inbound_recipient_mismatch", host: api.host, path: api.path }, now);
        log("requester: refused before any payment: inbound_recipient_mismatch");
        return { ok: false, stage: "policy", reason: "inbound_recipient_mismatch", signed: false };
      }
    }
    for (const line of disclosuresFor(transport.kind)) log(`requester: disclosure: ${line}`);
    if (paysZusdc) for (const line of ZUSDC_DISCLOSURES) log(`requester: disclosure: ${line}`);

    // The quote is kept without the ownerKey; the ownerKey gets its own 0600 file and is never handed over.
    const { ownerKey, ...subject } = quote;
    writePrivateJson(path.join(callDir, "quote.json"), subject);
    writePrivateJson(path.join(callDir, "owner.json"), { ownerKey });
    if (capacity.slotId !== undefined) writePrivateJson(path.join(callDir, "slot.json"), { slotId: capacity.slotId, ...(capacity.expiresAtMs === undefined ? {} : { expiresAtMs: capacity.expiresAtMs }) });
    const call: CallRecord = {
      version: "subetha-call-v1",
      taskId: mandate.taskId,
      callNumber,
      orderId,
      random16Hex: Buffer.from(random16).toString("hex"),
      requestId,
      api: { method: "GET", host: api.host, port: 443, path: api.path },
      intentSha256,
      quoteId: quote.quoteId,
      paymentId: quote.paymentId,
      tls: { mode: decision.tlsMode, trust: options.trust },
      amounts: { total: decision.total, upstream: decision.upstream, routerFee: decision.routerFee, asset: mandate.inbound.asset, network: mandate.inbound.network },
      // Worker-executor only: the planned mode, durable before the ledger reservation and before anything is signed.
      ...(transport.kind === "worker-executor" && transport.witnessOrigin !== undefined ? { planned: { transport: "worker-executor" as const, witnessOrigin: transport.witnessOrigin } } : {}),
      // zUSDC only: where this call's payment goes, durable before the ledger reservation and before anything is signed.
      ...(inboundPayment === undefined ? {} : { inboundPayment }),
    };
    // The same record on every purchase line from the signature on (nothing for a USDC call).
    const paid = inboundPayment === undefined ? {} : { inboundPayment };
    writePrivateJson(path.join(callDir, "call.json"), call);

    // 4a. Delegated mode: every ancestor's budget, checked and journaled in one synchronous step (DB-2).
    if (options.treeReserve !== undefined) {
      const tree = options.treeReserve({ callNumber, orderId, intentSha256, quoteId: quote.quoteId, paymentId: quote.paymentId, total: decision.total });
      if (!tree.ok) {
        discard();
        appendLedger(ledgerFile, { type: "call_refused", reason: tree.reason, host: api.host, path: api.path }, now);
        log(`requester: refused before any payment: ${tree.reason}`);
        return { ok: false, stage: "policy", reason: tree.reason, signed: false };
      }
      testPausePoint("after_tree_reserved");
    }

    // 5. Reserve in the ledger (durable) BEFORE signing. From here on the amount is spent.
    // This one append is also the boundary for recording a verdict: before the line exists nobody records one for
    // this call (`recordUnverified`: `call_not_reserved`), after it a recorder finds the line and the mode it names.
    // So the planner takes no lock here and never stops here (see `tryDecisionLock`).
    appendLedger(ledgerFile, { type: "call_reserved", callNumber, orderId, intentSha256, quoteId: quote.quoteId, paymentId: quote.paymentId, total: decision.total, upstream: decision.upstream, routerFee: decision.routerFee, ...(call.planned === undefined ? {} : { planned: call.planned.transport }) }, now);
    testPausePoint("after_call_reserved");

    // 6. Sign the inbound payment with the funding key (environment only) and purchase. No retry on any outcome.
    // The deadlines are read again here, as the last thing before the signer: time passed since the policy check
    // (disclosures, durable writes). A call stopped here was never signed, but its reservation stays consumed.
    // zUSDC: the whole pin is applied again at the same instant, on the clock as it reads NOW — the authorization's
    // remaining lifetime (10 s to 150 s) is the requester's own bound and time has passed since the policy check. A
    // quote that no longer satisfies it is not signed and never signed with a shortened validity.
    const signingAt = now();
    const pinnedNow = paysZusdc ? checkInboundPin(ZUSDC_PIN, quote, signingAt) : undefined;
    const late = expiryRefusal(mandate, quote, signingAt) ?? (pinnedNow === undefined || pinnedNow.ok ? undefined : pinnedNow.reason);
    if (late !== undefined) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed", reason: `${late}_before_signing` }, now);
      log(`requester: not signed: ${late} immediately before signing; the reserved amount stays spent`);
      return { ok: false, stage: "sign", reason: `${late}_before_signing`, signed: false, callNumber, paymentId: quote.paymentId };
    }
    let credential: string;
    try {
      // A zUSDC call hands the signer the quote too, so a port that holds the zUSDC pin applies it itself before it
      // reads the key (`routerFromAccess`). A USDC call is signed with the offer alone, as before.
      credential = paysZusdc ? await deps.router.signInbound(quote.source.offer, { quote }) : await deps.router.signInbound(quote.source.offer);
    } catch {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed" }, now);
      return { ok: false, stage: "sign", reason: "inbound_payment_not_signed", signed: false, callNumber, paymentId: quote.paymentId };
    }
    appendLedger(ledgerFile, { type: "call_signed", callNumber }, now);
    testPausePoint("after_call_signed");

    let handover: Handover;
    try {
      // Worker-executor only (design 2): this kind's own purchase timeout, so that the path from signing to the
      // hand-over stays inside the worker's reservation. The other kinds pass nothing and keep the shared default.
      const purchased = await deps.router.privatePurchase({ quote, requestId, credential, ...(transport.kind === "worker-executor" ? { executeTimeoutMs: WORKER_EXECUTOR_THRESHOLDS.purchaseTimeoutMs } : {}) });
      if (purchased.outcome !== "awaiting_session" || !("handover" in purchased)) {
        const detail = "reason" in purchased && purchased.reason !== undefined ? purchased.reason : "error" in purchased && purchased.error !== undefined ? purchased.error : undefined;
        appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: purchased.outcome, ...(detail === undefined ? {} : { reason: detail }), ...paid }, now);
        return { ok: false, stage: "purchase", reason: `${purchased.outcome}${detail === undefined ? "" : `:${detail}`}`, signed: true, callNumber, paymentId: quote.paymentId };
      }
      handover = purchased.handover;
    } catch {
      // The response was lost: the Router may have settled the inbound payment. Not retried.
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "response_lost", ...paid }, now);
      return { ok: false, stage: "purchase", reason: "purchase_response_lost", signed: true, callNumber, paymentId: quote.paymentId };
    }

    testPausePoint("after_purchase_returned");

    // 6a. Hand-over artifacts first (each fsynced), and only then the ledger line (design 6.1 write order): the
    // Router returns the header and the Verifier address once (C8), so a resume must find them on disk.
    const policy = isRecord(quote.private["policy"]) ? quote.private["policy"] : {};
    const attestWindow = typeof policy["attestTimeoutMs"] === "number" && policy["attestTimeoutMs"] > ATTEST_MARGIN_MS ? policy["attestTimeoutMs"] - ATTEST_MARGIN_MS : 0;
    const deadlines = { credentialExpiresAt: handover.deadlines.credentialExpiresAt, sessionBy: handover.deadlines.sessionBy, returnBundleBy: handover.deadlines.sessionBy + attestWindow };
    writePrivate(path.join(callDir, "payment_header.json"), JSON.stringify(handover.headerFile));
    writePrivate(path.join(callDir, "release.json"), Buffer.from(handover.releaseB64, "base64"));
    writePrivateJson(localHandoffFile(callDir), { verifierAddress: handover.verifier.address, deadlines });
    const withDeadlines: CallRecord = { ...call, paymentId: handover.paymentId, deadlines };
    writePrivateJson(path.join(callDir, "call.json"), withDeadlines);
    appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "awaiting_session", ...paid }, now);
    testPausePoint("after_purchase");

    // 6b. Worker-executor only (design 2, "Check right after the purchase answer, before finalize"): with too little
    // of the credential or of the session window left to register a grant, R stops here. Paid, not verified; nothing
    // is finalized, granted or registered, and the credential never leaves R.
    if (transport.kind === "worker-executor" && tooLateToRegister(deadlines, now())) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: NOT_FINALIZED, reason: CREDENTIAL_LIFETIME_TOO_SHORT, ...paid }, now);
      log(`requester: call ${callNumber} is paid and not verified: ${CREDENTIAL_LIFETIME_TOO_SHORT} when the purchase answer arrived; nothing was finalized`);
      return { ok: false, stage: "finalize", reason: CREDENTIAL_LIFETIME_TOO_SHORT, signed: true, callNumber, paymentId: handover.paymentId };
    }

    // 7. The requester builds the final order itself and publishes it atomically.
    const finalized = await finalizeOrder(deps.lab, callDir, withDeadlines, finalizeTimeoutFor(transport.kind));
    if (!finalized.ok) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "finalize_failed", reason: finalized.reason, ...paid }, now);
      return { ok: false, stage: "finalize", reason: finalized.reason, signed: true, callNumber, paymentId: handover.paymentId };
    }

    // 8. Start the execution through the transport.
    return await startExecution({ transport, now, random, log, ledgerFile }, options, callDir, finalized.call, ownerKey, finalized.bytes, capacity.slotId);
  } finally {
    unlock();
  }
}

/**
 * Finalize through a staging file and publish atomically (design 6.1): the lab writes `order_final.staging.json`
 * (removed first: the lab refuses to overwrite); R checks the exit code, parses the output strictly, checks order id
 * and target against its own call, computes the canonical bytes and `finalOrderSha256` (4.4), renames the staging file
 * to `order_final.json` (fsync file and directory), then records the digest in `call.json`.
 *
 * `timeoutMs`: how long the lab may take (ms; default the shared 60,000). A run that does not finish in time fails
 * like any other finalize failure.
 */
export async function finalizeOrder(lab: Lab, callDir: string, call: CallRecord, timeoutMs: number = FINALIZE_TIMEOUT_MS): Promise<{ ok: true; call: CallRecord; bytes: Buffer } | { ok: false; reason: string }> {
  const staging = path.join(callDir, "order_final.staging.json");
  const orderFinal = path.join(callDir, "order_final.json");
  rmSync(staging, { force: true });
  const finalize = await lab.run(["payer-finalize-order", "--intent", path.join(callDir, "intent.json"), "--payment-header-file", path.join(callDir, "payment_header.json"), "--out", staging], timeoutMs, path.join(callDir, "lab-finalize.log"));
  if (finalize.code !== 0 || !existsSync(staging)) {
    rmSync(staging, { force: true });
    return { ok: false, reason: "payer_finalize_order_failed" };
  }
  const checked = checkedFinalOrder(staging, call);
  if (!checked.ok) {
    rmSync(staging, { force: true });
    return checked;
  }
  chmodSync(staging, 0o600);
  const fd = openSync(staging, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(staging, orderFinal);
  fsHooks.fsyncDir(callDir);
  const updated: CallRecord = { ...call, finalOrderSha256: checked.sha256 };
  writePrivateJson(path.join(callDir, "call.json"), updated);
  return { ok: true, call: updated, bytes: checked.bytes };
}

/** The lab's output, parsed strictly and checked against R's own call record. */
function checkedFinalOrder(file: string, call: CallRecord): { ok: true; bytes: Buffer; sha256: string } | { ok: false; reason: string } {
  const raw = readBounded(file, MAX_FINAL_ORDER_BYTES + 1);
  if (raw === undefined) return { ok: false, reason: "final_order_unreadable" };
  const canonical = canonicalFinalOrder(raw, "lab");
  if (!canonical.ok) return { ok: false, reason: canonical.reason };
  const order = canonical.value.order;
  if (order.order_id !== call.orderId || order.target.host !== call.api.host || order.target.path !== call.api.path || order.target.port !== 443) return { ok: false, reason: "final_order_mismatch" };
  return { ok: true, bytes: canonical.value.bytes, sha256: canonical.value.sha256 };
}

/**
 * The published final order of a call (`order_final.json`, never the staging file), re-checked. If the digest is
 * missing from `call.json` (a crash between the rename and the record update) it is written now; a different digest
 * is refused.
 */
export function publishedFinalOrder(callDir: string, call: CallRecord): { ok: true; call: CallRecord; bytes: Buffer } | { ok: false; reason: string } {
  const orderFinal = path.join(callDir, "order_final.json");
  if (!existsSync(orderFinal)) return { ok: false, reason: "final_order_missing" };
  const checked = checkedFinalOrder(orderFinal, call);
  if (!checked.ok) return checked;
  if (call.finalOrderSha256 !== undefined && call.finalOrderSha256 !== checked.sha256) return { ok: false, reason: "final_order_digest_mismatch" };
  if (call.finalOrderSha256 === undefined) {
    const updated: CallRecord = { ...call, finalOrderSha256: checked.sha256 };
    writePrivateJson(path.join(callDir, "call.json"), updated);
    return { ok: true, call: updated, bytes: checked.bytes };
  }
  return { ok: true, call, bytes: checked.bytes };
}

interface ExecutionDeps {
  readonly transport: RequesterTransport;
  readonly now: () => number;
  readonly random: (size: number) => Uint8Array;
  readonly log: (line: string) => void;
  readonly ledgerFile: string;
}

/**
 * Builds and persists the execution request (`execution.json`, idempotency key chosen once) BEFORE anything is sent,
 * then starts (or re-finds) the one execution of this purchase. The witness transport records `call_execution`
 * ledger events (`requested` before sending, the outcome after); the local transport keeps `call_handed_over`.
 */
async function startExecution(deps: ExecutionDeps, options: { readonly home: string; readonly handoffDir: string }, callDir: string, callIn: CallRecord, ownerKey: string, finalOrder: Buffer, slotIdIn?: string): Promise<PlanCallResult> {
  const { transport, now, ledgerFile } = deps;
  let call = callIn;
  let record = readExecution(callDir);
  let resumed = false;
  if (record === undefined) {
    const idempotencyKey = Buffer.from(deps.random(16)).toString("hex");
    record = {
      version: EXECUTION_RECORD_VERSION,
      transport: transport.kind,
      ...(transport.witnessOrigin === undefined ? {} : { witnessOrigin: transport.witnessOrigin }),
      idempotencyKey,
      ...(slotIdIn === undefined ? {} : { slotId: slotIdIn }),
      lastState: "requested",
      updatedAt: new Date(now()).toISOString(),
    };
    call = { ...call, execution: { transport: transport.kind, idempotencyKey, ...(transport.witnessOrigin === undefined ? {} : { witnessOrigin: transport.witnessOrigin }) } };
    writePrivateJson(path.join(callDir, "call.json"), call);
    writeExecution(callDir, record);
  } else {
    // Found on resume: whatever happened before, the transport must read before it may send (6.1 row 5). The
    // requester-executor transport keeps its own durable progress (`session`) and is the only writer of its record.
    // So does the worker-executor transport (its grant, registration and hand-over latch, written under its own
    // lock): a read-modify-write from here could undo one of those writes, so nothing is written here for it either.
    resumed = true;
    if (record.recovered !== true && record.transport !== "requester-executor" && record.transport !== "worker-executor") record = updateExecution(callDir, { recovered: true }, now);
    if (call.execution === undefined || call.execution.idempotencyKey !== record.idempotencyKey) {
      call = { ...call, execution: { transport: record.transport, idempotencyKey: record.idempotencyKey, ...(record.witnessOrigin === undefined ? {} : { witnessOrigin: record.witnessOrigin }) } };
      writePrivateJson(path.join(callDir, "call.json"), call);
    }
  }
  // Both remote kinds name the witness origin in what the payer signs: a record of another origin is not this transport's.
  if (record.transport !== transport.kind || (transport.kind !== "local" && record.witnessOrigin !== transport.witnessOrigin)) {
    return { ok: false, stage: "execution", reason: "execution_transport_mismatch", signed: true, callNumber: call.callNumber, paymentId: call.paymentId };
  }
  // `witness` here: the execution is requested from (witness-executor) or through (requester-executor) the witness, so
  // the ledger records the request before it is sent and its outcome after (`call_execution`).
  const witness = transport.kind !== "local";
  if (witness) appendLedger(ledgerFile, { type: "call_execution", callNumber: call.callNumber, outcome: "requested", idempotencyKey: record.idempotencyKey }, now);
  const local = readLocalHandoff(callDir);
  let started: TransportStartResult;
  try {
    if (resumed && transport instanceof RequesterExecutorTransport) {
      // Requester-executor design 5.5: the session's own resume table decides; nothing is attached again unless the
      // witness states that no claim exists.
      const outcome = await resumeSession(options.home, call.callNumber, transport);
      started = outcome === "verify" ? { outcome: "exists" } : { outcome: "refused", reason: outcome === "cleanup_unconfirmed" ? outcome : outcome.ended };
    } else {
      started = await transport.start(call, { ownerKey, finalOrder, idempotencyKey: record.idempotencyKey, ...(record.slotId === undefined ? {} : { slotId: record.slotId }), ...(local === undefined ? {} : { local }) });
    }
  } catch {
    // The transports never throw on ambiguity; anything thrown anyway is treated as ambiguous (GET later, never re-bought).
    started = { outcome: "unknown" as const };
  }
  if (transport.kind === "requester-executor" && started.outcome === "refused" && started.reason === "cleanup_unconfirmed") {
    deps.log(`requester: ${QUARANTINE_MESSAGE}`);
    // Not this call's own ending when its record does not say so: the data directory is quarantined because of
    // another run, and this call's session was only held back. Nothing is decided yet (requirements E-5).
    if (readExecution(callDir)?.session?.state !== "failed:cleanup_unconfirmed") started = { outcome: "unknown" };
  }
  if (witness) {
    appendLedger(ledgerFile, { type: "call_execution", callNumber: call.callNumber, outcome: started.outcome, idempotencyKey: record.idempotencyKey, ...(started.outcome === "refused" ? { reason: started.reason } : {}) }, now);
  } else {
    updateExecution(callDir, { lastState: started.outcome }, now);
  }
  if (started.outcome === "refused") {
    deps.log(`requester: call ${call.callNumber} execution refused: ${started.reason}`);
    const message = transport.kind === "requester-executor" ? (SESSION_REFUSAL_MESSAGES as Readonly<Record<string, string | undefined>>)[started.reason] : undefined;
    if (message !== undefined) deps.log(`requester: ${message}`);
    return { ok: false, stage: "execution", reason: `execution_refused:${started.reason}`, signed: true, callNumber: call.callNumber, paymentId: call.paymentId, ...(message === undefined ? {} : { message }) };
  }
  const handoffCallDir = transport instanceof LocalHandoffTransport ? transport.handoffCallDir(call.callNumber) : path.join(options.handoffDir, `call-${call.callNumber}`);
  if (!witness) {
    appendLedger(ledgerFile, { type: "call_handed_over", callNumber: call.callNumber }, now);
    log(deps, `requester: call ${call.callNumber} handed over (paymentId=${call.paymentId}, sessionBy=${call.deadlines === undefined ? "?" : new Date(call.deadlines.sessionBy).toISOString()})`);
  } else {
    log(deps, `requester: call ${call.callNumber} execution ${started.outcome} (paymentId=${call.paymentId})`);
  }
  return { ok: true, callNumber: call.callNumber, paymentId: call.paymentId, handoffCallDir, call, execution: started.outcome };
}

function log(deps: { readonly log: (line: string) => void }, line: string): void {
  deps.log(line);
}

/** Reads the requester's record of a call (used by `verify`). */
export function loadCall(home: string, callNumber: number): { call: CallRecord; ownerKey: string; dir: string } | undefined {
  const dir = callDirOf(home, callNumber);
  const call = readJson(path.join(dir, "call.json"));
  const owner = readJson(path.join(dir, "owner.json"));
  if (!isRecord(call) || call["version"] !== "subetha-call-v1" || !isRecord(owner) || typeof owner["ownerKey"] !== "string") return undefined;
  if (!existsSync(path.join(dir, "intent.json")) || sha256Hex(readFileSync(path.join(dir, "intent.json"))) !== call["intentSha256"]) return undefined;
  return { call: call as unknown as CallRecord, ownerKey: owner["ownerKey"], dir };
}

// ---------------------------------------------------------------------------------------------------------------
// Resume (design 6.1 table). The purchase is never repeated in any state.
// ---------------------------------------------------------------------------------------------------------------

/**
 * A decided call of the requester-executor transport can still have a run directory: its verdict was recorded when
 * time ran out while another process held a lock (so the transport could not end and clean the call), or the process
 * died between its last state write and the removal. Such a directory may hold the session's plaintext (requirements
 * E-6). Design 5.5, last row: once a call has a verdict, whatever its session left is removed — no proof is run for
 * a decided call, so there is nothing to retain it for. The transport's cleanup-only operation does that: under the
 * call's session lock, only after the recovery check confirmed every recorded process gone, without the home's prove
 * lock and without any request. A quarantined run is never deleted (the transport's own rule). The verdict is never
 * changed.
 *
 * It is asked for (a) when a verdict has just been recorded, (b) whenever a decided call is resumed, and (c) by the
 * sweep below. `busy` (another process owns the call's session right now) is left for the next of these.
 */
export async function cleanUpDecidedCall(transport: RequesterTransport, home: string, callNumber: number): Promise<"cleaned" | "nothing" | "busy" | "cleanup_unconfirmed" | "not_applicable"> {
  if (!(transport instanceof RequesterExecutorTransport)) return "not_applicable";
  const loaded = loadCall(home, callNumber);
  if (loaded === undefined || loaded.call.execution?.transport !== "requester-executor" || loaded.call.execution.witnessOrigin !== transport.witnessOrigin) return "not_applicable";
  try {
    return await transport.cleanupDecided(loaded.call);
  } catch {
    // Not possible now (a lock file could not be written, say): the next sweep asks again.
    return "busy";
  }
}

/**
 * The retry for (a) and (b): every decided call of this home that still has a run directory is asked to clean up.
 * It runs at the two moments this home is certainly being worked on — before the capacity check of every new call
 * (so before any quote) and at every resume — and never turns a busy lock, or anything else it meets, into a refusal
 * of the call at hand.
 *
 * What can still remain, and until when: the output of a decided call whose session lock was held by another process
 * at each of those moments, or whose home is not used again (no new call, no resume, no verification) — until the
 * next `planCall`, `resumeCall` or `verifyCall` of that call in this home; and the files of a quarantined run, until a
 * person has resolved the quarantine.
 */
export async function sweepDecidedCalls(transport: RequesterTransport, home: string): Promise<void> {
  if (!(transport instanceof RequesterExecutorTransport)) return;
  try {
    const decided = new Set<number>();
    for (const line of readLedger(path.join(home, "ledger.jsonl"))) if (line.type === "call_verdict") decided.add(line.callNumber);
    for (const callNumber of decided) {
      let leftover = false;
      try {
        leftover = readdirSync(callDirOf(home, callNumber)).some((entry) => entry.startsWith("executor-run-"));
      } catch {
        leftover = false;
      }
      if (leftover) await cleanUpDecidedCall(transport, home, callNumber);
    }
  } catch {
    // The sweep never stands in the way of the call at hand.
  }
}

export type ResumeOutcome =
  /** `call_verdict` present: nothing to do. */
  | { readonly action: "decided" }
  /** The call ended without an execution; `unverified` means the caller records a not-verified verdict with that reason. */
  | { readonly action: "ended"; readonly reason: string; readonly recordVerdict: boolean }
  /** An execution was started or re-found (or is ambiguous); the caller verifies next. */
  | { readonly action: "verify"; readonly execution: "started" | "exists" | "unknown" }
  /** The execution was refused; the caller verifies (which records a not-verified verdict). */
  | { readonly action: "verify"; readonly execution: "refused"; readonly reason: string }
  | { readonly action: "error"; readonly reason: string };

export interface ResumeDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly transport?: RequesterTransport;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
}

/**
 * Resumes one call after a crash, from the ledger and the files only (design 6.1 resume table). Runs under the plan
 * lock. Rows: reservation only → `not_signed (interrupted)`; signed without outcome → read the status and record
 * `uncertain`; confirmed but not finalized → finalize again locally (deterministic, no network); finalized without an
 * execution request → start it if the session deadline is still ahead; execution request present → GET, then POST the
 * same request on an authoritative `execution_not_found`; verdict present → nothing.
 */
export async function resumeCall(deps: ResumeDeps, options: { readonly home: string; readonly handoffDir: string; readonly callNumber: number }): Promise<ResumeOutcome> {
  const now = deps.now ?? Date.now;
  const random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const logLine = deps.log ?? (() => undefined);
  const transport = transportOf(deps, options);
  const ledgerFile = path.join(options.home, "ledger.jsonl");
  const unlock = takePlanLock(options.home, deps.log);
  if (unlock === undefined) return { action: "error", reason: "another_call_is_being_planned" };
  try {
    // Requester-executor: decided calls of this home that still hold session output are cleaned first (retry).
    await sweepDecidedCalls(transport, options.home);
    const lines = readLedger(ledgerFile).filter((line) => "callNumber" in line && line.callNumber === options.callNumber);
    if (lines.some((line) => line.type === "call_verdict")) {
      await cleanUpDecidedCall(transport, options.home, options.callNumber);
      return { action: "decided" };
    }
    if (!lines.some((line) => line.type === "call_reserved")) return { action: "error", reason: "call_not_reserved" };
    const purchases = lines.filter((line): line is Extract<typeof line, { type: "call_purchase" }> => line.type === "call_purchase");
    const signed = lines.some((line) => line.type === "call_signed");

    if (!signed) {
      if (purchases.length === 0) appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "not_signed", reason: "interrupted" }, now);
      return { action: "ended", reason: "not_signed", recordVerdict: false };
    }
    const loaded = loadCall(options.home, options.callNumber);
    if (loaded === undefined) return { action: "error", reason: "call_record_missing_or_modified" };
    const { ownerKey, dir } = loaded;
    let call = loaded.call;
    // The call's payment record, validated ONCE, before anything is asked of the Router or written: a member that is
    // not a payment record is not read as "a USDC call" — the resume stops with `call_record_inconsistent`, the
    // ledger stays as it is, and a person repairs the record. Every purchase line written below carries this value.
    const recordedPayment = inboundPaymentOf(call);
    if (!recordedPayment.ok) return { action: "error", reason: "call_record_inconsistent" };
    const paid = recordedPayment.payment === undefined ? {} : { inboundPayment: recordedPayment.payment };

    if (purchases.length === 0) {
      // Signed, outcome unknown. The Router offers no re-read of the hand-over material (C8): never bought again.
      let seen = "status_unreadable";
      try {
        const status = await deps.router.status(call.paymentId, ownerKey);
        seen = status.found && isRecord(status.projection) && typeof status.projection["status"] === "string" ? status.projection["status"] : status.found ? "status_unreadable" : status.reason;
      } catch {
        seen = "status_unreadable";
      }
      appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "uncertain", reason: `interrupted:${seen}`, ...paid }, now);
      return { action: "ended", reason: "payment_uncertain", recordVerdict: false };
    }
    if (!purchases.some((line) => line.outcome === "awaiting_session")) return { action: "ended", reason: `purchase_${purchases[purchases.length - 1]!.outcome}`, recordVerdict: false };
    // Worker-executor: R stopped this call before finalize (design 2). That is final, whatever the clock says now.
    const stopped = purchases.find((line) => line.outcome === NOT_FINALIZED);
    if (stopped !== undefined) return { action: "ended", reason: stopped.reason ?? CREDENTIAL_LIFETIME_TOO_SHORT, recordVerdict: true };
    if (purchases.some((line) => line.outcome === "finalize_failed") && !existsSync(path.join(dir, "order_final.json"))) return { action: "ended", reason: "payer_finalize_order_failed", recordVerdict: true };

    // Confirmed: the hand-over artifacts must be there (write order). A damaged directory ends uncertain.
    const artifacts = ["payment_header.json", "release.json", "local-handoff.json"].every((name) => existsSync(path.join(dir, name)));
    if (!artifacts || call.deadlines === undefined) return { action: "ended", reason: "handover_artifacts_missing", recordVerdict: true };

    let finalOrder: Buffer;
    const published = existsSync(path.join(dir, "order_final.json")) ? publishedFinalOrder(dir, call) : undefined;
    if (published === undefined) {
      // Worker-executor: the check `planCall` makes between the purchase answer and finalize, made here as well (the
      // process stopped between the two). Too late: nothing is finalized, and the stop is recorded as there.
      if (transport.kind === "worker-executor" && tooLateToRegister(call.deadlines, now())) {
        appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: NOT_FINALIZED, reason: CREDENTIAL_LIFETIME_TOO_SHORT, ...paid }, now);
        return { action: "ended", reason: CREDENTIAL_LIFETIME_TOO_SHORT, recordVerdict: true };
      }
      const finalized = await finalizeOrder(deps.lab, dir, call, finalizeTimeoutFor(transport.kind));
      if (!finalized.ok) {
        appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "finalize_failed", reason: finalized.reason, ...paid }, now);
        return { action: "ended", reason: finalized.reason, recordVerdict: true };
      }
      call = finalized.call;
      finalOrder = finalized.bytes;
    } else if (!published.ok) {
      return { action: "ended", reason: published.reason, recordVerdict: true };
    } else {
      call = published.call;
      finalOrder = published.bytes;
    }

    const existing = readExecution(dir);
    if (existing === undefined && (call.deadlines === undefined || now() >= call.deadlines.sessionBy - MIN_SESSION_MS)) return { action: "ended", reason: "session_deadline_passed", recordVerdict: true };
    const slot = readJson(path.join(dir, "slot.json"));
    const slotId = isRecord(slot) && typeof slot["slotId"] === "string" ? slot["slotId"] : undefined;
    const started = await startExecution({ transport, now, random, log: logLine, ledgerFile }, options, dir, call, ownerKey, finalOrder, slotId);
    if (started.ok) return { action: "verify", execution: started.execution };
    if (started.stage === "execution") return { action: "verify", execution: "refused", reason: started.reason };
    return { action: "error", reason: started.reason };
  } finally {
    unlock();
  }
}

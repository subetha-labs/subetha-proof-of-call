import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { recoverTextSignerSync } from "../../../packages/identity/src/sign.js";
import {
  acceptanceExecutorOf,
  acceptanceSha256V2,
  attributionLine,
  canonicalJson,
  HIRE_RECORD_VERSION,
  isChecksumAddress,
  parseProofCheck,
  routerBundleBound,
  SHA256_HEX_PATTERN,
  VERDICT_VERSION,
  type RouterChecks,
  type TransportCollectResult,
  type Verdict,
  type WorkResult,
} from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { BUDGET_RESERVE_MS } from "../../../packages/runtime/src/owner-lock.js";
import { attributionMissing, computeAttribution } from "./attribution.js";
import { appendLedger, readLedger, reservationOf, summarize, type LedgerEvent } from "./ledger.js";
import { callDirOf, callKindOf, callModeConsistent, callWitnessOriginOf, cleanUpDecidedCall, inboundPaymentOf, loadCall, tryDecisionLock, QUARANTINE_MESSAGE, sessionPhase, transportOf, type CallRecord } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import { EXECUTION_RECORD_VERSION, executionFile, readExecution, type RequesterTransport } from "./transport-local.js";
import { LOCAL_BUNDLE_FILE } from "./transport-requester-executor.js";
import { attributionMember, decideVerdict, failedRouterCheck, NOT_VERIFIED_ATTRIBUTION, proofCheckFailure, routerChecksOf, verdictNonClaims, withAttribution, type DecryptOutcome, type Expectation } from "./verdict.js";
import { readWorkerEvidence } from "./worker-execution-port.js";

const MAX_BUNDLE_BYTES = 256 * 1024;
const TERMINAL = new Set(["delivered_private", "unknown", "paid_data_unavailable", "rejected", "delivered"]);

export interface VerifyDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  /** Design 6.1. Default: the local hand-off (`options.handoffDir`). */
  readonly transport?: RequesterTransport;
  /**
   * Who verifies the proof (witness design 6.3). `requester` (D2-A, default): the lab binary on R. `router` (D2-B) is a
   * seam only: it needs the TS crypto, which is not built while D2 is open.
   */
  readonly proofMode?: "requester" | "router";
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  /** The monotonic clock that bounds the wait for a busy decision lock (default: `performance.now`). Tests replace it. */
  readonly monotonicMs?: () => number;
  /**
   * How the call's decision lock is taken (default: `tryDecisionLock`, the one acquisition through the lock module).
   * For tests only, which put the lock module over an injected clock and process table, or controlled answers, in
   * its place; nothing in the product passes it.
   */
  readonly decisionLock?: typeof tryDecisionLock;
}

export interface VerifyOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly callNumber: number;
}

/**
 * `recorded` says whether this run decided and recorded the verdict ("now") or returned the verified verdict an
 * earlier run had already recorded for this call ("earlier": nothing was asked of the Router and nothing was written).
 */
export type VerifyResult = { readonly ok: true; readonly verdict: Verdict; readonly verdictFile: string; readonly recorded: "now" | "earlier" } | { readonly ok: false; readonly reason: string };

/** Requester-executor transport: the pauses between two `collect` calls while the answer is not an ending. */
const PENDING_POLL_MS = 2_000;
const PENDING_POLL_MAX_MS = 15_000;
const LOCK_POLLS = 20;
const LOCK_POLL_MS = 500;
/** The whole wait for a busy decision lock, acquisitions included, on the monotonic clock (crash-recovery 3.3). */
export const LOCK_WAIT_MS = 10_000;
/** Verifications of the same call in this process run one after another. */
const inProcess = new Map<string, Promise<unknown>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The two transports whose calls are decided ONCE (requester-executor tasks, "From C2"; worker-executor design 8):
 * any verdict such a call already has is its verdict, returned after validation and never decided again.
 */
type DecidedOnceKind = "requester-executor" | "worker-executor";
function decidedOnceKind(call: CallRecord): DecidedOnceKind | undefined {
  // The call's own record decides: its execution request, or — a worker-executor call that ended before one existed
  // — the mode it was planned in (`CallRecord.planned`).
  const kind = callKindOf(call);
  return kind === "requester-executor" || kind === "worker-executor" ? kind : undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Worker-executor mode: R's own evidence of one call (worker-executor design 8.2, 8.3, 8.4)
// ---------------------------------------------------------------------------------------------------------------

/**
 * What R's own record (`execution.json`) says about the bundle the worker returned, read member by member: whether
 * the record is this call's (this transport kind, the call's idempotency key and witness origin), and the sha256 R
 * computed of the bytes it received (present only with W's state `bundle_ready`). A damaged member elsewhere in the
 * record (a statement, say) does not hide these: that belongs to the attribution, not to "call verified".
 */
export function workerBundleRecord(dir: string, call: CallRecord): { readonly isThisCall: boolean; readonly bundleSha256?: string } {
  const raw = readJson(executionFile(dir), 64 * 1024);
  if (!isRecord(raw) || raw["version"] !== EXECUTION_RECORD_VERSION || raw["transport"] !== "worker-executor") return { isThisCall: false };
  const execution = call.execution;
  const isThisCall = execution !== undefined && execution.transport === "worker-executor" && typeof execution.witnessOrigin === "string" && raw["idempotencyKey"] === execution.idempotencyKey && raw["witnessOrigin"] === execution.witnessOrigin;
  const state = raw["workerState"];
  const bundle = isRecord(state) && state["state"] === "bundle_ready" && isRecord(state["bundle"]) ? state["bundle"] : undefined;
  const digest = bundle !== undefined && typeof bundle["sha256"] === "string" && SHA256_HEX_PATTERN.test(bundle["sha256"]) ? bundle["sha256"] : undefined;
  return { isThisCall, ...(digest === undefined ? {} : { bundleSha256: digest }) };
}

/** The refusal for a call whose records disagree about its mode (`callModeConsistent`). Nothing is recorded with it. */
export const CALL_RECORD_INCONSISTENT = "call_record_inconsistent";

/** The hire record's file in R's home. `hire.ts` writes it and imports this module, so the name is repeated here. */
const HIRE_RECORD_FILE = "hire.json";

/**
 * What the hire record (`<home>/hire.json`) gives the attribution of a call, each value REVALIDATED from the saved
 * text and signature rather than taken from a saved flag alone:
 *  - `workerAddress`: the worker's signing address pinned at hire (an ENS worker's `address`);
 *  - `acceptanceSha256`: the digest of the hire's v2 acceptance text — only if the hire judged the acceptance valid,
 *    the saved text is a canonical v2 acceptance committing to worker-executor mode at THIS call's witness origin,
 *    and its signature recovers the pinned address;
 *  - `payerAddress`: the `requester` of that acceptance, the address that signs this hire's grants.
 * `reason` is a fixed code for what is missing. `rebuiltAcceptance` (the audit): the text rebuilt from R's own hire
 * inputs, which the saved text must equal.
 */
export function hireEvidenceOf(home: string, witnessOrigin: string | undefined, rebuiltAcceptance?: string): { readonly workerAddress?: string; readonly payerAddress?: string; readonly acceptanceSha256?: string; readonly reason?: string } {
  const raw = readJson(path.join(home, HIRE_RECORD_FILE), 4 * 1024 * 1024);
  if (!isRecord(raw) || raw["version"] !== HIRE_RECORD_VERSION) return { reason: "hire_record_missing" };
  const worker = raw["worker"];
  if (!isRecord(worker) || worker["kind"] !== "ens" || !isChecksumAddress(worker["address"])) return { reason: "worker_not_pinned" };
  const workerAddress = worker["address"];
  const acceptance = raw["acceptance"];
  if (!isRecord(acceptance) || typeof acceptance["text"] !== "string" || typeof acceptance["signature"] !== "string") return { workerAddress, reason: "acceptance_missing" };
  if (acceptance["valid"] !== true) return { workerAddress, reason: "acceptance_not_valid" };
  const text = acceptance["text"];
  const commitment = acceptanceExecutorOf(text);
  if (!commitment.ok) return { workerAddress, reason: "acceptance_not_v2" };
  // `acceptanceExecutorOf` accepted the text: its sixth line is `requester: <EIP-55 address>`, in one spelling. That
  // line is R's own value (the hire binding R built), so it names the payer whatever the checks below say about the
  // worker's signature: a bad acceptance fails the statement evidence, not the grant's.
  const requesterLine = text.split("\n")[5] ?? "";
  const payerAddress = requesterLine.startsWith("requester: ") ? requesterLine.slice("requester: ".length) : undefined;
  if (!isChecksumAddress(payerAddress)) return { workerAddress, reason: "acceptance_not_v2" };
  if (witnessOrigin === undefined || commitment.value.witnessOrigin !== witnessOrigin) return { workerAddress, payerAddress, reason: "acceptance_witness_origin" };
  if (recoverTextSignerSync(text, acceptance["signature"]) !== workerAddress) return { workerAddress, payerAddress, reason: "acceptance_signer" };
  if (rebuiltAcceptance !== undefined && rebuiltAcceptance !== text) return { workerAddress, payerAddress, reason: "acceptance_text_differs" };
  return { workerAddress, payerAddress, acceptanceSha256: acceptanceSha256V2(text) };
}

/**
 * "Worker attributed" for one call (worker-executor design 8.3; requirement WM-6), from R's saved files only — no
 * network, no clock. A call that is not verified is never attributed and none of its evidence is evaluated. For a
 * verified call it is `computeAttribution` (the three pieces of evidence, each rebuilt from R's own values) with the
 * two checks that function leaves to its caller:
 *  - the grant carries the PAYER's signature: it recovers, over the saved 7.5 text, the address the hire's acceptance
 *    names as requester (else the grant evidence fails, `grant_signature`);
 *  - the acceptance digest the statement is checked against belongs to an acceptance the pinned worker signed for
 *    this witness (`hireEvidenceOf`; else the statement evidence fails with that function's reason).
 * `bundleSha256`: the digest of the bundle bytes R verified (absent: the saved `bundle.json` is hashed).
 */
export function workerAttributionOf(input: { readonly home: string; readonly dir: string; readonly call: CallRecord; readonly verified: boolean; readonly bundleSha256?: string; readonly rebuiltAcceptance?: string }): NonNullable<Verdict["attribution"]> {
  if (input.verified !== true) return NOT_VERIFIED_ATTRIBUTION;
  const none = (reason: string): NonNullable<Verdict["attribution"]> => ({ attributed: false, grant: false, sessionRecord: false, statement: false, reason });
  const execution = input.call.execution;
  const origin = execution?.transport === "worker-executor" ? execution.witnessOrigin : undefined;
  if (origin === undefined) return none("witness_origin_missing");
  const hire = hireEvidenceOf(input.home, origin, input.rebuiltAcceptance);
  if (hire.workerAddress === undefined) return none(hire.reason ?? "worker_not_pinned");
  const evidence = readWorkerEvidence(input.dir);
  const base = computeAttribution({
    verified: true,
    callDir: input.dir,
    workerAddress: hire.workerAddress,
    witnessOrigin: origin,
    // Without an acceptance digest of R's own the statement cannot be judged; (a) and (b) still are.
    acceptanceSha256: hire.acceptanceSha256 ?? "",
    taskId: input.call.taskId,
    seq: evidence.reservation?.seq ?? 0,
    ...(input.bundleSha256 === undefined ? {} : { bundleSha256: input.bundleSha256 }),
  });
  // `computeAttribution` gives one code per failed piece of evidence, in the order (a), (b), (c).
  const codes = base.reason === undefined ? [] : base.reason.split(",");
  let grantReason = base.grant ? undefined : (codes.shift() ?? "grant_missing");
  const viewReason = base.sessionRecord ? undefined : (codes.shift() ?? "grant_view_unavailable");
  let statementReason = base.statement ? undefined : (codes.shift() ?? "statement_missing");
  if (grantReason === undefined && (hire.payerAddress === undefined || evidence.grant === undefined || recoverTextSignerSync(evidence.grant.text, evidence.grant.signature) !== hire.payerAddress)) grantReason = "grant_signature";
  if (hire.acceptanceSha256 === undefined) statementReason = hire.reason ?? "acceptance_missing";
  const reasons = [grantReason, viewReason, statementReason].filter((code): code is string => code !== undefined);
  const grant = grantReason === undefined;
  const sessionRecord = viewReason === undefined;
  const statement = statementReason === undefined;
  return { attributed: grant && sessionRecord && statement, grant, sessionRecord, statement, ...(reasons.length === 0 ? {} : { reason: reasons.join(",") }) };
}

/**
 * Records a not-verified verdict for a call that ended without an execution (resume table of design 6.1: the session
 * deadline passed, the hand-over artifacts are missing, finalize failed). Asks nobody; never touches a call that
 * already has a verdict line.
 */
export function recordUnverified(
  options: { readonly home: string; readonly callNumber: number },
  reason: string,
  now: () => number = Date.now,
  log?: (line: string) => void,
): { ok: true; verdict: Verdict } | { ok: false; reason: string } {
  const dir = callDirOf(options.home, options.callNumber);
  if (!existsSync(path.join(dir, "call.json"))) return { ok: false, reason: "call_record_missing_or_modified" };
  // The same exclusion as `verifyCall`: never decide a call another verification is deciding. The call record and the
  // ledger are read UNDER the lock: what is judged is what is there now. One acquisition, no waiting: a live owner
  // (`busy`) and an owner that cannot be confirmed gone (`blocked`) both answer `verification_in_progress`. A lock
  // taken over from a dead owner is held like any other: the saved-verdict checks below run as they always did.
  const decision = tryDecisionLock(dir, log);
  if (decision.status !== "held") return { ok: false, reason: "verification_in_progress" };
  const release = decision.release;
  try {
    const saved = readJson(path.join(dir, "call.json")) as CallRecord | undefined;
    if (!isRecord(saved) || saved.version !== "subetha-call-v1") return { ok: false, reason: "call_record_missing_or_modified" };
    const ledgerFile = path.join(options.home, "ledger.jsonl");
    const ledger = readLedger(ledgerFile);
    if (ledger.some((line) => line.type === "call_verdict" && line.callNumber === options.callNumber)) return { ok: false, reason: "already_decided" };
    const reservation = reservationOf(ledger, options.callNumber);
    // A call WITHOUT a reservation line gets no verdict: `call_not_reserved`, and nothing is written. The planner
    // writes `call.json` first and reserves right after (in delegated mode it charges the tree in between); a verdict
    // recorded in that interval would stand for a call the planner then reserves, signs and buys — or, with the
    // planner made to stop for it, would leave the tree charged for a call that never gets its line. So the
    // reservation line is the boundary: nothing was promised or spent before it, there is nothing to decide, and
    // every caller of this function in the requester records only for a reserved call (the repair of an interrupted
    // reservation appends the line first). With a reservation line, the records must agree about the mode — never a
    // choice between two answers.
    if (reservation === undefined) return { ok: false, reason: "call_not_reserved" };
    // A reserved call WITHOUT a `call_purchase` line gets no verdict either: `call_still_being_planned`, nothing
    // written. Between the reservation and that line the planner may still sign and buy (`planCall`: reservation,
    // signature, purchase, then the line); a verdict recorded there would be an ending that is paid for afterwards.
    // The line is the planner's own record that this cannot happen any more: it is `not_signed` (the planner stopped
    // before signing), or the purchase's outcome (no NEW inbound signature or purchase request follows it; a request already sent may
    // still settle remotely after an `unknown`, `response_lost` or `uncertain` outcome), and after it nothing
    // signs or buys for this call — a resume never repurchases, and for a call that stopped in between it writes
    // the line itself (`not_signed: interrupted`, `uncertain`) before it reports the ending. So every caller in the
    // requester records with the line present (after `planCall` / `resumeCall` returned; the interrupted-reservation
    // repair appends it first). No lock is involved: a recorder that reads the ledger either finds the line, and
    // then the spending decision is over, or does not, and then it records nothing.
    if (!ledger.some((line) => line.type === "call_purchase" && line.callNumber === options.callNumber)) return { ok: false, reason: "call_still_being_planned" };
    const call: CallRecord = saved;
    if (!callModeConsistent(call, reservation)) return { ok: false, reason: CALL_RECORD_INCONSISTENT };
    // Requester-executor and worker-executor: also a saved verdict whose ledger line was never written counts (and
    // gets its line).
    if (decidedOnceKind(call) !== undefined) {
      const existing = existingVerdict(options.home, dir, call, ledgerFile, now);
      if (existing.found) {
        // A record that does not validate is reported as such, not passed off as a decision. A verified verdict
        // file without its ledger line is for `verifyCall` to check against the saved evidence; nothing is written.
        if ("broken" in existing) return { ok: false, reason: existing.broken };
        if ("orphanVerified" in existing) return { ok: false, reason: "verdict_ledger_line_missing" };
        return { ok: false, reason: "already_decided" };
      }
    }
    // A worker-executor call that ended before its execution request existed is still that mode's call
    // (`CallRecord.planned`): its verdict carries the mode's non-claims and the attribution member.
    const kind = callKindOf(call);
    // The payment record of a zUSDC call is the call's own (`call.json`); the verdict repeats it and its non-claims
    // follow it. A member that is not a payment record is not read as "a USDC call": nothing is recorded.
    const payment = inboundPaymentOf(call);
    if (!payment.ok) return { ok: false, reason: CALL_RECORD_INCONSISTENT };
    const decided = decideVerdict({
      expect: { taskId: call.taskId, callNumber: call.callNumber, orderId: call.orderId, paymentId: call.paymentId, intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode, amounts: { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network } },
      earlyReason: reason,
      alreadyVerified: false,
      transport: kind === "witness" || kind === "requester-executor" || kind === "worker-executor" ? kind : "local",
      ...(payment.payment === undefined ? {} : { inboundPayment: payment.payment }),
    });
    // Worker-executor: every verdict of the mode carries both predicates; a call that is not verified is never attributed.
    const verdict = kind === "worker-executor" ? withAttribution(decided, NOT_VERIFIED_ATTRIBUTION) : decided;
    writePrivateJson(path.join(dir, "verdict.json"), verdict);
    appendLedger(ledgerFile, verdictLineOf(call, verdict), now);
    return { ok: true, verdict };
  } finally {
    release();
  }
}

/**
 * `recordUnverified`, then — the verdict being durable — the cleanup a decided call of the requester-executor
 * transport is owed (design 5.5: nothing of its session is kept). `recordUnverified` itself stays synchronous and
 * cannot wait for the transport; every caller that can await uses this instead, so that an uncontended decision
 * leaves no session output behind without any later call or resume. For the other transports it is `recordUnverified`.
 */
export async function recordUnverifiedThenCleanUp(transport: RequesterTransport | undefined, options: { readonly home: string; readonly callNumber: number }, reason: string, now: () => number = Date.now, log?: (line: string) => void): Promise<{ ok: true; verdict: Verdict } | { ok: false; reason: string }> {
  const recorded = recordUnverified(options, reason, now, log);
  // Also when the call had been decided before (`already_decided`): cleaning again is harmless and may be a retry.
  if (transport !== undefined && (recorded.ok || recorded.reason === "already_decided")) await cleanUpDecidedCall(transport, options.home, options.callNumber);
  return recorded;
}

/**
 * The transport a call must be verified through: the one its execution was requested with (witness design 6.1).
 * A call without execution metadata predates the transport and is local. A mismatch is refused before collecting,
 * so a witness call can never be verified under the local rules (or another witness origin).
 */
function transportMismatch(call: CallRecord, transport: RequesterTransport): boolean {
  const recorded = callKindOf(call) ?? "local";
  if (recorded !== transport.kind) return true;
  // Both remote kinds are bound to one witness origin (it is in the text the payer signed).
  return recorded !== "local" && callWitnessOriginOf(call) !== transport.witnessOrigin;
}

/**
 * Requester-executor transport: whether a `collect` answer is NOT yet an ending of the call. `execution_unreachable`
 * (the session is still unknown, another process owns the session or the prove, or proving is held back) can still
 * be resolved by a later attempt; so can a `cleanup_unconfirmed` that is not this call's own recorded ending — the
 * data directory is quarantined because of another run and this call was only held back (requirements E-5). No
 * verdict is recorded for such an answer while a later attempt can still change it.
 */
function collectPending(collected: TransportCollectResult, dir: string): boolean {
  if ("bundle" in collected) return false;
  if (collected.earlyReason === "execution_unreachable") return true;
  return collected.earlyReason === "execution_failed" && collected.detail === "cleanup_unconfirmed" && readExecution(dir)?.session?.state !== "failed:cleanup_unconfirmed";
}

/**
 * Worker-executor transport: whether a `collect` answer is NOT yet an ending of the call (see `verifyLocked`).
 * `execution_unreachable`: nothing was concluded. `no_bundle: attach_outcome_unknown`: the call is paid and not
 * verified either way, but whether its one claim was consumed is only known once the witness's view can be read.
 */
function workerCollectPending(collected: TransportCollectResult): boolean {
  if ("bundle" in collected) return false;
  return collected.earlyReason === "execution_unreachable" || (collected.earlyReason === "no_bundle" && collected.detail === "attach_outcome_unknown");
}

/**
 * Requester-executor transport: a verdict this call already has, whatever it says. In this mode a call is decided
 * once: a recorded verdict — verified or not — is returned as it was saved, nothing is collected, attested or
 * decided again, and no second line is written (so a call recorded as not verified never becomes verified later).
 * The saved `verdict.json` must be this call's and agree with the ledger's line. A verdict file without its ledger
 * line (the process died between the two writes) is completed with the line it was about to get, not decided anew.
 */
const BROKEN_VERDICT = "verdict_record_missing_or_modified";
type ExistingVerdict =
  | { readonly found: false }
  /** Recorded: the saved file validates and agrees with its ledger line (or was an unverified orphan, now completed). */
  | { readonly found: true; readonly verdict: Verdict }
  | { readonly found: true; readonly broken: string }
  /** A VERIFIED verdict file without a ledger line: recorded only if the saved evidence supports it (`verifyCall`). */
  | { readonly found: true; readonly orphanVerified: Verdict };

const VERDICT_KEYS: readonly string[] = ["version", "taskId", "callNumber", "orderId", "paymentId", "verified", "deliverable", "amounts", "unverifiedReason", "nonClaims"];
const VERDICT_OPTIONAL_KEYS: readonly string[] = ["router", "local", "proofCheck", "inboundPayment"];

/**
 * A saved verdict, validated as a whole before anything in it is used. Rules: a JSON object with exactly the keys of
 * a verdict; the version; this call's four identifiers; `verified` a boolean and `unverifiedReason` null or a
 * non-empty string, with `verified === true` exactly when the reason is null; `deliverable`, `amounts` and
 * `nonClaims` of their types; a verified verdict also carries the Router's checks, the local decryption (ok, with the
 * response digest) and a well-formed proof check. Anything else is not a verdict of this call.
 */
function parseSavedVerdict(saved: unknown, call: CallRecord, dir: string, home: string): Verdict | undefined {
  if (!isRecord(saved)) return undefined;
  const kind = decidedOnceKind(call);
  if (kind === undefined) return undefined;
  const keys = Object.keys(saved);
  // `attribution` is a member of worker-executor verdicts only, and of every one of them (worker-executor design 8.4).
  if (!VERDICT_KEYS.every((key) => Object.hasOwn(saved, key)) || !keys.every((key) => VERDICT_KEYS.includes(key) || VERDICT_OPTIONAL_KEYS.includes(key) || (kind === "worker-executor" && key === "attribution"))) return undefined;
  if (kind === "worker-executor" && !Object.hasOwn(saved, "attribution")) return undefined;
  if (saved["version"] !== VERDICT_VERSION) return undefined;
  if (saved["taskId"] !== call.taskId || saved["callNumber"] !== call.callNumber || saved["orderId"] !== call.orderId || saved["paymentId"] !== call.paymentId) return undefined;
  const verified = saved["verified"];
  const reason = saved["unverifiedReason"];
  if (typeof verified !== "boolean" || !(reason === null || (typeof reason === "string" && reason.length > 0))) return undefined;
  if (verified !== (reason === null)) return undefined;
  const deliverable = saved["deliverable"];
  if (!isRecord(deliverable) || !exactly(deliverable, ["present", "referencesResponse"]) || typeof deliverable["present"] !== "boolean" || typeof deliverable["referencesResponse"] !== "boolean") return undefined;
  if (deliverable["referencesResponse"] === true && !verified) return undefined;

  // The amounts are the call's own (R's record), field for field.
  const amounts = saved["amounts"];
  const expectedAmounts = { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network };
  if (!isRecord(amounts) || !sameJson(amounts, expectedAmounts)) return undefined;

  // The non-claims are this mode's list (a zUSDC call's payment lines may follow it).
  const nonClaims = saved["nonClaims"];
  if (!Array.isArray(nonClaims) || !nonClaims.every((line) => typeof line === "string" && line.length > 0)) return undefined;
  // The payment record is the call's own (R's `call.json`, the authority; written for a zUSDC call only): the verdict
  // carries exactly that record or none, and the list is the complete list `callNonClaims` gives for it — no line
  // more, none less. A verdict cannot add a payment record, a recipient check or a non-claim of its own.
  const recorded = inboundPaymentOf(call);
  if (!recorded.ok) return undefined;
  const callPayment = recorded.payment;
  const payment = saved["inboundPayment"];
  if ((payment === undefined) !== (callPayment === undefined) || (payment !== undefined && !sameJson(payment, callPayment))) return undefined;
  // The list is the one of the release's CURRENT body-privacy state (WM-7, WD-7). So a requester-executor verdict saved
  // before these texts followed the state (it carries the unconditional line), or one saved in another state, does
  // not validate and is reported as `verdict_record_missing_or_modified` — accepted (coordinator decision): no such
  // verdict exists outside test fixtures, nothing being deployed; a verdict is never returned with wording the
  // release's state does not allow.
  const expectedNonClaims = verdictNonClaims(kind, callPayment);
  if (nonClaims.length !== expectedNonClaims.length || !expectedNonClaims.every((line, index) => nonClaims[index] === line)) return undefined;

  // Worker-executor: the second predicate, well formed. Never attributed without verification or without all three
  // pieces of evidence; a call that is not verified says only that; a verified one that is not attributed says why.
  const attribution = saved["attribution"];
  if (kind === "worker-executor") {
    if (!isRecord(attribution) || !exactly(attribution, ["attributed", "grant", "sessionRecord", "statement"], ["reason"])) return undefined;
    if (!["attributed", "grant", "sessionRecord", "statement"].every((key) => typeof attribution[key] === "boolean")) return undefined;
    if (attribution["reason"] !== undefined && !(typeof attribution["reason"] === "string" && attribution["reason"].length > 0)) return undefined;
    if (!verified && !sameJson(attribution, NOT_VERIFIED_ATTRIBUTION)) return undefined;
    if (attribution["attributed"] !== (verified && attribution["grant"] === true && attribution["sessionRecord"] === true && attribution["statement"] === true)) return undefined;
    if ((attribution["attributed"] === true) !== (attribution["reason"] === undefined)) return undefined;
  }

  // The Router's checks: every member typed, and equal to what the SAVED Router projection (`status.json`, written
  // with the decision) yields by the same derivation. A verdict cannot state a status the saved evidence does not.
  const router = saved["router"];
  if (router !== undefined) {
    if (!isRecord(router) || !exactly(router, ROUTER_KEYS, ROUTER_OPTIONAL_KEYS)) return undefined;
    if (typeof router["status"] !== "string" || typeof router["tlsMode"] !== "string") return undefined;
    if (!ROUTER_FLAGS.every((key) => typeof router[key] === "boolean")) return undefined;
    if (!ROUTER_OPTIONAL_KEYS.every((key) => router[key] === undefined || typeof router[key] === "string")) return undefined;
    const projection = readJson(path.join(dir, "status.json"));
    if (projection === undefined || !sameJson(router, routerChecksOf(projection, { intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode }))) return undefined;
  }

  // The local decryption: typed; a response digest is 64 hex, a size a non-negative integer.
  const local = saved["local"];
  if (local !== undefined) {
    if (!isRecord(local) || !exactly(local, ["decryptOk", "verifiedBundleBeforeDecrypt"], ["responseSha256", "responseBytes"])) return undefined;
    if (typeof local["decryptOk"] !== "boolean" || typeof local["verifiedBundleBeforeDecrypt"] !== "boolean") return undefined;
    if (local["responseSha256"] !== undefined && !(typeof local["responseSha256"] === "string" && /^[0-9a-f]{64}$/.test(local["responseSha256"]))) return undefined;
    if (local["responseBytes"] !== undefined && !(typeof local["responseBytes"] === "number" && Number.isSafeInteger(local["responseBytes"]) && local["responseBytes"] >= 0)) return undefined;
  }
  const proofCheck = saved["proofCheck"];
  if (proofCheck !== undefined && (!verified || !parseProofCheck(proofCheck).ok)) return undefined;

  if (verified) {
    // The predicates a verified verdict was decided by, applied to the saved values: the Router's full predicate,
    // a successful decryption in which the binary verified the proof first, the proof check, and the saved response
    // being the bytes whose digest and size the verdict states.
    if (!isRecord(router) || failedRouterCheck(router as unknown as RouterChecks) !== undefined) return undefined;
    if (!isRecord(local) || local["decryptOk"] !== true || local["verifiedBundleBeforeDecrypt"] !== true || typeof local["responseSha256"] !== "string" || typeof local["responseBytes"] !== "number") return undefined;
    const response = readBounded(path.join(dir, "response.bin"), 64 * 1024);
    if (response === undefined || sha256Hex(response) !== local["responseSha256"] || response.length !== local["responseBytes"]) return undefined;
    const bundle = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    if (bundle === undefined || proofCheck === undefined) return undefined;
    if (proofCheckFailure(proofCheck, { paymentId: call.paymentId, decrypt: { ok: true, verifiedBundleBeforeDecrypt: true, responseSha256: local["responseSha256"], responseBytes: local["responseBytes"] }, decryptedBundleSha256: sha256Hex(bundle) }) !== undefined) return undefined;
    // The bundle binding (requirements E-7), with the audit's rule for this transport, on every return of a verified
    // verdict — recorded or not: the saved bundle is the one this requester published (the digest in its session
    // record, which is this call's and says `bundle_ready`), and the Router's saved projection attests exactly that
    // digest as `delivered_private`. The published file may be gone (it is not needed any more); a published file
    // that differs is a failure.
    let ownSha256: string;
    if (kind === "worker-executor") {
      // Worker-executor design 8.2: the same rule with the bytes the WORKER returned. The saved bundle is the one
      // this requester received for this call (the digest R computed of those bytes, in its own record, which is
      // this call's and says `bundle_ready`).
      const own = workerBundleRecord(dir, call);
      if (!own.isThisCall || own.bundleSha256 === undefined || own.bundleSha256 !== sha256Hex(bundle)) return undefined;
      ownSha256 = own.bundleSha256;
    } else {
      const record = readExecution(dir);
      const session = record?.session;
      if (record === undefined || record.transport !== "requester-executor" || record.idempotencyKey !== call.execution?.idempotencyKey || record.witnessOrigin === undefined || record.witnessOrigin !== call.execution.witnessOrigin) return undefined;
      if (session?.state !== "bundle_ready" || typeof session.bundleSha256 !== "string" || session.bundleSha256 !== sha256Hex(bundle)) return undefined;
      const publishedFile = path.join(dir, LOCAL_BUNDLE_FILE);
      const published = readBounded(publishedFile, MAX_BUNDLE_BYTES);
      if (published === undefined ? existsSync(publishedFile) : !published.equals(bundle)) return undefined;
      ownSha256 = session.bundleSha256;
    }
    const projection = readJson(path.join(dir, "status.json"));
    const priv = isRecord(projection) && isRecord(projection["private"]) ? projection["private"] : {};
    if (!isRecord(projection) || !routerBundleBound({ paymentId: projection["paymentId"], status: projection["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: bundle, gatewaySha256: ownSha256 }).ok) return undefined;
    // Worker-executor: the attribution a verified verdict states is the one the saved evidence yields NOW, piece by
    // piece (requirement WT-6): a verdict cannot state an attribution, or a reason, that the files do not support.
    if (kind === "worker-executor" && !sameJson(attribution, attributionMember(true, workerAttributionOf({ home, dir, call, verified: true, bundleSha256: ownSha256 })))) return undefined;
  }
  return saved as unknown as Verdict;
}

const ROUTER_FLAGS: readonly string[] = ["intentMatches", "targetMatches", "requestLineMatches", "status200", "receiptRecorded", "deliveryProof", "tlsModeMatches"];
const ROUTER_KEYS: readonly string[] = ["status", "tlsMode", ...ROUTER_FLAGS];
const ROUTER_OPTIONAL_KEYS: readonly string[] = ["terminalReason", "inboundTxRef", "outboundTxRef"];
/** Exactly the required keys, plus any of the optional ones, and nothing else. */
function exactly(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
/** Equal as saved JSON (absent members dropped, key order irrelevant). */
function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJson(JSON.parse(JSON.stringify(left)) as unknown) === canonicalJson(JSON.parse(JSON.stringify(right)) as unknown);
  } catch {
    return false;
  }
}

/**
 * The ledger's `call_verdict` line of a verdict. For a worker-executor verdict it also carries `attributed`
 * (worker-executor design 8.4: the ledger records both predicates); the lines of the other kinds are unchanged.
 */
function verdictLineOf(call: CallRecord, verdict: Verdict): Extract<LedgerEvent, { type: "call_verdict" }> {
  return {
    type: "call_verdict",
    callNumber: call.callNumber,
    orderId: call.orderId,
    verified: verdict.verified,
    ...(verdict.unverifiedReason === null ? {} : { unverifiedReason: verdict.unverifiedReason }),
    ...(verdict.router === undefined ? {} : { routerStatus: verdict.router.status }),
    ...(verdict.attribution === undefined ? {} : { attributed: verdict.attribution.attributed }),
  };
}

/** The ledger line a validated verdict gets. */
function appendVerdictLine(ledgerFile: string, call: CallRecord, verdict: Verdict, now: () => number): void {
  appendLedger(ledgerFile, verdictLineOf(call, verdict), now);
}

function existingVerdict(home: string, dir: string, call: CallRecord, ledgerFile: string, now: () => number): ExistingVerdict {
  const line = readLedger(ledgerFile)
    .filter((entry): entry is Extract<typeof entry, { type: "call_verdict" }> => entry.type === "call_verdict" && entry.callNumber === call.callNumber)
    .at(-1);
  const raw = readJson(path.join(dir, "verdict.json"));
  if (line === undefined && raw === undefined) return { found: false };
  const verdict = parseSavedVerdict(raw, call, dir, home);
  if (verdict === undefined) return { found: true, broken: BROKEN_VERDICT };
  if (line !== undefined) {
    // The validated file and the ledger must say the same thing: the same order, the same outcome, the same reason
    // and the same Router status.
    if (line.orderId !== call.orderId || line.verified !== verdict.verified || (line.unverifiedReason ?? null) !== verdict.unverifiedReason || line.routerStatus !== verdict.router?.status) return { found: true, broken: BROKEN_VERDICT };
    // Worker-executor: and the same second predicate.
    if (verdict.attribution !== undefined && line.attributed !== verdict.attribution.attributed) return { found: true, broken: BROKEN_VERDICT };
    return { found: true, verdict };
  }
  // No ledger line: the process died between the two writes. A not-verified verdict claims nothing and is completed
  // from the file alone (its Router status, if it has one, was reconciled with the saved projection above). A
  // verified one is not taken on the file's word.
  //
  // After a REAL process death this path is reached through `verify.lock` of this call, which names its owner
  // (specs/requester-crash-recovery.md): a process that dies between the verdict file and the ledger line leaves
  // the lock behind, and the next verification takes it over once that owner is confirmed dead — then this recovery
  // runs, exactly as it does after a simulated death. Where the owner cannot be confirmed gone (its identity cannot
  // be checked, or the lock is a file of an older build) every later verification still answers
  // `verification_in_progress` until a person removes the lock, and this recovery waits for that.
  if (verdict.verified) return { found: true, orphanVerified: verdict };
  appendVerdictLine(ledgerFile, call, verdict, now);
  return { found: true, verdict };
}

/**
 * Whether the saved evidence supports a verified verdict file that has no ledger line: the read-only audit's own
 * derivation for this call (the Router's saved projection with its full predicate and the attested digest, the saved
 * bundle with that digest, the session record, the release, and a fresh decryption in which the binary verifies the
 * proof), with no disagreement between that evidence and the saved verdict.
 */
async function evidenceSupports(lab: Lab, home: string, call: CallRecord, ledgerFile: string): Promise<boolean> {
  try {
    const ledger = readLedger(ledgerFile);
    const reservation = ledger.find((line): line is Extract<typeof line, { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === call.callNumber);
    if (reservation === undefined) return false;
    // Loaded here, not at the top: the audit module reaches this one again through the hire orchestrator.
    const { auditCall } = await import("./audit.js");
    const { audit } = await auditCall(lab, home, reservation, ledger);
    return audit.derivedVerified && audit.savedVerified === true && audit.disagreements.length === 0;
  } catch {
    return false;
  }
}

/** The verified verdict saved for this call, if it is intact and is the verdict of this very call. */
function savedVerifiedVerdict(verdictFile: string, call: { taskId: string; callNumber: number; orderId: string; paymentId: string }): Verdict | undefined {
  const saved = readJson(verdictFile);
  if (!isRecord(saved) || saved["verified"] !== true || saved["unverifiedReason"] !== null) return undefined;
  if (saved["taskId"] !== call.taskId || saved["callNumber"] !== call.callNumber || saved["orderId"] !== call.orderId || saved["paymentId"] !== call.paymentId) return undefined;
  return saved as unknown as Verdict;
}

/**
 * Steps 8–10 of one call (design section 6): attest, read status and record from the Router, decrypt locally with
 * `--intent` and `--release`, and decide. The worker's statements are never an input; a call is verified only when
 * the Router's verification and the requester's own decryption both hold. Always ends with a recorded verdict.
 *
 * One verification per call at a time: runs in this process are queued, and a lock file in the call's private
 * directory keeps other processes out. Verifying a call that already has a recorded verified verdict returns that
 * verdict unchanged: it is not decided again, not replaced, and no second verified line is written.
 */
export async function verifyCall(deps: VerifyDeps, options: VerifyOptions): Promise<VerifyResult> {
  const key = path.resolve(callDirOf(options.home, options.callNumber));
  const previous = inProcess.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => verifyExclusive(deps, options));
  inProcess.set(key, run);
  try {
    return await run;
  } finally {
    if (inProcess.get(key) === run) inProcess.delete(key);
  }
}

async function verifyExclusive(deps: VerifyDeps, options: VerifyOptions): Promise<VerifyResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const loaded = loadCall(options.home, options.callNumber);
  if (loaded === undefined) return { ok: false, reason: "call_record_missing_or_modified" };
  if (loaded.call.deadlines === undefined) return { ok: false, reason: "call_was_not_handed_over" };

  // Cross-process exclusion (specs/requester-crash-recovery.md 3.3). The lock names its owner: one left behind by a
  // run that died is taken over by the lock module once that owner is confirmed dead, and by nothing else.
  //  - `busy` (a live owner): polled as before, every `LOCK_POLL_MS`, at most `LOCK_POLLS` times — and the WHOLE
  //    wait, acquisitions included, ends within `LOCK_WAIT_MS` on the monotonic clock, counted from before the first
  //    acquisition: each acquisition is given what is left as its budget (the module then starts no lookup, wait or
  //    retry beyond it), each pause is cut to what is left, and no acquisition is started with no more than the
  //    module's own reserve left (it could only answer that its budget ran out). Synchronous file-system calls
  //    cannot be interrupted and are the one thing not bounded (specification CR-13).
  //  - `blocked` (the owner cannot be confirmed gone, or the time for this acquisition ran out before its owner
  //    could be judged): `verification_in_progress` at once; waiting changes nothing.
  // Lock order: this lock is taken BEFORE a transport's own per-call locks. It is never nested with `plan.lock`:
  // nothing that holds one of the two takes the other (see `tryDecisionLock`).
  const monotonic = deps.monotonicMs ?? ((): number => performance.now());
  const take = deps.decisionLock ?? tryDecisionLock;
  const began = monotonic();
  const left = (): number => LOCK_WAIT_MS - (monotonic() - began);
  let decision = take(loaded.dir, deps.log, left());
  for (let attempt = 0; decision.status !== "held"; attempt += 1) {
    if (decision.status === "blocked") return { ok: false, reason: "verification_in_progress" };
    if (attempt >= LOCK_POLLS || left() <= BUDGET_RESERVE_MS) return { ok: false, reason: "verification_in_progress" };
    await sleep(Math.min(LOCK_POLL_MS, left()));
    if (left() <= BUDGET_RESERVE_MS) return { ok: false, reason: "verification_in_progress" };
    decision = take(loaded.dir, deps.log, left());
  }
  const release = decision.release;
  try {
    // Everything that judges the call uses the record as it is NOW, under the lock — for every transport kind. The
    // snapshot loaded above may predate another process's work on this call (its execution request, even its whole
    // verification while this one waited for the lock); a saved verdict validated against that stale record would
    // be refused as broken although it is genuine.
    const current = loadCall(options.home, options.callNumber);
    if (current === undefined) return { ok: false, reason: "call_record_missing_or_modified" };
    return await verifyLocked(deps, options, current, sleep);
  } finally {
    release();
  }
}

async function verifyLocked(deps: VerifyDeps, options: VerifyOptions, loaded: NonNullable<ReturnType<typeof loadCall>>, sleep: (ms: number) => Promise<void>): Promise<VerifyResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const { call, ownerKey, dir } = loaded;
  if (call.deadlines === undefined) return { ok: false, reason: "call_was_not_handed_over" };
  const ledgerFile = path.join(options.home, "ledger.jsonl");
  // What the records say about the call's mode must agree (`callModeConsistent`): a `planned` member the ledger's
  // reservation line does not know, or one that contradicts the execution request, is refused — nothing is
  // collected, returned or recorded under a mode that was chosen between two answers. A `planned` call WITHOUT a
  // reservation line is something else: an unreserved call (`call_not_reserved`, the planner's own answer for it).
  const reservation = reservationOf(readLedger(ledgerFile), call.callNumber);
  if (reservation === undefined && call.planned !== undefined) return { ok: false, reason: "call_not_reserved" };
  if (reservation !== undefined && !callModeConsistent(call, reservation)) return { ok: false, reason: CALL_RECORD_INCONSISTENT };
  // The payment record of a zUSDC call (`call.json`, the authority): carried into the verdict as it is. A member that
  // is not a payment record is refused here — the call is never decided as if it had been paid in USDC.
  const payment = inboundPaymentOf(call);
  if (!payment.ok) return { ok: false, reason: CALL_RECORD_INCONSISTENT };
  const verdictFile = path.join(dir, "verdict.json");
  if (decidedOnceKind(call) !== undefined) {
    // Read under the lock: in these two modes ANY verdict an earlier or concurrent run recorded is the call's verdict.
    const existing = existingVerdict(options.home, dir, call, ledgerFile, now);
    if (existing.found) {
      if ("broken" in existing) return { ok: false, reason: existing.broken };
      let verdict: Verdict;
      if ("orphanVerified" in existing) {
        // A verified verdict file whose ledger line was never written. It is recorded only if the saved evidence
        // supports it by the audit's own checks; otherwise nothing is appended and the record is reported.
        if (!(await evidenceSupports(deps.lab, options.home, call, ledgerFile))) return { ok: false, reason: BROKEN_VERDICT };
        appendVerdictLine(ledgerFile, call, existing.orphanVerified, now);
        verdict = existing.orphanVerified;
      } else {
        verdict = existing.verdict;
      }
      log(`requester: call ${call.callNumber} was already decided; returning the recorded verdict`);
      // A decided call keeps nothing of its session (design 5.5); asked again here in case an earlier attempt could not.
      await cleanUpDecidedCall(transportOf(deps, options), options.home, call.callNumber);
      return { ok: true, verdict, verdictFile, recorded: "earlier" };
    }
  }
  // A worker-executor call whose execution has not been requested (`CallRecord.planned` without `execution`) has
  // nothing to collect YET. `execution_not_requested` is NOT an ending and records nothing: the planner may still be
  // finalizing this call in another process (or a resume may still start it), and asking again later is right. Only
  // the caller that itself knows how the call ended (`planCall` / `resumeCall` said so) records a verdict. (`call`
  // is the record as read under the lock.)
  if (callKindOf(call) === "worker-executor" && call.execution === undefined) return { ok: false, reason: "execution_not_requested" };
  // Read under the lock: whatever an earlier or concurrent run recorded is visible here.
  const alreadyVerified = summarize(readLedger(ledgerFile)).verifiedOrderIds.has(call.orderId);
  if (alreadyVerified) {
    const saved = savedVerifiedVerdict(verdictFile, call);
    // The ledger says verified but the saved verdict is gone or is not this call's: report it; never decide again.
    if (saved === undefined) return { ok: false, reason: "verified_verdict_record_missing_or_modified" };
    log(`requester: call ${call.callNumber} was already VERIFIED; returning the recorded verdict`);
    return { ok: true, verdict: saved, verdictFile, recorded: "earlier" };
  }

  const expect: Expectation = {
    taskId: call.taskId,
    callNumber: call.callNumber,
    orderId: call.orderId,
    paymentId: call.paymentId,
    intentSha256: call.intentSha256,
    host: call.api.host,
    path: call.api.path,
    tlsMode: call.tls.mode,
    amounts: { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network },
  };

  // The bundle comes through the transport (design 6.1): the local worker's result, or the witness gateway's view.
  const transport = transportOf(deps, options);
  if (transportMismatch(call, transport)) return { ok: false, reason: "execution_transport_mismatch" };
  if (deps.proofMode === "router") {
    // D2-B seam: TS decryption and the Router-bound proof check are not built (D2 open; D2-A is the plan).
    return { ok: false, reason: "proof_mode_router_not_available" };
  }
  const collectOnce = async (): Promise<TransportCollectResult> => {
    try {
      return await transport.collect(call, { ownerKey });
    } catch {
      return { earlyReason: "execution_unreachable" };
    }
  };
  let collected = await collectOnce();
  if (transport.kind === "requester-executor") {
    // An answer that is not an ending is asked again, with pauses, for as long as a later attempt can still change
    // it. Only when that time has passed is it recorded: nothing can verify the call any more then.
    // "Can still change" is read from the transport's own durable state after EVERY answer, the last one included:
    // a session that has not started, one that is running (here or under another process), a finished one waiting
    // for its proof and a published bundle each have their own last moment (`sessionPhase`).
    let wait = PENDING_POLL_MS;
    while (collectPending(collected, dir)) {
      if (!("bundle" in collected) && collected.detail?.includes("cleanup_unconfirmed") === true) log(`requester: ${QUARANTINE_MESSAGE}`);
      const before = sessionPhase(dir, call.deadlines);
      if (now() >= before.until) {
        // One last look after the time has passed: the transport ends and cleans what it can by itself.
        collected = await collectOnce();
        if (!collectPending(collected, dir)) break;
        // That look may itself have moved the call on (a session found finished, a bundle found published): then
        // its new phase decides, with its own deadline.
        const after = sessionPhase(dir, call.deadlines);
        if (now() < after.until) continue;
        // Final. A call whose own record already says how it ended is recorded with that ending, not with the
        // fact that its record could not be collected at this moment.
        if (after.phase === "ended" && after.state !== undefined) collected = { earlyReason: "execution_failed", detail: after.state.slice(after.state.indexOf(":") + 1) };
        break;
      }
      log(`requester: call ${call.callNumber} is not decided yet (${"bundle" in collected ? "" : (collected.detail ?? collected.earlyReason)}); asking again`);
      await sleep(Math.min(wait, Math.max(1, before.until - now())));
      wait = Math.min(wait * 2, PENDING_POLL_MAX_MS);
      collected = await collectOnce();
    }
  }
  if (transport.kind === "worker-executor") {
    // The transport's own `collect` polls the worker until the bundle, a failure or `returnBundleBy`. Two of its
    // answers are not an ending while that moment is ahead: `execution_unreachable` (another process owns the call
    // right now, or its record cannot be read) and `attach_outcome_unknown` (no bundle will come, but the witness's
    // view — which alone says whether the purchase's one claim was consumed — could not be read; design 8.1). Each is
    // asked again, with pauses; nothing is sent to the worker or the witness but reads and the transport's identical
    // replays. What the last answer says once `returnBundleBy` has passed is recorded.
    let wait = PENDING_POLL_MS;
    let askedAt = now();
    while (workerCollectPending(collected) && askedAt < call.deadlines.returnBundleBy) {
      const left = call.deadlines.returnBundleBy - now();
      if (left > 0) {
        log(`requester: call ${call.callNumber} is not decided yet (${"bundle" in collected ? "" : (collected.detail ?? collected.earlyReason)}); asking again`);
        await sleep(Math.min(wait, left));
        wait = Math.min(wait * 2, PENDING_POLL_MAX_MS);
      }
      askedAt = now();
      collected = await collectOnce();
    }
  }
  const worker: { result?: WorkResult; bundle?: Buffer; bundleSha256?: string; earlyReason?: string } =
    "bundle" in collected
      ? { bundle: collected.bundle, bundleSha256: collected.bundleSha256, ...(collected.result === undefined ? {} : { result: collected.result }) }
      : {
          // The local flow keeps its established reason codes (no_result, invalid_result, no_bundle).
          earlyReason: transport.kind === "local" ? (collected.detail ?? collected.earlyReason) : collected.detail === undefined ? collected.earlyReason : `${collected.earlyReason}:${collected.detail}`,
          ...(collected.result === undefined ? {} : { result: collected.result }),
        };
  if (worker.bundle !== undefined && sha256Hex(worker.bundle) !== worker.bundleSha256) {
    worker.earlyReason = "bundle_digest_mismatch";
    delete worker.bundle;
  }

  // Wait for the Router to recognise the session (only when there is a bundle to attest), bounded by its deadline.
  const readStatus = async (): Promise<unknown> => {
    try {
      const status = await deps.router.status(call.paymentId, ownerKey);
      return status.found ? status.projection : undefined;
    } catch {
      return undefined;
    }
  };
  let projection = await readStatus();
  if (worker.bundle !== undefined) {
    const until = call.deadlines.sessionBy + 60_000;
    while (isRecord(projection) && projection["status"] === "awaiting_session" && now() <= until) {
      await sleep(500);
      projection = await readStatus();
    }
  }

  // Attest with the worker's bundle (untrusted until the Router and the local decryption accept it).
  if (worker.bundle !== undefined && isRecord(projection) && projection["status"] === "attesting") {
    writePrivate(path.join(dir, "bundle.json"), worker.bundle);
    try {
      const result = await deps.router.privateAttest({ paymentId: call.paymentId, ownerKey, bundleB64: worker.bundle.toString("base64") });
      if (!result.ok) log(`requester: attest refused: ${result.error}`);
    } catch {
      log("requester: the attest response was lost; reading the recorded result from the Router");
    }
    projection = await readStatus();
  }

  // The Router's verification, as the Router itself reports it.
  const router = projection === undefined ? undefined : routerChecksOf(projection, expect);
  // The Router's authenticated projection as read for this decision: the read-only audit re-checks the attested digest.
  if (projection !== undefined) writePrivateJson(path.join(dir, "status.json"), projection);

  // Witness transport (6.3, both modes): the bytes R attested and now decrypts must equal the gateway's digest AND
  // the Router's attested `bundleSha256` from the authenticated projection, with status and attest result
  // `delivered_private`. Checked before ANY decryption in the witness flow, whatever the Router's status.
  let bindingFailure: string | undefined;
  if (transport.kind === "witness" && worker.bundle !== undefined) {
    const record = isRecord(projection) ? projection : {};
    const priv = isRecord(record["private"]) ? record["private"] : {};
    const onDisk = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    const bound = routerBundleBound({ paymentId: record["paymentId"], status: record["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: worker.bundle, gatewaySha256: worker.bundleSha256 ?? "" });
    if (!bound.ok || onDisk === undefined || !onDisk.equals(worker.bundle)) bindingFailure = "router_bundle_unbound";
  }
  // Requester-executor transport (design 5.6): the same rule with the LOCALLY recorded digest in the gateway's place.
  // The bytes R attested and now decrypts must be the bundle R itself published (its recorded sha256, the published
  // file, and the copy the decryption reads) AND the Router's attested `bundleSha256`, with status and attest result
  // `delivered_private`. Checked before any decryption, whatever the Router's status.
  if (transport.kind === "requester-executor" && worker.bundle !== undefined) {
    const record = isRecord(projection) ? projection : {};
    const priv = isRecord(record["private"]) ? record["private"] : {};
    const localSha256 = readExecution(dir)?.session?.bundleSha256;
    const published = readBounded(path.join(dir, LOCAL_BUNDLE_FILE), MAX_BUNDLE_BYTES);
    const onDisk = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    const bound = localSha256 === undefined ? undefined : routerBundleBound({ paymentId: record["paymentId"], status: record["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: worker.bundle, gatewaySha256: localSha256 });
    if (bound?.ok !== true || published === undefined || !published.equals(worker.bundle) || onDisk === undefined || !onDisk.equals(worker.bundle)) bindingFailure = "router_bundle_unbound";
  }
  // Worker-executor transport (design 8.2): the same rule with the bytes the WORKER produced in place of R's own.
  // The bytes R attested and now decrypts must be the bundle R received for this call (the digest R itself computed
  // and recorded when it arrived, and the copy the decryption reads) AND the Router's attested `bundleSha256`, with
  // status and attest result `delivered_private`. Nothing the worker said is an input: the digest is R's own hash.
  // Checked before any decryption, whatever the Router's status.
  if (transport.kind === "worker-executor" && worker.bundle !== undefined) {
    const record = isRecord(projection) ? projection : {};
    const priv = isRecord(record["private"]) ? record["private"] : {};
    const own = workerBundleRecord(dir, call);
    const onDisk = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    const bound = own.bundleSha256 === undefined ? undefined : routerBundleBound({ paymentId: record["paymentId"], status: record["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: worker.bundle, gatewaySha256: own.bundleSha256 });
    if (bound?.ok !== true || !own.isThisCall || onDisk === undefined || !onDisk.equals(worker.bundle)) bindingFailure = "router_bundle_unbound";
  }

  // The requester's own decryption: record from the Router, bundle from the worker, own keys, own final order,
  // always with --intent and --release.
  let decrypt: DecryptOutcome | undefined;
  if (bindingFailure === undefined && worker.bundle !== undefined && router !== undefined && TERMINAL.has(router.status) && existsSync(path.join(dir, "bundle.json"))) {
    let recordBytes: Buffer | undefined;
    try {
      const record = await deps.router.privateRecord({ paymentId: call.paymentId, ownerKey });
      if (record.ok) recordBytes = Buffer.from(record.recordB64, "base64");
    } catch {
      recordBytes = undefined;
    }
    if (recordBytes !== undefined) {
      writePrivate(path.join(dir, "record.json"), recordBytes);
      const name = `decrypt-${randomBytes(3).toString("hex")}`;
      const keys = path.join(dir, "keys");
      const run = await deps.lab.run(
        ["payer-decrypt", "--payer-dir", keys, "--order", path.join(dir, "order_final.json"), "--record", path.join(dir, "record.json"), "--bundle", path.join(dir, "bundle.json"), "--expect-host", call.api.host, "--expect-port", "443", "--expect-path", call.api.path, "--intent", path.join(dir, "intent.json"), "--release", path.join(dir, "release.json"), "--result-name", name],
        600_000,
        path.join(dir, `lab-${name}.log`),
      );
      const result = readJson(path.join(keys, `${name}_result.json`));
      const plaintext = readBounded(path.join(keys, `${name}.bin`), 64 * 1024);
      const ok = run.code === 0 && isRecord(result) && result["ok"] === true && plaintext !== undefined;
      decrypt = {
        ok,
        verifiedBundleBeforeDecrypt: isRecord(result) && result["verified_bundle_before_decrypt"] === true,
        // The digest is computed here from the decrypted bytes, not taken from anyone's claim.
        ...(ok && plaintext !== undefined ? { responseSha256: sha256Hex(plaintext), responseBytes: plaintext.length } : {}),
      };
      if (ok && plaintext !== undefined) writePrivate(path.join(dir, "response.bin"), plaintext);
    }
  }

  const decided = decideVerdict({
    expect,
    ...(worker.earlyReason === undefined ? {} : { earlyReason: worker.earlyReason }),
    ...(router === undefined ? {} : { router }),
    ...(decrypt === undefined ? {} : { decrypt }),
    ...(worker.result === undefined ? {} : { result: worker.result }),
    ...(bindingFailure === undefined ? {} : { bindingFailure }),
    // D2-A: the binary on R verified the proof before decrypting (its own statement, read from its result file).
    ...(decrypt?.ok === true && decrypt.verifiedBundleBeforeDecrypt ? { proofCheck: { by: "requester" as const, verifiedBundleBeforeDecrypt: true as const } } : {}),
    ...(worker.bundleSha256 === undefined ? {} : { decryptedBundleSha256: worker.bundleSha256 }),
    alreadyVerified,
    transport: transport.kind,
    ...(payment.payment === undefined ? {} : { inboundPayment: payment.payment }),
  });
  // Worker-executor (design 8.3): the second predicate, computed only now that the first is decided, from the saved
  // files — the grant, the witness's view as `collect` saved it, the worker's statement and the bundle R verified.
  // It never changes `verified`; a call that is not verified is never attributed.
  const verdict =
    transport.kind === "worker-executor"
      ? withAttribution(decided, workerAttributionOf({ home: options.home, dir, call, verified: decided.verified, ...(worker.bundleSha256 === undefined ? {} : { bundleSha256: worker.bundleSha256 }) }))
      : decided;
  writePrivateJson(verdictFile, verdict);
  appendLedger(ledgerFile, verdictLineOf(call, verdict), now);
  log(`requester: call ${call.callNumber} ${verdict.verified ? "VERIFIED" : `UNVERIFIED (${verdict.unverifiedReason ?? "unknown"})`}`);
  // WD-3: the one line about both predicates, and no other sentence about who ran the call.
  if (verdict.attribution !== undefined && verdict.verified) {
    log(`requester: call ${call.callNumber}: ${attributionLine({ verified: true, attributed: verdict.attribution.attributed, ...(verdict.attribution.attributed ? {} : { missing: attributionMissing(verdict.attribution) }) })}`);
  }
  // The verdict is durable: from here nothing may be proved or attached for this call, so nothing of its session is
  // kept (design 5.5, requirements E-6). The transport's cleanup needs no prove lock; if another process holds the
  // call's session lock right now, the sweep of the next call or resume in this home does it.
  if (transport.kind === "requester-executor") await cleanUpDecidedCall(transport, options.home, call.callNumber);
  return { ok: true, verdict, verdictFile, recorded: "now" };
}

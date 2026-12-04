/**
 * File formats exchanged between the requester agent (A) and the worker agent (B), and A's own records.
 * See specs/proof-of-call-design.md section 3. Amounts are decimal strings in the asset's smallest unit.
 */

import type { ProofCheck } from "./witness.js";

export const MANDATE_VERSION = "subetha-mandate-v1";
export const TASK_VERSION = "subetha-task-v1";
export const HANDOFF_VERSION = "subetha-handoff-v1";
export const WORK_RESULT_VERSION = "subetha-work-result-v1";
export const VERDICT_VERSION = "subetha-verdict-v1";

export type TlsMode = "proxy" | "mpc";
export type Trust = "mozilla" | "lab-fixture-ca";

/** The API a call may target. Port is always 443; method is GET in this slice. */
export interface ApiTarget {
  readonly method: "GET";
  readonly host: string;
  readonly port: 443;
  readonly path: string;
}

/** What A accepts the Router paying upstream for one allowed API (becomes the intent's `outbound`). */
export interface UpstreamTerms {
  readonly protocol: "x402";
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  readonly maxAmount: string;
}

export interface AllowedApi {
  readonly method: "GET";
  readonly host: string;
  readonly path: string;
  readonly upstream: UpstreamTerms;
  /** The Router profile for this API, when it differs from the mandate's `profileId` (agent mode: several APIs). */
  readonly profileId?: string;
}

/** A's private terms of the hire. Never given to B. */
export interface Mandate {
  readonly version: typeof MANDATE_VERSION;
  readonly taskId: string;
  readonly worker: string;
  readonly profileId: string;
  readonly inbound: { readonly network: string; readonly asset: string };
  readonly allow: readonly AllowedApi[];
  readonly perCallMaxTotal: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly acceptTlsModes: readonly TlsMode[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

/** A -> B: what the task is and which API it must use. */
export interface TaskEnvelope {
  readonly version: typeof TASK_VERSION;
  readonly taskId: string;
  readonly instruction: string;
  readonly api: ApiTarget;
}

/** A -> B, per call. `finalOrderFile` names a 0600 file in the same directory that carries the bearer payment header. */
export interface HandoffPackage {
  readonly version: typeof HANDOFF_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly api: ApiTarget;
  readonly tls: { readonly mode: TlsMode; readonly trust: Trust };
  readonly verifier: { readonly address: string };
  readonly finalOrderFile: string;
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
}

/** B -> A. There is deliberately no status field: A's verdict takes no statement from B. */
export interface WorkResult {
  readonly version: typeof WORK_RESULT_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly bundleFile?: string;
  readonly deliverable: { readonly text: string; readonly responseSha256?: string };
}

export interface RouterChecks {
  readonly status: string;
  readonly terminalReason?: string;
  readonly intentMatches: boolean;
  readonly targetMatches: boolean;
  readonly requestLineMatches: boolean;
  readonly status200: boolean;
  /**
   * The Router recorded the digest of the Provider's receipt header for this purchase (`private.outbound.receiptSha256`,
   * 64 hex). The Router's status exposes that digest, not the header's name or value.
   */
  readonly receiptRecorded: boolean;
  readonly deliveryProof: boolean;
  readonly tlsMode: TlsMode | "unknown";
  readonly tlsModeMatches: boolean;
  /** Informational: the settlement references the Router reports for the two legs (not checked for finality). */
  readonly inboundTxRef?: string;
  readonly outboundTxRef?: string;
}

export interface LocalChecks {
  readonly decryptOk: boolean;
  readonly verifiedBundleBeforeDecrypt: boolean;
  readonly responseSha256?: string;
  readonly responseBytes?: number;
}

export interface Amounts {
  readonly upstream: string;
  readonly routerFee: string;
  readonly workerReward: "0";
  readonly asset: string;
  readonly network: string;
}

export interface Verdict {
  readonly version: typeof VERDICT_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly paymentId: string;
  readonly verified: boolean;
  readonly router?: RouterChecks;
  readonly local?: LocalChecks;
  readonly deliverable: { readonly present: boolean; readonly referencesResponse: boolean };
  readonly amounts: Amounts;
  readonly unverifiedReason: string | null;
  readonly nonClaims: readonly string[];
  /** Which party verified the proof (witness design 3, 6.3); absent on verdicts written before the witness flow. */
  readonly proofCheck?: ProofCheck;
}

/** What a "verified" verdict does not say (requirements section 7). Printed with every verdict. */
export const NON_CLAIMS: readonly string[] = Object.freeze([
  "the quality or correctness of the deliverable, or of the API's response",
  "that the worker used no other API",
  "who ran the executor",
  "that the deliverable's text was derived from the proven response",
  "that the worker does not collude with an attacker on the Router-to-Provider path (proxy mode)",
  "isolation of the requester's keys from a malicious process of the same user on the same host",
  "that the upstream executed exactly once",
  "that the worker showed the response to no one",
  "the name or content of the Provider's receipt header: the requester checks only that the Router recorded a receipt digest",
  "chain finality",
  "anything to a third party who does not trust the Router",
]);

// ---------------------------------------------------------------------------------------------------------------
// Agent mode (specs/agent-mode.md): the worker is an LLM that chooses among the APIs the mandate allows.
// ---------------------------------------------------------------------------------------------------------------

export const AGENT_TASK_VERSION = "subetha-agent-task-v1";
export const CALL_REQUEST_VERSION = "subetha-call-request-v1";
export const CALL_REPLY_VERSION = "subetha-call-reply-v1";
export const AGENT_ANSWER_VERSION = "subetha-agent-answer-v1";
export const TASK_VERDICT_VERSION = "subetha-task-verdict-v2";

/** One API the worker may ask to be paid for, as the task presents it. `id` is a short handle for the tool call. */
export interface AgentApi extends ApiTarget {
  readonly id: string;
  readonly description: string;
}

/** A -> B: the task in words, and the set of APIs it may use. Carries no budget, no key and no payment terms. */
export interface AgentTaskEnvelope {
  readonly version: typeof AGENT_TASK_VERSION;
  readonly taskId: string;
  readonly instruction: string;
  readonly apis: readonly AgentApi[];
  readonly maxCalls: number;
}

/** B -> A: "pay for one call to this API". A request, never an authorisation: the requester's policy decides. */
export interface CallRequest {
  readonly version: typeof CALL_REQUEST_VERSION;
  readonly taskId: string;
  readonly seq: number;
  readonly api: ApiTarget;
}

/** A -> B: the answer to one request. `handed_over` names the call directory to work in. */
export interface CallReply {
  readonly version: typeof CALL_REPLY_VERSION;
  readonly taskId: string;
  readonly seq: number;
  readonly outcome: "handed_over" | "refused" | "failed";
  readonly callNumber?: number;
  readonly reason?: string;
}

/** A statement of the answer together with the exact text of the proven response it rests on. */
export interface AnswerClaim {
  readonly text: string;
  readonly callNumber: number;
  readonly quote: string;
}

/** B -> A: the task result. Untrusted text; the requester checks every claim against what it decrypted itself. */
export interface AgentAnswer {
  readonly version: typeof AGENT_ANSWER_VERSION;
  readonly taskId: string;
  readonly answer: string;
  readonly claims: readonly AnswerClaim[];
}

/**
 * `backed`: the quote is a whole value of the JSON response the requester decrypted for a verified call, and the
 * claim's text contains it. `quote_too_weak`: the quote is too short or too common to point at one value (`true`, a
 * single digit). `response_not_json` / `response_too_complex`: the response is not one JSON value, or is JSON beyond
 * the reader's limits; such a response backs nothing.
 */
export type ClaimStatus = "backed" | "call_unknown" | "call_not_verified" | "quote_too_weak" | "response_not_json" | "response_too_complex" | "quote_not_in_response" | "quote_not_in_claim";

export interface TaskVerdictCall {
  readonly callNumber: number;
  readonly api: ApiTarget;
  readonly paymentId: string;
  readonly total: string;
  readonly verified: boolean;
  /** `null` when verified; `no_verdict` when the call was paid for and never decided. */
  readonly unverifiedReason: string | null;
  readonly inboundTxRef?: string;
  readonly outboundTxRef?: string;
  readonly responseSha256?: string;
  readonly responseBytes?: number;
}

export interface TaskVerdict {
  readonly version: typeof TASK_VERDICT_VERSION;
  readonly taskId: string;
  /** Every call the requester reserved budget for, from its own ledger. Nothing here comes from the worker. */
  readonly calls: readonly TaskVerdictCall[];
  /** Requests the requester refused before any payment. */
  readonly refusals: readonly { readonly host?: string; readonly path?: string; readonly reason: string }[];
  readonly answer: { readonly present: boolean; readonly text: string };
  /** `where`: for a backed claim, the JSON path of the quoted value in the proven response. */
  readonly claims: readonly (AnswerClaim & { readonly status: ClaimStatus; readonly where: readonly string[] })[];
  /** Numbers written in the answer or a claim that appear in no verified, requester-decrypted response. */
  readonly unbackedNumbers: readonly string[];
  /** Sentences of the answer that contain no matched quote. Nothing about them was compared with any response. */
  readonly uncheckedSentences: readonly string[];
  readonly summary: {
    readonly paidCalls: number;
    readonly verifiedCalls: number;
    readonly claims: number;
    readonly backedClaims: number;
    readonly consumed: string;
    readonly totalMax: string;
    /**
     * About the submitted quotes only. `all_matched`: at least one claim and every claim's quote matched a proven
     * response. `none_submitted`: the worker submitted no claim at all, so nothing was compared (not the same as
     * `none_matched`, where quotes were submitted and none matched). It says nothing about the answer's text or about
     * what a claim means: see `notChecked`.
     */
    readonly quotes: "all_matched" | "some_matched" | "none_matched" | "none_submitted";
    readonly uncheckedSentences: number;
  };
  /** What this check leaves open, stated with every verdict (the first lines of `nonClaims`). */
  readonly notChecked: readonly string[];
  readonly nonClaims: readonly string[];
}

/** The two things the quote check leaves open. Shown wherever a task verdict is shown. */
export const TASK_NOT_CHECKED: readonly string[] = Object.freeze([
  "the answer's own text: only the quotes of the listed claims are compared with proven responses, and a sentence without a matched quote is not checked at all",
  "what a claim means: a claim can quote a value the API really returned and still say something false about it",
]);

/** What a task verdict does not say. Printed with every task verdict. */
export const TASK_NON_CLAIMS: readonly string[] = Object.freeze([
  ...TASK_NOT_CHECKED,
  "that the worker's reasoning, arithmetic or wording is correct: a backed claim only quotes text that the named API really returned in a verified call",
  "that the worker used no other source of information, or made no unpaid request elsewhere",
  "that the worker chose the best API for the task",
  ...NON_CLAIMS.filter((line) => !line.startsWith("that the deliverable's text") && !line.startsWith("the quality or correctness")),
]);

// ---------------------------------------------------------------------------------------------------------------
// Witness transport (specs/witness-requirements.md section 6): what a verdict reached through SubEtha's witness does
// not say, on top of the lists above. Appended only to verdicts of calls executed through the witness, so verdicts of
// the local flow (and the records saved from it) keep the lists above unchanged.
// ---------------------------------------------------------------------------------------------------------------

/** Added to every verdict of a call executed through the witness transport (call and task verdicts). */
export const WITNESS_NON_CLAIMS: readonly string[] = Object.freeze([
  "that the request or the response stayed private from SubEtha: SubEtha's executor runs the TLS client and sees both in plaintext (removing that plaintext after each execution is an operational control, not a cryptographic guarantee)",
  "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; it does not see the response body through the protocol",
  "anything to a party who does not trust SubEtha as the witness and, in proxy mode, its provider-facing network path: the verification is a statement to a requester who trusts SubEtha, not a portable or trustless proof",
  "that the worker is run independently of SubEtha, which runs the witness (gateway, executor, Router and Verifier)",
]);

/** Added to the task verdict of a hire whose worker was found by its ENS name. */
export const ENS_SIGNATURE_NON_CLAIM =
  "who the worker is, who owns its ENS name, who ran the TLS session, or that the answer is correct: the ENS signature says only that the key the name resolved to when hired accepted this task and signed this answer";

/** Added where one operator runs the witness, the requester and the worker (the walletless `/hire` page). */
export const COMMON_OPERATOR_NON_CLAIM =
  "independence of the parties: SubEtha runs the witness (gateway, executor, Router and Verifier), the sponsored requester and the demonstration worker(s) named as operated by SubEtha";

/** `NON_CLAIMS` followed by `WITNESS_NON_CLAIMS`: the list of a call verdict reached through the witness. */
export const WITNESS_CALL_NON_CLAIMS: readonly string[] = Object.freeze([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);

/** A call verdict's `nonClaims`: the local list, plus the witness lines for a call executed through the witness. */
export function callNonClaims(transport: "local" | "witness"): readonly string[] {
  return transport === "witness" ? WITNESS_CALL_NON_CLAIMS : NON_CLAIMS;
}

/** A task verdict's `nonClaims`: the local list, plus the witness lines (and the ENS and common-operator lines). */
export function taskNonClaims(witness?: { readonly ensWorker: boolean; readonly commonOperator?: boolean }): readonly string[] {
  if (witness === undefined) return TASK_NON_CLAIMS;
  return Object.freeze([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ...(witness.ensWorker ? [ENS_SIGNATURE_NON_CLAIM] : []), ...(witness.commonOperator === true ? [COMMON_OPERATOR_NON_CLAIM] : [])]);
}

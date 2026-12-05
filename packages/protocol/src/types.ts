/**
 * File formats exchanged between the requester agent (A) and the worker agent (B), and A's own records.
 * See specs/proof-of-call-design.md section 3. Amounts are decimal strings in the asset's smallest unit.
 */

// Types only, and NOTHING from `execution-grant.ts` at run time. This module is loaded by `validate.ts`, which
// `witness.ts` loads; `execution-grant.ts` loads `verifier-session.ts`, which needs `witness.ts` complete. A run-time
// import of `execution-grant.ts` here would therefore run `verifier-session.ts` before `witness.ts` has finished
// whenever `witness.ts` is the first protocol module a process loads (the witness's own files load it first), and the
// process would stop at start. So the texts that follow the body-privacy state are PASSED IN by the caller
// (`modeLines` below); the requester's `verdict.ts` builds them from `execution-grant.ts`.
// The one run-time import is the LEAF `body-privacy.ts`, which imports nothing (no cycle can pass through it):
// `WITNESS_NON_CLAIMS[1]` follows the release's body-privacy state from there.
import { BODY_PRIVACY_STATE, witnessVerifierNonClaim } from "./body-privacy.js";
import type { ExecutionTransportKind, ProofCheck } from "./witness.js";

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
  /** The payment record of a call paid in zUSDC (requester-executor design 6, 14.3); absent for a USDC call. */
  readonly inboundPayment?: InboundRecord;
  /**
   * Worker-executor mode only (worker-executor design 8.3, 8.4; absent in every other mode): the second predicate of
   * a call, "worker attributed", with the result of each of its three pieces of evidence — (a) the grant, (b) the
   * witness's session record, (c) the worker's statement. `attributed` is true only for a verified call with all
   * three; `reason` names what failed. It never changes `verified`.
   */
  readonly attribution?: { readonly attributed: boolean; readonly grant: boolean; readonly sessionRecord: boolean; readonly statement: boolean; readonly reason?: string };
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

/**
 * Added to every verdict of a call executed through the witness transport (call and task verdicts). The second line
 * follows the release's body-privacy state (worker-executor WD-7; `witnessVerifierNonClaim`): in the demonstrated
 * state it is the line of witness requirements section 6 byte for byte; otherwise its clause about the response body
 * is the state's sentence. The first line is unchanged (the requester's report recognizes a witness verdict by it).
 * Verdicts saved earlier keep the wording they were written with: no verifier compares a witness verdict's
 * `nonClaims` with this list.
 */
export const WITNESS_NON_CLAIMS: readonly string[] = Object.freeze([
  "that the request or the response stayed private from SubEtha: SubEtha's executor runs the TLS client and sees both in plaintext (removing that plaintext after each execution is an operational control, not a cryptographic guarantee)",
  witnessVerifierNonClaim(BODY_PRIVACY_STATE),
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

// ---------------------------------------------------------------------------------------------------------------
// Requester-executor mode and zUSDC inbound (specs/requester-executor-design.md 8.2, 14.3, 14.4, 14.6, 14.9)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The non-claims of requester-executor mode as requester-executor design 8.2 words them, in place of
 * `WITNESS_NON_CLAIMS`. The fourth line is `WITNESS_NON_CLAIMS[2]` unchanged.
 *
 * Its first line states body privacy unconditionally ("the execution protocol does not disclose the response body
 * ..."), so this is the list of the DEMONSTRATED body-privacy state only (worker-executor requirements WM-7, WD-7).
 * The list for the release's state is built where `execution-grant.ts` can be loaded (the requester's `verdict.ts`,
 * `modeNonClaims`) and handed to `callNonClaims` / `taskNonClaims` as `modeLines`; in the demonstrated state it is
 * this very array.
 */
export const REQUESTER_EXECUTOR_NON_CLAIMS: readonly string[] = Object.freeze([
  "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; the execution protocol does not disclose the response body to the Verifier or the front",
  "that the response stayed private from SubEtha after the call: this requester supplies response data to the worker, and SubEtha learns it if it operates that worker or the Provider",
  "that SubEtha learned nothing else about the call: it knows the payer, the amounts, the API, the sizes, the timing and the network address this requester connected from",
  WITNESS_NON_CLAIMS[2]!,
  "that the worker is run independently of SubEtha, which runs the witness (gateway, Verifier front, Router and Verifier)",
]);

/**
 * `NON_CLAIMS` followed by `REQUESTER_EXECUTOR_NON_CLAIMS`: the list of a call verdict in requester-executor mode in
 * the DEMONSTRATED body-privacy state (see `REQUESTER_EXECUTOR_NON_CLAIMS`).
 */
export const REQUESTER_EXECUTOR_CALL_NON_CLAIMS: readonly string[] = Object.freeze([...NON_CLAIMS, ...REQUESTER_EXECUTOR_NON_CLAIMS]);

/**
 * The lines a mode adds, as a caller passes them (`modeLines`). Rule: 1 to 16 non-empty strings; anything else throws
 * `TypeError` — a verdict is never written with a list that is not one.
 */
function checkedModeLines(lines: readonly string[]): readonly string[] {
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 16 || !lines.every((line) => typeof line === "string" && line.length > 0)) throw new TypeError("mode non-claims: 1 to 16 non-empty lines");
  return lines;
}

/**
 * The lines of a mode for a verdict (see `callNonClaims`). `witness-executor` (kind `witness`) and `local` have fixed
 * lists and take none. `requester-executor`: the lines given, else the design's own list. `worker-executor`: the
 * lines given; that mode has no list in this module, so calling without them throws.
 */
function modeLinesOf(mode: "requester-executor" | "worker-executor", modeLines: readonly string[] | undefined): readonly string[] {
  if (modeLines !== undefined) return checkedModeLines(modeLines);
  if (mode === "worker-executor") throw new TypeError("worker-executor non-claims are built by the caller and passed as modeLines");
  return REQUESTER_EXECUTOR_NON_CLAIMS;
}

/** The discriminator. Always under the key `asset` in the new shapes; never an address. */
export type InboundAsset = "usdc" | "zusdc";
export type RecipientCheck = "coordinator_verified" | "not_configured" | "refused" | "unavailable";
/**
 * The per-call payment record: one shape in call.json, the ledger's purchase line and the verdict, always under the
 * member name `inboundPayment`. Written for zUSDC calls only; absent for USDC calls.
 */
export interface InboundRecord {
  readonly asset: InboundAsset;
  readonly recipient: string;
  readonly recipientCheck: RecipientCheck;
}

const INBOUND_ASSETS: readonly string[] = ["usdc", "zusdc"];
const RECIPIENT_CHECKS: readonly string[] = ["coordinator_verified", "not_configured", "refused", "unavailable"];
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * A saved `inboundPayment`. Rule: a plain object with exactly the three keys; `asset` one of the two discriminators;
 * `recipient` a 20-byte hex address (as recorded: its spelling is not changed); `recipientCheck` one of the four
 * results. Anything else is `undefined`. Never throws for a string or a value produced by `JSON.parse`.
 */
export function parseInboundRecord(value: unknown): InboundRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3 || !["asset", "recipient", "recipientCheck"].every((key) => Object.hasOwn(record, key))) return undefined;
  const asset = record["asset"];
  const recipient = record["recipient"];
  const recipientCheck = record["recipientCheck"];
  if (typeof asset !== "string" || !INBOUND_ASSETS.includes(asset)) return undefined;
  if (typeof recipient !== "string" || !EVM_ADDRESS.test(recipient)) return undefined;
  if (typeof recipientCheck !== "string" || !RECIPIENT_CHECKS.includes(recipientCheck)) return undefined;
  return { asset: asset as InboundAsset, recipient, recipientCheck: recipientCheck as RecipientCheck };
}

/**
 * Added to the verdict of a call paid in zUSDC (requester-executor design 14.6): the two lines of a call whose
 * recipient was not checked through the Coordinator.
 */
export const ZUSDC_NON_CLAIMS: readonly string[] = Object.freeze([
  "that the payment was anonymous or untraceable: the payer address, the recipient address, the amount, the token, the transaction and the time are public on chain, the Coordinator sees the authorization and the order, and the Router knows the destination and the price",
  "that the receiving address was prepared by the Coordinator: the requester took it from the witness Router's quote and could not check it",
]);

/** The second zUSDC line after a verified recipient check (`recipientCheck: "coordinator_verified"`, design 14.9). */
export const ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM =
  "that the receiving address was proven to be the Provider's: SubEtha's Coordinator stated that it is an open order of the witness Router's Provider registration recorded at setup, and the requester could not verify that cryptographically";

/** `ZUSDC_NON_CLAIMS` with its second line replaced by `ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM`. */
export const ZUSDC_VERIFIED_NON_CLAIMS: readonly string[] = Object.freeze([ZUSDC_NON_CLAIMS[0]!, ZUSDC_VERIFIED_RECIPIENT_NON_CLAIM]);

/**
 * A call verdict's `nonClaims`: the local list; plus the witness lines for a call executed through the witness; or
 * plus the requester-executor lines (never both: the two modes disclose different things). For a call paid in zUSDC
 * (`payment.asset === "zusdc"`) the two zUSDC lines follow, the second in its verified form exactly when
 * `payment.recipientCheck` is `coordinator_verified`. Without `payment`, or for USDC, the list is the transport's own
 * (the same frozen array as before this parameter existed).
 *
 * `modeLines` (optional): the lines of the call's mode as the CALLER built them for the release's body-privacy state
 * (worker-executor requirements WD-7) — this module cannot load the module that knows that state (see the note at
 * the imports).
 *  - `worker-executor` (worker-executor design 8.4, 11.2): required — the local list plus those lines, in place of
 *    the witness lines; without them the call throws, never falling back to another mode's list.
 *  - `requester-executor`: the local list plus those lines. WITHOUT them, the design's own list
 *    (`REQUESTER_EXECUTOR_CALL_NON_CLAIMS`, exactly as before this parameter existed), which states body privacy
 *    unconditionally: a caller that writes or checks a verdict passes the state's lines.
 *  - `local`, `witness`: fixed lists; passing lines for them throws.
 */
export function callNonClaims(transport: ExecutionTransportKind, payment?: Pick<InboundRecord, "asset" | "recipientCheck">, modeLines?: readonly string[]): readonly string[] {
  let base: readonly string[];
  if (transport === "worker-executor" || transport === "requester-executor") {
    const lines = modeLinesOf(transport, modeLines);
    base = lines === REQUESTER_EXECUTOR_NON_CLAIMS ? REQUESTER_EXECUTOR_CALL_NON_CLAIMS : Object.freeze([...NON_CLAIMS, ...lines]);
  } else {
    if (modeLines !== undefined) throw new TypeError("this transport kind has a fixed list of non-claims");
    base = transport === "witness" ? WITNESS_CALL_NON_CLAIMS : NON_CLAIMS;
  }
  if (payment === undefined || payment.asset !== "zusdc") return base;
  return Object.freeze([...base, ...(payment.recipientCheck === "coordinator_verified" ? ZUSDC_VERIFIED_NON_CLAIMS : ZUSDC_NON_CLAIMS)]);
}

/**
 * A task verdict's `nonClaims`: the local list, plus the lines of the task's mode (the witness lines when `mode` is
 * absent or `witness-executor`, the requester-executor lines otherwise), then the ENS and common-operator lines, then
 * — for a task paid in zUSDC — `ZUSDC_NON_CLAIMS` (the unverified form: a task has many calls and no single
 * recipient check). Without `inboundAsset`, or for USDC, the list is exactly the one before that member existed.
 *
 * `modeLines` and mode `worker-executor`: as in `callNonClaims` — the lines of the task's mode for the release's
 * body-privacy state, built by the caller; required for `worker-executor`, optional for `requester-executor` (without
 * them the design's own list), refused for `witness-executor`.
 */
export function taskNonClaims(witness?: {
  readonly ensWorker: boolean;
  readonly commonOperator?: boolean;
  readonly mode?: "witness-executor" | "requester-executor" | "worker-executor";
  readonly inboundAsset?: InboundAsset;
  readonly modeLines?: readonly string[];
}): readonly string[] {
  if (witness === undefined) return TASK_NON_CLAIMS;
  if (witness.mode !== "worker-executor" && witness.mode !== "requester-executor" && witness.modeLines !== undefined) throw new TypeError("this mode has a fixed list of non-claims");
  const modeLines = witness.mode === "worker-executor" || witness.mode === "requester-executor" ? modeLinesOf(witness.mode, witness.modeLines) : WITNESS_NON_CLAIMS;
  return Object.freeze([
    ...TASK_NON_CLAIMS,
    ...modeLines,
    ...(witness.ensWorker ? [ENS_SIGNATURE_NON_CLAIM] : []),
    ...(witness.commonOperator === true ? [COMMON_OPERATOR_NON_CLAIM] : []),
    ...(witness.inboundAsset === "zusdc" ? ZUSDC_NON_CLAIMS : []),
  ]);
}

/** The zUSDC pin (design 14.3): what the requester fixes independently of any quote. There is no pinned recipient. */
export const ZUSDC_PIN: {
  readonly asset: "zusdc";
  readonly network: "eip155:84532";
  readonly assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
  readonly rail: "subetha-exact";
  readonly domain: { readonly name: "zERC20 USD Coin"; readonly version: "1" };
  readonly maxAmount: 20000n;
} = Object.freeze({
  asset: "zusdc",
  network: "eip155:84532",
  assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f",
  rail: "subetha-exact",
  domain: Object.freeze({ name: "zERC20 USD Coin", version: "1" }),
  maxAmount: 20000n,
});
export type UsdcPin = { readonly asset: "usdc"; readonly network: string; readonly assetAddress: string; readonly payTo: string };
/** Discriminated by `asset`; no `payTo` for zUSDC. */
export type InboundPin = UsdcPin | typeof ZUSDC_PIN;

const BASE_SEPOLIA = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BASE_SEPOLIA_EXPLORER_TX = "https://sepolia.basescan.org/tx/";
const BASE_SEPOLIA_EXPLORER_ADDRESS = "https://sepolia.basescan.org/address/";

/**
 * Derives the discriminator from the mandate's existing `inbound` ({ network, asset: <token ADDRESS> }, unchanged).
 * Rule: Base Sepolia only; the address is compared without regard to hex case (as the policy check compares it) with
 * the two known tokens; the result carries the token's EIP-55 address, the name texts use for it, six decimals and
 * the explorer's transaction and address prefixes. Any other network, address or input shape is `undefined`.
 */
export function inboundAssetOf(mandateInbound: {
  readonly network: string;
  readonly asset: string;
}): { readonly asset: InboundAsset; readonly assetAddress: string; readonly symbol: string; readonly decimals: 6; readonly explorerTx: string; readonly explorerAddress: string } | undefined {
  if (typeof mandateInbound !== "object" || mandateInbound === null) return undefined;
  const network: unknown = mandateInbound.network;
  const address: unknown = mandateInbound.asset;
  if (network !== BASE_SEPOLIA || typeof address !== "string" || !EVM_ADDRESS.test(address)) return undefined;
  const lower = address.toLowerCase();
  const common = { decimals: 6, explorerTx: BASE_SEPOLIA_EXPLORER_TX, explorerAddress: BASE_SEPOLIA_EXPLORER_ADDRESS } as const;
  if (lower === BASE_SEPOLIA_USDC.toLowerCase()) return { asset: "usdc", assetAddress: BASE_SEPOLIA_USDC, symbol: "test USDC", ...common };
  if (lower === ZUSDC_PIN.assetAddress.toLowerCase()) return { asset: "zusdc", assetAddress: ZUSDC_PIN.assetAddress, symbol: "test zUSDC", ...common };
  return undefined;
}

/** The longest remaining lifetime of a zUSDC authorization the requester signs, ms (design 14.3). */
export const MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS = 150000;
/** The shortest remaining lifetime of a zUSDC authorization the requester signs, ms (design 14.3). */
export const MIN_ZUSDC_AUTHORIZATION_REMAINING_MS = 10000;
/** The year 2100 in Unix seconds: an `expiresAt` above it is not seconds (it also refuses a value in milliseconds). */
const MAX_UNIX_SECONDS = 4_102_444_800;

/**
 * The remaining lifetime of a zUSDC offer, in milliseconds (design 3.7, 14.3). `expiresAtSeconds` is the offer's
 * `extra.expiresAt` as the Router sends it: **Unix seconds**; `nowMs` is the requester's clock in milliseconds.
 * Rule: the first is a JavaScript number that is a safe integer, > 0 and <= 4,102,444,800, the second a safe integer;
 * the result is `expiresAtSeconds * 1000 - nowMs` (negative once expired). Anything else is `undefined`. The caller
 * compares the result with the two constants above; `zusdcAuthorizationLifetimeOk` does exactly that.
 */
export function zusdcRemainingLifetimeMs(expiresAtSeconds: unknown, nowMs: number): number | undefined {
  if (typeof expiresAtSeconds !== "number" || !Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds <= 0 || expiresAtSeconds > MAX_UNIX_SECONDS) return undefined;
  if (typeof nowMs !== "number" || !Number.isSafeInteger(nowMs)) return undefined;
  const remaining = expiresAtSeconds * 1000 - nowMs;
  return Number.isSafeInteger(remaining) ? remaining : undefined;
}

/**
 * Design 14.3's requester-enforced bound. Rule: `MIN_ZUSDC_AUTHORIZATION_REMAINING_MS` <= remaining lifetime <=
 * `MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS`, both ends included; an unusable `expiresAt` is refused.
 */
export function zusdcAuthorizationLifetimeOk(expiresAtSeconds: unknown, nowMs: number): boolean {
  const remaining = zusdcRemainingLifetimeMs(expiresAtSeconds, nowMs);
  return remaining !== undefined && remaining >= MIN_ZUSDC_AUTHORIZATION_REMAINING_MS && remaining <= MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS;
}

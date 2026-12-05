/**
 * Worker-executor mode, the whole wire and signing contract: specs/worker-executor-design.md section 3 (3.1 to 3.6),
 * the constants of section 2 and the strings of section 11, with the exports of specs/worker-executor-tasks.md
 * section 4A (task WP1). Nothing else defines a wire shape of this mode.
 *
 * Every text, encoding, header block and body here has a byte-exact vector in
 * tests/execution-grant-protocol.test.ts; changing any byte of their output is a protocol change, not a refactor.
 * The committed session contract (`verifier-session.ts`) and the v1 formats of `witness.ts` are imported and never
 * changed: this module adds a new path family, new versions, a new upgrade token and new signing-text headers
 * (design 3.1).
 *
 * Pure code: no network, no file system, no clock (callers pass `nowMs`). Parsers are strict (exact keys, bounded
 * sizes and nesting), never throw for a string or for a value produced by `JSON.parse` (other objects, such as
 * proxies or objects with getters, are outside the contract), and fail closed with a fixed reason that never echoes
 * the offending value. Builders validate every value and throw `WitnessFormatError` rather than emit a text, a header
 * value or a body from a value that could break its structure.
 *
 * Units: every `...Ms` value is milliseconds (an instant since the epoch, or a duration); every `...BYTES` /
 * `...Bytes` value is bytes; `...CHARS` is characters. The two members of `ExecuteCallInput.deadlines` are instants in
 * ms although their names carry no suffix (they are the purchase answer's own names).
 *
 * Decisions taken here where the design leaves a detail open (the stricter reading each time; each is reported to the
 * coordinator with task WP1):
 *
 *  1. Payment ids. A grant, a grantee request and a grant view carry a payment id that is routable
 *     (`SESSION_PAYMENT_ID`, a subset of the id pattern): a grant for an id that no path can name attaches nothing.
 *  2. `classifyGrantRequest` follows RE 3.6's precedence with these additions. The 400 code is `grant_invalid` on the
 *     registration and retrieval routes and `session_request_invalid` on the attach route. Registration needs exactly
 *     one `content-type: application/json` and one `content-length` of 1 to `MAX_GRANT_BODY_BYTES` in canonical
 *     decimal; no route accepts `transfer-encoding`. On the attach route a missing `upgrade` is `426` (the path has no
 *     other use), and ANY of the three Router credential headers is `400`: a grantee holds no credential and none may
 *     reach this path. On the two owner routes the credential check comes first (`401`), then an `upgrade` or a
 *     grantee session request header is `400`: a grantee signature is never a credential there.
 *  3. Bodies. The view body and every error body are the canonical JSON of the view or envelope, UTF-8, no trailing
 *     newline. A reader checks values and exact keys, not the byte layout. The registration body is the one request
 *     body of this mode and is read strictly: it must be the canonical JSON of the grant byte for byte
 *     (`grantBody` / `parseGrantBody`), which is what refuses whitespace, another key order, a duplicate key and
 *     every other second spelling, as the header encoding of the session request does.
 *  4. Grant view times: `registeredAtMs < expiresAtMs <= registeredAtMs + MAX_GRANT_AHEAD_MS` (a registration is
 *     admitted only for an unexpired grant at most 120 s ahead), and a claim's times do not go back from
 *     `registeredAtMs` (`registeredAtMs <= attachedAtMs <= endedAtMs`). The state members of a claim are checked by
 *     the committed session-view parser itself, through a projection, so RE 3.5's combinations cannot drift.
 *  5. A claim's `grantSha256` and `attachedBy` are NOT required to equal the registration's `grantSha256` and
 *     `grantee`: the view reports the session record truthfully and the requester's attribution names what differs.
 *  6. Error envelopes of this path family never carry a session view. `view` (a grant view) is required on
 *     `grant_exists` and forbidden on every other code, `session_exists` included.
 *  7. Worker tools. `reservationId` is 16 to 64 characters of `A-Za-z0-9_-`. `retryAfterMs` is required on
 *     `no_capacity` and forbidden on every other code (1 to `MAX_WORKER_RETRY_AFTER_MS`). Each tool has its own set of refusal codes
 *     (`RESERVE_REFUSAL_CODES`, `EXECUTION_REFUSAL_CODES`). `parseExecuteCallInput` fails with the refusal code the
 *     worker answers: `grant_invalid` when everything else is well formed and the grant does not parse, otherwise
 *     `handover_invalid`. It checks that `finalOrderB64` is canonical base64 within the final-order size; whether the
 *     bytes are a canonical final order is the worker's next check (`order_not_canonical`).
 *  8. A failure is `{ stage, reason }` with `reason` of `A-Za-z0-9_.-` (1 to 64, no colon), so the statement's
 *     `stage:reason` splits one way only. A statement inside a state answer is checked for shape only (bounded plain
 *     text with the 7.7 first line, an EIP-55 signer, a signature): whether it says the right thing is the
 *     requester's attribution check, which must be able to answer "verified; not attributed". For the same reason
 *     there are two readers of a state answer. `parseExecutionStateOutput` is the contract (a statement exactly when
 *     `bundle_ready` or `failed`). `parseExecutionStateAnswer` is the requester's reading: a `bundle_ready` answer
 *     whose bundle passes every bundle rule is kept when its statement is absent or not a statement by shape — the
 *     bundle without a statement, and which of the two it was. A valid bundle must be able to reach verification
 *     without the evidence of attribution (design 10; WM-6).
 *  9. Acceptance v2 is for a requester that signs with its own key: `hire.requester` is an EIP-55 address, never
 *     `sponsored:<origin>` (the grant is signed by that address). The answer of `accept_task` in this mode is the
 *     unchanged `{ accepted, signer, signature }` (`parseAcceptTaskOutput`): it carries no text and no commitment.
 *     The requester rebuilds the complete v2 text itself — `acceptanceTextV2` from its own hire binding, the task
 *     body it sent, its own witness origin and, in turn, each published binary pin it accepts — and verifies the
 *     signature against the worker address pinned for the hire. A commitment returned by the worker is never
 *     trusted; `acceptanceExecutorOf` reads a text the requester already holds (a saved one, in an audit).
 * 10. Supply v2 has no `text`, `textSha256` or `reason`: `responseSha256` exactly when `verified`; `callNumber`
 *     required for `verified` and `not_verified`, optional otherwise.
 * 11. The body-privacy sentence inside a non-claim (a clause after a semicolon) and inside a run label (past tense)
 *     is derived from `bodyPrivacySentence`, never typed a second time.
 * 12. A run not operated by SubEtha is labelled `The worker in this run was operated by "<operator>", not by
 *     SubEtha.` (the design fixes no wording). The operator's name is always inside double quotes, with `"` and `\`
 *     escaped, so nothing in a name can stand as a sentence of the label. No label says that SubEtha did not see a
 *     response.
 * 13. A worker tool's JSON answer is read by `parseWorkerExecutionJson` (512 KiB, the two bundle-returning tools) or
 *     `parseWorkerToolJson` (256 KiB, `reserve_execution`). Both refuse an answer in which any object, at any depth,
 *     has the same key twice (compared after unescaping): `JSON.parse` would silently keep the last one. Whitespace
 *     and key order are free, as in the session contract's response reader. The object parsers take the value these
 *     readers return.
 *     The same holds for the witness's answers on the grant path family: `parseGrantJson` (16 KiB) is the REQUIRED
 *     predecessor of `parseGrantView` and `parseGrantError`. The committed `parseSessionJson` is not to be used for
 *     them: it keeps the last of two equal keys, so a duplicated `error`, `claim.path` or `attachedBy` would be
 *     collapsed before the requester's attribution reads it.
 * 15. Design revision 6. `WORKER_EXECUTOR_THRESHOLDS` carries the design's whole published set, so also `rAttMs`
 *     (25,000) and `rDialMs` (24,000), which tasks 4A does not list: the design's constants table does, and the
 *     ordering vector needs them. `handoverOrderOf` wraps the committed `canonicalFinalOrder(…, "exact")`; its
 *     failure reason is the worker's refusal code.
 * 14. `attributionLine` (WD-3, a 4A amendment recorded by the coordinator). The evidence names are the three pieces
 *     of design 8.3 — `grant`, `session_record`, `statement` — printed as "grant", "session record", "statement" in
 *     that order. A call that is not verified gets "not verified" and nothing about the worker (the caller adds its
 *     own reason in parentheses); `attributed: true` with `verified: false` throws.
 */

import { ORDER_ID_PATTERN } from "./order-id.js";
import { WITNESS_NON_CLAIMS } from "./types.js";
import { validTarget, type Parsed } from "./validate.js";
import {
  HEADER_SESSION_NONCE,
  isSessionPathPaymentId,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_HEADER_LINES,
  MAX_SESSION_REQUEST_CHARS,
  MAX_SESSION_RESPONSE_BYTES,
  MAX_RETRY_AFTER_MS,
  parseVerifierSessionView,
  SESSION_ERRORS,
  SESSION_JSON_HEADERS,
  SESSION_VIEW_VERSION,
  sessionJsonWithinBounds,
  sessionResponseHeadValid,
  VERIFIER_SESSION_STATES,
  type SessionEndReason,
  type SessionError,
  type VerifierSessionState,
} from "./verifier-session.js";
import {
  canonicalFinalOrder,
  canonicalJson,
  canonicalJsonSha256,
  decodeCanonicalBase64,
  HEADER_AUTHORIZATION,
  HEADER_OWNER_KEY,
  HEADER_PRINCIPAL,
  HEX32_PATTERN,
  ID_PATTERN,
  isChecksumAddress,
  isPlainText,
  isSignatureHex,
  isWitnessOrigin,
  MAX_BUNDLE_BYTES,
  MAX_FINAL_ORDER_BYTES,
  MAX_SEQ,
  MAX_TASK_APIS,
  MAX_WORKER_PAYLOAD_BYTES,
  parseHireBinding,
  parseTaskBody,
  SHA256_HEX_PATTERN,
  sha256Hex,
  WitnessFormatError,
  type AnswerDigests,
  type FinalOrder,
  type HireBinding,
  type SupplyOutcome,
  type TaskBody,
} from "./witness.js";

// ---------------------------------------------------------------------------------------------------------------
// Versions, tokens, paths, headers, limits (design 3.1)
// ---------------------------------------------------------------------------------------------------------------

export const GRANT_VERSION = "subetha-execution-grant-v1";
export const GRANT_VIEW_VERSION = "subetha-grant-view-v1";
export const GRANTEE_REQUEST_VERSION = "subetha-grantee-session-request-v1";
export const GRANT_UPGRADE_TOKEN = "subetha-verifier-grant-stream/1";
export const HEADER_GRANT_SESSION_REQUEST = "x-subetha-grant-session-request";
/** `POST` here registers a grant; `GET <path>/{paymentId}` reads its view; `GET <path>/{paymentId}/session` is the grantee's attach. */
export const GRANT_PATH = "/v1/verifier-grants";
/** A grant (and a grantee session request) expires at most this far ahead, ms (3.2, 3.4). */
export const MAX_GRANT_AHEAD_MS = 120_000;
/** The registration body: 2 KiB (3.3). */
export const MAX_GRANT_BODY_BYTES = 2048;

/** First line of text 7.5. No other signing text of this package starts with it or is a prefix of it. */
export const GRANT_TEXT_HEADER = "SubEtha witness - execution grant v1";
/** First line of text 7.6. */
export const GRANTEE_SESSION_TEXT_HEADER = "SubEtha witness - grantee session v1";
/** First line of text 7.7. */
export const EXECUTION_STATEMENT_TEXT_HEADER = "SubEtha Proof of Call - execution statement v1";
/** First line of the v2 acceptance (text 7.1 with three more lines). */
export const ACCEPTANCE_TEXT_HEADER_V2 = "SubEtha Proof of Call - task acceptance v2";
/** First line of the v2 answer (text 7.2 over the outcome-only supplied rows). */
export const ANSWER_TEXT_HEADER_V2 = "SubEtha Proof of Call - task answer v2";

/** The request target of the view read. Rule: only a routable payment id (throws otherwise). */
export function grantViewPath(paymentId: string): string {
  if (!isSessionPathPaymentId(paymentId)) throw new WitnessFormatError("payment_id");
  return `${GRANT_PATH}/${paymentId}`;
}
/** The request target of the grantee's attach. Rule: only a routable payment id (throws otherwise). */
export function grantSessionPath(paymentId: string): string {
  return `${grantViewPath(paymentId)}/session`;
}

// ---------------------------------------------------------------------------------------------------------------
// Primitive checks (the id, digest and address rules themselves are imported, never restated)
// ---------------------------------------------------------------------------------------------------------------

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;
const VISIBLE = /^[\x21-\x7e]+$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RESERVATION_ID = /^[A-Za-z0-9_-]{16,64}$/;
const FAILURE_REASON = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTENT_LENGTH = /^[1-9][0-9]{0,3}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}
function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function isCount(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}
function str(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
/** A payment id of this mode: the id pattern and routable (decision 1). */
function isPaymentId(value: unknown): value is string {
  return str(value, ID_PATTERN) && isSessionPathPaymentId(value);
}
/** A signing text: the first line, then `key: value` rows joined by "\n"; no trailing newline, no carriage return. */
function textOf(header: string, rows: readonly (readonly [string, string])[]): string {
  for (const [, value] of rows) {
    // Every value passed a pattern without whitespace or control characters; this is a second guard.
    if (!VISIBLE.test(value)) throw new WitnessFormatError("text_value");
  }
  return [header, ...rows.map(([key, value]) => `${key}: ${value}`)].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// The execution grant (3.2, text 7.5)
// ---------------------------------------------------------------------------------------------------------------

export interface ExecutionGrant {
  readonly version: typeof GRANT_VERSION;
  readonly paymentId: string;
  /** 64 hex, task-bound form. */
  readonly orderId: string;
  readonly intentSha256: string;
  readonly finalOrderSha256: string;
  /** EIP-55: the worker's signing address in the hire's pinned snapshot. */
  readonly grantee: string;
  /** 32 lowercase hex: the call's `idempotencyKey`. */
  readonly nonce: string;
  /** ms since epoch; at most now + `MAX_GRANT_AHEAD_MS` at registration. */
  readonly expiresAtMs: number;
  /** EIP-191 over the 7.5 text, by the purchase's inbound payer. */
  readonly payerSignature: string;
}

/**
 * Text 7.5. Rule: nine lines — the header, then `witness`, `payment`, `order`, `intent sha256`,
 * `final order sha256`, `grantee`, `nonce`, `expires` as `key: value` — joined by a single "\n", with no trailing
 * newline and no carriage return. `expires` is ms since epoch. Every value is validated first (throws
 * `WitnessFormatError`), so no value can add or split a line.
 */
export function grantText(f: { witnessOrigin: string; paymentId: string; orderId: string; intentSha256: string; finalOrderSha256: string; grantee: string; nonce: string; expiresAtMs: number }): string {
  if (!isWitnessOrigin(f.witnessOrigin)) throw new WitnessFormatError("witness_origin");
  if (!isPaymentId(f.paymentId)) throw new WitnessFormatError("payment_id");
  if (!str(f.orderId, ORDER_ID_PATTERN)) throw new WitnessFormatError("order_id");
  if (!str(f.intentSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("intent_sha256");
  if (!str(f.finalOrderSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("final_order_sha256");
  if (!isChecksumAddress(f.grantee)) throw new WitnessFormatError("grantee");
  if (!str(f.nonce, HEX32_PATTERN)) throw new WitnessFormatError("nonce");
  if (!isTime(f.expiresAtMs)) throw new WitnessFormatError("expires");
  return textOf(GRANT_TEXT_HEADER, [
    ["witness", f.witnessOrigin],
    ["payment", f.paymentId],
    ["order", f.orderId],
    ["intent sha256", f.intentSha256],
    ["final order sha256", f.finalOrderSha256],
    ["grantee", f.grantee],
    ["nonce", f.nonce],
    ["expires", String(f.expiresAtMs)],
  ]);
}

/**
 * The form of 7.5 a verifier of the grant builds (the witness at registration, the worker at the hand-over). Rule:
 * every field comes from the grant except the witness origin, which is the verifier's own; a grant cannot name the
 * origin it is checked against.
 */
export function grantTextOf(grant: ExecutionGrant, witnessOrigin: string): string {
  return grantText({
    witnessOrigin,
    paymentId: grant.paymentId,
    orderId: grant.orderId,
    intentSha256: grant.intentSha256,
    finalOrderSha256: grant.finalOrderSha256,
    grantee: grant.grantee,
    nonce: grant.nonce,
    expiresAtMs: grant.expiresAtMs,
  });
}

/** `grant sha256`: sha256 of the UTF-8 bytes of a 7.5 text. Rule: only a text with the 7.5 first line (throws otherwise). */
export function grantSha256(text: string): string {
  if (typeof text !== "string" || !text.startsWith(`${GRANT_TEXT_HEADER}\n`)) throw new WitnessFormatError("grant_text");
  return sha256Hex(text);
}

/** Rule: both in ms; the expiry is strictly in the future and at most `MAX_GRANT_AHEAD_MS` ahead (an expiry equal to now is expired). */
export function grantExpiryFresh(expiresAtMs: number, nowMs: number): boolean {
  return isTime(expiresAtMs) && typeof nowMs === "number" && Number.isSafeInteger(nowMs) && expiresAtMs > nowMs && expiresAtMs - nowMs <= MAX_GRANT_AHEAD_MS;
}

const GRANT_KEYS = ["version", "paymentId", "orderId", "intentSha256", "finalOrderSha256", "grantee", "nonce", "expiresAtMs", "payerSignature"] as const;

/**
 * The grant object (the registration body, and the `grant` member of a hand-over). Rule: within the JSON bounds;
 * exactly the nine keys (so no grant can carry a Verifier address, a host, a second grantee or a scope); each with its
 * field pattern; the payment id routable. Every failure is `grant_invalid`; `detail` names the rule and never
 * carries a value.
 */
export function parseExecutionGrant(value: unknown): Parsed<ExecutionGrant> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "grant_invalid", detail });
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  if (!isRecord(value) || !exactKeys(value, GRANT_KEYS)) return bad("shape");
  if (value["version"] !== GRANT_VERSION) return bad("version");
  if (!isPaymentId(value["paymentId"])) return bad("payment_id");
  if (!str(value["orderId"], ORDER_ID_PATTERN)) return bad("order_id");
  if (!str(value["intentSha256"], SHA256_HEX_PATTERN)) return bad("intent_sha256");
  if (!str(value["finalOrderSha256"], SHA256_HEX_PATTERN)) return bad("final_order_sha256");
  if (!isChecksumAddress(value["grantee"])) return bad("grantee");
  if (!str(value["nonce"], HEX32_PATTERN)) return bad("nonce");
  if (!isTime(value["expiresAtMs"])) return bad("expires");
  if (!isSignatureHex(value["payerSignature"])) return bad("payer_signature");
  return {
    ok: true,
    value: {
      version: GRANT_VERSION,
      paymentId: value["paymentId"],
      orderId: value["orderId"],
      intentSha256: value["intentSha256"],
      finalOrderSha256: value["finalOrderSha256"],
      grantee: value["grantee"],
      nonce: value["nonce"],
      expiresAtMs: value["expiresAtMs"],
      payerSignature: value["payerSignature"],
    },
  };
}

/**
 * The exact registration body (`POST /v1/verifier-grants`). Rule: the UTF-8 bytes of `canonicalJson(grant)`, at most
 * `MAX_GRANT_BODY_BYTES`; the grant is validated first (throws `WitnessFormatError` otherwise).
 */
export function grantBody(grant: ExecutionGrant): string {
  const parsed = parseExecutionGrant(grant);
  if (!parsed.ok) throw new WitnessFormatError(parsed.detail ?? parsed.reason);
  const body = canonicalJson(parsed.value);
  if (Buffer.byteLength(body, "utf8") > MAX_GRANT_BODY_BYTES) throw new WitnessFormatError("grant_body_too_long");
  return body;
}

/**
 * Strict reading of a registration body, bounded before it is parsed. Rules, in this order: bytes (or a string) of 1
 * to `MAX_GRANT_BODY_BYTES` as UTF-8; valid UTF-8 (a byte order mark is not JSON); valid JSON; within the JSON
 * bounds; the bytes equal `canonicalJson` of the parsed value byte for byte (no whitespace, no other key order, no
 * duplicate key, no float, no escaped spelling); and the object passes `parseExecutionGrant`. Every failure is the one
 * fixed reason `grant_invalid`; `detail` names the rule and never carries a value. Never throws.
 */
export function parseGrantBody(body: unknown): Parsed<ExecutionGrant> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "grant_invalid", detail });
  let bytes: Uint8Array;
  if (typeof body === "string") {
    // A string of n UTF-16 units is at least n bytes of UTF-8: refuse on length before encoding.
    if (body.length > MAX_GRANT_BODY_BYTES) return bad("body_too_long");
    bytes = Buffer.from(body, "utf8");
  } else if (body instanceof Uint8Array) {
    bytes = body;
  } else {
    return bad("body_missing");
  }
  if (bytes.byteLength === 0) return bad("body_missing");
  if (bytes.byteLength > MAX_GRANT_BODY_BYTES) return bad("body_too_long");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return bad("not_utf8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return bad("not_json");
  }
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    return bad("not_canonical");
  }
  if (!Buffer.from(canonical, "utf8").equals(bytes)) return bad("not_canonical");
  return parseExecutionGrant(value);
}

// ---------------------------------------------------------------------------------------------------------------
// The grant view (3.3)
// ---------------------------------------------------------------------------------------------------------------

export type GrantStatus = "registered" | "lapsed" | "claimed";
export type ClaimPath = "grantee" | "payer" | "witness-executor";

export interface GrantView {
  readonly version: typeof GRANT_VIEW_VERSION;
  // The registration.
  readonly paymentId: string;
  readonly grantSha256: string;
  readonly grantee: string;
  readonly expiresAtMs: number;
  readonly status: GrantStatus;
  readonly registeredAtMs: number;
  /** Present exactly when `status` is `claimed`: what took the purchase's one claim. */
  readonly claim?: {
    readonly path: ClaimPath;
    // Path "grantee" only — read from the session record, never copied from the registration.
    /** The grant the admitted grantee request named. */
    readonly grantSha256?: string;
    /** EIP-55: the key whose 7.6 signature the front verified. */
    readonly attachedBy?: string;
    /** Of the grantee session request. */
    readonly nonce?: string;
    // Paths "grantee" and "payer" — the session record's state, as in the v1 session view.
    readonly state?: VerifierSessionState;
    /**
     * B1's field, unchanged, for the payer and the grantee path alike: the gateway writes it, durably, with the state
     * `attached`, AFTER the TCP connection to the purchase's Verifier succeeded and BEFORE the `101` is written. It
     * shows that the request was admitted, that the purchase's claim was taken on this path, and that the witness
     * connected that request to the Verifier — the Verifier's single accept was consumed. It does NOT show that a
     * `101` was written or received, that any byte was relayed, that a TLS session or a request to the Provider took
     * place, or that the client was still there: a client that disappears during the dial, or a gateway that stops
     * between this write and the `101`, leaves a record with `attachedAtMs` and then a failed end (`peer_closed` /
     * `interrupted`). It is absent for every failure before the dial succeeded (`verifier_unreachable`,
     * `lapsed_before_dial`). No field exists for the `101`.
     */
    readonly attachedAtMs?: number;
    readonly endedAtMs?: number;
    readonly bytes?: { readonly toVerifier: number; readonly fromVerifier: number };
    readonly end?: { readonly reason: SessionEndReason };
  };
  readonly witness: { readonly origin: string; readonly routerRecipient: string };
}

const GRANT_STATUSES: readonly string[] = ["registered", "lapsed", "claimed"];
const CLAIM_STATE_KEYS = ["attachedAtMs", "endedAtMs", "bytes", "end"] as const;
const ZERO32 = "0".repeat(32);
const ZERO64 = "0".repeat(64);

/**
 * The witness's view is untrusted on the requester's side. Rules (3.3): within the JSON bounds; exact keys; the
 * version; a routable payment id, digest, EIP-55 grantee; `registeredAtMs < expiresAtMs <= registeredAtMs + 120 s`;
 * `claim` exactly when `status` is `claimed`; and per `claim.path` exactly the members of the 3.3 table —
 *   `witness-executor`: `path` only;
 *   `payer`: `path` and `state`, with the state members; never `grantSha256`, `attachedBy` or `nonce`;
 *   `grantee`: `path`, `grantSha256`, `attachedBy`, `nonce` and `state`, with the state members.
 * The state members (`attachedAtMs`, `endedAtMs`, `bytes`, `end`) follow RE 3.5 exactly: they are checked by
 * `parseVerifierSessionView` on a projection whose `createdAtMs` is `registeredAtMs`, so the combinations per state
 * and reason, the byte bounds and the order of times (`registeredAtMs <= attachedAtMs <= endedAtMs`) are that
 * parser's. A claim's `grantSha256` / `attachedBy` may differ from the registration's (decision 5).
 */
export function parseGrantView(value: unknown): Parsed<GrantView> {
  if (!sessionJsonWithinBounds(value)) return fail("view_bounds");
  const keys = ["version", "paymentId", "grantSha256", "grantee", "expiresAtMs", "status", "registeredAtMs", "witness"];
  if (!isRecord(value) || !exactKeys(value, keys, ["claim"])) return fail("view_shape");
  if (value["version"] !== GRANT_VIEW_VERSION) return fail("view_version");
  if (!isPaymentId(value["paymentId"])) return fail("payment_id");
  if (!str(value["grantSha256"], SHA256_HEX_PATTERN)) return fail("grant_sha256");
  if (!isChecksumAddress(value["grantee"])) return fail("grantee");
  const expiresAtMs = value["expiresAtMs"];
  const registeredAtMs = value["registeredAtMs"];
  if (!isTime(expiresAtMs) || !isTime(registeredAtMs)) return fail("view_times");
  if (!(registeredAtMs < expiresAtMs) || expiresAtMs - registeredAtMs > MAX_GRANT_AHEAD_MS) return fail("view_times");
  const rawStatus = value["status"];
  if (typeof rawStatus !== "string" || !GRANT_STATUSES.includes(rawStatus)) return fail("view_status");
  const status = rawStatus as GrantStatus;

  const witness = value["witness"];
  if (!isRecord(witness) || !exactKeys(witness, ["origin", "routerRecipient"])) return fail("view_witness");
  if (!isWitnessOrigin(witness["origin"])) return fail("view_witness_origin");
  if (!isChecksumAddress(witness["routerRecipient"])) return fail("view_witness_recipient");
  const witnessOut = { origin: witness["origin"], routerRecipient: witness["routerRecipient"] };

  const rawClaim = value["claim"];
  if ((status === "claimed") !== (rawClaim !== undefined)) return fail("view_claim");
  let claim: GrantView["claim"];
  if (rawClaim !== undefined) {
    if (!isRecord(rawClaim)) return fail("view_claim");
    const path = rawClaim["path"];
    if (path === "witness-executor") {
      if (!exactKeys(rawClaim, ["path"])) return fail("view_claim_members");
      claim = { path };
    } else if (path === "payer" || path === "grantee") {
      const required = path === "grantee" ? ["path", "grantSha256", "attachedBy", "nonce", "state"] : ["path", "state"];
      if (!exactKeys(rawClaim, required, CLAIM_STATE_KEYS)) return fail("view_claim_members");
      if (path === "grantee") {
        if (!str(rawClaim["grantSha256"], SHA256_HEX_PATTERN)) return fail("view_claim_grant_sha256");
        if (!isChecksumAddress(rawClaim["attachedBy"])) return fail("view_claim_attached_by");
        if (!str(rawClaim["nonce"], HEX32_PATTERN)) return fail("view_claim_nonce");
      }
      const state = rawClaim["state"];
      if (typeof state !== "string" || !(VERIFIER_SESSION_STATES as readonly string[]).includes(state)) return fail("view_claim_state");
      // RE 3.5's rules, by the committed parser: the claim's state members as a session view created at the registration.
      const projection: Record<string, unknown> = { version: SESSION_VIEW_VERSION, paymentId: value["paymentId"], nonce: ZERO32, finalOrderSha256: ZERO64, state, createdAtMs: registeredAtMs, witness: witnessOut };
      for (const key of CLAIM_STATE_KEYS) {
        if (Object.hasOwn(rawClaim, key)) projection[key] = rawClaim[key];
      }
      const session = parseVerifierSessionView(projection);
      if (!session.ok) return fail("view_claim_state");
      const s = session.value;
      claim = {
        path,
        ...(path === "grantee" ? { grantSha256: rawClaim["grantSha256"] as string, attachedBy: rawClaim["attachedBy"] as string, nonce: rawClaim["nonce"] as string } : {}),
        state: s.state,
        ...(s.attachedAtMs === undefined ? {} : { attachedAtMs: s.attachedAtMs }),
        ...(s.endedAtMs === undefined ? {} : { endedAtMs: s.endedAtMs }),
        ...(s.bytes === undefined ? {} : { bytes: s.bytes }),
        ...(s.end === undefined ? {} : { end: s.end }),
      };
    } else {
      return fail("view_claim_path");
    }
  }

  return {
    ok: true,
    value: {
      version: GRANT_VIEW_VERSION,
      paymentId: value["paymentId"],
      grantSha256: value["grantSha256"],
      grantee: value["grantee"],
      expiresAtMs,
      status,
      registeredAtMs,
      ...(claim === undefined ? {} : { claim }),
      witness: witnessOut,
    },
  };
}

/**
 * The first condition on a view the requester reads (design 8.3 (b)). Rule: the view names the requester's own
 * witness origin and payment id — both; otherwise the answer is unusable.
 */
export function grantViewIsOwn(view: GrantView, expect: { origin: string; paymentId: string }): boolean {
  return view.witness.origin === expect.origin && view.paymentId === expect.paymentId;
}

/** The exact body of a `201` / `200` answer. Rule: canonical JSON of a view that passes `parseGrantView` (throws otherwise). */
export function grantViewBody(view: GrantView): string {
  const parsed = parseGrantView(view);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJson(parsed.value);
}

// ---------------------------------------------------------------------------------------------------------------
// The grantee's attach (3.4, text 7.6)
// ---------------------------------------------------------------------------------------------------------------

export interface GranteeSessionRequest {
  readonly version: typeof GRANTEE_REQUEST_VERSION;
  readonly paymentId: string;
  readonly grantSha256: string;
  /** 32 lowercase hex, chosen by the worker and persisted before sending. */
  readonly nonce: string;
  /** ms since epoch; at most now + `MAX_GRANT_AHEAD_MS` and at most the grant's expiry. */
  readonly expiresAtMs: number;
  /** EIP-191 over the 7.6 text, by the worker's identity key. */
  readonly granteeSignature: string;
}

/**
 * Text 7.6. Rule: six lines — the header, then `witness`, `payment`, `grant sha256`, `nonce`, `expires` — joined by a
 * single "\n", no trailing newline. Every value is validated first (throws `WitnessFormatError`).
 */
export function granteeSessionText(f: { witnessOrigin: string; paymentId: string; grantSha256: string; nonce: string; expiresAtMs: number }): string {
  if (!isWitnessOrigin(f.witnessOrigin)) throw new WitnessFormatError("witness_origin");
  if (!isPaymentId(f.paymentId)) throw new WitnessFormatError("payment_id");
  if (!str(f.grantSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("grant_sha256");
  if (!str(f.nonce, HEX32_PATTERN)) throw new WitnessFormatError("nonce");
  if (!isTime(f.expiresAtMs)) throw new WitnessFormatError("expires");
  return textOf(GRANTEE_SESSION_TEXT_HEADER, [
    ["witness", f.witnessOrigin],
    ["payment", f.paymentId],
    ["grant sha256", f.grantSha256],
    ["nonce", f.nonce],
    ["expires", String(f.expiresAtMs)],
  ]);
}

const GRANTEE_REQUEST_KEYS = ["version", "paymentId", "grantSha256", "nonce", "expiresAtMs", "granteeSignature"] as const;

function parseGranteeRequest(value: unknown): Parsed<GranteeSessionRequest> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "session_request_invalid", detail });
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  if (!isRecord(value) || !exactKeys(value, GRANTEE_REQUEST_KEYS)) return bad("shape");
  if (value["version"] !== GRANTEE_REQUEST_VERSION) return bad("version");
  if (!isPaymentId(value["paymentId"])) return bad("payment_id");
  if (!str(value["grantSha256"], SHA256_HEX_PATTERN)) return bad("grant_sha256");
  if (!str(value["nonce"], HEX32_PATTERN)) return bad("nonce");
  if (!isTime(value["expiresAtMs"])) return bad("expires");
  if (!isSignatureHex(value["granteeSignature"])) return bad("grantee_signature");
  return {
    ok: true,
    value: {
      version: GRANTEE_REQUEST_VERSION,
      paymentId: value["paymentId"],
      grantSha256: value["grantSha256"],
      nonce: value["nonce"],
      expiresAtMs: value["expiresAtMs"],
      granteeSignature: value["granteeSignature"],
    },
  };
}

/**
 * The `x-subetha-grant-session-request` value. Rule: unpadded base64url (RFC 4648 section 5) of the UTF-8 bytes of
 * `canonicalJson(request)`, at most `MAX_SESSION_REQUEST_CHARS` characters. The request is validated first (throws
 * `WitnessFormatError` otherwise).
 */
export function encodeGranteeRequest(r: GranteeSessionRequest): string {
  const parsed = parseGranteeRequest(r);
  if (!parsed.ok) throw new WitnessFormatError(parsed.detail ?? parsed.reason);
  const encoded = Buffer.from(canonicalJson(parsed.value), "utf8").toString("base64url");
  if (encoded.length > MAX_SESSION_REQUEST_CHARS) throw new WitnessFormatError("session_request_too_long");
  return encoded;
}

/**
 * Strict decoding of the `x-subetha-grant-session-request` value (3.4; RE 3.2's rules with the new shape). Rules, in
 * this order: a string of 1 to 1,024 characters of the base64url alphabet (no padding, no `+`, `/` or whitespace); it
 * re-encodes to itself (one spelling per byte string); the bytes are valid UTF-8 and JSON; the value is within the
 * JSON bounds; the bytes equal `canonicalJson` of the parsed value byte for byte (no whitespace, no other key order,
 * no duplicate key, no float); the object has exactly the six keys with their field patterns; and its `paymentId`
 * equals the path's `{paymentId}`, which must itself be routable. Every failure is the one fixed reason
 * `session_request_invalid`; `detail` names the rule (for tests and logs) and never carries a value.
 */
export function decodeGranteeRequest(headerValue: unknown, pathPaymentId: string): Parsed<GranteeSessionRequest> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "session_request_invalid", detail });
  if (typeof headerValue !== "string" || headerValue.length === 0) return bad("header_missing");
  if (headerValue.length > MAX_SESSION_REQUEST_CHARS) return bad("header_too_long");
  if (!BASE64URL.test(headerValue)) return bad("header_alphabet");
  const bytes = Buffer.from(headerValue, "base64url");
  if (bytes.toString("base64url") !== headerValue) return bad("base64url_not_canonical");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return bad("not_utf8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return bad("not_json");
  }
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    return bad("not_canonical");
  }
  if (!Buffer.from(canonical, "utf8").equals(bytes)) return bad("not_canonical");
  const parsed = parseGranteeRequest(value);
  if (!parsed.ok) return parsed;
  if (!isSessionPathPaymentId(pathPaymentId) || parsed.value.paymentId !== pathPaymentId) return bad("payment_id_mismatch");
  return parsed;
}

/**
 * The grantee's headers of the attach request (besides `host`). Rule: exactly one each of `connection: Upgrade`,
 * `upgrade` and the encoded request — and no Router credential header: the grantee holds none.
 */
export function granteeAttachHeaders(request: GranteeSessionRequest): Record<string, string> {
  return { connection: "Upgrade", upgrade: GRANT_UPGRADE_TOKEN, [HEADER_GRANT_SESSION_REQUEST]: encodeGranteeRequest(request) };
}

// ---------------------------------------------------------------------------------------------------------------
// Errors (3.3, 3.4)
// ---------------------------------------------------------------------------------------------------------------

export type GrantError = SessionError | "grant_invalid" | "grant_not_found" | "grant_exists" | "grant_not_registered";

/** Every code of this path family with its HTTP status: the session codes unchanged, and the four new ones. */
export const GRANT_ERRORS: Readonly<Record<GrantError, number>> = Object.freeze({
  ...SESSION_ERRORS,
  grant_invalid: 400,
  grant_not_found: 404,
  grant_exists: 409,
  grant_not_registered: 404,
});

function checkedGrantExtra(code: GrantError, extra: { retryAfterMs?: number; view?: GrantView }): { retryAfterMs?: number; view?: GrantView } {
  if (typeof code !== "string" || !Object.hasOwn(GRANT_ERRORS, code)) throw new WitnessFormatError("grant_error_code");
  if (!isRecord(extra) || !exactKeys(extra, [], ["retryAfterMs", "view"])) throw new WitnessFormatError("grant_error_extra");
  const out: { retryAfterMs?: number; view?: GrantView } = {};
  if ((GRANT_ERRORS[code] === 429) !== (extra.retryAfterMs !== undefined)) throw new WitnessFormatError("retry_after");
  if (extra.retryAfterMs !== undefined) {
    if (!isCount(extra.retryAfterMs, 1, MAX_RETRY_AFTER_MS)) throw new WitnessFormatError("retry_after");
    out.retryAfterMs = extra.retryAfterMs;
  }
  if ((code === "grant_exists") !== (extra.view !== undefined)) throw new WitnessFormatError("grant_error_view");
  if (extra.view !== undefined) {
    const parsed = parseGrantView(extra.view);
    if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
    out.view = parsed.value;
  }
  return out;
}

/**
 * The exact bytes of an error body of this path family. Rule: canonical JSON of `{"error":"<code>"}` with exactly
 * these additions — `retryAfterMs` (ms, 1 to 60,000) on the two 429 codes (required there, forbidden elsewhere) and
 * `view` (a grant view) on `grant_exists` (required there, forbidden elsewhere). `grant_exists` is answered on the
 * owner's registration path only, so no answer to a grantee can carry a view: every code of the grantee path,
 * `session_exists` included, is a code only. Throws `WitnessFormatError` on any other combination.
 */
export function grantErrorBody(code: GrantError, extra: { retryAfterMs?: number; view?: GrantView } = {}): string {
  return canonicalJson({ error: code, ...checkedGrantExtra(code, extra) });
}

/**
 * The headers of an error answer. Rule: the session contract's JSON headers, plus `retry-after` — the same duration
 * in whole seconds, rounded up — on 429, plus `upgrade: <grant token>` on `426 upgrade_required`. Same argument rules
 * as `grantErrorBody`.
 */
export function grantErrorHeaders(code: GrantError, extra: { retryAfterMs?: number; view?: GrantView } = {}): Record<string, string> {
  const checked = checkedGrantExtra(code, extra);
  return {
    ...SESSION_JSON_HEADERS,
    ...(checked.retryAfterMs === undefined ? {} : { "retry-after": String(Math.ceil(checked.retryAfterMs / 1000)) }),
    ...(code === "upgrade_required" ? { upgrade: GRANT_UPGRADE_TOKEN } : {}),
  };
}

/**
 * A reader's view of an error answer (`body` is the parsed JSON). Rule: only a known code that arrives with its own
 * status and exactly its own additions — `retryAfterMs` (an integer 1 to 60,000) on every 429 and on nothing else,
 * `view` on `grant_exists` and on nothing else, no other key; the embedded view must pass `parseGrantView`. Anything
 * else is `undefined`, and the caller treats the answer as unknown.
 */
export function parseGrantError(status: number, body: unknown): { code: GrantError; retryAfterMs?: number; view?: GrantView } | undefined {
  if (!sessionJsonWithinBounds(body)) return undefined;
  if (!isRecord(body) || !exactKeys(body, ["error"], ["retryAfterMs", "view"])) return undefined;
  const code = body["error"];
  if (typeof code !== "string" || !Object.hasOwn(GRANT_ERRORS, code)) return undefined;
  const known = code as GrantError;
  if (GRANT_ERRORS[known] !== status) return undefined;
  const retryAfterMs = body["retryAfterMs"];
  if ((status === 429) !== (retryAfterMs !== undefined)) return undefined;
  if (retryAfterMs !== undefined && !isCount(retryAfterMs, 1, MAX_RETRY_AFTER_MS)) return undefined;
  const rawView = body["view"];
  if ((known === "grant_exists") !== (rawView !== undefined)) return undefined;
  let view: GrantView | undefined;
  if (rawView !== undefined) {
    const parsed = parseGrantView(rawView);
    if (!parsed.ok) return undefined;
    view = parsed.value;
  }
  return { code: known, ...(retryAfterMs === undefined ? {} : { retryAfterMs: retryAfterMs as number }), ...(view === undefined ? {} : { view }) };
}

/**
 * The one answer to a grantee whose request fails for any reason that depends on the purchase or the registration
 * (3.4): `404` with exactly these bytes, whatever the cause.
 */
export const GRANT_NOT_REGISTERED_BODY: string = grantErrorBody("grant_not_registered");

// ---------------------------------------------------------------------------------------------------------------
// Request classification and the 101 (3.4; RE 3.6's precedence with the new names)
// ---------------------------------------------------------------------------------------------------------------

/** What `classifyGrantRequest` answers: the route, or the refusal with its status and fixed code. */
export type GrantRequestRoute =
  | { route: "register" }
  | { route: "view"; paymentId: string }
  | { route: "attach"; paymentId: string }
  | { route: "refuse"; status: number; code: GrantError | "not_found" };

/** The headers a request of this path family may carry once only. */
const SINGLE_GRANT_REQUEST_HEADERS: readonly string[] = ["host", "connection", "upgrade", HEADER_PRINCIPAL, HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_GRANT_SESSION_REQUEST, "content-type", "content-length"];
const SESSION_SUFFIX = "/session";

/**
 * The fixed precedence for one raw request of the grant path family, as a pure function: the first failure decides.
 * `path` is the raw request target (`req.url`, unparsed), `rawHeaders` the raw header list (`req.rawHeaders`),
 * `headLength` the number of bytes received after the header block of an upgrade request (used on the attach route
 * only; a registration's body is the caller's to read and to give to `parseGrantBody`). Rules, in this order:
 *
 *  1. only when `allowedHosts` is given: the first `host` is missing or not in the list -> 421 `host_not_allowed`;
 *  2. the route: `POST /v1/verifier-grants` (register), `GET /v1/verifier-grants/<id>` (view),
 *     `GET /v1/verifier-grants/<id>/session` (attach), `<id>` a routable payment id; any other path (before any `?`)
 *     or method -> 404 `not_found` (not this path family);
 *  3. more than 64 header lines, or more than 8 KiB of request line and header bytes -> 400;
 *  4. a query string; any of the single headers twice (`host`, `connection`, `upgrade`, the three credential headers,
 *     the grantee session request, `content-type`, `content-length`); any `transfer-encoding`; on register a
 *     `content-length` that is not one canonical decimal from 1 to `MAX_GRANT_BODY_BYTES` or a `content-type` other
 *     than exactly `application/json`; on view and attach a `content-length` other than `0` -> 400;
 *  5. attach: an `upgrade` that is missing or not the grant token -> 426 `upgrade_required`;
 *     register and view: a credential header missing or malformed -> 401 `unauthorized`;
 *  6. attach: any of the three Router credential headers present -> 400 (a grantee holds none);
 *     register and view: an `upgrade` or a grantee session request header -> 400 (a grantee's signature is not a
 *     credential for the owner's routes; without credentials such a request was already answered 401);
 *  7. attach only: a non-empty head, a `connection` that does not name `upgrade`, or a grantee session request that
 *     `decodeGranteeRequest` refuses (the path / body `paymentId` equality included) -> 400.
 *
 * 400 is `session_request_invalid` on the attach route and `grant_invalid` on the other two. Nothing here
 * authenticates: the credentials are only shaped and the signature is only parsed; nothing about a purchase or a
 * registration is read. A raw header list that is not an even-length list of strings is refused 400.
 */
export function classifyGrantRequest(method: string, path: string, rawHeaders: readonly string[], headLength: number, allowedHosts?: readonly string[]): GrantRequestRoute {
  const refuse = (code: GrantError | "not_found"): GrantRequestRoute => ({ route: "refuse", status: code === "not_found" ? 404 : GRANT_ERRORS[code], code });
  const wellFormed = Array.isArray(rawHeaders) && rawHeaders.length % 2 === 0;
  const list: readonly unknown[] = wellFormed ? rawHeaders : [];

  // 1. Host allowlist (the first `host`, as Node's `req.headers.host`).
  if (allowedHosts !== undefined) {
    let host: string | undefined;
    for (let index = 0; index < list.length && host === undefined; index += 2) {
      const name = list[index];
      const value = list[index + 1];
      if (typeof name === "string" && typeof value === "string" && name.toLowerCase() === "host") host = value;
    }
    if (host === undefined || !Array.isArray(allowedHosts) || !allowedHosts.includes(host)) return refuse("host_not_allowed");
  }

  // 2. Route.
  const target = typeof path === "string" ? path : "";
  const queryAt = target.indexOf("?");
  const pathname = queryAt === -1 ? target : target.slice(0, queryAt);
  let route: "register" | "view" | "attach" | undefined;
  let paymentId = "";
  if (pathname === GRANT_PATH) {
    if (method === "POST") route = "register";
  } else if (method === "GET" && pathname.startsWith(`${GRANT_PATH}/`)) {
    const rest = pathname.slice(GRANT_PATH.length + 1);
    if (rest.endsWith(SESSION_SUFFIX)) {
      const id = rest.slice(0, rest.length - SESSION_SUFFIX.length);
      if (isSessionPathPaymentId(id)) {
        route = "attach";
        paymentId = id;
      }
    } else if (isSessionPathPaymentId(rest)) {
      route = "view";
      paymentId = rest;
    }
  }
  if (route === undefined) return refuse("not_found");
  const invalid: GrantError = route === "attach" ? "session_request_invalid" : "grant_invalid";

  // 3. Bounds, before anything is parsed.
  if (!wellFormed || list.length / 2 > MAX_SESSION_HEADER_LINES) return refuse(invalid);
  let lineBytes = 0;
  for (let index = 0; index < list.length; index += 2) {
    const name = list[index];
    const value = list[index + 1];
    if (typeof name !== "string" || typeof value !== "string") return refuse(invalid);
    lineBytes += name.length + 2 + value.length + 2;
  }
  // Request line (`<method> <target> HTTP/1.1\r\n`), the header lines, and the empty line.
  if (method.length + 1 + target.length + 1 + 8 + 2 + lineBytes + 2 > MAX_SESSION_HEADER_BYTES) return refuse(invalid);

  // 4. Query, duplicates, body framing.
  if (queryAt !== -1) return refuse(invalid);
  const seen = new Map<string, string[]>();
  for (let index = 0; index < list.length; index += 2) {
    const key = (list[index] as string).toLowerCase();
    const values = seen.get(key);
    if (values === undefined) seen.set(key, [list[index + 1] as string]);
    else values.push(list[index + 1] as string);
  }
  const one = (name: string): string | undefined => seen.get(name)?.[0];
  for (const name of SINGLE_GRANT_REQUEST_HEADERS) {
    if ((seen.get(name)?.length ?? 0) > 1) return refuse(invalid);
  }
  if (seen.has("transfer-encoding")) return refuse(invalid);
  const contentLength = one("content-length");
  if (route === "register") {
    if (contentLength === undefined || !CONTENT_LENGTH.test(contentLength) || Number(contentLength) > MAX_GRANT_BODY_BYTES) return refuse(invalid);
    if (one("content-type") !== "application/json") return refuse(invalid);
  } else if (contentLength !== undefined && contentLength !== "0") {
    return refuse(invalid);
  }

  const upgrade = one("upgrade");
  const granteeRequestHeader = one(HEADER_GRANT_SESSION_REQUEST);

  if (route === "attach") {
    // 5. The path has no other use: without the token it is not an attach.
    if (upgrade !== GRANT_UPGRADE_TOKEN) return refuse("upgrade_required");
    // 6. No Router credential may reach the grantee path.
    if (seen.has(HEADER_PRINCIPAL) || seen.has(HEADER_AUTHORIZATION) || seen.has(HEADER_OWNER_KEY)) return refuse(invalid);
    // 7. Attach only.
    if (headLength !== 0) return refuse(invalid);
    const namesUpgrade = (one("connection") ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade");
    if (!namesUpgrade) return refuse(invalid);
    if (!decodeGranteeRequest(granteeRequestHeader, paymentId).ok) return refuse(invalid);
    return { route: "attach", paymentId };
  }

  // 5. Credential shapes (register and view).
  const authorization = one(HEADER_AUTHORIZATION);
  if (!str(one(HEADER_PRINCIPAL), CREDENTIAL) || !str(one(HEADER_OWNER_KEY), CREDENTIAL)) return refuse("unauthorized");
  if (authorization === undefined || !authorization.startsWith("Bearer ") || !CREDENTIAL.test(authorization.slice("Bearer ".length))) return refuse("unauthorized");
  // 6. Neither owner route is an upgrade, and neither reads a grantee's request.
  if (upgrade !== undefined || granteeRequestHeader !== undefined) return refuse(invalid);
  return route === "register" ? { route: "register" } : { route: "view", paymentId };
}

/**
 * The exact `101` header block of the grant stream. Rule: the status line, `Connection: Upgrade`,
 * `Upgrade: <grant token>` and the nonce header (the session contract's `x-subetha-session-nonce`, carrying the
 * grantee request's nonce), in this order, each ended by CRLF, then one empty line; nothing else.
 */
export function grantSwitchingProtocolsHead(nonce: string): string {
  if (!str(nonce, HEX32_PATTERN)) throw new WitnessFormatError("nonce");
  return `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${GRANT_UPGRADE_TOKEN}\r\n${HEADER_SESSION_NONCE}: ${nonce}\r\n\r\n`;
}

/**
 * The grantee's check of an answer to its attach. Rule: status 101; a response head that passes the session
 * contract's `sessionResponseHeadValid` (an even-length list of strings, at most 64 lines and 8 KiB, no single
 * header twice); all three headers, each occurring exactly once in `rawHeaders` — `connection` the single token
 * `upgrade` (any case), `upgrade` exactly the grant token (the session token is refused), and the nonce header
 * exactly the request's own nonce. Anything else is not an attach. `headers` has lower-case names (Node's
 * `res.headers`).
 */
export function parseGrantSwitchingProtocols(statusCode: number, headers: Readonly<Record<string, string | string[] | undefined>>, rawHeaders: readonly string[], nonce: string): boolean {
  if (statusCode !== 101 || !str(nonce, HEX32_PATTERN) || !isRecord(headers)) return false;
  if (!sessionResponseHeadValid(rawHeaders)) return false;
  const count = (wanted: string): number => {
    let total = 0;
    for (let index = 0; index < rawHeaders.length; index += 2) {
      if ((rawHeaders[index] as string).toLowerCase() === wanted) total += 1;
    }
    return total;
  };
  if (count("connection") !== 1 || count("upgrade") !== 1 || count(HEADER_SESSION_NONCE) !== 1) return false;
  const connection = headers["connection"];
  if (typeof connection !== "string" || connection.toLowerCase() !== "upgrade") return false;
  if (headers["upgrade"] !== GRANT_UPGRADE_TOKEN) return false;
  return headers[HEADER_SESSION_NONCE] === nonce;
}

// ---------------------------------------------------------------------------------------------------------------
// Worker tools (3.5): reserve_execution, execute_call, execution_state
// ---------------------------------------------------------------------------------------------------------------

export const WORKER_EXECUTOR_TOOLS = Object.freeze({ reserve: "reserve_execution", execute: "execute_call", state: "execution_state" } as const);
/** The worker's response limit and the requester's parser limit for `execute_call` and `execution_state` only: 512 KiB. */
export const MAX_WORKER_EXECUTION_RESPONSE_BYTES = 524288;
/** `retryAfterMs` of a `no_capacity` refusal: 1 to this, ms (one reservation lifetime plus one execution maximum). */
export const MAX_WORKER_RETRY_AFTER_MS = 360_000;
/** A 7.7 statement text inside a state answer, characters. */
export const MAX_EXECUTION_STATEMENT_CHARS = 1024;

export interface ReserveExecutionInput {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
}
export interface ExecuteCallInput {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
  readonly reservationId: string;
  readonly grant: ExecutionGrant;
  /** Canonical final-order bytes (witness 4.4), standard base64 in its one canonical spelling. */
  readonly finalOrderB64: string;
  /** Never the basis of the worker's target check (design 7.2 step 9): the accepted task body is. */
  readonly target: { readonly host: string; readonly port: 443; readonly path: string; readonly method: "GET" };
  /** Both instants in ms since epoch. */
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number };
}
export interface ExecutionStateInput {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
}

export const WORKER_REFUSAL_CODES = [
  "no_capacity",
  "executor_off",
  "seq_not_current",
  "reservation_consumed",
  "reservation_expired",
  "reservation_unknown",
  "handover_invalid",
  "handover_conflict",
  "grant_invalid",
  "grant_signer",
  "grant_grantee",
  "witness_not_allowed",
  "deadline_too_close",
  "order_not_canonical",
  "order_digest",
  "order_mismatch",
  "target_mismatch",
  "binary_pin",
  "execution_not_found",
] as const;
export type WorkerRefusalCode = (typeof WORKER_REFUSAL_CODES)[number];
/** The refusals of `reserve_execution` (3.5's table). */
export const RESERVE_REFUSAL_CODES: readonly WorkerRefusalCode[] = ["no_capacity", "executor_off", "seq_not_current", "reservation_consumed", "reservation_expired"];
/** The refusals of `execute_call` and `execution_state` (3.5's table): every code but the two only a reservation can get. */
export const EXECUTION_REFUSAL_CODES: readonly WorkerRefusalCode[] = WORKER_REFUSAL_CODES.filter((code) => code !== "no_capacity" && code !== "reservation_consumed");

/** The one refusal envelope of all three tools. */
export type WorkerRefusal = { readonly ok: false; readonly reason: WorkerRefusalCode; readonly retryAfterMs?: number };
export type ReserveExecutionOutput = { readonly ok: true; readonly reservationId: string; readonly expiresAtMs: number } | WorkerRefusal;
export const WORKER_EXECUTION_STATES = ["admitted", "attached", "session_done", "proving", "bundle_ready", "failed"] as const;
export type WorkerExecutionState = (typeof WORKER_EXECUTION_STATES)[number];
export const WORKER_FAILURE_STAGES = ["attach", "session", "prove", "restart", "timeout", "storage"] as const;
export type WorkerFailureStage = (typeof WORKER_FAILURE_STAGES)[number];

export interface ExecutionStateOk {
  readonly ok: true;
  readonly state: WorkerExecutionState;
  readonly handoverSha256: string;
  readonly recordRetainUntilMs: number;
  /** Only when `bundle_ready` and still retained. */
  readonly bundle?: { readonly sha256: string; readonly bytes: number; readonly b64: string };
  /** Exactly when `bundle_ready` or `failed`: the 7.7 statement. */
  readonly statement?: { readonly text: string; readonly signer: string; readonly signature: string };
  /** Exactly when `failed`. The statement's reason is `<stage>:<reason>`. */
  readonly failure?: { readonly stage: WorkerFailureStage; readonly reason: string };
}
/** Also the answer of `execute_call`. */
export type ExecutionStateOutput = ExecutionStateOk | WorkerRefusal;

function parseTaskSeq(value: Record<string, unknown>): string | undefined {
  if (!str(value["taskId"], ID_PATTERN)) return "task_id";
  if (!str(value["taskSecret"], HEX64)) return "task_secret";
  if (!isCount(value["seq"], 1, MAX_SEQ)) return "seq";
  return undefined;
}
function parseTaskSeqInput(value: unknown, reason: string): Parsed<ReserveExecutionInput> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason, detail });
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  if (!isRecord(value) || !exactKeys(value, ["taskId", "taskSecret", "seq"])) return bad("shape");
  const field = parseTaskSeq(value);
  if (field !== undefined) return bad(field);
  return { ok: true, value: { taskId: value["taskId"] as string, taskSecret: value["taskSecret"] as string, seq: value["seq"] as number } };
}
/** `reserve_execution`'s input. Rule: exactly `taskId` (id), `taskSecret` (64 hex), `seq` (1 to `MAX_SEQ`). */
export function parseReserveExecutionInput(value: unknown): Parsed<ReserveExecutionInput> & { readonly detail?: string } {
  return parseTaskSeqInput(value, "reserve_invalid");
}
/** `execution_state`'s input. Rule: as `parseReserveExecutionInput`. */
export function parseExecutionStateInput(value: unknown): Parsed<ExecutionStateInput> & { readonly detail?: string } {
  return parseTaskSeqInput(value, "state_invalid");
}

/**
 * `execute_call`'s input (design 7.2 step 1). Rules: within the JSON bounds; exactly the eight keys; `taskId`,
 * `taskSecret`, `seq` as above; `reservationId` 16 to 64 of `A-Za-z0-9_-`; `finalOrderB64` standard base64 in its
 * canonical spelling, decoding to 1 to `MAX_FINAL_ORDER_BYTES` bytes; `target` exactly `host`, `port` 443, `path`,
 * `method` "GET", with host and path under the order's target grammar (`validTarget`); `deadlines` exactly the two
 * instants; and `grant` passing `parseExecutionGrant`. The failure reason is the worker's refusal code:
 * `grant_invalid` when everything else is well formed and only the grant fails, otherwise `handover_invalid`.
 */
export function parseExecuteCallInput(value: unknown): Parsed<ExecuteCallInput> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "handover_invalid", detail });
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  if (!isRecord(value) || !exactKeys(value, ["taskId", "taskSecret", "seq", "reservationId", "grant", "finalOrderB64", "target", "deadlines"])) return bad("shape");
  const field = parseTaskSeq(value);
  if (field !== undefined) return bad(field);
  if (!str(value["reservationId"], RESERVATION_ID)) return bad("reservation_id");
  const finalOrderB64 = value["finalOrderB64"];
  const order = decodeCanonicalBase64(finalOrderB64, MAX_FINAL_ORDER_BYTES);
  if (order === undefined || order.length === 0) return bad("final_order_b64");
  const target = value["target"];
  if (!isRecord(target) || !exactKeys(target, ["host", "port", "path", "method"])) return bad("target");
  if (target["port"] !== 443 || target["method"] !== "GET" || !validTarget(target["host"], target["path"])) return bad("target");
  const deadlines = value["deadlines"];
  if (!isRecord(deadlines) || !exactKeys(deadlines, ["credentialExpiresAt", "sessionBy"])) return bad("deadlines");
  if (!isTime(deadlines["credentialExpiresAt"]) || !isTime(deadlines["sessionBy"])) return bad("deadlines");
  const grant = parseExecutionGrant(value["grant"]);
  if (!grant.ok) return { ok: false, reason: "grant_invalid", detail: grant.detail ?? "grant" };
  return {
    ok: true,
    value: {
      taskId: value["taskId"] as string,
      taskSecret: value["taskSecret"] as string,
      seq: value["seq"] as number,
      reservationId: value["reservationId"],
      grant: grant.value,
      finalOrderB64: finalOrderB64 as string,
      target: { host: target["host"] as string, port: 443, path: target["path"] as string, method: "GET" },
      deadlines: { credentialExpiresAt: deadlines["credentialExpiresAt"], sessionBy: deadlines["sessionBy"] },
    },
  };
}

/**
 * `handoverSha256`: sha256 of the canonical JSON of the validated `ExecuteCallInput` without `taskSecret` — and
 * without nothing else: an identical replay has the same digest, and any other difference another. Throws
 * `WitnessFormatError` for an input that `parseExecuteCallInput` refuses.
 */
export function handoverSha256(input: ExecuteCallInput): string {
  const parsed = parseExecuteCallInput(input);
  if (!parsed.ok) throw new WitnessFormatError(parsed.detail ?? parsed.reason);
  const { taskId, seq, reservationId, grant, finalOrderB64, target, deadlines } = parsed.value;
  return canonicalJsonSha256({ taskId, seq, reservationId, grant, finalOrderB64, target, deadlines });
}

/**
 * The final order of a hand-over, as the worker hashes, checks and writes it (design 3.2, 7.2 step 8). This module
 * adds no hashing rule and no canonical form: the order is decoded from `finalOrderB64` and given to the committed
 * `canonicalFinalOrder(bytes, "exact")` of `witness.ts`, which requires the bytes to be ALREADY canonical and returns
 * them with `finalOrderSha256(canonicalBytes)` — the same digest the requester computes from its own
 * `order_final.json` in `"lab"` mode and the witness from the Router's facts in `"exact"` mode. Fails with the
 * worker's refusal code: `handover_invalid` when `finalOrderB64` is not canonical base64 within the final-order size
 * (what `parseExecuteCallInput` already refuses), otherwise `order_not_canonical`; `detail` is the committed
 * function's own reason. Whether `sha256` equals `grant.finalOrderSha256` (`order_digest`) and `order.order_id`
 * equals `grant.orderId` (`order_mismatch`) is the caller's next check. Never throws.
 */
export function handoverOrderOf(input: ExecuteCallInput): Parsed<{ readonly bytes: Buffer; readonly sha256: string; readonly order: FinalOrder }> & { readonly detail?: string } {
  const encoded: unknown = isRecord(input) ? input.finalOrderB64 : undefined;
  const decoded = decodeCanonicalBase64(encoded, MAX_FINAL_ORDER_BYTES);
  if (decoded === undefined || decoded.length === 0) return { ok: false, reason: "handover_invalid", detail: "final_order_b64" };
  const order = canonicalFinalOrder(decoded, "exact");
  if (!order.ok) return { ok: false, reason: "order_not_canonical", detail: order.reason };
  return order;
}

function parseWorkerRefusal(value: Record<string, unknown>, allowed: readonly WorkerRefusalCode[]): Parsed<WorkerRefusal> {
  if (!exactKeys(value, ["ok", "reason"], ["retryAfterMs"])) return fail("refusal_shape");
  const reason = value["reason"];
  if (typeof reason !== "string" || !(allowed as readonly string[]).includes(reason)) return fail("refusal_code");
  const code = reason as WorkerRefusalCode;
  const retryAfterMs = value["retryAfterMs"];
  // Design 3.5: `no_capacity` comes with its delay, and no other refusal has one.
  if ((code === "no_capacity") !== (retryAfterMs !== undefined)) return fail("refusal_retry_after");
  if (retryAfterMs !== undefined && !isCount(retryAfterMs, 1, MAX_WORKER_RETRY_AFTER_MS)) return fail("refusal_retry_after");
  return { ok: true, value: { ok: false, reason: code, ...(retryAfterMs === undefined ? {} : { retryAfterMs: retryAfterMs as number }) } };
}

/**
 * `reserve_execution`'s answer, untrusted on the requester's side. Rules: within the JSON bounds; either exactly
 * `{ ok: true, reservationId, expiresAtMs }`, or the refusal envelope `{ ok: false, reason[, retryAfterMs] }` with one
 * of `RESERVE_REFUSAL_CODES`, `retryAfterMs` (1 to `MAX_WORKER_RETRY_AFTER_MS`) exactly with `no_capacity`. Anything
 * else — the existing tools' answer for an unknown task or a wrong secret included — does not parse.
 */
export function parseReserveExecutionOutput(v: unknown): Parsed<ReserveExecutionOutput> {
  if (!sessionJsonWithinBounds(v)) return fail("reserve_output_bounds");
  if (!isRecord(v)) return fail("reserve_output_shape");
  if (v["ok"] === false) return parseWorkerRefusal(v, RESERVE_REFUSAL_CODES);
  if (v["ok"] !== true || !exactKeys(v, ["ok", "reservationId", "expiresAtMs"])) return fail("reserve_output_shape");
  if (!str(v["reservationId"], RESERVATION_ID)) return fail("reservation_id");
  if (!isTime(v["expiresAtMs"])) return fail("reservation_expires");
  return { ok: true, value: { ok: true, reservationId: v["reservationId"], expiresAtMs: v["expiresAtMs"] } };
}

/**
 * Why the requester's reading of a `bundle_ready` answer (`parseExecutionStateAnswer`) holds the bundle and no
 * statement: the answer had no `statement` member, or had one that is not a statement by shape.
 */
export type ExecutionStatementDefect = "statement_missing" | "statement_malformed";

/** The `statement` member of a state answer, by shape only (decision 8). */
function parseStatementMember(raw: unknown): Parsed<NonNullable<ExecutionStateOk["statement"]>> {
  if (!isRecord(raw) || !exactKeys(raw, ["text", "signer", "signature"])) return fail("statement_shape");
  const text = raw["text"];
  if (!isPlainText(text, MAX_EXECUTION_STATEMENT_CHARS) || !text.startsWith(`${EXECUTION_STATEMENT_TEXT_HEADER}\n`)) return fail("statement_text");
  if (!isChecksumAddress(raw["signer"])) return fail("statement_signer");
  if (!isSignatureHex(raw["signature"])) return fail("statement_signature");
  return { ok: true, value: { text, signer: raw["signer"], signature: raw["signature"] } };
}

/**
 * The answer of `execution_state` and of `execute_call` as the CONTRACT has it (design 3.5): what a worker must
 * emit, and what the worker's side and the vectors check an answer against. Rules: within the JSON
 * bounds; either the refusal envelope with one of `EXECUTION_REFUSAL_CODES` and no `retryAfterMs`, or exactly
 * `ok: true`, `state`, `handoverSha256`, `recordRetainUntilMs` and the optional members, where —
 *   `bundle` only when `bundle_ready` (absent once its retention ended): `sha256`, `bytes` (1 to `MAX_BUNDLE_BYTES`)
 *     and `b64` in canonical standard base64 that decodes to exactly `bytes` bytes hashing to `sha256`;
 *   `statement` exactly when `bundle_ready` or `failed`: `text` (plain text of at most
 *     `MAX_EXECUTION_STATEMENT_CHARS` whose first line is the 7.7 header), an EIP-55 `signer`, a `signature` — shape
 *     only (decision 8);
 *   `failure` exactly when `failed`: a stage of `WORKER_FAILURE_STAGES` and a reason of `A-Za-z0-9_.-`, 1 to 64.
 * The requester reads a worker's answer with `parseExecutionStateAnswer`, which differs in one case only.
 */
export function parseExecutionStateOutput(v: unknown): Parsed<ExecutionStateOutput> {
  return parseExecutionState(v, false);
}

/**
 * The same answer as the REQUESTER reads it, untrusted (design 8.3, section 10 "bundle valid, statement missing /
 * invalid": the call is verified and not attributed; requirement WM-6: verification never requires attribution).
 * Every rule of `parseExecutionStateOutput` holds, with ONE difference: in an answer whose state is `bundle_ready`
 * and whose `bundle` member is present and passed every bundle rule above, a `statement` member that is absent, or
 * present and not a statement by shape, does not refuse the answer. The value then carries the bundle and NO
 * statement, and `statementDefect` says which: `statement_missing` (no member) or `statement_malformed` (a member
 * that is anything else than the three checked fields — `null`, a string, another shape, a text over the limit or
 * without the 7.7 first line, a signer that is not EIP-55, a malformed signature). An absent statement is never
 * returned as present, and nothing of a malformed one is returned.
 *
 * Unchanged, and still refusing the whole answer: the JSON bounds; the exact keys of the envelope; the state, the
 * hand-over digest and the retention time; EVERY bundle rule (presence only with `bundle_ready`, shape, canonical
 * base64, at most `MAX_BUNDLE_BYTES`, length and sha256 equal to the bytes); the failure rules; the statement rules
 * of every answer that carries no bundle (`failed`, a running state, `bundle_ready` after the bundle's retention).
 * `statementDefect` is present only with `ok: true`, state `bundle_ready`, a bundle and no statement.
 *
 * AN EXCEPTION, deliberate: the rules on the value as a whole apply even when the defect is INSIDE the statement.
 * The JSON bounds here (nesting depth, a forbidden key), and before this function the raw reader's size limit and
 * its refusal of a key twice at any depth (`parseWorkerExecutionJson`), refuse the whole answer although its bundle
 * is valid. They are read before any member is, by code that does not know which member is the statement; a value
 * that is not one bounded, unambiguous document has no member to be trusted as the bundle. Verification is
 * independent of the statement once a bounded, unambiguous answer has yielded an accepted bundle — not before.
 */
export function parseExecutionStateAnswer(v: unknown): Parsed<ExecutionStateOutput> & { readonly statementDefect?: ExecutionStatementDefect } {
  return parseExecutionState(v, true);
}

function parseExecutionState(v: unknown, requesterReading: boolean): Parsed<ExecutionStateOutput> & { readonly statementDefect?: ExecutionStatementDefect } {
  if (!sessionJsonWithinBounds(v)) return fail("state_output_bounds");
  if (!isRecord(v)) return fail("state_output_shape");
  if (v["ok"] === false) return parseWorkerRefusal(v, EXECUTION_REFUSAL_CODES);
  if (v["ok"] !== true || !exactKeys(v, ["ok", "state", "handoverSha256", "recordRetainUntilMs"], ["bundle", "statement", "failure"])) return fail("state_output_shape");
  const rawState = v["state"];
  if (typeof rawState !== "string" || !(WORKER_EXECUTION_STATES as readonly string[]).includes(rawState)) return fail("state");
  const state = rawState as WorkerExecutionState;
  if (!str(v["handoverSha256"], SHA256_HEX_PATTERN)) return fail("handover_sha256");
  if (!isTime(v["recordRetainUntilMs"])) return fail("record_retain_until");

  let bundle: ExecutionStateOk["bundle"];
  const rawBundle = v["bundle"];
  if (rawBundle !== undefined) {
    if (state !== "bundle_ready") return fail("bundle_presence");
    if (!isRecord(rawBundle) || !exactKeys(rawBundle, ["sha256", "bytes", "b64"])) return fail("bundle_shape");
    if (!str(rawBundle["sha256"], SHA256_HEX_PATTERN) || !isCount(rawBundle["bytes"], 1, MAX_BUNDLE_BYTES)) return fail("bundle_shape");
    const bytes = decodeCanonicalBase64(rawBundle["b64"], MAX_BUNDLE_BYTES);
    if (bytes === undefined) return fail("bundle_base64");
    if (bytes.length !== rawBundle["bytes"]) return fail("bundle_bytes_mismatch");
    if (sha256Hex(bytes) !== rawBundle["sha256"]) return fail("bundle_sha256_mismatch");
    bundle = { sha256: rawBundle["sha256"], bytes: rawBundle["bytes"], b64: rawBundle["b64"] as string };
  }

  let statement: ExecutionStateOk["statement"];
  let statementDefect: ExecutionStatementDefect | undefined;
  const rawStatement = v["statement"];
  // The one case in which the requester's reading keeps an answer the contract refuses: the bundle of a
  // `bundle_ready` answer has passed every bundle rule above, so it is taken whatever the statement is. `bundle` is
  // set only by that block, and only for the state `bundle_ready`.
  const bundleStands = requesterReading && state === "bundle_ready" && bundle !== undefined;
  if ((state === "bundle_ready" || state === "failed") !== (rawStatement !== undefined)) {
    if (!bundleStands) return fail("statement_presence");
    // `bundle_ready`, so the mismatch is a statement that is not there. It is not made up.
    statementDefect = "statement_missing";
  } else if (rawStatement !== undefined) {
    const read = parseStatementMember(rawStatement);
    if (read.ok) statement = read.value;
    else if (!bundleStands) return read;
    else statementDefect = "statement_malformed";
  }

  let failure: ExecutionStateOk["failure"];
  const rawFailure = v["failure"];
  if ((state === "failed") !== (rawFailure !== undefined)) return fail("failure_presence");
  if (rawFailure !== undefined) {
    if (!isRecord(rawFailure) || !exactKeys(rawFailure, ["stage", "reason"])) return fail("failure_shape");
    const stage = rawFailure["stage"];
    if (typeof stage !== "string" || !(WORKER_FAILURE_STAGES as readonly string[]).includes(stage)) return fail("failure_stage");
    if (!str(rawFailure["reason"], FAILURE_REASON)) return fail("failure_reason");
    failure = { stage: stage as WorkerFailureStage, reason: rawFailure["reason"] };
  }

  return {
    ok: true,
    value: {
      ok: true,
      state,
      handoverSha256: v["handoverSha256"],
      recordRetainUntilMs: v["recordRetainUntilMs"],
      ...(bundle === undefined ? {} : { bundle }),
      ...(statement === undefined ? {} : { statement }),
      ...(failure === undefined ? {} : { failure }),
    },
    ...(statementDefect === undefined ? {} : { statementDefect }),
  };
}

/**
 * Whether any object of a JSON text has the same key twice, at any depth. `text` must already have passed
 * `JSON.parse`, so its structure is known to be valid: the scan only has to tell keys from other strings. Keys are
 * compared after unescaping (`"a"` and `"a"` are one key).
 */
function hasDuplicateKey(text: string): boolean {
  // One entry per open container: the keys seen so far of an object, `null` for an array.
  const open: (Set<string> | null)[] = [];
  let keyNext = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (keyNext) {
        const keys = open[open.length - 1];
        const key = JSON.parse(text.slice(index, end + 1)) as string;
        if (keys === null || keys === undefined || keys.has(key)) return true;
        keys.add(key);
        keyNext = false;
      }
      index = end;
    } else if (char === "{") {
      open.push(new Set<string>());
      keyNext = true;
    } else if (char === "[") {
      open.push(null);
      keyNext = false;
    } else if (char === "}" || char === "]") {
      open.pop();
      keyNext = false;
    } else if (char === ",") {
      const top = open[open.length - 1];
      keyNext = top !== null && top !== undefined;
    }
  }
  return false;
}

function parseWorkerJson(body: unknown, maxBytes: number): Parsed<unknown> {
  let text: string;
  if (typeof body === "string") {
    // A string of n UTF-16 units is at least n bytes of UTF-8: refuse on length before measuring.
    if (body.length > maxBytes || Buffer.byteLength(body, "utf8") > maxBytes) return fail("body_too_long");
    text = body;
  } else if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) return fail("body_too_long");
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    } catch {
      return fail("body_not_utf8");
    }
  } else {
    return fail("body_missing");
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return fail("body_not_json");
  }
  if (!sessionJsonWithinBounds(value)) return fail("body_bounds");
  let duplicate: boolean;
  try {
    duplicate = hasDuplicateKey(text);
  } catch {
    return fail("body_not_json");
  }
  if (duplicate) return fail("body_duplicate_key");
  return { ok: true, value };
}

/**
 * A JSON answer of `execute_call` or `execution_state`, bounded before it is parsed. Rule: a string or bytes of at
 * most `MAX_WORKER_EXECUTION_RESPONSE_BYTES` (as UTF-8), valid UTF-8, valid JSON, within `sessionJsonWithinBounds`,
 * and no object at any depth with the same key twice (after unescaping). Whitespace and key order are free. Never
 * throws. The value it returns is what `parseExecutionStateOutput` is given.
 */
export function parseWorkerExecutionJson(body: unknown): Parsed<unknown> {
  return parseWorkerJson(body, MAX_WORKER_EXECUTION_RESPONSE_BYTES);
}

/**
 * A JSON answer of `reserve_execution` (and of any tool that keeps the ordinary limit). Rule: as
 * `parseWorkerExecutionJson`, with at most `MAX_WORKER_PAYLOAD_BYTES` (256 KiB). The value it returns is what
 * `parseReserveExecutionOutput` is given.
 */
export function parseWorkerToolJson(body: unknown): Parsed<unknown> {
  return parseWorkerJson(body, MAX_WORKER_PAYLOAD_BYTES);
}

/**
 * A JSON answer of the grant path family (a grant view, or an error envelope), bounded before it is parsed: the
 * REQUIRED predecessor of `parseGrantView` and `parseGrantError`. Rule: a string or bytes of at most
 * `MAX_SESSION_RESPONSE_BYTES` (16 KiB, as UTF-8), valid UTF-8, valid JSON, within `sessionJsonWithinBounds`, and no
 * object at any depth with the same key twice (after unescaping) — the one rule the session contract's
 * `parseSessionJson` does not have. Whitespace and key order are free. Never throws.
 */
export function parseGrantJson(body: unknown): Parsed<unknown> {
  return parseWorkerJson(body, MAX_SESSION_RESPONSE_BYTES);
}

// ---------------------------------------------------------------------------------------------------------------
// Execution statement (3.5, text 7.7)
// ---------------------------------------------------------------------------------------------------------------

const STATEMENT_REASON = new RegExp(`^(?:${WORKER_FAILURE_STAGES.join("|")}):[A-Za-z0-9_.-]{1,64}$`);

/**
 * Text 7.7, signed by the worker's identity key. Rule: nine lines — the header, then `acceptance sha256`, `task`,
 * `seq`, `payment`, `grant sha256`, `outcome`, `bundle sha256`, `reason`. With `outcome: bundle` the bundle digest is
 * required and the reason line is `-`; with `outcome: failed` the reason is required, has the form
 * `<stage>:<reason>` of the failure, and the bundle line is `-`. Every value is validated first (throws
 * `WitnessFormatError`).
 */
export function executionStatementText(f: { acceptanceSha256: string; taskId: string; seq: number; paymentId: string; grantSha256: string; outcome: "bundle" | "failed"; bundleSha256?: string; reason?: string }): string {
  if (!str(f.acceptanceSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("acceptance_sha256");
  if (!str(f.taskId, ID_PATTERN)) throw new WitnessFormatError("task_id");
  if (!isCount(f.seq, 1, MAX_SEQ)) throw new WitnessFormatError("seq");
  if (!isPaymentId(f.paymentId)) throw new WitnessFormatError("payment_id");
  if (!str(f.grantSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("grant_sha256");
  let bundleLine: string;
  let reasonLine: string;
  if (f.outcome === "bundle") {
    if (!str(f.bundleSha256, SHA256_HEX_PATTERN) || f.reason !== undefined) throw new WitnessFormatError("statement_bundle");
    bundleLine = f.bundleSha256;
    reasonLine = "-";
  } else if (f.outcome === "failed") {
    if (!str(f.reason, STATEMENT_REASON) || f.bundleSha256 !== undefined) throw new WitnessFormatError("statement_failed");
    bundleLine = "-";
    reasonLine = f.reason;
  } else {
    throw new WitnessFormatError("statement_outcome");
  }
  return textOf(EXECUTION_STATEMENT_TEXT_HEADER, [
    ["acceptance sha256", f.acceptanceSha256],
    ["task", f.taskId],
    ["seq", String(f.seq)],
    ["payment", f.paymentId],
    ["grant sha256", f.grantSha256],
    ["outcome", f.outcome],
    ["bundle sha256", bundleLine],
    ["reason", reasonLine],
  ]);
}

// ---------------------------------------------------------------------------------------------------------------
// Task body v2: the accepted targets (3.6) — worker-executor hires only; v1 `TaskBody` and `parseTaskBody` untouched
// ---------------------------------------------------------------------------------------------------------------

export const TASK_BODY_V2_VERSION = "subetha-task-body-v2";

/** Named `AcceptedApiTarget`: `ApiTarget` already exists in `types.ts` (no `scheme`) and is not changed. */
export interface AcceptedApiTarget {
  readonly scheme: "https";
  readonly host: string;
  readonly port: 443;
  readonly path: string;
  readonly method: "GET";
}
export interface TaskBodyV2 {
  readonly version: typeof TASK_BODY_V2_VERSION;
  readonly taskId: string;
  readonly instruction: string;
  readonly apis: readonly { readonly id: string; readonly description: string; readonly target: AcceptedApiTarget }[];
  readonly maxCalls: number;
}

/** The accepted target, strictly: exactly the five keys, the three constants exact, host and path under the order's target grammar. */
function parseAcceptedTarget(value: unknown): AcceptedApiTarget | undefined {
  if (!isRecord(value) || !exactKeys(value, ["scheme", "host", "port", "path", "method"])) return undefined;
  if (value["scheme"] !== "https" || value["port"] !== 443 || value["method"] !== "GET") return undefined;
  // The grammar and the length limits of a final order's target; no URL parsing, no normalisation.
  if (!validTarget(value["host"], value["path"])) return undefined;
  return { scheme: "https", host: value["host"] as string, port: 443, path: value["path"] as string, method: "GET" };
}

/** The entries of `apis`, shape and targets only; ids, descriptions, uniqueness and counts are `parseTaskBody`'s. */
function parseApisV2(raw: unknown): Parsed<{ readonly id: unknown; readonly description: unknown; readonly target: AcceptedApiTarget }[]> {
  if (!Array.isArray(raw)) return fail("apis_empty_or_too_many");
  // The v1 bound, applied before any entry is read.
  if (raw.length > MAX_TASK_APIS) return fail("apis_empty_or_too_many");
  const out: { id: unknown; description: unknown; target: AcceptedApiTarget }[] = [];
  for (const entry of raw as readonly unknown[]) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "description", "target"])) return fail("task_api_shape");
    const target = parseAcceptedTarget(entry["target"]);
    if (target === undefined) return fail("task_api_target");
    out.push({ id: entry["id"], description: entry["description"], target });
  }
  return { ok: true, value: out };
}

/**
 * Strict v2 task body. Rules: within the JSON bounds; exactly `version`, `taskId`, `instruction`, `apis`, `maxCalls`;
 * the version; each entry of `apis` exactly `id`, `description`, `target`; each target exactly its five keys with
 * `scheme` "https", `port` 443, `method` "GET" and a host and path that pass `validTarget`. Then every v1 rule —
 * `taskId`, `instruction`, the ids and their uniqueness, the descriptions, `maxCalls`, the list's bounds — is applied
 * by `parseTaskBody` itself on the target-stripped projection, not restated here. A v1 body (no `version`, no
 * `target`) is refused; `parseTaskBody` refuses a v2 body: neither is ever read as the other.
 */
export function parseTaskBodyV2(value: unknown): Parsed<TaskBodyV2> {
  if (!sessionJsonWithinBounds(value)) return fail("task_body_bounds");
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "instruction", "apis", "maxCalls"])) return fail("task_body_shape");
  if (value["version"] !== TASK_BODY_V2_VERSION) return fail("task_body_version");
  const apis = parseApisV2(value["apis"]);
  if (!apis.ok) return apis;
  const v1 = parseTaskBody({ taskId: value["taskId"], instruction: value["instruction"], apis: apis.value.map((api) => ({ id: api.id, description: api.description })), maxCalls: value["maxCalls"] });
  if (!v1.ok) return v1;
  return {
    ok: true,
    value: {
      version: TASK_BODY_V2_VERSION,
      taskId: v1.value.taskId,
      instruction: v1.value.instruction,
      apis: v1.value.apis.map((api, index) => ({ id: api.id, description: api.description, target: apis.value[index]!.target })),
      maxCalls: v1.value.maxCalls,
    },
  };
}

function checkedTaskBodyV2(task: TaskBodyV2): TaskBodyV2 {
  const parsed = parseTaskBodyV2(task);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return parsed.value;
}

/** The acceptance's "task sha256" line in this mode: sha256 of the canonical JSON of the (validated) v2 body — the v1 rule over the v2 body. */
export function taskBodyV2Sha256(task: TaskBodyV2): string {
  return canonicalJsonSha256(checkedTaskBodyV2(task));
}

/**
 * "targets sha256": sha256 of the canonical JSON of `[[id, scheme, host, port, path, method], …]` sorted by `id`
 * (code-unit order; ids are unique) — independent of the order of `apis`. The entries are validated first (the
 * targets strictly, the ids, descriptions, uniqueness and count by `parseTaskBody`); throws `WitnessFormatError`.
 */
export function apiTargetsSha256(apis: TaskBodyV2["apis"]): string {
  const parsed = parseApisV2(apis);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  // The v1 rules for the entries, by the v1 parser, on a body whose other members are fixed valid values.
  const v1 = parseTaskBody({ taskId: "targets", instruction: "targets", apis: parsed.value.map((api) => ({ id: api.id, description: api.description })), maxCalls: 1 });
  if (!v1.ok) throw new WitnessFormatError(v1.reason);
  const rows = v1.value.apis.map((api, index) => {
    const target = parsed.value[index]!.target;
    return [api.id, target.scheme, target.host, target.port, target.path, target.method] as const;
  });
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return canonicalJsonSha256(rows);
}

/** The accepted target of one API id of a (validated) v2 body; `undefined` for an id the task does not have. */
export function acceptedTargetOf(task: TaskBodyV2, apiId: string): AcceptedApiTarget | undefined {
  if (typeof apiId !== "string") return undefined;
  return checkedTaskBodyV2(task).apis.find((api) => api.id === apiId)?.target;
}

/**
 * The comparison of design 7.2 step 9. Rule: the target's three constants are exactly `https`, 443 and `GET`, and its
 * `host` and `path` are equal to the order's, string for string (byte equality for these ASCII grammars): no
 * normalisation, no case folding, no default path, no query rewriting.
 */
export function targetMatchesOrder(target: AcceptedApiTarget, order: { host: string; path: string }): boolean {
  if (!isRecord(target) || !isRecord(order)) return false;
  if (target.scheme !== "https" || target.port !== 443 || target.method !== "GET") return false;
  if (typeof target.host !== "string" || typeof target.path !== "string" || typeof order.host !== "string" || typeof order.path !== "string") return false;
  return target.host === order.host && target.path === order.path;
}

/** What the model is given: the v1 body of a (validated) v2 body — ids and descriptions only, every target dropped. */
export function taskBodyV1Of(task: TaskBodyV2): TaskBody {
  const checked = checkedTaskBodyV2(task);
  return { taskId: checked.taskId, instruction: checked.instruction, apis: checked.apis.map((api) => ({ id: api.id, description: api.description })), maxCalls: checked.maxCalls };
}

// ---------------------------------------------------------------------------------------------------------------
// accept_task v2, acceptance v2, supply and answer v2 (3.5, 3.6)
// ---------------------------------------------------------------------------------------------------------------

export interface AcceptTaskInputV2 {
  readonly hire: HireBinding;
  readonly task: TaskBodyV2;
  /** 32 random bytes, lowercase hex. */
  readonly taskSecret: string;
  readonly executor: { readonly mode: "worker-executor"; readonly witnessOrigin: string };
}

/**
 * `accept_task`'s input in this mode. Rules: within the JSON bounds; exactly `hire`, `task`, `taskSecret`,
 * `executor`; the hire binding by `parseHireBinding`, with `requester` an EIP-55 address (decision 9); the task by
 * `parseTaskBodyV2`; both task ids equal; a 64-hex secret; `executor` exactly `mode: "worker-executor"` and a
 * witness origin. A v1 input (no `executor`, a v1 task) is refused.
 */
export function parseAcceptTaskInputV2(value: unknown): Parsed<AcceptTaskInputV2> {
  if (!sessionJsonWithinBounds(value)) return fail("accept_bounds");
  if (!isRecord(value) || !exactKeys(value, ["hire", "task", "taskSecret", "executor"])) return fail("accept_shape");
  const hire = parseHireBinding(value["hire"]);
  if (!hire.ok) return hire;
  if (!isChecksumAddress(hire.value.requester)) return fail("hire_requester");
  const task = parseTaskBodyV2(value["task"]);
  if (!task.ok) return task;
  if (hire.value.taskId !== task.value.taskId) return fail("task_id_mismatch");
  if (!str(value["taskSecret"], HEX64)) return fail("task_secret");
  const executor = value["executor"];
  if (!isRecord(executor) || !exactKeys(executor, ["mode", "witnessOrigin"])) return fail("executor_shape");
  if (executor["mode"] !== "worker-executor") return fail("executor_mode");
  if (!isWitnessOrigin(executor["witnessOrigin"])) return fail("executor_witness_origin");
  return { ok: true, value: { hire: hire.value, task: task.value, taskSecret: value["taskSecret"], executor: { mode: "worker-executor", witnessOrigin: executor["witnessOrigin"] } } };
}

export interface ExecutorCommitment {
  readonly mode: "worker-executor";
  readonly deliverySha256: string;
  readonly witnessOrigin: string;
  readonly targetsSha256: string;
}

const ACCEPTANCE_V1_KEYS = ["ens chain", "ens name", "ens block", "endpoint", "requester", "task", "mandate sha256", "task sha256", "nonce", "expires"] as const;
const DECIMAL_TIME = /^[1-9][0-9]{0,15}$/;
const EXECUTOR_LINE = /^executor: delivery sha256 ([0-9a-f]{64}); witness ([\x21-\x7e]+)$/;
const MAX_ACCEPTANCE_V2_CHARS = 4096;

function acceptanceV2Lines(h: HireBinding, taskSha256: string, executor: ExecutorCommitment): string {
  const head = textOf(ACCEPTANCE_TEXT_HEADER_V2, [
    ["ens chain", String(h.ensChainId)],
    ["ens name", h.ensName],
    ["ens block", h.ensBlock],
    ["endpoint", h.endpoint],
    ["requester", h.requester],
    ["task", h.taskId],
    ["mandate sha256", h.mandateSha256],
    ["task sha256", taskSha256],
    ["nonce", h.nonce],
    ["expires", String(h.expiresAtMs)],
    ["mode", executor.mode],
  ]);
  // The one line with inner spaces; both of its values were validated by patterns without whitespace.
  if (!VISIBLE.test(executor.deliverySha256) || !VISIBLE.test(executor.witnessOrigin) || !VISIBLE.test(executor.targetsSha256)) throw new WitnessFormatError("text_value");
  return `${head}\nexecutor: delivery sha256 ${executor.deliverySha256}; witness ${executor.witnessOrigin}\ntargets sha256: ${executor.targetsSha256}`;
}

/**
 * The v2 acceptance (3.5): the first line `… task acceptance v2`, the ten lines of 7.1 in the same order — its
 * `task sha256` line being `taskBodyV2Sha256(task)` — then `mode: worker-executor`,
 * `executor: delivery sha256 <64 hex>; witness <origin>` and `targets sha256: <apiTargetsSha256(task.apis)>`;
 * fourteen lines, "\n", no trailing newline. Validates every input (the hire as `parseAcceptTaskInputV2` does) and
 * that `hire.taskId` equals `task.taskId`; throws `WitnessFormatError`.
 */
export function acceptanceTextV2(hire: HireBinding, task: TaskBodyV2, executor: { deliverySha256: string; witnessOrigin: string }): string {
  const parsedHire = parseHireBinding(hire);
  if (!parsedHire.ok) throw new WitnessFormatError(parsedHire.reason);
  if (!isChecksumAddress(parsedHire.value.requester)) throw new WitnessFormatError("hire_requester");
  const checked = checkedTaskBodyV2(task);
  if (parsedHire.value.taskId !== checked.taskId) throw new WitnessFormatError("task_id_mismatch");
  if (!isRecord(executor) || !str(executor.deliverySha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("delivery_sha256");
  if (!isWitnessOrigin(executor.witnessOrigin)) throw new WitnessFormatError("witness_origin");
  return acceptanceV2Lines(parsedHire.value, canonicalJsonSha256(checked), { mode: "worker-executor", deliverySha256: executor.deliverySha256, witnessOrigin: executor.witnessOrigin, targetsSha256: apiTargetsSha256(checked.apis) });
}

/** "acceptance sha256" of a v2 acceptance: sha256 of its UTF-8 bytes. Rule: only a text with the v2 first line (throws otherwise). */
export function acceptanceSha256V2(text: string): string {
  if (typeof text !== "string" || !text.startsWith(`${ACCEPTANCE_TEXT_HEADER_V2}\n`)) throw new WitnessFormatError("acceptance_text");
  return sha256Hex(text);
}

/**
 * The executor commitment of a v2 acceptance text. Rules: a string of at most 4,096 characters; exactly fourteen
 * lines; the v2 first line (a v1 text fails); the ten lines of 7.1 with their keys in order and values that form a
 * valid hire binding with an EIP-55 requester, a digest on `task sha256` and a canonical decimal `expires`;
 * `mode: worker-executor`; the `executor` line with a 64-hex digest and a witness origin; a digest on
 * `targets sha256`; and the text equal, byte for byte, to the one this module builds from those values (one spelling
 * only). Nothing here verifies a signature.
 */
export function acceptanceExecutorOf(text: string): Parsed<ExecutorCommitment> {
  if (typeof text !== "string" || text.length > MAX_ACCEPTANCE_V2_CHARS) return fail("acceptance_text");
  const rows = text.split("\n");
  if (rows[0] !== ACCEPTANCE_TEXT_HEADER_V2) return fail("acceptance_version");
  if (rows.length !== 14) return fail("acceptance_lines");
  const values: Record<string, string> = {};
  for (let index = 0; index < ACCEPTANCE_V1_KEYS.length; index += 1) {
    const key = ACCEPTANCE_V1_KEYS[index]!;
    const row = rows[index + 1]!;
    if (!row.startsWith(`${key}: `)) return fail("acceptance_lines");
    values[key] = row.slice(key.length + 2);
  }
  if (!DECIMAL_TIME.test(values["ens chain"]!) || !DECIMAL_TIME.test(values["expires"]!)) return fail("acceptance_number");
  const hire = parseHireBinding({
    protocol: "subetha-hire-v1",
    ensChainId: Number(values["ens chain"]),
    ensName: values["ens name"],
    ensBlock: values["ens block"],
    endpoint: values["endpoint"],
    requester: values["requester"],
    taskId: values["task"],
    mandateSha256: values["mandate sha256"],
    nonce: values["nonce"],
    expiresAtMs: Number(values["expires"]),
  });
  if (!hire.ok || !isChecksumAddress(hire.value.requester)) return fail("acceptance_hire");
  if (!str(values["task sha256"], SHA256_HEX_PATTERN)) return fail("acceptance_task_sha256");
  if (rows[11] !== "mode: worker-executor") return fail("acceptance_mode");
  const executor = EXECUTOR_LINE.exec(rows[12]!);
  if (executor === null || !isWitnessOrigin(executor[2])) return fail("acceptance_executor");
  const targetsRow = rows[13]!;
  if (!targetsRow.startsWith("targets sha256: ") || !str(targetsRow.slice("targets sha256: ".length), SHA256_HEX_PATTERN)) return fail("acceptance_targets_sha256");
  const commitment: ExecutorCommitment = { mode: "worker-executor", deliverySha256: executor[1]!, witnessOrigin: executor[2], targetsSha256: targetsRow.slice("targets sha256: ".length) };
  let rebuilt: string;
  try {
    rebuilt = acceptanceV2Lines(hire.value, values["task sha256"], commitment);
  } catch {
    return fail("acceptance_text");
  }
  if (rebuilt !== text) return fail("acceptance_not_canonical");
  return { ok: true, value: commitment };
}

/** `supply_result` v2: outcomes and the digest of the response the requester decrypted — no text. */
export interface SupplyResultInputV2 {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
  readonly outcome: string;
  readonly callNumber?: number;
  readonly responseSha256?: string;
}

const SUPPLY_OUTCOMES: readonly SupplyOutcome[] = ["verified", "not_verified", "refused", "failed"];

/**
 * `supply_result` v2. Rules: within the JSON bounds; exactly `taskId`, `taskSecret`, `seq`, `outcome` and optionally
 * `callNumber`, `responseSha256` — so no `text`, `textSha256` or `reason`; an outcome of the four; `responseSha256`
 * (64 hex) exactly when `verified`; `callNumber` (1 to 1,000) required for `verified` and `not_verified`.
 */
export function parseSupplyResultInputV2(value: unknown): Parsed<SupplyResultInputV2> {
  if (!sessionJsonWithinBounds(value)) return fail("supply_bounds");
  if (!isRecord(value) || !exactKeys(value, ["taskId", "taskSecret", "seq", "outcome"], ["callNumber", "responseSha256"])) return fail("supply_shape");
  const field = parseTaskSeq(value);
  if (field !== undefined) return fail(field);
  const outcome = value["outcome"];
  if (typeof outcome !== "string" || !(SUPPLY_OUTCOMES as readonly string[]).includes(outcome)) return fail("outcome");
  const callNumber = value["callNumber"];
  if (callNumber !== undefined && !isCount(callNumber, 1, 1000)) return fail("call_number");
  const digest = value["responseSha256"];
  if (digest !== undefined && !str(digest, SHA256_HEX_PATTERN)) return fail("response_sha256");
  if ((outcome === "verified") !== (digest !== undefined)) return fail("response_sha256_presence");
  if ((outcome === "verified" || outcome === "not_verified") && callNumber === undefined) return fail("call_number_required");
  return {
    ok: true,
    value: {
      taskId: value["taskId"] as string,
      taskSecret: value["taskSecret"] as string,
      seq: value["seq"] as number,
      outcome,
      ...(callNumber === undefined ? {} : { callNumber: callNumber as number }),
      ...(digest === undefined ? {} : { responseSha256: digest as string }),
    },
  };
}

/**
 * "supplied sha256" of the v2 answer: sha256 of the canonical JSON of the rows
 * `[seq, outcome, callNumber|null, responseSha256|null]` exactly as given. The rows must be in strictly increasing
 * seq order (no duplicates), at most `MAX_SEQ` of them, each of exactly four members under the rules of
 * `parseSupplyResultInputV2`; anything else throws (fail closed).
 */
export function suppliedRowsSha256V2(rows: readonly (readonly [number, string, number | null, string | null])[]): string {
  if (!Array.isArray(rows) || rows.length > MAX_SEQ) throw new WitnessFormatError("supplied_rows");
  let last = 0;
  const checked = (rows as readonly unknown[]).map((row) => {
    if (!Array.isArray(row) || row.length !== 4) throw new WitnessFormatError("supplied_shape");
    const [seq, outcome, callNumber, digest] = row as readonly unknown[];
    if (!isCount(seq, 1, MAX_SEQ) || seq <= last) throw new WitnessFormatError("supplied_order");
    last = seq;
    if (typeof outcome !== "string" || !(SUPPLY_OUTCOMES as readonly string[]).includes(outcome)) throw new WitnessFormatError("supplied_outcome");
    if (callNumber !== null && !isCount(callNumber, 1, 1000)) throw new WitnessFormatError("supplied_call_number");
    if (digest !== null && !str(digest, SHA256_HEX_PATTERN)) throw new WitnessFormatError("supplied_response_sha256");
    if ((outcome === "verified") !== (digest !== null)) throw new WitnessFormatError("supplied_response_sha256");
    if ((outcome === "verified" || outcome === "not_verified") && callNumber === null) throw new WitnessFormatError("supplied_call_number");
    return [seq, outcome, callNumber, digest];
  });
  return canonicalJsonSha256(checked);
}

/**
 * The v2 answer (text 7.2 with the first line `… task answer v2`): the same five lines in the same order.
 * `digests.acceptanceSha256` is the digest of the v2 acceptance and `digests.suppliedSha256` is
 * `suppliedRowsSha256V2(…)`.
 */
export function answerTextV2(digests: AnswerDigests): string {
  for (const key of ["acceptanceSha256", "answerSha256", "claimsSha256", "suppliedSha256"] as const) {
    if (!str(digests[key], SHA256_HEX_PATTERN)) throw new WitnessFormatError(key);
  }
  if (!str(digests.taskId, ID_PATTERN)) throw new WitnessFormatError("task_id");
  return textOf(ANSWER_TEXT_HEADER_V2, [
    ["acceptance sha256", digests.acceptanceSha256],
    ["task", digests.taskId],
    ["answer sha256", digests.answerSha256],
    ["claims sha256", digests.claimsSha256],
    ["supplied sha256", digests.suppliedSha256],
  ]);
}

/**
 * `responseSha256`: sha256 of the exact response body bytes, with no sanitising — on the requester the bytes of
 * `response.bin`, on the worker the payload bytes of its own session output. Rule: bytes only; a string is refused
 * (throws), so the sanitised text can never be hashed in their place.
 */
export function responseSha256(rawBody: Uint8Array): string {
  if (!(rawBody instanceof Uint8Array)) throw new WitnessFormatError("response_bytes");
  return sha256Hex(rawBody);
}

// ---------------------------------------------------------------------------------------------------------------
// Bounds and thresholds (design 2, 3.5, 7.1): milliseconds and bytes
// ---------------------------------------------------------------------------------------------------------------

/** The worker's published bounds, fixed constants of this protocol version (WW-10). Not part of the signed acceptance. */
export const WORKER_EXECUTOR_BOUNDS_V1 = Object.freeze({
  /** Lifetime of an unconsumed reservation, ms. */
  reservationMs: 120_000,
  /** One execution, counted once from admission and never reset, ms. */
  executionMaxMs: 240_000,
  /** Total size of the run root's filesystem: 32 MiB. */
  runFsBytesMax: 33_554_432,
  /** The service's own execution directory: 16 MiB. */
  execDirBytesMax: 16_777_216,
  /** Headroom a reservation needs in that directory: 640 KiB. */
  callDataReserveBytes: 655_360,
  /** A finished bundle is kept until this long after the task's deadline, ms. */
  bundleRetainAfterDeadlineMs: 600_000,
  /** An execution record is kept until this long after the task's deadline, ms. */
  recordRetainAfterDeadlineMs: 86_400_000,
  /** Physical deletion follows the end of access within this, ms. */
  deletionGraceMs: 120_000,
  maxExecutionRecords: 256,
  callsAtOnce: 1,
} as const);

/**
 * The deadline thresholds and limits of design 2 (revision 6), ms: ONE published set for every deployment — the one
 * derived from WX-2a's condition C, named in `condition`. They hold only for that condition. WX-2b re-measures on the
 * implemented path and may only raise a value or narrow the condition; the set is replaced as a whole.
 *
 * Measured (1.5 x the largest value observed in ten runs — an observed maximum, not a worst-case guarantee), from the
 * end backwards, each including the next check's own requirement:
 * `tGateMs` <= `rDialMs` <= `rAttMs` <= `tAdmitMs` <= `tHandoverMs` <= `tRegisterMs`.
 * Policy (chosen, not measured): the five members after them.
 */
export const WORKER_EXECUTOR_THRESHOLDS = Object.freeze({
  /** `T_register`: R, at `K_reg`, before sending the registration. */
  tRegisterMs: 32_000,
  /** `T_handover`: R, at `K_ho`, immediately before the hand-over latch. */
  tHandoverMs: 29_000,
  /** `T_admit`: W, at `K_admit`, before admitting the hand-over. */
  tAdmitMs: 27_000,
  /** `R_att`: needed at `K_att`. Nobody enforces it directly: S enforces the inherited `MIN_ATTACH_MS`; the difference is carried by `tAdmitMs` upstream. */
  rAttMs: 25_000,
  /** `R_dial`: needed at `K_dial`. Nobody enforces it directly: S enforces the inherited `MIN_DIAL_MS`; carried by `tAdmitMs` upstream. */
  rDialMs: 24_000,
  /** `T_gate`: W, at `K_gate`, before opening the gate. */
  tGateMs: 23_000,
  /**
   * An UNMEASURED policy bound: `tRegisterMs` + 3,000 for R's own work. Required of the quote's
   * `private.policy.minCredentialLifetimeMs`, by R, before signing (`credential_floor_too_low`).
   */
  minIssuedCredentialLifetimeMs: 35_000,
  /** Policy (coordinator decision), this transport kind only: R's timeout on the purchase request. The shared 180,000 is not changed. */
  purchaseTimeoutMs: 30_000,
  /** Policy (coordinator decision), this transport kind only: R's timeout on `payer-finalize-order`. The shared 60,000 is not changed. */
  finalizeTimeoutMs: 10_000,
  /**
   * An UNMEASURED policy bound: what must remain of the worker's reservation when R signs — at least the purchase
   * timeout, the finalize timeout and the measured registration and hand-over (43,998 ms in all), with the rest as
   * margin for work no timeout covers.
   */
  minReservationRemainingMs: 60_000,
  /** An UNMEASURED policy bound: the most each of R's two pre-check round trips may take (a coarse refusal heuristic, not a certification of the scope). */
  maxPrecheckRoundTripMs: 2_000,
  /** The network condition the measured values hold for. */
  condition: "C: RTT <= 300 ms and >= 1 Mbit/s per direction on R-S, R-W and W-S; WX-2a harness, 2026-12-05",
} as const);

// ---------------------------------------------------------------------------------------------------------------
// Texts (design 11). Every sentence about body privacy comes from `bodyPrivacySentence`.
// ---------------------------------------------------------------------------------------------------------------

export type BodyPrivacyState = "demonstrated" | "inconclusive" | "contrary";
/** WM-7's state: a constant of the release, changed only with the recorded evidence of WX-4 (task WB). */
export const BODY_PRIVACY_STATE: BodyPrivacyState = "inconclusive";

const BODY_PRIVACY_SENTENCES: Readonly<Record<BodyPrivacyState, string>> = Object.freeze({
  demonstrated: "The execution protocol does not disclose the response body to SubEtha's Verifier or front.",
  inconclusive: "Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.",
  contrary: "SubEtha's Verifier or front can obtain the response body.",
});

/** `{BODY}`: one of three sentences, chosen by the state and by nothing else. Throws for an unknown state. */
export function bodyPrivacySentence(state: BodyPrivacyState = BODY_PRIVACY_STATE): string {
  if (typeof state !== "string" || !Object.hasOwn(BODY_PRIVACY_SENTENCES, state)) throw new WitnessFormatError("body_privacy_state");
  return BODY_PRIVACY_SENTENCES[state];
}
/** The sentence as a clause after a semicolon: no final period, and a lower-case first letter unless it is a name. */
function bodyPrivacyClause(state: BodyPrivacyState): string {
  const sentence = bodyPrivacySentence(state).slice(0, -1);
  return sentence.startsWith("SubEtha") ? sentence : `${sentence[0]!.toLowerCase()}${sentence.slice(1)}`;
}

/** Design 11.1, lines 3 to 7 (lines 1 and 2 are the requester's `DISCLOSURES[0]` and `[1]`, unchanged). */
export function workerExecutorDisclosures(state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  return Object.freeze([
    "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between the worker's TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The Provider sees SubEtha's address.",
    `The worker you hired runs the TLS session and the proof on its own host. SubEtha's executor is not used and this machine does not run the call. SubEtha's Verifier sees the request (request line, Host and the payment header), the status line and the receipt header. ${bodyPrivacySentence(state)}`,
    "The worker receives the single-use payment header for this one call and reads the response before this requester does. Whoever operates the worker, and its model provider if it uses one, can see the response. When it accepts the task, the worker is told the Provider host and path of each API the task may use.",
    "The worker can fail to make the call, use the payment header outside the verified session, or keep the proof. Each such call is paid and not verified, costs at most this call's price, and nothing is refunded; over this task that can add up to the whole remaining budget. The session cannot be repeated. The mode was measured for links of at most 300 ms round trip and at least 1 Mbit/s; on a slower link between the worker and SubEtha a call can be paid and not verified, and this requester cannot see that link before paying. Delays on this requester or during registration can also leave a call paid and not verified before the worker receives its credential; that payment is not refunded.",
    "This requester accepts the call only after it has verified the proof and decrypted the response itself. The proof does not identify the worker. Separately, the witness records that it authenticated a request signed by the worker's key under your grant and connected it to the purchase's Verifier, and the worker signs a statement naming the proof it returned.",
  ]);
}

/**
 * Design 11.2: what a verdict in this mode does not say, in place of `WITNESS_NON_CLAIMS`. The sixth line is the
 * request-visibility non-claim of RE design 8.2 with the body-privacy sentence of the state in place of its
 * unconditional clause; the seventh is `WITNESS_NON_CLAIMS[2]` unchanged.
 */
export function workerExecutorNonClaims(state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  return Object.freeze([
    "that the worker used the response honestly or completely: only quoted values are checked",
    "that the worker made no other call, with its own or anyone's money, to this or another provider, or used no other source",
    "that the response stayed private from the worker, from whoever operates it, or from its model provider",
    "which person or machine ran the session: the witness's record shows that a request signed by the worker's key was authenticated under the grant and connected to the purchase's Verifier — not that the connection was then used, and not who held the key — and the proof itself does not identify the worker",
    "that the call was made exactly once: one session per purchase is the witness's operational rule",
    `that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; ${bodyPrivacyClause(state)}`,
    WITNESS_NON_CLAIMS[2]!,
  ]);
}

/**
 * Design 11.3: what the worker service adds to its MCP instructions when its executor is on (the existing text comes
 * first and is the service's own). The numbers are those of `WORKER_EXECUTOR_BOUNDS_V1`.
 */
export function workerInstructionsExecutor(): string {
  const bounds = WORKER_EXECUTOR_BOUNDS_V1;
  if (bounds.callsAtOnce !== 1 || bounds.bundleRetainAfterDeadlineMs !== 600_000 || bounds.recordRetainAfterDeadlineMs !== 86_400_000) throw new WitnessFormatError("worker_bounds_text");
  return `In worker-executor hires this worker runs the paid call itself: it is told the Provider host and path of each API of the task when it accepts, and calls nothing else; for each such call it holds one single-use payment header, for that call only. It never holds a funding key or a Router credential. It runs one call at a time; an unused reservation lapses after ${bounds.reservationMs / 1000} s; a finished proof is kept until ten minutes after the task's deadline and its record for one day after it; a call that is interrupted is not run again. This worker does not promise a network quality: the mode was measured for links of at most 300 ms round trip and at least 1 Mbit/s.`;
}

/** Design 11.3: `disclosures.workerExecutor` of `GET /v1/witness`. */
export function witnessDisclosureWorkerExecutor(state: BodyPrivacyState = BODY_PRIVACY_STATE): string {
  return `In worker-executor mode the hired worker runs the TLS client and the proof on its own host under a grant the requester registered here. For each purchase this witness records which key's request it authenticated under the grant and connected to the Verifier. The request, including the payment header this witness's Router issued, is visible to the witness. ${bodyPrivacySentence(state)} Whoever operates the worker sees the response.`;
}

/**
 * Design 11.3 / WD-5: the label of a cited run. Operated by SubEtha (`operator` must then be absent): the fixed
 * sentence. Otherwise `operator` is required (1 to 100 characters of plain text on one line, no leading or trailing
 * space; any punctuation is allowed) and names who ran the worker. The name is printed inside double quotes with `"`
 * and `\` escaped, so no part of it can read as a sentence of the label. Only in the demonstrated state both add the
 * body-privacy sentence in the past tense; in the other two states a label says nothing about body privacy. No label
 * says that SubEtha did not see a response.
 */
export function runLabel(operatedBySubEtha: boolean, operator?: string, state: BodyPrivacyState = BODY_PRIVACY_STATE): string {
  let label: string;
  if (operatedBySubEtha === true) {
    if (operator !== undefined) throw new WitnessFormatError("run_operator");
    label = "SubEtha operated the worker in this run and therefore saw the response as the worker; the run shows the mechanism, not that SubEtha did not see the response.";
  } else if (operatedBySubEtha === false) {
    if (!isPlainText(operator, 100) || operator.includes("\n") || operator.trim().length === 0 || operator !== operator.trim()) throw new WitnessFormatError("run_operator");
    // A quoted, escaped name: the only characters that could close the quotation are `"` and `\`.
    const quoted = `"${operator.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    label = `The worker in this run was operated by ${quoted}, not by SubEtha.`;
  } else {
    throw new WitnessFormatError("run_operator");
  }
  const sentence = bodyPrivacySentence(state);
  if (state !== "demonstrated") return label;
  const past = sentence.replace("does not disclose", "did not disclose");
  if (past === sentence) throw new WitnessFormatError("body_privacy_sentence");
  return `${label} ${past}`;
}

/** The three pieces of evidence of "worker attributed" (design 8.3): (a) the grant, (b) the witness's session record, (c) the worker's statement. */
export type AttributionEvidence = "grant" | "session_record" | "statement";
const ATTRIBUTION_EVIDENCE: readonly (readonly [AttributionEvidence, string])[] = [
  ["grant", "grant"],
  ["session_record", "session record"],
  ["statement", "statement"],
];

/**
 * WD-3 / design 8.4, 11.2: the one line a verdict, a report or an audit prints about a call's two predicates.
 *   not verified                          -> "not verified" (nothing about the worker; `missing` is not printed)
 *   verified and attributed               -> "verified; worker attributed"
 *   verified, not attributed              -> "verified; worker not attributed (missing: <evidence>)"
 * `<evidence>` is the missing pieces by their names "grant", "session record", "statement", in that order whatever
 * the order given, joined by ", ". Rules (throws `WitnessFormatError` otherwise): the two flags are booleans;
 * `attributed` is never true without `verified`; an attributed call has no missing evidence; a verified call that is
 * not attributed names at least one; `missing` holds only the three names, none twice.
 */
export function attributionLine(result: { verified: boolean; attributed: boolean; missing?: readonly AttributionEvidence[] }): string {
  if (!isRecord(result) || typeof result.verified !== "boolean" || typeof result.attributed !== "boolean") throw new WitnessFormatError("attribution_result");
  const missing: readonly unknown[] = result.missing === undefined ? [] : result.missing;
  if (!Array.isArray(missing) || missing.length > ATTRIBUTION_EVIDENCE.length) throw new WitnessFormatError("attribution_missing");
  for (const item of missing) {
    if (!ATTRIBUTION_EVIDENCE.some(([name]) => name === item) || missing.indexOf(item) !== missing.lastIndexOf(item)) throw new WitnessFormatError("attribution_missing");
  }
  if (!result.verified) {
    // A call that is not verified is never attributed.
    if (result.attributed) throw new WitnessFormatError("attribution_without_verification");
    return "not verified";
  }
  if (result.attributed) {
    if (missing.length !== 0) throw new WitnessFormatError("attribution_missing");
    return "verified; worker attributed";
  }
  if (missing.length === 0) throw new WitnessFormatError("attribution_missing");
  const names = ATTRIBUTION_EVIDENCE.filter(([name]) => missing.includes(name)).map(([, label]) => label);
  return `verified; worker not attributed (missing: ${names.join(", ")})`;
}

/** Design 11.3: the phrases this mode adds to the forbidden list of RE design 8.5 (matched outside quotations and non-claims). */
export const WORKER_EXECUTOR_FORBIDDEN_PHRASES: readonly string[] = Object.freeze(["the proof identifies the worker", "the worker could not cheat", "the worker did not see"]);

/**
 * Requester-executor mode, the session wire contract: specs/requester-executor-design.md section 3 (3.1 to 3.7), with
 * the exports of specs/requester-executor-tasks.md section 4A (task A1).
 *
 * Every text, encoding, header block and body here has a byte-exact vector in
 * tests/verifier-session-protocol.test.ts; changing any byte of their output is a protocol change, not a refactor.
 *
 * Pure code: no network, no file system, no clock (callers pass `nowMs`). Parsers are strict (exact keys, bounded
 * sizes and nesting), never throw for a string or for a value produced by `JSON.parse` (design 3.5; other objects,
 * such as proxies or objects with getters, are outside the contract), and fail closed with a fixed reason that never
 * echoes the offending value. Builders validate every value and throw `WitnessFormatError` rather than emit a text, a
 * header value or a body from a value that could break its structure.
 *
 * Units (design 3.7): every `...Ms` value is milliseconds (an instant since the epoch, or a duration); every
 * `...BYTES` value is bytes; `...CHARS` is characters. The `retry-after` header is the one value in whole seconds.
 *
 * Decisions taken here where the design leaves a detail open (the stricter reading each time; each is reported to the
 * coordinator with task A1):
 *
 *  1. Bodies. The `200` view body and every error body are the canonical JSON of the view or envelope
 *     (`canonicalJson`: sorted keys, no whitespace), UTF-8, no trailing newline. A reader checks values and exact
 *     keys, not the byte layout.
 *  2. `classifySessionRequest` takes the raw request target as `path` (a query, if any, still in it) and the length
 *     of the upgrade head (the bytes received after the header block) as `headLength`. Header bytes are counted from
 *     the request line and the raw header list as HTTP/1.1 would serialize them. Step 1 of 3.6 (the host allowlist)
 *     is evaluated only when the optional fifth argument is given; otherwise it is the caller's.
 *  3. `content-length` must be absent or exactly `0` (not `00`, not ` 0`); any `transfer-encoding` is a body.
 *  4. `upgrade` is compared exactly and case-sensitively. On an attach `connection` is a comma-separated token list
 *     that must contain `upgrade` (any case); this, like the session request itself, is checked in step 7 of 3.6.
 *  5. An attach without `x-subetha-session-request` is `400` (step 7).
 *  6. The `101` check on R: `connection` is the single token `upgrade` (any case), `upgrade` is exactly the token,
 *     the nonce header is exactly R's nonce, and each occurs exactly once in the raw header list.
 *  7. `sessionSignatureFresh`: strictly in the future and at most 120 s ahead (an expiry equal to now is expired).
 *  8. The three code sets are disjoint: attempt-neutral, terminal (this attempt consumed nothing) and claim-consumed
 *     (also terminal for R). `session_not_found` and `internal` are in none (the first is a view-read answer, the
 *     second is `unknown`).
 *  9. A view whose byte count is `-0` is refused (canonical JSON cannot carry it).
 */

import { ORDER_ID_PATTERN } from "./order-id.js";
import type { Parsed } from "./validate.js";
import { canonicalJson, HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_PRINCIPAL, HEX32_PATTERN, ID_PATTERN, isChecksumAddress, isSignatureHex, isWitnessOrigin, SHA256_HEX_PATTERN, WitnessFormatError } from "./witness.js";

// ---------------------------------------------------------------------------------------------------------------
// Versions, limits and fixed values
// ---------------------------------------------------------------------------------------------------------------

/** First line of the 3.1 signing text. Differs from 7.3's, so neither signature can stand in for the other. */
export const SESSION_TEXT_HEADER = "SubEtha witness - verifier session v1";
export const SESSION_UPGRADE_TOKEN = "subetha-verifier-stream/1";
export const SESSION_REQUEST_VERSION = "subetha-verifier-session-request-v1";
export const SESSION_VIEW_VERSION = "subetha-verifier-session-view-v1";
export const HEADER_SESSION_REQUEST = "x-subetha-session-request";
export const HEADER_SESSION_NONCE = "x-subetha-session-nonce";
/** `GET <prefix>{paymentId}` is the one route (attach with an Upgrade, view read without). */
export const SESSION_PATH_PREFIX = "/v1/verifier-sessions/";
/** `{paymentId}` on this route: the Caddy matcher's pattern, 1 to 64 of `A-Za-z0-9._-`, no leading dot (3.5). */
export const SESSION_PAYMENT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

/** Encoded length of `x-subetha-session-request`, in characters (3.2). */
export const MAX_SESSION_REQUEST_CHARS = 1024;
/** Header lines of a request (front) or of a response head (R), 3.5. */
export const MAX_SESSION_HEADER_LINES = 64;
/** Header bytes of a request (front) or of a response head (R): 8 KiB (3.5). */
export const MAX_SESSION_HEADER_BYTES = 8 * 1024;
/** JSON body R reads from an answer: 16 KiB (3.5). */
export const MAX_SESSION_RESPONSE_BYTES = 16 * 1024;
/** JSON nesting deeper than this is refused (3.5). */
export const MAX_SESSION_JSON_DEPTH = 8;
/** The 3.1 signature expires at most this far ahead, ms (4.2 step 5). */
export const MAX_SESSION_SIGNATURE_AHEAD_MS = 120_000;
/** `retryAfterMs` of a 429 envelope: 1 to this, ms (3.5). */
export const MAX_RETRY_AFTER_MS = 60_000;
/** S, 4.2 step 7: `sessionBy` at least this far away, ms. */
export const MIN_ATTACH_MS = 15_000;
/** S, 4.2 steps 11a and 12b: session and credential margins immediately before the dial, ms. */
export const MIN_DIAL_MS = 10_000;
/** R, 5.2 step 1: credential and session lifetime left before an attach is sent, ms. */
export const MIN_CREDENTIAL_REMAINING_MS = 30_000;
/** R, 5.2 step 8: both margins again before the gate opens, ms. */
export const MIN_GATE_MS = 10_000;
/** R, 5.2 step 6: attach requests per call, counted across restarts. */
export const MAX_ATTACH_ATTEMPTS = 3;
/** R, 5.4: prove attempts per call, counted across restarts. */
export const MAX_PROVE_ATTEMPTS = 2;
/** Forwarded bytes per direction: 8 MiB (3.5). A deployment may lower its cap, never raise it. */
export const MAX_SESSION_BYTES_EACH_WAY = 8 * 1024 * 1024;
/** What the front may hold per direction, read side plus write side: 64 KiB (4.3). */
export const MAX_SESSION_BUFFERED_BYTES = 64 * 1024;
/** No byte either way for this long ends the session, ms (4.3). */
export const SESSION_IDLE_MS = 30_000;
/** Credential header values (as `POST /v1/executions`), characters. */
export const MAX_SESSION_CREDENTIAL_CHARS = 512;

// ---------------------------------------------------------------------------------------------------------------
// Error codes (3.4)
// ---------------------------------------------------------------------------------------------------------------

/** Every code of the 3.4 table with its HTTP status. */
export const SESSION_ERRORS = Object.freeze({
  session_request_invalid: 400,
  signature_expired: 400,
  unauthorized: 401,
  payer_mismatch: 403,
  purchase_not_found: 404,
  session_not_found: 404,
  execution_exists: 409,
  session_exists: 409,
  purchase_not_executable: 409,
  deadline_too_close: 409,
  order_mismatch: 409,
  final_order_mismatch: 409,
  claim_lapsed: 409,
  host_not_allowed: 421,
  upgrade_required: 426,
  rate_limited: 429,
  no_capacity: 429,
  internal: 500,
  verifier_unreachable: 502,
  mode_off: 503,
  final_order_unavailable: 503,
} as const);
export type SessionError = keyof typeof SESSION_ERRORS;

/**
 * Answers to an attach that show only that THIS attempt consumed nothing and that may change (3.4, 5.2 step 7). They
 * never say that no claim exists: an earlier attempt may hold it. R reads the view; only an authoritative
 * `404 session_not_found` there permits another attach.
 */
export const ATTEMPT_NEUTRAL_SESSION_ERRORS: ReadonlySet<SessionError> = new Set<SessionError>(["rate_limited", "no_capacity", "mode_off", "final_order_unavailable", "signature_expired"]);
/** Answers to an attach after which R never attaches again, and by which this attempt consumed nothing: `refused:<code>`. */
export const TERMINAL_SESSION_ERRORS: ReadonlySet<SessionError> = new Set<SessionError>([
  "session_request_invalid",
  "unauthorized",
  "payer_mismatch",
  "purchase_not_found",
  "purchase_not_executable",
  "deadline_too_close",
  "order_mismatch",
  "final_order_mismatch",
  "execution_exists",
  "session_exists",
  "upgrade_required",
  "host_not_allowed",
]);
/** Answers by which THIS attempt consumed the purchase's claim: `failed:<code>`, never attached again. */
export const CLAIM_CONSUMED_SESSION_ERRORS: ReadonlySet<SessionError> = new Set<SessionError>(["claim_lapsed", "verifier_unreachable"]);

// ---------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------

export interface VerifierSessionRequest {
  readonly version: typeof SESSION_REQUEST_VERSION;
  readonly paymentId: string;
  /** 64 hex, task-bound form. */
  readonly orderId: string;
  readonly intentSha256: string;
  readonly finalOrderSha256: string;
  /** 32 lowercase hex: the call's `idempotencyKey`. */
  readonly nonce: string;
  /** Of the payer signature, ms since epoch; at most now + 120 s. */
  readonly expiresAtMs: number;
  /** EIP-191 over the 3.1 text. */
  readonly payerSignature: string;
}

export const VERIFIER_SESSION_STATES = ["attaching", "attached", "closed", "failed"] as const;
export type VerifierSessionState = (typeof VERIFIER_SESSION_STATES)[number];

export const SESSION_END_REASONS = ["peer_closed", "verifier_closed", "idle_timeout", "deadline", "byte_cap", "verifier_unreachable", "lapsed_before_dial", "interrupted", "internal_error"] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];
/** End reasons of a `closed` session: the stream was attached and then ended. */
export const SESSION_CLOSED_REASONS: readonly SessionEndReason[] = ["peer_closed", "verifier_closed", "idle_timeout", "deadline", "byte_cap"];
/** End reasons of a `failed` session. */
export const SESSION_FAILED_REASONS: readonly SessionEndReason[] = ["verifier_unreachable", "lapsed_before_dial", "interrupted", "internal_error"];

export interface VerifierSessionView {
  readonly version: typeof SESSION_VIEW_VERSION;
  readonly paymentId: string;
  readonly nonce: string;
  readonly finalOrderSha256: string;
  readonly state: VerifierSessionState;
  /** ms since epoch, as are the two below; `createdAtMs <= attachedAtMs <= endedAtMs`. */
  readonly createdAtMs: number;
  readonly attachedAtMs?: number;
  readonly endedAtMs?: number;
  /** Bytes forwarded to the other leg; terminal states only, never for `interrupted`. */
  readonly bytes?: { readonly toVerifier: number; readonly fromVerifier: number };
  readonly end?: { readonly reason: SessionEndReason };
  readonly witness: { readonly origin: string; readonly routerRecipient: string };
}

// ---------------------------------------------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------------------------------------------

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;
const FORBIDDEN_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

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

/**
 * The bound applied to a JSON value before any field is read (3.5). Rule: containers nest at most
 * `MAX_SESSION_JSON_DEPTH` deep (a scalar is depth 0, `{}` and `[]` are depth 1), every object is a plain one, and no
 * object anywhere has a key `__proto__`, `constructor` or `prototype`. The walk stops at the first violation and
 * never descends past the bound.
 */
export function sessionJsonWithinBounds(value: unknown): boolean {
  return withinBounds(value, 0);
}
function withinBounds(value: unknown, depth: number): boolean {
  if (typeof value !== "object" || value === null) return true;
  if (depth >= MAX_SESSION_JSON_DEPTH) return false;
  if (Array.isArray(value)) {
    for (const item of value as readonly unknown[]) {
      if (!withinBounds(item, depth + 1)) return false;
    }
    return true;
  }
  if (!isRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.includes(key)) return false;
    if (!withinBounds(value[key], depth + 1)) return false;
  }
  return true;
}

/** Rule: a payment id usable on the session route (`SESSION_PAYMENT_ID`). */
export function isSessionPathPaymentId(value: unknown): value is string {
  return str(value, SESSION_PAYMENT_ID);
}

/** The request target of both the attach and the view read. Rule: only a routable payment id (throws otherwise). */
export function sessionPath(paymentId: string): string {
  if (!isSessionPathPaymentId(paymentId)) throw new WitnessFormatError("payment_id");
  return `${SESSION_PATH_PREFIX}${paymentId}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Signing text 3.1: EIP-191 personal_sign over UTF-8, `key: value` lines joined by "\n", no trailing newline
// ---------------------------------------------------------------------------------------------------------------

/**
 * The 3.1 text. Rule: eight lines — the header, then `witness`, `payment`, `order`, `intent sha256`,
 * `final order sha256`, `nonce`, `expires` as `key: value` — joined by a single "\n", with no trailing newline and no
 * carriage return. `expires` is ms since epoch. Every value is validated first (throws `WitnessFormatError`), so no
 * value can add or split a line.
 */
export function sessionRequestText(fields: { witnessOrigin: string; paymentId: string; orderId: string; intentSha256: string; finalOrderSha256: string; nonce: string; expiresAtMs: number }): string {
  if (!isWitnessOrigin(fields.witnessOrigin)) throw new WitnessFormatError("witness_origin");
  if (!str(fields.paymentId, ID_PATTERN)) throw new WitnessFormatError("payment_id");
  if (!str(fields.orderId, ORDER_ID_PATTERN)) throw new WitnessFormatError("order_id");
  if (!str(fields.intentSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("intent_sha256");
  if (!str(fields.finalOrderSha256, SHA256_HEX_PATTERN)) throw new WitnessFormatError("final_order_sha256");
  if (!str(fields.nonce, HEX32_PATTERN)) throw new WitnessFormatError("nonce");
  if (!isTime(fields.expiresAtMs)) throw new WitnessFormatError("expires");
  const rows: readonly (readonly [string, string])[] = [
    ["witness", fields.witnessOrigin],
    ["payment", fields.paymentId],
    ["order", fields.orderId],
    ["intent sha256", fields.intentSha256],
    ["final order sha256", fields.finalOrderSha256],
    ["nonce", fields.nonce],
    ["expires", String(fields.expiresAtMs)],
  ];
  for (const [, value] of rows) {
    // Every value passed a pattern without whitespace or control characters; this is a second guard.
    if (value.length === 0 || !/^[\x21-\x7e]+$/.test(value)) throw new WitnessFormatError("text_value");
  }
  return [SESSION_TEXT_HEADER, ...rows.map(([key, value]) => `${key}: ${value}`)].join("\n");
}

/**
 * The gateway's form of the 3.1 text (4.2 step 9). Rule: every field comes from the parsed request except the witness
 * origin, which is the gateway's own; the request cannot name the origin it is checked against.
 */
export function sessionRequestTextOf(request: VerifierSessionRequest, witnessOrigin: string): string {
  return sessionRequestText({
    witnessOrigin,
    paymentId: request.paymentId,
    orderId: request.orderId,
    intentSha256: request.intentSha256,
    finalOrderSha256: request.finalOrderSha256,
    nonce: request.nonce,
    expiresAtMs: request.expiresAtMs,
  });
}

/** 4.2 step 5. Rule: both in ms; the expiry is strictly in the future and at most `MAX_SESSION_SIGNATURE_AHEAD_MS` ahead. */
export function sessionSignatureFresh(expiresAtMs: number, nowMs: number): boolean {
  return isTime(expiresAtMs) && typeof nowMs === "number" && Number.isSafeInteger(nowMs) && expiresAtMs > nowMs && expiresAtMs - nowMs <= MAX_SESSION_SIGNATURE_AHEAD_MS;
}

// ---------------------------------------------------------------------------------------------------------------
// Session request: object, header encoding (3.2)
// ---------------------------------------------------------------------------------------------------------------

/** A parse result that also says which rule refused; `detail` is for tests and logs and never carries a value. */
export type DetailedSessionRequest = Parsed<VerifierSessionRequest> & { readonly detail?: string };
const REQUEST_KEYS = ["version", "paymentId", "orderId", "intentSha256", "finalOrderSha256", "nonce", "expiresAtMs", "payerSignature"] as const;

/**
 * The request object. Rule: exactly the eight keys (so no request can carry a Verifier address, port, host or
 * deadline), each with the field pattern of 7.3 (`nonce` as `idempotencyKey`). Every failure is
 * `session_request_invalid`.
 */
export function parseVerifierSessionRequest(value: unknown): DetailedSessionRequest {
  const bad = (detail: string) => ({ ok: false as const, reason: "session_request_invalid", detail });
  if (!sessionJsonWithinBounds(value)) return bad("bounds");
  if (!isRecord(value) || !exactKeys(value, REQUEST_KEYS)) return bad("shape");
  if (value["version"] !== SESSION_REQUEST_VERSION) return bad("version");
  if (!str(value["paymentId"], ID_PATTERN)) return bad("payment_id");
  if (!str(value["orderId"], ORDER_ID_PATTERN)) return bad("order_id");
  if (!str(value["intentSha256"], SHA256_HEX_PATTERN)) return bad("intent_sha256");
  if (!str(value["finalOrderSha256"], SHA256_HEX_PATTERN)) return bad("final_order_sha256");
  if (!str(value["nonce"], HEX32_PATTERN)) return bad("nonce");
  if (!isTime(value["expiresAtMs"])) return bad("expires");
  if (!isSignatureHex(value["payerSignature"])) return bad("payer_signature");
  return {
    ok: true,
    value: {
      version: SESSION_REQUEST_VERSION,
      paymentId: value["paymentId"],
      orderId: value["orderId"],
      intentSha256: value["intentSha256"],
      finalOrderSha256: value["finalOrderSha256"],
      nonce: value["nonce"],
      expiresAtMs: value["expiresAtMs"],
      payerSignature: value["payerSignature"],
    },
  };
}

/**
 * The `x-subetha-session-request` value. Rule: unpadded base64url (RFC 4648 section 5) of the UTF-8 bytes of
 * `canonicalJson(request)`, at most `MAX_SESSION_REQUEST_CHARS` characters. The request is validated first and its
 * `paymentId` must be routable (throws `WitnessFormatError` otherwise).
 */
export function encodeSessionRequest(request: VerifierSessionRequest): string {
  const parsed = parseVerifierSessionRequest(request);
  if (!parsed.ok) throw new WitnessFormatError(parsed.detail ?? parsed.reason);
  if (!isSessionPathPaymentId(parsed.value.paymentId)) throw new WitnessFormatError("payment_id");
  const encoded = Buffer.from(canonicalJson(parsed.value), "utf8").toString("base64url");
  if (encoded.length > MAX_SESSION_REQUEST_CHARS) throw new WitnessFormatError("session_request_too_long");
  return encoded;
}

/**
 * Strict decoding of the header value, with the rule that refused (see `decodeSessionRequest`). Rules, in this
 * order: a string of 1 to 1,024 characters of the base64url alphabet (no padding, no `+`, `/` or whitespace); it
 * re-encodes to itself (one spelling per byte string); the bytes are valid UTF-8 and JSON; the value is within the
 * JSON bounds; the bytes equal `canonicalJson` of the parsed value byte for byte (no whitespace, no other key order,
 * no duplicate key, no float); the object passes `parseVerifierSessionRequest`; and its `paymentId` equals the path's
 * `{paymentId}`, which must itself be routable.
 */
export function decodeSessionRequestDetailed(headerValue: unknown, pathPaymentId: string): DetailedSessionRequest {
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
  const parsed = parseVerifierSessionRequest(value);
  if (!parsed.ok) return parsed;
  if (!isSessionPathPaymentId(pathPaymentId) || parsed.value.paymentId !== pathPaymentId) return bad("payment_id_mismatch");
  return parsed;
}

/**
 * Strict decoding of the `x-subetha-session-request` value (3.2). Every failure is the one fixed reason
 * `session_request_invalid`; the rules are those of `decodeSessionRequestDetailed`.
 */
export function decodeSessionRequest(headerValue: unknown, pathPaymentId: string): Parsed<VerifierSessionRequest> {
  const decoded = decodeSessionRequestDetailed(headerValue, pathPaymentId);
  return decoded.ok ? { ok: true, value: decoded.value } : { ok: false, reason: decoded.reason };
}

// ---------------------------------------------------------------------------------------------------------------
// Request headers: R builds, S classifies (3.2, 3.6)
// ---------------------------------------------------------------------------------------------------------------

export interface SessionCredentials {
  readonly principalId: string;
  readonly token: string;
  readonly ownerKey: string;
}
function credentialHeaders(credentials: SessionCredentials): Record<string, string> {
  if (!str(credentials.principalId, CREDENTIAL) || !str(credentials.token, CREDENTIAL) || !str(credentials.ownerKey, CREDENTIAL)) throw new WitnessFormatError("credentials");
  return { [HEADER_PRINCIPAL]: credentials.principalId, [HEADER_AUTHORIZATION]: `Bearer ${credentials.token}`, [HEADER_OWNER_KEY]: credentials.ownerKey };
}

/**
 * R's headers of the attach request (besides `host`). Rule: exactly one each of `connection: Upgrade`, `upgrade`,
 * the three credential headers and the encoded session request; no `content-length`, no body.
 */
export function attachRequestHeaders(credentials: SessionCredentials, request: VerifierSessionRequest): Record<string, string> {
  return { connection: "Upgrade", upgrade: SESSION_UPGRADE_TOKEN, ...credentialHeaders(credentials), [HEADER_SESSION_REQUEST]: encodeSessionRequest(request) };
}

/** R's headers of the view read (besides `host`). Rule: the three credential headers only — no `upgrade`, no session request. */
export function viewRequestHeaders(credentials: SessionCredentials): Record<string, string> {
  return credentialHeaders(credentials);
}

/** What `classifySessionRequest` answers: the route, or the refusal with its status and fixed code. */
export type SessionRequestRoute =
  | { route: "attach"; paymentId: string }
  | { route: "view"; paymentId: string }
  | { route: "refuse"; status: number; code: SessionError | "not_found" };

/** The headers a request may carry once only (3.2: the six of the table, and `host`). */
const SINGLE_REQUEST_HEADERS: readonly string[] = ["host", "connection", "upgrade", HEADER_PRINCIPAL, HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_SESSION_REQUEST];
/** The headers an answer may carry once only (3.6). */
const SINGLE_RESPONSE_HEADERS: readonly string[] = ["upgrade", "connection", HEADER_SESSION_NONCE, "content-type", "content-length", "retry-after"];

/** A raw header list as Node gives it: names and values alternating, all strings. */
function isRawHeaderList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length % 2 === 0;
}
/** Bytes of the header lines as HTTP/1.1 serializes them (`name: value\r\n`); `undefined` when an entry is not a string. */
function headerLineBytes(list: readonly unknown[]): number | undefined {
  let total = 0;
  for (let index = 0; index < list.length; index += 2) {
    const name = list[index];
    const value = list[index + 1];
    if (typeof name !== "string" || typeof value !== "string") return undefined;
    total += name.length + 2 + value.length + 2;
  }
  return total;
}

/**
 * Design 3.6's fixed precedence for one raw request, as a pure function: the first failure decides. `path` is the raw
 * request target (`req.url`, unparsed), `rawHeaders` the raw header list (`req.rawHeaders`), `headLength` the number
 * of bytes received after the header block (the upgrade `head`; 0 for a plain request). Rules, in this order:
 *
 *  1. only when `allowedHosts` is given: the first `host` is missing or not in the list -> 421 `host_not_allowed`;
 *  2. the path (before any `?`) is not `/v1/verifier-sessions/<SESSION_PAYMENT_ID>`, or the method is not `GET` ->
 *     404 `not_found` (not this route);
 *  3. more than 64 header lines, or more than 8 KiB of request line and header bytes -> 400;
 *  4. a query string; any of the six headers of 3.2 or `host` twice; `content-length` other than `0` or any
 *     `transfer-encoding` -> 400;
 *  5. an `upgrade` other than the token, or a session request without an `upgrade` -> 426 `upgrade_required`; neither
 *     header -> the view read;
 *  6. a credential header missing or malformed -> 401 `unauthorized` (attach and view read alike);
 *  7. attach only: a non-empty head, a `connection` that does not name `upgrade`, or a session request that
 *     `decodeSessionRequest` refuses (the path / body `paymentId` equality included) -> 400.
 *
 * 400 is always `session_request_invalid`. Nothing here authenticates: the credentials are only shaped and the
 * signature is only parsed. The caller decodes the session request again for its fields; admission (4.2 from step 2)
 * follows. A raw header list that is not an even-length list of strings is refused 400.
 */
export function classifySessionRequest(method: string, path: string, rawHeaders: readonly string[], headLength: number, allowedHosts?: readonly string[]): SessionRequestRoute {
  const refuse = (code: SessionError | "not_found"): SessionRequestRoute => ({ route: "refuse", status: code === "not_found" ? 404 : SESSION_ERRORS[code], code });
  const list: readonly unknown[] = isRawHeaderList(rawHeaders) ? rawHeaders : [];
  const wellFormed = isRawHeaderList(rawHeaders);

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
  const paymentId = pathname.startsWith(SESSION_PATH_PREFIX) ? pathname.slice(SESSION_PATH_PREFIX.length) : "";
  if (method !== "GET" || !isSessionPathPaymentId(paymentId)) return refuse("not_found");

  // 3. Bounds, before anything is parsed.
  if (!wellFormed || list.length / 2 > MAX_SESSION_HEADER_LINES) return refuse("session_request_invalid");
  const lineBytes = headerLineBytes(list);
  if (lineBytes === undefined) return refuse("session_request_invalid");
  // Request line (`GET <target> HTTP/1.1\r\n`), the header lines, and the empty line.
  if (method.length + 1 + target.length + 1 + 8 + 2 + lineBytes + 2 > MAX_SESSION_HEADER_BYTES) return refuse("session_request_invalid");

  // 4. Query, duplicates, body.
  if (queryAt !== -1) return refuse("session_request_invalid");
  const seen = new Map<string, string[]>();
  for (let index = 0; index < list.length; index += 2) {
    const key = (list[index] as string).toLowerCase();
    const values = seen.get(key);
    if (values === undefined) seen.set(key, [list[index + 1] as string]);
    else values.push(list[index + 1] as string);
  }
  const one = (name: string): string | undefined => seen.get(name)?.[0];
  for (const name of SINGLE_REQUEST_HEADERS) {
    if ((seen.get(name)?.length ?? 0) > 1) return refuse("session_request_invalid");
  }
  if ((seen.get("content-length") ?? []).some((value) => value !== "0")) return refuse("session_request_invalid");
  if (seen.has("transfer-encoding")) return refuse("session_request_invalid");

  // 5. Upgrade handling.
  const upgrade = one("upgrade");
  const sessionRequestHeader = one(HEADER_SESSION_REQUEST);
  if (upgrade !== undefined && upgrade !== SESSION_UPGRADE_TOKEN) return refuse("upgrade_required");
  if (upgrade === undefined && sessionRequestHeader !== undefined) return refuse("upgrade_required");

  // 6. Credential shapes.
  const authorization = one(HEADER_AUTHORIZATION);
  if (!str(one(HEADER_PRINCIPAL), CREDENTIAL) || !str(one(HEADER_OWNER_KEY), CREDENTIAL)) return refuse("unauthorized");
  if (authorization === undefined || !authorization.startsWith("Bearer ") || !CREDENTIAL.test(authorization.slice("Bearer ".length))) return refuse("unauthorized");

  if (upgrade === undefined) return { route: "view", paymentId };

  // 7. Attach only.
  if (headLength !== 0) return refuse("session_request_invalid");
  const namesUpgrade = (one("connection") ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade");
  if (!namesUpgrade) return refuse("session_request_invalid");
  if (!decodeSessionRequest(sessionRequestHeader, paymentId).ok) return refuse("session_request_invalid");
  return { route: "attach", paymentId };
}

// ---------------------------------------------------------------------------------------------------------------
// Session view (3.3, 3.5)
// ---------------------------------------------------------------------------------------------------------------

/**
 * S's view is untrusted on R's side. Rules (3.5): within the JSON bounds; exact keys; the version; id, nonce and
 * digest patterns; times are safe integers > 0 that do not go back (`createdAtMs <= attachedAtMs <= endedAtMs`);
 * `endedAtMs` and `end` exactly when the state is `closed` or `failed`; a closed reason for `closed`, a failed reason
 * for `failed`; and per state —
 *   `attaching`: neither `attachedAtMs` nor `bytes`;
 *   `attached`: `attachedAtMs`, no `bytes` (live counts are not exposed);
 *   `closed`: `attachedAtMs` and `bytes`;
 *   `failed` `verifier_unreachable` / `lapsed_before_dial`: neither; `internal_error`: both or neither;
 *   `interrupted`: `attachedAtMs` or not, never `bytes`.
 * Byte counts are integers 0 to `MAX_SESSION_BYTES_EACH_WAY`; the witness origin and an EIP-55 Router recipient.
 */
export function parseVerifierSessionView(value: unknown): Parsed<VerifierSessionView> {
  if (!sessionJsonWithinBounds(value)) return fail("view_bounds");
  const keys = ["version", "paymentId", "nonce", "finalOrderSha256", "state", "createdAtMs", "witness"];
  if (!isRecord(value) || !exactKeys(value, keys, ["attachedAtMs", "endedAtMs", "bytes", "end"])) return fail("view_shape");
  if (value["version"] !== SESSION_VIEW_VERSION) return fail("view_version");
  if (!str(value["paymentId"], ID_PATTERN)) return fail("payment_id");
  if (!str(value["nonce"], HEX32_PATTERN)) return fail("nonce");
  if (!str(value["finalOrderSha256"], SHA256_HEX_PATTERN)) return fail("final_order_sha256");
  const rawState = value["state"];
  if (typeof rawState !== "string" || !(VERIFIER_SESSION_STATES as readonly string[]).includes(rawState)) return fail("view_state");
  const state = rawState as VerifierSessionState;

  const createdAtMs = value["createdAtMs"];
  const attachedAtMs = value["attachedAtMs"];
  const endedAtMs = value["endedAtMs"];
  if (!isTime(createdAtMs)) return fail("view_times");
  if (attachedAtMs !== undefined && (!isTime(attachedAtMs) || attachedAtMs < createdAtMs)) return fail("view_times");
  if (endedAtMs !== undefined && (!isTime(endedAtMs) || endedAtMs < createdAtMs || (attachedAtMs !== undefined && endedAtMs < attachedAtMs))) return fail("view_times");

  let end: VerifierSessionView["end"];
  const rawEnd = value["end"];
  const ended = state === "closed" || state === "failed";
  if (ended !== (rawEnd !== undefined)) return fail("view_end");
  if (ended !== (endedAtMs !== undefined)) return fail("view_times");
  if (rawEnd !== undefined) {
    if (!isRecord(rawEnd) || !exactKeys(rawEnd, ["reason"])) return fail("view_end");
    const reason = rawEnd["reason"];
    if (typeof reason !== "string" || !(SESSION_END_REASONS as readonly string[]).includes(reason)) return fail("view_end_reason");
    const allowed = state === "closed" ? SESSION_CLOSED_REASONS : SESSION_FAILED_REASONS;
    if (!(allowed as readonly string[]).includes(reason)) return fail("view_end_reason");
    end = { reason: reason as SessionEndReason };
  }

  let bytes: VerifierSessionView["bytes"];
  const rawBytes = value["bytes"];
  if (rawBytes !== undefined) {
    if (!isRecord(rawBytes) || !exactKeys(rawBytes, ["toVerifier", "fromVerifier"])) return fail("view_bytes");
    if (!isCount(rawBytes["toVerifier"], 0, MAX_SESSION_BYTES_EACH_WAY) || !isCount(rawBytes["fromVerifier"], 0, MAX_SESSION_BYTES_EACH_WAY)) return fail("view_bytes");
    bytes = { toVerifier: rawBytes["toVerifier"], fromVerifier: rawBytes["fromVerifier"] };
  }

  const hasAttached = attachedAtMs !== undefined;
  const hasBytes = bytes !== undefined;
  let combination: boolean;
  if (state === "attaching") combination = !hasAttached && !hasBytes;
  else if (state === "attached") combination = hasAttached && !hasBytes;
  else if (state === "closed") combination = hasAttached && hasBytes;
  else if (end?.reason === "interrupted") combination = !hasBytes;
  else if (end?.reason === "internal_error") combination = hasAttached === hasBytes;
  else combination = !hasAttached && !hasBytes;
  if (!combination) return fail("view_combination");

  const witness = value["witness"];
  if (!isRecord(witness) || !exactKeys(witness, ["origin", "routerRecipient"])) return fail("view_witness");
  if (!isWitnessOrigin(witness["origin"])) return fail("view_witness_origin");
  if (!isChecksumAddress(witness["routerRecipient"])) return fail("view_witness_recipient");

  return {
    ok: true,
    value: {
      version: SESSION_VIEW_VERSION,
      paymentId: value["paymentId"],
      nonce: value["nonce"],
      finalOrderSha256: value["finalOrderSha256"],
      state,
      createdAtMs,
      ...(attachedAtMs === undefined ? {} : { attachedAtMs: attachedAtMs as number }),
      ...(endedAtMs === undefined ? {} : { endedAtMs: endedAtMs as number }),
      ...(bytes === undefined ? {} : { bytes }),
      ...(end === undefined ? {} : { end }),
      witness: { origin: witness["origin"], routerRecipient: witness["routerRecipient"] },
    },
  };
}

/** What R knows of its own request, for the check of 3.6. */
export interface OwnSession {
  readonly paymentId: string;
  readonly nonce: string;
  readonly finalOrderSha256: string;
  readonly witnessOrigin: string;
}

/**
 * 3.6's last condition on a `200` view. Rule: the view names R's own payment id, nonce, final-order digest and
 * witness origin — all four; otherwise the answer is `unknown` to R.
 */
export function sessionViewIsOwn(view: VerifierSessionView, own: OwnSession): boolean {
  return view.paymentId === own.paymentId && view.nonce === own.nonce && view.finalOrderSha256 === own.finalOrderSha256 && view.witness.origin === own.witnessOrigin;
}

// ---------------------------------------------------------------------------------------------------------------
// Responses: 101, view read, error envelopes (3.3, 3.4, 3.6)
// ---------------------------------------------------------------------------------------------------------------

/** Headers of every JSON answer of the route (the `200` view and every error). */
export const SESSION_JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });

/**
 * The exact `101` header block. Rule: the status line, `Connection: Upgrade`, `Upgrade: <token>` and the nonce
 * header, in this order, each ended by CRLF, then one empty line; nothing else, and no byte of the stream before it.
 */
export function switchingProtocolsHead(nonce: string): string {
  if (!str(nonce, HEX32_PATTERN)) throw new WitnessFormatError("nonce");
  return `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${SESSION_UPGRADE_TOKEN}\r\n${HEADER_SESSION_NONCE}: ${nonce}\r\n\r\n`;
}

/** How often each lower-cased name occurs in a raw header list; `undefined` when the list is malformed or over the bounds of 3.5. */
function responseHeaderCounts(rawHeaders: unknown): Map<string, number> | undefined {
  if (!isRawHeaderList(rawHeaders) || rawHeaders.length / 2 > MAX_SESSION_HEADER_LINES) return undefined;
  const lineBytes = headerLineBytes(rawHeaders);
  if (lineBytes === undefined || lineBytes > MAX_SESSION_HEADER_BYTES) return undefined;
  const counts = new Map<string, number>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const key = (rawHeaders[index] as string).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * R's check of a response head before anything in it is used (3.5, 3.6). Rule: the raw header list (`res.rawHeaders`)
 * is an even-length list of strings, of at most 64 lines and 8 KiB, in which none of `upgrade`, `connection`,
 * `x-subetha-session-nonce`, `content-type`, `content-length`, `retry-after` occurs twice. Otherwise the answer is
 * `unknown`.
 */
export function sessionResponseHeadValid(rawHeaders: readonly string[]): boolean {
  const counts = responseHeaderCounts(rawHeaders);
  return counts !== undefined && SINGLE_RESPONSE_HEADERS.every((name) => (counts.get(name) ?? 0) <= 1);
}

/**
 * R's check of an answer to its attach (3.3, 3.6). Rule: status 101; a response head that passes
 * `sessionResponseHeadValid`; all three headers, each occurring exactly once in `rawHeaders` — `connection` the
 * single token `upgrade` (any case), `upgrade` exactly the token, and the nonce header exactly R's own nonce.
 * Anything else is not an attach (`unknown` to R). `headers` has lower-case names (Node's `res.headers`).
 */
export function parseSwitchingProtocols(statusCode: number, headers: Readonly<Record<string, string | string[] | undefined>>, rawHeaders: readonly string[], nonce: string): boolean {
  if (statusCode !== 101 || !str(nonce, HEX32_PATTERN) || !isRecord(headers)) return false;
  const counts = responseHeaderCounts(rawHeaders);
  if (counts === undefined || !SINGLE_RESPONSE_HEADERS.every((name) => (counts.get(name) ?? 0) <= 1)) return false;
  if (counts.get("connection") !== 1 || counts.get("upgrade") !== 1 || counts.get(HEADER_SESSION_NONCE) !== 1) return false;
  const connection = headers["connection"];
  if (typeof connection !== "string" || connection.toLowerCase() !== "upgrade") return false;
  if (headers["upgrade"] !== SESSION_UPGRADE_TOKEN) return false;
  return headers[HEADER_SESSION_NONCE] === nonce;
}

/** The exact `200` body of the view read. Rule: canonical JSON of a view that passes `parseVerifierSessionView` (throws otherwise). */
export function sessionViewBody(view: VerifierSessionView): string {
  const parsed = parseVerifierSessionView(view);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJson(parsed.value);
}

function checkedExtra(code: SessionError, extra: { retryAfterMs?: number; view?: VerifierSessionView }): { retryAfterMs?: number; view?: VerifierSessionView } {
  if (typeof code !== "string" || !Object.hasOwn(SESSION_ERRORS, code)) throw new WitnessFormatError("session_error_code");
  const out: { retryAfterMs?: number; view?: VerifierSessionView } = {};
  if ((SESSION_ERRORS[code] === 429) !== (extra.retryAfterMs !== undefined)) throw new WitnessFormatError("retry_after");
  if (extra.retryAfterMs !== undefined) {
    if (!isCount(extra.retryAfterMs, 1, MAX_RETRY_AFTER_MS)) throw new WitnessFormatError("retry_after");
    out.retryAfterMs = extra.retryAfterMs;
  }
  if ((code === "session_exists") !== (extra.view !== undefined)) throw new WitnessFormatError("session_error_view");
  if (extra.view !== undefined) {
    const parsed = parseVerifierSessionView(extra.view);
    if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
    out.view = parsed.value;
  }
  return out;
}

/**
 * The exact bytes of an error body. Rule: canonical JSON of `{"error":"<code>"}` with exactly these additions —
 * `retryAfterMs` (ms, 1 to 60,000) on the two 429 codes (required there, forbidden elsewhere) and `view` on
 * `session_exists` (required there, forbidden elsewhere). Throws `WitnessFormatError` on any other combination.
 */
export function sessionErrorBody(code: SessionError, extra: { retryAfterMs?: number; view?: VerifierSessionView } = {}): string {
  return canonicalJson({ error: code, ...checkedExtra(code, extra) });
}

/**
 * The headers of an error answer. Rule: `SESSION_JSON_HEADERS`, plus `retry-after` — the same duration in whole
 * seconds, rounded up — on 429, plus `upgrade: <token>` on `426 upgrade_required`. Same argument rules as
 * `sessionErrorBody`.
 */
export function sessionErrorHeaders(code: SessionError, extra: { retryAfterMs?: number; view?: VerifierSessionView } = {}): Record<string, string> {
  const checked = checkedExtra(code, extra);
  return {
    ...SESSION_JSON_HEADERS,
    ...(checked.retryAfterMs === undefined ? {} : { "retry-after": String(Math.ceil(checked.retryAfterMs / 1000)) }),
    ...(code === "upgrade_required" ? { upgrade: SESSION_UPGRADE_TOKEN } : {}),
  };
}

/**
 * R's reading of an error answer (`body` is the parsed JSON). Rule: R acts only on a known code that arrives with its
 * own status and exactly its own additions — `retryAfterMs` (an integer 1 to 60,000) on every 429 and on nothing
 * else, `view` on `session_exists` and on nothing else, no other key; the embedded view must pass
 * `parseVerifierSessionView`. Anything else is `undefined`, and the caller treats the answer as `unknown`.
 */
export function parseSessionError(status: number, body: unknown): { code: SessionError; retryAfterMs?: number; view?: VerifierSessionView } | undefined {
  if (!sessionJsonWithinBounds(body)) return undefined;
  if (!isRecord(body) || !exactKeys(body, ["error"], ["retryAfterMs", "view"])) return undefined;
  const code = body["error"];
  if (typeof code !== "string" || !Object.hasOwn(SESSION_ERRORS, code)) return undefined;
  const known = code as SessionError;
  if (SESSION_ERRORS[known] !== status) return undefined;
  const retryAfterMs = body["retryAfterMs"];
  if ((status === 429) !== (retryAfterMs !== undefined)) return undefined;
  if (retryAfterMs !== undefined && !isCount(retryAfterMs, 1, MAX_RETRY_AFTER_MS)) return undefined;
  const rawView = body["view"];
  if ((known === "session_exists") !== (rawView !== undefined)) return undefined;
  let view: VerifierSessionView | undefined;
  if (rawView !== undefined) {
    const parsed = parseVerifierSessionView(rawView);
    if (!parsed.ok) return undefined;
    view = parsed.value;
  }
  return { code: known, ...(retryAfterMs === undefined ? {} : { retryAfterMs: retryAfterMs as number }), ...(view === undefined ? {} : { view }) };
}

/**
 * A JSON body of an answer, bounded before it is parsed (3.5). Rule: a string or bytes of at most
 * `MAX_SESSION_RESPONSE_BYTES` (as UTF-8), valid UTF-8, valid JSON, within `sessionJsonWithinBounds`. Never throws.
 */
export function parseSessionJson(body: unknown): Parsed<unknown> {
  let text: string;
  if (typeof body === "string") {
    // A string of n UTF-16 units is at least n bytes of UTF-8: refuse on length before measuring.
    if (body.length > MAX_SESSION_RESPONSE_BYTES || Buffer.byteLength(body, "utf8") > MAX_SESSION_RESPONSE_BYTES) return fail("body_too_long");
    text = body;
  } else if (body instanceof Uint8Array) {
    if (body.byteLength > MAX_SESSION_RESPONSE_BYTES) return fail("body_too_long");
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
  return { ok: true, value };
}

/** R's reading of one JSON answer of the route: the view, an error of 3.4, or `unknown`. */
export type SessionAnswer =
  | { readonly answer: "view"; readonly view: VerifierSessionView }
  | { readonly answer: "error"; readonly code: SessionError; readonly retryAfterMs?: number; readonly view?: VerifierSessionView }
  | { readonly answer: "unknown" };

/**
 * 3.6's validation of a JSON answer, before R acts on it. Rules: the response head passes `sessionResponseHeadValid`;
 * `content-type` is exactly `application/json; charset=utf-8`; the body passes `parseSessionJson`; then for `200` a
 * view that passes `parseVerifierSessionView` and `sessionViewIsOwn`, and for any other status an envelope that
 * passes `parseSessionError` with that status — whose embedded view, if any, names R's own payment id and witness
 * origin. Anything else is `unknown`. `headers` has lower-case names (Node's `res.headers`).
 */
export function readSessionAnswer(statusCode: number, headers: Readonly<Record<string, string | string[] | undefined>>, rawHeaders: readonly string[], body: unknown, own: OwnSession): SessionAnswer {
  const unknown: SessionAnswer = { answer: "unknown" };
  if (!isRecord(headers) || !sessionResponseHeadValid(rawHeaders)) return unknown;
  if (headers["content-type"] !== SESSION_JSON_HEADERS["content-type"]) return unknown;
  const json = parseSessionJson(body);
  if (!json.ok) return unknown;
  if (statusCode === 200) {
    const view = parseVerifierSessionView(json.value);
    return view.ok && sessionViewIsOwn(view.value, own) ? { answer: "view", view: view.value } : unknown;
  }
  const error = parseSessionError(statusCode, json.value);
  if (error === undefined) return unknown;
  if (error.view !== undefined && (error.view.paymentId !== own.paymentId || error.view.witness.origin !== own.witnessOrigin)) return unknown;
  return { answer: "error", ...error };
}

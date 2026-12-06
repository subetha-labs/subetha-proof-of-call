/**
 * Witness (design c) shared formats: specs/witness-design.md v1.3, sections 3, 4.3, 4.4, 4.5, 6.1, 7 and 9.
 *
 * Frozen in task T1 (part 2). Every digest and signing text here has a frozen test vector in
 * tests/witness-protocol.test.ts; changing any byte of their output is a protocol change, not a refactor.
 *
 * Pure code: no network, no file system, no clock (callers pass `nowMs`). Parsers are strict: exact keys, bounded
 * sizes, no control characters in any string that can reach a signing text, and they fail closed with a fixed reason
 * code (never echoing the offending value). Builders of signing texts validate every value and throw
 * `WitnessFormatError` rather than produce a text from a value that could break the line structure.
 *
 * Interfaces of other lanes' implementations (`ExecutionTransport`, `RouterFactsPort`, `Scheduler`, `CallPort`) live
 * here too, so that no lane edits another lane's file to obtain them (design 3, 13).
 */

import { createHash } from "node:crypto";

import { ORDER_ID_PATTERN } from "./order-id.js";
import type { AnswerClaim, WorkResult } from "./types.js";
import { validTarget, type Parsed } from "./validate.js";

// ---------------------------------------------------------------------------------------------------------------
// Versions, limits and fixed values
// ---------------------------------------------------------------------------------------------------------------

export const EXEC_SLOT_REQUEST_VERSION = "subetha-exec-slot-v1";
export const EXEC_REQUEST_VERSION = "subetha-exec-request-v1";
export const EXEC_VIEW_VERSION = "subetha-exec-view-v1";
export const HIRE_PROTOCOL = "subetha-hire-v1";
export const HIRE_RECORD_VERSION = "subetha-hire-v1";
export const ENS_CHAIN_ID = 11155111;

/** First line of each signing text. Distinct and none a prefix of another (domain separation, section 7). */
export const ACCEPTANCE_TEXT_HEADER = "SubEtha Proof of Call - task acceptance v1";
export const ANSWER_TEXT_HEADER = "SubEtha Proof of Call - task answer v1";
export const EXECUTION_TEXT_HEADER = "SubEtha witness - execute v1";

/** Gateway request bodies (4.1). */
export const MAX_GATEWAY_BODY_BYTES = 64 * 1024;
/** Ciphertext bundle (3, `ExecutionView.bundle`). */
export const MAX_BUNDLE_BYTES = 256 * 1024;
/** A view carries at most one base64 bundle plus small fields. */
export const MAX_EXEC_VIEW_BYTES = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4 + 16 * 1024;
/** MCP tool payloads between R and W (design 8: response <= 256 KiB). */
export const MAX_WORKER_PAYLOAD_BYTES = 256 * 1024;
/** The payer signature of 7.3 expires at most this far ahead (4.2 step 5). */
export const MAX_EXECUTION_SIGNATURE_AHEAD_MS = 5 * 60_000;
/** An acceptance expires at most this far ahead (7.1). */
export const MAX_ACCEPTANCE_AHEAD_MS = 15 * 60_000;
/** 4.2 step 7. */
export const MIN_SESSION_MS = 30_000;
export const MAX_INSTRUCTION_CHARS = 2000;
export const MAX_API_DESCRIPTION_CHARS = 300;
export const MAX_TASK_APIS = 16;
export const MAX_TASK_CALLS = 16;
/** Supplied text (6.2): the decrypted response cut to 2,000 characters, or a fixed line. */
export const MAX_SUPPLIED_TEXT_CHARS = 2000;
export const MAX_ANSWER_CHARS = 2000;
export const MAX_CLAIMS = 12;
export const MAX_NEXT_ACTION_RETRY_MS = 60_000;
/** Seq numbers: requests per task are bounded by `maxCalls + 4` (K-4). */
export const MAX_SEQ = MAX_TASK_CALLS + 4;
export const PAYMENT_HEADER_NAMES = ["PAYMENT-SIGNATURE", "Authorization"] as const;
export const MAX_PAYMENT_HEADER_VALUE_BYTES = 16 * 1024;
export const FRAMING_GET_PUBLIC = "phase5-get-public-v1";
/** Final order bytes as input (the lab's pretty output included): a fully escaped header value plus the fixed fields. */
export const MAX_FINAL_ORDER_BYTES = 2 * MAX_PAYMENT_HEADER_VALUE_BYTES + 8 * 1024;

/** Gateway request headers (3, `ExecutionRequest`). */
export const HEADER_PRINCIPAL = "x-router-principal";
export const HEADER_AUTHORIZATION = "authorization";
export const HEADER_OWNER_KEY = "x-router-owner-key";

// ---------------------------------------------------------------------------------------------------------------
// Error codes (fixed; never carry a caller's value)
// ---------------------------------------------------------------------------------------------------------------

/** Gateway reason codes of 4.2 (and 4.1, 4.5) with their HTTP status. */
export const GATEWAY_ERRORS = Object.freeze({
  bad_request: 400,
  signature_expired: 400,
  unauthorized: 401,
  payer_mismatch: 403,
  purchase_not_found: 404,
  execution_not_found: 404,
  execution_exists: 409,
  session_exists: 409,
  purchase_not_executable: 409,
  deadline_too_close: 409,
  order_mismatch: 409,
  final_order_mismatch: 409,
  slot_mismatch: 409,
  body_too_large: 413,
  rate_limited: 429,
  no_capacity: 429,
  admission_off: 503,
  final_order_unavailable: 503,
} as const);
export type GatewayError = keyof typeof GATEWAY_ERRORS;

/** Execution failure stages (3, `ExecutionView.failure.stage`). */
export const EXECUTION_FAILURE_STAGES = ["admission", "session", "prove", "interrupted", "deadline"] as const;
export type ExecutionFailureStage = (typeof EXECUTION_FAILURE_STAGES)[number];

/** Hire, worker and verification reason codes used across lanes (6.2, 6.3, 7.2, 9). */
export const HIRE_ERRORS = [
  "worker_not_authenticated",
  "worker_gone",
  "internal_mismatch",
  "mandate_expired",
  "request_limit",
  "idle_timeout",
  "seq_conflict",
  "seq_out_of_order",
  "api_not_allowed",
  "task_conflict",
  "supply_conflict",
  "seq_unknown",
  "supply_timeout",
  "answer_signature_invalid",
  "supplied_results_differ",
  "router_bundle_unbound",
  "session_deadline_passed",
  "not_sponsored",
] as const;
export type HireError = (typeof HIRE_ERRORS)[number];

/** ENS refusals (8). */
export const ENS_ERRORS = [
  "ens_name_invalid",
  "ens_unreachable",
  "ens_unstable",
  "ens_name_not_found",
  "ens_no_agent_context",
  "ens_no_mcp_endpoint",
  "ens_endpoint_not_https",
  "ens_offchain_unsupported",
  "ens_wrong_chain",
] as const;
export type EnsError = (typeof ENS_ERRORS)[number];

/** Thrown by builders on an invalid value. `code` is a fixed word; the value itself is never included. */
export class WitnessFormatError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`witness format: ${code}`);
    this.name = "WitnessFormatError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------------------------------------------

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const API_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DECIMAL_BLOCK = /^(0|[1-9][0-9]{0,19})$/;
const REASON = /^[A-Za-z0-9_:.-]{1,120}$/;
const SIGNATURE = /^0x[0-9a-f]{130}$/;
const ADDRESS_SHAPE = /^0x[0-9a-fA-F]{40}$/;
const VERSION_TAG = /^[A-Za-z0-9._+-]{1,64}$/;
const SLOT_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** 6.1: with the witness transport the quote's request id carries 128 random bits (`dlg-<taskId>-<n>-<32 hex>`). */
const WITNESS_REQUEST_ID = /^dlg-[A-Za-z0-9._-]{1,64}-[1-9][0-9]{0,3}-[0-9a-f]{32}$/;
const STD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** secp256k1 n / 2: signatures must be low-s (no malleable second form). */
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
/** The id and hex patterns, for the other format files of this package (`verifier-session.ts`, requester-executor design 3). */
export { ID as ID_PATTERN, SHA256_HEX as SHA256_HEX_PATTERN, HEX32 as HEX32_PATTERN };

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
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function str(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
/** No lone UTF-16 surrogate: the text has exactly one UTF-8 encoding. */
function wellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}
/** Printable text: newline is the only control character; no C1 controls, line/paragraph separators or lone surrogates. */
export function isPlainText(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length > max || !wellFormed(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).digest("hex");
}

/** Bounded strict JSON body: UTF-8 only (fatal decoding, no BOM), size checked before parsing. */
export function parseJsonBody(bytes: Uint8Array, maxBytes: number): Parsed<unknown> {
  if (bytes.length > maxBytes) return fail("body_too_large");
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return fail("body_bom");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("body_not_utf8");
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return fail("body_not_json");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Keccak-256 and EIP-55 (addresses in signing texts and views are EIP-55, section 7)
// ---------------------------------------------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
/** Rotation offsets indexed x + 5y. */
const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];

function rotl64(value: bigint, by: number): bigint {
  if (by === 0) return value;
  return ((value << BigInt(by)) | (value >> BigInt(64 - by))) & MASK64;
}
function keccakF(state: bigint[]): void {
  const c = new Array<bigint>(5).fill(0n);
  const b = new Array<bigint>(25).fill(0n);
  for (let round = 0; round < 24; round += 1) {
    for (let x = 0; x < 5; x += 1) c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    for (let x = 0; x < 5; x += 1) {
      const d = c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1);
      for (let y = 0; y < 25; y += 5) state[x + y] = state[x + y]! ^ d;
    }
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y]!, KECCAK_ROT[x + 5 * y]!);
    }
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 25; y += 5) state[x + y] = b[x + y]! ^ (~b[((x + 1) % 5) + y]! & MASK64 & b[((x + 2) % 5) + y]!);
    }
    state[0] = state[0]! ^ KECCAK_RC[round]!;
  }
}
/** Keccak-256 (the Ethereum variant: padding 0x01, not SHA3's 0x06). */
export function keccak256(data: Uint8Array): Buffer {
  const rate = 136;
  const padded = Buffer.alloc((Math.floor(data.length / rate) + 1) * rate);
  padded.set(data);
  padded[data.length] = padded[data.length]! ^ 0x01;
  padded[padded.length - 1] = padded[padded.length - 1]! ^ 0x80;
  const state = new Array<bigint>(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let lane = 0; lane < rate / 8; lane += 1) state[lane] = state[lane]! ^ padded.readBigUInt64LE(offset + lane * 8);
    keccakF(state);
  }
  const out = Buffer.alloc(32);
  for (let lane = 0; lane < 4; lane += 1) out.writeBigUInt64LE(state[lane]!, lane * 8);
  return out;
}

/** EIP-55 form of a 20-byte hex address (any case accepted as input). Throws on a malformed address. */
export function toChecksumAddress(address: string): string {
  if (!ADDRESS_SHAPE.test(address)) throw new WitnessFormatError("address");
  const lower = address.slice(2).toLowerCase();
  const hash = keccak256(Buffer.from(lower, "ascii")).toString("hex");
  let out = "0x";
  for (let index = 0; index < 40; index += 1) {
    const char = lower[index]!;
    out += parseInt(hash[index]!, 16) >= 8 ? char.toUpperCase() : char;
  }
  return out;
}
/**
 * Strict: the string must equal its own EIP-55 representation. A lowercase or uppercase spelling of an address whose
 * EIP-55 form is mixed-case is refused (an address whose EIP-55 form happens to be all lowercase is accepted).
 */
export function isChecksumAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS_SHAPE.test(value) && toChecksumAddress(value) === value;
}

/** 65-byte `r || s || v` signature, lowercase hex, v in {27, 28}, low s. Shape only; recovery is lane W/R (viem). */
export function isSignatureHex(value: unknown): value is string {
  if (!str(value, SIGNATURE)) return false;
  const s = BigInt(`0x${value.slice(66, 130)}`);
  const v = value.slice(130);
  return s > 0n && s <= SECP256K1_HALF_N && BigInt(`0x${value.slice(2, 66)}`) > 0n && (v === "1b" || v === "1c");
}

// ---------------------------------------------------------------------------------------------------------------
// Names, origins and endpoints
// ---------------------------------------------------------------------------------------------------------------

/**
 * ENS names accepted by the protocol: the ASCII subset that ENSIP-15 normalization leaves unchanged — lowercase
 * labels of `a-z`, `0-9` and `-`, no leading or trailing hyphen, no `--` in the third and fourth positions, ending in
 * `.eth`, at least two labels, at most 255 characters. Stricter than ENSIP-15 (T1 part 2 notes): a non-ASCII name is
 * refused as `ens_name_invalid` rather than normalized by this package.
 */
export function isEnsName(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 255 || !value.endsWith(".eth")) return false;
  const labels = value.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) && label.slice(2, 4) !== "--");
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A web origin in its serialized form (`new URL(x).origin === x`): `https://host[:port]`, or `http://` on a loopback
 * host only (an SSH tunnel to the gateway, tests). No path, query, fragment, userinfo or trailing slash.
 */
export function isWitnessOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 300 || !/^[\x21-\x7e]+$/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Requirements N-4: `https:`, port empty or 443, no userinfo, at most 300 characters; visible ASCII only. */
export function isAgentEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 300 || !/^[\x21-\x7e]+$/.test(value) || !value.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" && url.hostname !== "" && !value.includes("#");
}

/** 7.1 `requester`: R's payer address (EIP-55) or `sponsored:<live origin>` (https only). */
export function isRequesterId(value: unknown): value is string {
  if (isChecksumAddress(value)) return true;
  if (typeof value !== "string" || !value.startsWith("sponsored:")) return false;
  const origin = value.slice("sponsored:".length);
  return isWitnessOrigin(origin) && origin.startsWith("https://");
}

/** 6.1: the witness transport's quote request id, 128 random bits. */
export function witnessRequestId(taskId: string, callNumber: number, random16: Uint8Array): string {
  if (random16.length !== 16) throw new WitnessFormatError("random16");
  const id = `dlg-${taskId}-${callNumber}-${Buffer.from(random16).toString("hex")}`;
  if (!WITNESS_REQUEST_ID.test(id) || !ID.test(taskId) || !Number.isSafeInteger(callNumber)) throw new WitnessFormatError("request_id");
  return id;
}
export function isWitnessRequestId(value: unknown): value is string {
  return str(value, WITNESS_REQUEST_ID);
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical JSON (section 7): keys sorted by UTF-16 code units, no whitespace, JSON.stringify escaping, integers only
// ---------------------------------------------------------------------------------------------------------------

function canonicalInto(value: unknown, depth: number, out: string[]): void {
  if (depth > 32) throw new WitnessFormatError("canonical_depth");
  if (value === null) {
    out.push("null");
  } else if (typeof value === "boolean") {
    out.push(value ? "true" : "false");
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new WitnessFormatError("canonical_number");
    out.push(String(value));
  } else if (typeof value === "string") {
    if (!wellFormed(value)) throw new WitnessFormatError("canonical_string");
    out.push(JSON.stringify(value));
  } else if (Array.isArray(value)) {
    out.push("[");
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new WitnessFormatError("canonical_sparse_array");
      if (index > 0) out.push(",");
      canonicalInto(value[index], depth + 1, out);
    }
    out.push("]");
  } else if (isRecord(value)) {
    // Default sort compares UTF-16 code units, as section 7 requires.
    const keys = Object.keys(value).sort();
    out.push("{");
    keys.forEach((key, index) => {
      const item = value[key];
      if (item === undefined) throw new WitnessFormatError("canonical_undefined");
      if (!wellFormed(key)) throw new WitnessFormatError("canonical_string");
      if (index > 0) out.push(",");
      out.push(JSON.stringify(key), ":");
      canonicalInto(item, depth + 1, out);
    });
    out.push("}");
  } else {
    throw new WitnessFormatError("canonical_type");
  }
}
/** Canonical JSON text of section 7. Throws on floats, unsafe integers, -0, undefined, non-plain objects, lone surrogates. */
export function canonicalJson(value: unknown): string {
  const out: string[] = [];
  canonicalInto(value, 0, out);
  return out.join("");
}
export function canonicalJsonSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

// ---------------------------------------------------------------------------------------------------------------
// R <-> W formats (section 3)
// ---------------------------------------------------------------------------------------------------------------

/** Exactly the 7.1 lines except "task sha256", which is derived from `TaskBody`. */
export interface HireBinding {
  readonly protocol: typeof HIRE_PROTOCOL;
  readonly ensChainId: typeof ENS_CHAIN_ID;
  readonly ensName: string;
  readonly ensBlock: string;
  readonly endpoint: string;
  readonly requester: string;
  readonly taskId: string;
  readonly mandateSha256: string;
  readonly nonce: string;
  readonly expiresAtMs: number;
}

/** The object whose canonical JSON is hashed as "task sha256"; contains no digest. */
export interface TaskBody {
  readonly taskId: string;
  readonly instruction: string;
  /** No host, path or amount. */
  readonly apis: readonly { readonly id: string; readonly description: string }[];
  readonly maxCalls: number;
}

export interface AcceptTaskInput {
  readonly hire: HireBinding;
  readonly task: TaskBody;
  /** 32 random bytes, lowercase hex. */
  readonly taskSecret: string;
}
export type AcceptTaskOutput = { readonly accepted: true; readonly signer: string; readonly signature: string } | { readonly accepted: false; readonly reason: string };

export type NextAction = { readonly kind: "call"; readonly seq: number; readonly apiId: string } | { readonly kind: "waiting"; readonly retryAfterMs: number } | { readonly kind: "done" };

export type SupplyOutcome = "verified" | "not_verified" | "refused" | "failed";
export interface SupplyResultInput {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
  readonly outcome: SupplyOutcome;
  readonly callNumber?: number;
  /** The exact sanitized text W receives (the response, or a refusal explanation). */
  readonly text?: string;
  /** sha256 of `text` exactly as sent (UTF-8). */
  readonly textSha256?: string;
  readonly reason?: string;
}

export interface WorkerResult {
  readonly taskId: string;
  readonly answer: string;
  readonly claims: readonly AnswerClaim[];
  readonly signer: string;
  readonly signature: string;
}

export function parseHireBinding(value: unknown): Parsed<HireBinding> {
  const keys = ["protocol", "ensChainId", "ensName", "ensBlock", "endpoint", "requester", "taskId", "mandateSha256", "nonce", "expiresAtMs"];
  if (!isRecord(value) || !exactKeys(value, keys)) return fail("hire_shape");
  if (value["protocol"] !== HIRE_PROTOCOL) return fail("hire_protocol");
  if (value["ensChainId"] !== ENS_CHAIN_ID) return fail("hire_chain");
  if (!isEnsName(value["ensName"])) return fail("ens_name_invalid");
  if (!str(value["ensBlock"], DECIMAL_BLOCK)) return fail("hire_block");
  if (!isAgentEndpoint(value["endpoint"])) return fail("hire_endpoint");
  if (!isRequesterId(value["requester"])) return fail("hire_requester");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!str(value["mandateSha256"], SHA256_HEX)) return fail("hire_mandate_sha256");
  if (!str(value["nonce"], HEX32)) return fail("hire_nonce");
  if (!isTime(value["expiresAtMs"])) return fail("hire_expires");
  return {
    ok: true,
    value: {
      protocol: HIRE_PROTOCOL,
      ensChainId: ENS_CHAIN_ID,
      ensName: value["ensName"],
      ensBlock: value["ensBlock"],
      endpoint: value["endpoint"],
      requester: value["requester"],
      taskId: value["taskId"],
      mandateSha256: value["mandateSha256"],
      nonce: value["nonce"],
      expiresAtMs: value["expiresAtMs"],
    },
  };
}

export function parseTaskBody(value: unknown): Parsed<TaskBody> {
  if (!isRecord(value) || !exactKeys(value, ["taskId", "instruction", "apis", "maxCalls"])) return fail("task_body_shape");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!isPlainText(value["instruction"], MAX_INSTRUCTION_CHARS) || value["instruction"].trim().length === 0) return fail("instruction");
  if (!isCount(value["maxCalls"], 1, MAX_TASK_CALLS)) return fail("max_calls");
  const raw = value["apis"];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TASK_APIS) return fail("apis_empty_or_too_many");
  const apis: { id: string; description: string }[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "description"])) return fail("task_api_shape");
    if (!str(entry["id"], API_ID)) return fail("task_api_id");
    if (!isPlainText(entry["description"], MAX_API_DESCRIPTION_CHARS)) return fail("task_api_description");
    if (apis.some((other) => other.id === entry["id"])) return fail("task_api_duplicate");
    apis.push({ id: entry["id"], description: entry["description"] });
  }
  return { ok: true, value: { taskId: value["taskId"], instruction: value["instruction"], apis, maxCalls: value["maxCalls"] } };
}

export function parseAcceptTaskInput(value: unknown): Parsed<AcceptTaskInput> {
  if (!isRecord(value) || !exactKeys(value, ["hire", "task", "taskSecret"])) return fail("accept_shape");
  const hire = parseHireBinding(value["hire"]);
  if (!hire.ok) return hire;
  const task = parseTaskBody(value["task"]);
  if (!task.ok) return task;
  if (hire.value.taskId !== task.value.taskId) return fail("task_id_mismatch");
  if (!str(value["taskSecret"], HEX64)) return fail("task_secret");
  return { ok: true, value: { hire: hire.value, task: task.value, taskSecret: value["taskSecret"] } };
}

export function parseAcceptTaskOutput(value: unknown): Parsed<AcceptTaskOutput> {
  if (!isRecord(value)) return fail("accept_output_shape");
  if (value["accepted"] === true) {
    if (!exactKeys(value, ["accepted", "signer", "signature"])) return fail("accept_output_shape");
    if (!isChecksumAddress(value["signer"])) return fail("signer");
    if (!isSignatureHex(value["signature"])) return fail("signature");
    return { ok: true, value: { accepted: true, signer: value["signer"], signature: value["signature"] } };
  }
  if (value["accepted"] === false) {
    if (!exactKeys(value, ["accepted", "reason"])) return fail("accept_output_shape");
    if (!str(value["reason"], REASON)) return fail("reason");
    return { ok: true, value: { accepted: false, reason: value["reason"] } };
  }
  return fail("accept_output_shape");
}

export function parseNextAction(value: unknown): Parsed<NextAction> {
  if (!isRecord(value)) return fail("next_action_shape");
  switch (value["kind"]) {
    case "call":
      if (!exactKeys(value, ["kind", "seq", "apiId"])) return fail("next_action_shape");
      if (!isCount(value["seq"], 1, MAX_SEQ)) return fail("seq");
      if (!str(value["apiId"], API_ID)) return fail("api_id");
      return { ok: true, value: { kind: "call", seq: value["seq"], apiId: value["apiId"] } };
    case "waiting":
      if (!exactKeys(value, ["kind", "retryAfterMs"])) return fail("next_action_shape");
      if (!isCount(value["retryAfterMs"], 0, MAX_NEXT_ACTION_RETRY_MS)) return fail("retry_after");
      return { ok: true, value: { kind: "waiting", retryAfterMs: value["retryAfterMs"] } };
    case "done":
      if (!exactKeys(value, ["kind"])) return fail("next_action_shape");
      return { ok: true, value: { kind: "done" } };
    default:
      return fail("next_action_kind");
  }
}

/**
 * Outcome rules (stricter reading, T1 part 2 notes): `text` and `textSha256` come together, and the digest must equal
 * sha256 of the text; `verified` needs `callNumber` and `text` and has no `reason`; `not_verified` needs `callNumber`
 * and `reason`; `refused` and `failed` need `reason`.
 */
export function parseSupplyResultInput(value: unknown): Parsed<SupplyResultInput> {
  if (!isRecord(value) || !exactKeys(value, ["taskId", "taskSecret", "seq", "outcome"], ["callNumber", "text", "textSha256", "reason"])) return fail("supply_shape");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!str(value["taskSecret"], HEX64)) return fail("task_secret");
  if (!isCount(value["seq"], 1, MAX_SEQ)) return fail("seq");
  const outcome = value["outcome"];
  if (outcome !== "verified" && outcome !== "not_verified" && outcome !== "refused" && outcome !== "failed") return fail("outcome");
  const callNumber = value["callNumber"];
  if (callNumber !== undefined && !isCount(callNumber, 1, 1000)) return fail("call_number");
  const text = value["text"];
  const textSha256 = value["textSha256"];
  if (text !== undefined && !isPlainText(text, MAX_SUPPLIED_TEXT_CHARS)) return fail("text");
  if (textSha256 !== undefined && !str(textSha256, SHA256_HEX)) return fail("text_sha256");
  if ((text === undefined) !== (textSha256 === undefined)) return fail("text_digest_pairing");
  if (text !== undefined && sha256Hex(text) !== textSha256) return fail("text_sha256_mismatch");
  const reason = value["reason"];
  if (reason !== undefined && !str(reason, REASON)) return fail("reason");
  if (outcome === "verified" && (callNumber === undefined || text === undefined || reason !== undefined)) return fail("verified_fields");
  if (outcome === "not_verified" && (callNumber === undefined || reason === undefined)) return fail("not_verified_fields");
  if ((outcome === "refused" || outcome === "failed") && reason === undefined) return fail("reason_required");
  return {
    ok: true,
    value: {
      taskId: value["taskId"],
      taskSecret: value["taskSecret"],
      seq: value["seq"],
      outcome,
      ...(callNumber === undefined ? {} : { callNumber: callNumber as number }),
      ...(text === undefined ? {} : { text: text as string, textSha256: textSha256 as string }),
      ...(reason === undefined ? {} : { reason: reason as string }),
    },
  };
}

function parseClaims(raw: unknown): Parsed<AnswerClaim[]> {
  if (!Array.isArray(raw) || raw.length > MAX_CLAIMS) return fail("claims_too_many");
  const claims: AnswerClaim[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !exactKeys(entry, ["text", "callNumber", "quote"])) return fail("claim_shape");
    if (!isPlainText(entry["text"], 400) || entry["text"].length === 0) return fail("claim_text");
    if (!isCount(entry["callNumber"], 1, 1000)) return fail("claim_call_number");
    if (!isPlainText(entry["quote"], 200) || entry["quote"].trim().length === 0 || entry["quote"].includes("\n")) return fail("claim_quote");
    claims.push({ text: entry["text"], callNumber: entry["callNumber"], quote: entry["quote"] });
  }
  return { ok: true, value: claims };
}

/** W's final result. Untrusted: the signer is parsed but never trusted (the verifier uses the resolved address). */
export function parseWorkerResult(value: unknown): Parsed<WorkerResult> {
  if (!isRecord(value) || !exactKeys(value, ["taskId", "answer", "claims", "signer", "signature"])) return fail("result_shape");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!isPlainText(value["answer"], MAX_ANSWER_CHARS)) return fail("answer_text");
  const claims = parseClaims(value["claims"]);
  if (!claims.ok) return claims;
  if (!isChecksumAddress(value["signer"])) return fail("signer");
  if (!isSignatureHex(value["signature"])) return fail("signature");
  return { ok: true, value: { taskId: value["taskId"], answer: value["answer"], claims: claims.value, signer: value["signer"], signature: value["signature"] } };
}

// ---------------------------------------------------------------------------------------------------------------
// Digests of sections 7.1 and 7.2
// ---------------------------------------------------------------------------------------------------------------

/** "task sha256": sha256 of the canonical JSON of the (validated) `TaskBody`. */
export function taskSha256(task: TaskBody): string {
  const parsed = parseTaskBody(task);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}
/** "mandate sha256": sha256 of R's `mandate.json` bytes exactly as stored (no re-serialization). */
export function mandateSha256(mandateFileBytes: Uint8Array): string {
  return sha256Hex(mandateFileBytes);
}
/** "answer sha256": sha256 of the answer's UTF-8 bytes. */
export function answerSha256(answer: string): string {
  if (!wellFormed(answer)) throw new WitnessFormatError("answer_text");
  return sha256Hex(answer);
}
/** "claims sha256": sha256 of the canonical JSON of the claims array (each claim `{callNumber, quote, text}`). */
export function claimsSha256(claims: readonly AnswerClaim[]): string {
  const parsed = parseClaims(claims);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

/** One supplied result as both sides record it (6.2, 7.2). */
export interface SuppliedEntry {
  readonly seq: number;
  readonly outcome: SupplyOutcome;
  readonly callNumber?: number;
  readonly textSha256?: string;
}
/**
 * "supplied sha256": canonical JSON of `[[seq, outcome, callNumber|null, textSha256|null], ...]` in seq order. The
 * entries must already be in strictly increasing seq order (no duplicates); anything else throws (fail closed).
 */
export function suppliedSha256(entries: readonly SuppliedEntry[]): string {
  if (!Array.isArray(entries) || entries.length > MAX_SEQ) throw new WitnessFormatError("supplied_entries");
  let last = 0;
  const rows = entries.map((entry) => {
    if (!isRecord(entry) || !exactKeys(entry, ["seq", "outcome"], ["callNumber", "textSha256"])) throw new WitnessFormatError("supplied_shape");
    if (!isCount(entry.seq, 1, MAX_SEQ) || entry.seq <= last) throw new WitnessFormatError("supplied_order");
    last = entry.seq;
    if (!(["verified", "not_verified", "refused", "failed"] as unknown[]).includes(entry.outcome)) throw new WitnessFormatError("supplied_outcome");
    if (entry.callNumber !== undefined && !isCount(entry.callNumber, 1, 1000)) throw new WitnessFormatError("supplied_call_number");
    if (entry.textSha256 !== undefined && !str(entry.textSha256, SHA256_HEX)) throw new WitnessFormatError("supplied_text_sha256");
    return [entry.seq, entry.outcome, entry.callNumber ?? null, entry.textSha256 ?? null];
  });
  return canonicalJsonSha256(rows);
}
/**
 * 6.2 supplied text of a verified call: the decrypted response decoded as UTF-8, cut to 2,000 UTF-16 units without
 * splitting a surrogate pair, and every control character (other than newline), C1 control, line or paragraph
 * separator, U+FFFD and lone surrogate replaced by a space. This is `responseTextOf`'s rule (agents/worker/src/agent.ts)
 * made surrogate-safe at the cut, so its output always passes `parseSupplyResultInput` (T1 part 2 review).
 */
export function suppliedTextOf(response: Uint8Array): string {
  let cut = Buffer.from(response).toString("utf8");
  if (cut.length > MAX_SUPPLIED_TEXT_CHARS) {
    let end = MAX_SUPPLIED_TEXT_CHARS;
    const last = cut.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    cut = cut.slice(0, end);
  }
  let out = "";
  for (const char of cut) {
    const code = char.codePointAt(0)!;
    const bad = (code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfffd || (code >= 0xd800 && code <= 0xdfff);
    out += bad ? " " : char;
  }
  return out;
}

/** The supplied entry of a supply payload (what both sides keep after `supply_result` is acknowledged). */
export function suppliedEntryOf(input: SupplyResultInput): SuppliedEntry {
  return {
    seq: input.seq,
    outcome: input.outcome,
    ...(input.callNumber === undefined ? {} : { callNumber: input.callNumber }),
    ...(input.textSha256 === undefined ? {} : { textSha256: input.textSha256 }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Signing texts (section 7): EIP-191 personal_sign over UTF-8, `key: value` lines, `\n`, no trailing newline
// ---------------------------------------------------------------------------------------------------------------

function lines(header: string, rows: readonly (readonly [string, string])[]): string {
  for (const [, value] of rows) {
    // Every value was validated by a pattern without whitespace or control characters; this is a second guard.
    if (value.length === 0 || !/^[\x21-\x7e]+$/.test(value)) throw new WitnessFormatError("text_value");
  }
  return [header, ...rows.map(([key, value]) => `${key}: ${value}`)].join("\n");
}

/** 7.1. Validates both inputs and that `hire.taskId` equals `task.taskId`. */
export function acceptanceText(hire: HireBinding, task: TaskBody): string {
  const parsedHire = parseHireBinding(hire);
  if (!parsedHire.ok) throw new WitnessFormatError(parsedHire.reason);
  const parsedTask = parseTaskBody(task);
  if (!parsedTask.ok) throw new WitnessFormatError(parsedTask.reason);
  const h = parsedHire.value;
  if (h.taskId !== parsedTask.value.taskId) throw new WitnessFormatError("task_id_mismatch");
  return lines(ACCEPTANCE_TEXT_HEADER, [
    ["ens chain", String(h.ensChainId)],
    ["ens name", h.ensName],
    ["ens block", h.ensBlock],
    ["endpoint", h.endpoint],
    ["requester", h.requester],
    ["task", h.taskId],
    ["mandate sha256", h.mandateSha256],
    ["task sha256", canonicalJsonSha256(parsedTask.value)],
    ["nonce", h.nonce],
    ["expires", String(h.expiresAtMs)],
  ]);
}

export function acceptanceSha256(text: string): string {
  if (!text.startsWith(`${ACCEPTANCE_TEXT_HEADER}\n`)) throw new WitnessFormatError("acceptance_text");
  return sha256Hex(text);
}

/**
 * W's sign conditions of 7.1: `endpoint` is W's own configured endpoint, `ens name` is one of its configured names,
 * the task ids agree (checked by the parser), and the expiry is in the future and at most 15 minutes ahead.
 * Returns the text to sign.
 */
export function acceptanceSignable(input: unknown, own: { readonly endpoint: string; readonly ensNames: readonly string[] }, nowMs: number): Parsed<{ readonly input: AcceptTaskInput; readonly text: string }> {
  const parsed = parseAcceptTaskInput(input);
  if (!parsed.ok) return parsed;
  const { hire } = parsed.value;
  if (hire.endpoint !== own.endpoint) return fail("endpoint_not_mine");
  if (!own.ensNames.includes(hire.ensName)) return fail("ens_name_not_mine");
  if (!(hire.expiresAtMs > nowMs) || hire.expiresAtMs - nowMs > MAX_ACCEPTANCE_AHEAD_MS) return fail("acceptance_expiry");
  return { ok: true, value: { input: parsed.value, text: acceptanceText(hire, parsed.value.task) } };
}

export interface AnswerDigests {
  readonly acceptanceSha256: string;
  readonly taskId: string;
  readonly answerSha256: string;
  readonly claimsSha256: string;
  readonly suppliedSha256: string;
}
/** 7.2 from its digests. */
export function answerText(digests: AnswerDigests): string {
  for (const key of ["acceptanceSha256", "answerSha256", "claimsSha256", "suppliedSha256"] as const) {
    if (!str(digests[key], SHA256_HEX)) throw new WitnessFormatError(key);
  }
  if (!str(digests.taskId, ID)) throw new WitnessFormatError("task_id");
  return lines(ANSWER_TEXT_HEADER, [
    ["acceptance sha256", digests.acceptanceSha256],
    ["task", digests.taskId],
    ["answer sha256", digests.answerSha256],
    ["claims sha256", digests.claimsSha256],
    ["supplied sha256", digests.suppliedSha256],
  ]);
}
/**
 * 7.2 from the verifier's own records: the acceptance text it verified, the result's answer and claims, and the
 * supplied entries from its own hire record (never from W). The result's `taskId` must equal the acceptance's.
 */
export function answerTextFor(acceptance: string, result: { readonly taskId: string; readonly answer: string; readonly claims: readonly AnswerClaim[] }, supplied: readonly SuppliedEntry[]): string {
  const taskLine = acceptance.split("\n").find((line) => line.startsWith("task: "));
  if (taskLine === undefined || taskLine.slice("task: ".length) !== result.taskId) throw new WitnessFormatError("task_id_mismatch");
  if (!isPlainText(result.answer, MAX_ANSWER_CHARS)) throw new WitnessFormatError("answer_text");
  return answerText({
    acceptanceSha256: acceptanceSha256(acceptance),
    taskId: result.taskId,
    answerSha256: answerSha256(result.answer),
    claimsSha256: claimsSha256(result.claims),
    suppliedSha256: suppliedSha256(supplied),
  });
}

export interface ExecutionTextFields {
  readonly witnessOrigin: string;
  readonly paymentId: string;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly finalOrderSha256: string;
  readonly idempotencyKey: string;
  readonly expiresAtMs: number;
}
/** 7.3. R builds it from its own call record only; the gateway builds it from the request fields and its own origin. */
export function executionRequestText(fields: ExecutionTextFields): string {
  if (!isWitnessOrigin(fields.witnessOrigin)) throw new WitnessFormatError("witness_origin");
  if (!str(fields.paymentId, ID)) throw new WitnessFormatError("payment_id");
  if (!str(fields.orderId, ORDER_ID_PATTERN)) throw new WitnessFormatError("order_id");
  if (!str(fields.intentSha256, SHA256_HEX)) throw new WitnessFormatError("intent_sha256");
  if (!str(fields.finalOrderSha256, SHA256_HEX)) throw new WitnessFormatError("final_order_sha256");
  if (!str(fields.idempotencyKey, HEX32)) throw new WitnessFormatError("idempotency_key");
  if (!isTime(fields.expiresAtMs)) throw new WitnessFormatError("expires");
  return lines(EXECUTION_TEXT_HEADER, [
    ["witness", fields.witnessOrigin],
    ["payment", fields.paymentId],
    ["order", fields.orderId],
    ["intent sha256", fields.intentSha256],
    ["final order sha256", fields.finalOrderSha256],
    ["idempotency", fields.idempotencyKey],
    ["expires", String(fields.expiresAtMs)],
  ]);
}
/** The gateway's form: the text of 4.2 step 9, from the parsed request and the gateway's own origin. */
export function executionRequestTextOf(request: ExecutionRequest, witnessOrigin: string): string {
  return executionRequestText({
    witnessOrigin,
    paymentId: request.paymentId,
    orderId: request.orderId,
    intentSha256: request.intentSha256,
    finalOrderSha256: request.finalOrderSha256,
    idempotencyKey: request.idempotencyKey,
    expiresAtMs: request.expiresAtMs,
  });
}
/** 4.2 step 5: expiry in the future and at most 5 minutes ahead. Used only for new admissions (step 4 comes first). */
export function executionSignatureFresh(expiresAtMs: number, nowMs: number): boolean {
  return isTime(expiresAtMs) && expiresAtMs > nowMs && expiresAtMs - nowMs <= MAX_EXECUTION_SIGNATURE_AHEAD_MS;
}

// ---------------------------------------------------------------------------------------------------------------
// R -> S formats (section 3)
// ---------------------------------------------------------------------------------------------------------------

export interface ExecutionSlotRequest {
  readonly version: typeof EXEC_SLOT_REQUEST_VERSION;
  readonly profileId: string;
  readonly requestId: string;
}
export interface ExecutionSlot {
  readonly slotId: string;
  readonly expiresAtMs: number;
}

export interface ExecutionRequest {
  readonly version: typeof EXEC_REQUEST_VERSION;
  readonly paymentId: string;
  /** 64 hex, task-bound form. */
  readonly orderId: string;
  /** Of the intent bytes R sent with the quote. */
  readonly intentSha256: string;
  /** Of the canonical final-order bytes (4.4). */
  readonly finalOrderSha256: string;
  /** 32 hex, chosen once per call by R and persisted before sending. */
  readonly idempotencyKey: string;
  readonly slotId?: string;
  /** Of the payer signature, at most now + 5 min. */
  readonly expiresAtMs: number;
  /** EIP-191 over the 7.3 text. */
  readonly payerSignature: string;
}

export function parseExecutionSlotRequest(value: unknown): Parsed<ExecutionSlotRequest> {
  if (!isRecord(value) || !exactKeys(value, ["version", "profileId", "requestId"])) return fail("bad_request");
  if (value["version"] !== EXEC_SLOT_REQUEST_VERSION) return fail("bad_request");
  if (!str(value["profileId"], ID)) return fail("bad_request");
  if (!isWitnessRequestId(value["requestId"])) return fail("bad_request");
  return { ok: true, value: { version: EXEC_SLOT_REQUEST_VERSION, profileId: value["profileId"], requestId: value["requestId"] } };
}
export function parseExecutionSlot(value: unknown): Parsed<ExecutionSlot> {
  if (!isRecord(value) || !exactKeys(value, ["slotId", "expiresAtMs"])) return fail("slot_shape");
  if (!str(value["slotId"], SLOT_ID)) return fail("slot_id");
  if (!isTime(value["expiresAtMs"])) return fail("slot_expires");
  return { ok: true, value: { slotId: value["slotId"], expiresAtMs: value["expiresAtMs"] } };
}

/**
 * Strict: unknown keys are refused, so no request can carry a Verifier address, port, host or deadline (X-3). Every
 * failure is `bad_request` (4.2 step 1: fixed reason); `detail` is for the caller's own tests and logs only.
 */
export function parseExecutionRequest(value: unknown): Parsed<ExecutionRequest> & { readonly detail?: string } {
  const bad = (detail: string) => ({ ok: false as const, reason: "bad_request", detail });
  const keys = ["version", "paymentId", "orderId", "intentSha256", "finalOrderSha256", "idempotencyKey", "expiresAtMs", "payerSignature"];
  if (!isRecord(value) || !exactKeys(value, keys, ["slotId"])) return bad("shape");
  if (value["version"] !== EXEC_REQUEST_VERSION) return bad("version");
  if (!str(value["paymentId"], ID)) return bad("payment_id");
  if (!str(value["orderId"], ORDER_ID_PATTERN)) return bad("order_id");
  if (!str(value["intentSha256"], SHA256_HEX)) return bad("intent_sha256");
  if (!str(value["finalOrderSha256"], SHA256_HEX)) return bad("final_order_sha256");
  if (!str(value["idempotencyKey"], HEX32)) return bad("idempotency_key");
  if (value["slotId"] !== undefined && !str(value["slotId"], SLOT_ID)) return bad("slot_id");
  if (!isTime(value["expiresAtMs"])) return bad("expires");
  if (!isSignatureHex(value["payerSignature"])) return bad("payer_signature");
  return {
    ok: true,
    value: {
      version: EXEC_REQUEST_VERSION,
      paymentId: value["paymentId"],
      orderId: value["orderId"],
      intentSha256: value["intentSha256"],
      finalOrderSha256: value["finalOrderSha256"],
      idempotencyKey: value["idempotencyKey"],
      ...(value["slotId"] === undefined ? {} : { slotId: value["slotId"] as string }),
      expiresAtMs: value["expiresAtMs"],
      payerSignature: value["payerSignature"],
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// S -> R: execution view (section 3)
// ---------------------------------------------------------------------------------------------------------------

export const EXECUTION_STATES = ["admitted", "started", "session_done", "proving", "bundle_ready", "failed", "expired"] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];
export const TERMINAL_EXECUTION_STATES: readonly ExecutionState[] = ["bundle_ready", "failed", "expired"];

export type ExecutionBundle =
  | { readonly kept: true; readonly sha256: string; readonly bytes: number; readonly b64: string }
  | { readonly kept: false; readonly sha256: string; readonly bytes: number; readonly evictedAtMs: number };

export interface ExecutionView {
  readonly version: typeof EXEC_VIEW_VERSION;
  readonly paymentId: string;
  readonly state: ExecutionState;
  readonly idempotencyKey: string;
  readonly finalOrderSha256: string;
  readonly createdAtMs: number;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly failure?: { readonly stage: ExecutionFailureStage; readonly reason: string };
  /** Only when state = bundle_ready. */
  readonly bundle?: ExecutionBundle;
  readonly witness: { readonly origin: string; readonly routerRecipient: string; readonly executorVersion: string };
}

/** Standard base64 that re-encodes to itself (one representation per byte string), decoded. */
export function decodeCanonicalBase64(value: unknown, maxBytes: number): Buffer | undefined {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 || !STD_BASE64.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== value) return undefined;
  return bytes;
}

/**
 * S's view is untrusted on R's side. Consistency is checked here: `failure` exactly when failed or expired (expired
 * always with stage `deadline`, failed never), `bundle` exactly when `bundle_ready`, and a kept bundle's base64 must
 * be canonical, decode to `bytes` bytes and hash to `sha256`.
 */
export function parseExecutionView(value: unknown): Parsed<ExecutionView> {
  const keys = ["version", "paymentId", "state", "idempotencyKey", "finalOrderSha256", "createdAtMs", "witness"];
  if (!isRecord(value) || !exactKeys(value, keys, ["startedAtMs", "endedAtMs", "failure", "bundle"])) return fail("view_shape");
  if (value["version"] !== EXEC_VIEW_VERSION) return fail("view_version");
  if (!str(value["paymentId"], ID)) return fail("payment_id");
  const state = value["state"];
  if (typeof state !== "string" || !(EXECUTION_STATES as readonly string[]).includes(state)) return fail("view_state");
  const typedState = state as ExecutionState;
  if (!str(value["idempotencyKey"], HEX32)) return fail("idempotency_key");
  if (!str(value["finalOrderSha256"], SHA256_HEX)) return fail("final_order_sha256");
  if (!isTime(value["createdAtMs"])) return fail("view_times");
  for (const key of ["startedAtMs", "endedAtMs"] as const) {
    if (value[key] !== undefined && (!isTime(value[key]) || value[key] < value["createdAtMs"])) return fail("view_times");
  }
  if (isTime(value["startedAtMs"]) && isTime(value["endedAtMs"]) && value["endedAtMs"] < value["startedAtMs"]) return fail("view_times");

  let failure: ExecutionView["failure"];
  const rawFailure = value["failure"];
  const needsFailure = typedState === "failed" || typedState === "expired";
  if (needsFailure !== (rawFailure !== undefined)) return fail("view_failure");
  if (rawFailure !== undefined) {
    if (!isRecord(rawFailure) || !exactKeys(rawFailure, ["stage", "reason"])) return fail("view_failure");
    const stage = rawFailure["stage"];
    if (typeof stage !== "string" || !(EXECUTION_FAILURE_STAGES as readonly string[]).includes(stage)) return fail("view_failure_stage");
    if ((typedState === "expired") !== (stage === "deadline")) return fail("view_failure_stage");
    if (!str(rawFailure["reason"], REASON)) return fail("view_failure_reason");
    failure = { stage: stage as ExecutionFailureStage, reason: rawFailure["reason"] };
  }

  let bundle: ExecutionBundle | undefined;
  const rawBundle = value["bundle"];
  if ((typedState === "bundle_ready") !== (rawBundle !== undefined)) return fail("view_bundle");
  if (rawBundle !== undefined) {
    if (!isRecord(rawBundle)) return fail("view_bundle");
    if (!str(rawBundle["sha256"], SHA256_HEX) || !isCount(rawBundle["bytes"], 1, MAX_BUNDLE_BYTES)) return fail("view_bundle");
    if (rawBundle["kept"] === true) {
      if (!exactKeys(rawBundle, ["kept", "sha256", "bytes", "b64"])) return fail("view_bundle");
      const bytes = decodeCanonicalBase64(rawBundle["b64"], MAX_BUNDLE_BYTES);
      if (bytes === undefined) return fail("view_bundle_b64");
      if (bytes.length !== rawBundle["bytes"]) return fail("view_bundle_bytes");
      if (sha256Hex(bytes) !== rawBundle["sha256"]) return fail("view_bundle_sha256");
      bundle = { kept: true, sha256: rawBundle["sha256"], bytes: rawBundle["bytes"], b64: rawBundle["b64"] as string };
    } else if (rawBundle["kept"] === false) {
      if (!exactKeys(rawBundle, ["kept", "sha256", "bytes", "evictedAtMs"])) return fail("view_bundle");
      if (!isTime(rawBundle["evictedAtMs"])) return fail("view_bundle");
      bundle = { kept: false, sha256: rawBundle["sha256"], bytes: rawBundle["bytes"], evictedAtMs: rawBundle["evictedAtMs"] };
    } else {
      return fail("view_bundle");
    }
  }

  const witness = value["witness"];
  if (!isRecord(witness) || !exactKeys(witness, ["origin", "routerRecipient", "executorVersion"])) return fail("view_witness");
  if (!isWitnessOrigin(witness["origin"])) return fail("view_witness_origin");
  if (!isChecksumAddress(witness["routerRecipient"])) return fail("view_witness_recipient");
  if (!str(witness["executorVersion"], VERSION_TAG)) return fail("view_witness_version");

  return {
    ok: true,
    value: {
      version: EXEC_VIEW_VERSION,
      paymentId: value["paymentId"],
      state: typedState,
      idempotencyKey: value["idempotencyKey"],
      finalOrderSha256: value["finalOrderSha256"],
      createdAtMs: value["createdAtMs"],
      ...(value["startedAtMs"] === undefined ? {} : { startedAtMs: value["startedAtMs"] as number }),
      ...(value["endedAtMs"] === undefined ? {} : { endedAtMs: value["endedAtMs"] as number }),
      ...(failure === undefined ? {} : { failure }),
      ...(bundle === undefined ? {} : { bundle }),
      witness: { origin: witness["origin"], routerRecipient: witness["routerRecipient"], executorVersion: witness["executorVersion"] },
    },
  };
}

/**
 * R's collect check (6.1): the view belongs to this purchase, this request (idempotency key, final-order digest) and
 * this witness, is `bundle_ready` with a kept bundle, and the bytes hash to the stated digest. Returns the exact bytes.
 */
export function bundleFromView(
  view: ExecutionView,
  expected: { readonly paymentId: string; readonly idempotencyKey: string; readonly finalOrderSha256: string; readonly witnessOrigin: string },
): Parsed<{ readonly bytes: Buffer; readonly sha256: string }> {
  if (view.paymentId !== expected.paymentId) return fail("view_payment_mismatch");
  if (view.idempotencyKey !== expected.idempotencyKey) return fail("view_idempotency_mismatch");
  if (view.finalOrderSha256 !== expected.finalOrderSha256) return fail("view_final_order_mismatch");
  if (view.witness.origin !== expected.witnessOrigin) return fail("view_witness_mismatch");
  if (view.state !== "bundle_ready" || view.bundle === undefined) return fail("no_bundle");
  if (!view.bundle.kept) return fail("bundle_evicted");
  const bytes = decodeCanonicalBase64(view.bundle.b64, MAX_BUNDLE_BYTES);
  if (bytes === undefined || bytes.length !== view.bundle.bytes) return fail("view_bundle_b64");
  const digest = sha256Hex(bytes);
  if (digest !== view.bundle.sha256) return fail("view_bundle_sha256");
  return { ok: true, value: { bytes, sha256: digest } };
}

/**
 * 6.3, both modes: the Router's authenticated projection for this purchase is `delivered_private`, its
 * `private.attest.result` is `delivered_private`, and `private.attest.bundleSha256` equals sha256 of the exact bytes R
 * attested and decrypts (which must also equal the gateway's digest). Anything else → `router_bundle_unbound`.
 */
export function routerBundleBound(
  projection: { readonly paymentId?: unknown; readonly status?: unknown; readonly attest?: unknown },
  expected: { readonly paymentId: string; readonly bundleBytes: Uint8Array; readonly gatewaySha256: string },
): Parsed<{ readonly attestedBundleSha256: string }> {
  const digest = sha256Hex(expected.bundleBytes);
  const attest = projection.attest;
  if (projection.paymentId !== expected.paymentId) return fail("router_bundle_unbound");
  if (projection.status !== "delivered_private") return fail("router_bundle_unbound");
  if (!isRecord(attest) || attest["result"] !== "delivered_private" || attest["bundleSha256"] !== digest) return fail("router_bundle_unbound");
  if (expected.gatewaySha256 !== digest) return fail("router_bundle_unbound");
  return { ok: true, value: { attestedBundleSha256: digest } };
}

// ---------------------------------------------------------------------------------------------------------------
// Final order (4.4): canonical compact bytes in the lab's struct order — NOT section 7's canonical JSON
// ---------------------------------------------------------------------------------------------------------------

export interface FinalOrder {
  readonly order_id: string;
  readonly payer_pk: { readonly x: string; readonly y: string };
  readonly curve: "grumpkin";
  readonly target: { readonly host: string; readonly port: 443; readonly path: string };
  readonly request: {
    readonly framing: typeof FRAMING_GET_PUBLIC;
    readonly method: "GET";
    readonly content_type: "";
    readonly body_len: 0;
    readonly body_commitment_hex: "";
    readonly executor_header: "";
    readonly max_executor_value_len: 0;
    readonly payment_header: { readonly name: (typeof PAYMENT_HEADER_NAMES)[number]; readonly value: string };
  };
}

/**
 * Strict final order. The witness runs GET only (X-9), so only the lab's `phase5-get-public-v1` framing with its
 * fixed empty fields is accepted (stricter than the Router, which also knows a POST framing; T1 part 2 notes).
 */
export function parseFinalOrder(value: unknown): Parsed<FinalOrder> {
  if (!isRecord(value) || !exactKeys(value, ["order_id", "payer_pk", "curve", "target", "request"])) return fail("final_order_shape");
  if (!str(value["order_id"], ORDER_ID_PATTERN)) return fail("final_order_order_id");
  const pk = value["payer_pk"];
  if (!isRecord(pk) || !exactKeys(pk, ["x", "y"]) || !str(pk["x"], HEX64) || !str(pk["y"], HEX64)) return fail("final_order_payer_pk");
  if (value["curve"] !== "grumpkin") return fail("final_order_curve");
  const target = value["target"];
  if (!isRecord(target) || !exactKeys(target, ["host", "port", "path"])) return fail("final_order_target");
  if (target["port"] !== 443 || !validTarget(target["host"], target["path"])) return fail("final_order_target");
  const request = value["request"];
  const requestKeys = ["framing", "method", "content_type", "body_len", "body_commitment_hex", "executor_header", "max_executor_value_len", "payment_header"];
  if (!isRecord(request) || !exactKeys(request, requestKeys)) return fail("final_order_request");
  if (request["framing"] !== FRAMING_GET_PUBLIC || request["method"] !== "GET") return fail("final_order_framing");
  if (request["content_type"] !== "" || request["body_len"] !== 0 || request["body_commitment_hex"] !== "" || request["executor_header"] !== "" || request["max_executor_value_len"] !== 0) {
    return fail("final_order_get_fields");
  }
  const header = request["payment_header"];
  if (!isRecord(header) || !exactKeys(header, ["name", "value"])) return fail("final_order_payment_header");
  if (!(PAYMENT_HEADER_NAMES as readonly unknown[]).includes(header["name"])) return fail("final_order_payment_header");
  const headerValue = header["value"];
  if (typeof headerValue !== "string" || headerValue.length === 0 || headerValue.length > MAX_PAYMENT_HEADER_VALUE_BYTES || !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(headerValue)) {
    return fail("final_order_payment_header");
  }
  return {
    ok: true,
    value: {
      order_id: value["order_id"],
      payer_pk: { x: pk["x"], y: pk["y"] },
      curve: "grumpkin",
      target: { host: target["host"] as string, port: 443, path: target["path"] as string },
      request: {
        framing: FRAMING_GET_PUBLIC,
        method: "GET",
        content_type: "",
        body_len: 0,
        body_commitment_hex: "",
        executor_header: "",
        max_executor_value_len: 0,
        payment_header: { name: header["name"] as FinalOrder["request"]["payment_header"]["name"], value: headerValue },
      },
    },
  };
}

/** The canonical bytes of 4.4: compact JSON, keys in the lab's struct order, integers as integers. */
export function finalOrderBytes(order: FinalOrder): Buffer {
  const parsed = parseFinalOrder(order);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  const o = parsed.value;
  // Built field by field so the key order is the struct order regardless of the input object's order.
  const ordered = {
    order_id: o.order_id,
    payer_pk: { x: o.payer_pk.x, y: o.payer_pk.y },
    curve: o.curve,
    target: { host: o.target.host, port: o.target.port, path: o.target.path },
    request: {
      framing: o.request.framing,
      method: o.request.method,
      content_type: o.request.content_type,
      body_len: o.request.body_len,
      body_commitment_hex: o.request.body_commitment_hex,
      executor_header: o.request.executor_header,
      max_executor_value_len: o.request.max_executor_value_len,
      payment_header: { name: o.request.payment_header.name, value: o.request.payment_header.value },
    },
  };
  return Buffer.from(JSON.stringify(ordered), "utf8");
}

/** `finalOrderSha256`: sha256 of the canonical final-order bytes. */
export function finalOrderSha256(canonicalBytes: Uint8Array): string {
  return sha256Hex(canonicalBytes);
}

/** Removes JSON whitespace outside strings (space, tab, CR, LF); string contents are kept byte for byte. */
function stripJsonWhitespace(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char !== " " && char !== "\t" && char !== "\n" && char !== "\r") {
      out += char;
    }
  }
  return out;
}

/**
 * Canonical final order from bytes on either side (4.4).
 *
 * - `"exact"` (S, and anything that must already be canonical): the bytes must equal the canonical bytes exactly.
 * - `"lab"` (R, D2-A): the lab's pretty-printed output. The design's rule is `JSON.stringify(JSON.parse(output))`; this
 *   is checked strictly: the output with insignificant whitespace removed must equal the canonical bytes, which also
 *   refuses duplicate keys, another key order, another number or string representation, and trailing data.
 *
 * Returns the canonical bytes, their sha256 and the parsed order. Fails closed with a fixed code.
 */
export function canonicalFinalOrder(input: Uint8Array, mode: "exact" | "lab"): Parsed<{ readonly bytes: Buffer; readonly sha256: string; readonly order: FinalOrder }> {
  // JSON escaping can double each `"` or `\` of the header value; the fixed fields need well under 4 KiB.
  if (input.length === 0 || input.length > MAX_FINAL_ORDER_BYTES) return fail("final_order_size");
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) return fail("final_order_bom");
  let text: string;
  try {
    // ignoreBOM: true keeps a BOM in the text (the decoder would otherwise drop it silently); refused above anyway.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
  } catch {
    return fail("final_order_not_utf8");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("final_order_not_json");
  }
  const parsed = parseFinalOrder(raw);
  if (!parsed.ok) return parsed;
  const bytes = finalOrderBytes(parsed.value);
  const compact = mode === "exact" ? text : stripJsonWhitespace(text);
  if (compact !== bytes.toString("utf8")) return fail("final_order_not_canonical");
  if (mode === "lab" && JSON.stringify(JSON.parse(text)) !== compact) return fail("final_order_not_canonical");
  return { ok: true, value: { bytes, sha256: finalOrderSha256(bytes), order: parsed.value } };
}

// ---------------------------------------------------------------------------------------------------------------
// Proof check (section 3, per-call verdict change, lane R implements the predicate)
// ---------------------------------------------------------------------------------------------------------------

export type ProofCheck =
  /** D2-A: the binary verified the proof. */
  | { readonly by: "requester"; readonly verifiedBundleBeforeDecrypt: true }
  /** D2-B: the Router's status for this purchase. */
  | { readonly by: "router"; readonly paymentId: string; readonly attestedBundleSha256: string };

/** Exactly the two forms; a `router` result never parses as `requester` and vice versa. */
export function parseProofCheck(value: unknown): Parsed<ProofCheck> {
  if (!isRecord(value)) return fail("proof_check_shape");
  if (value["by"] === "requester") {
    if (!exactKeys(value, ["by", "verifiedBundleBeforeDecrypt"]) || value["verifiedBundleBeforeDecrypt"] !== true) return fail("proof_check_shape");
    return { ok: true, value: { by: "requester", verifiedBundleBeforeDecrypt: true } };
  }
  if (value["by"] === "router") {
    if (!exactKeys(value, ["by", "paymentId", "attestedBundleSha256"])) return fail("proof_check_shape");
    if (!str(value["paymentId"], ID) || !str(value["attestedBundleSha256"], SHA256_HEX)) return fail("proof_check_shape");
    return { ok: true, value: { by: "router", paymentId: value["paymentId"], attestedBundleSha256: value["attestedBundleSha256"] } };
  }
  return fail("proof_check_by");
}

// ---------------------------------------------------------------------------------------------------------------
// R's own records (section 3; private, R's data directory). Types only: lane R owns their reading and writing.
// ---------------------------------------------------------------------------------------------------------------

export type SeqState =
  /** Persisted before any network call for this seq. */
  | { readonly state: "received" }
  /** Nothing reserved. */
  | { readonly state: "refused"; readonly reason: string }
  /** Persisted BEFORE planCall can reserve or sign. */
  | { readonly state: "planning"; readonly callNumber: number }
  | { readonly state: "call_ended"; readonly callNumber: number; readonly verified: boolean }
  /** Persisted whole BEFORE sending. */
  | { readonly state: "supplying"; readonly payload: SupplyResultInput }
  | { readonly state: "supplied"; readonly callNumber?: number; readonly outcome: string; readonly textSha256?: string };

export interface SeqRecord {
  readonly seq: number;
  /** Immutable. */
  readonly apiId: string;
  readonly history: readonly (SeqState & { readonly at: string })[];
}

export interface HireRecord {
  readonly version: typeof HIRE_RECORD_VERSION;
  readonly taskId: string;
  readonly worker:
    | {
        readonly kind: "ens";
        readonly ensName: string;
        readonly chainId: typeof ENS_CHAIN_ID;
        readonly address: string;
        readonly blockNumber: string;
        readonly blockHash: string;
        readonly agentContext: string;
        readonly endpoints: { readonly mcp: string; readonly web?: string };
        readonly pinnedAddress: string;
      }
    | { readonly kind: "local"; readonly workerKind: string };
  readonly acceptance?: { readonly text: string; readonly signature: string; readonly valid: boolean };
  readonly seqs: readonly SeqRecord[];
  readonly supplied: readonly { readonly seq: number; readonly outcome: string; readonly callNumber?: number; readonly text?: string; readonly textSha256?: string }[];
  readonly result?: { readonly answerSha256: string; readonly claimsSha256: string; readonly signature: string; readonly valid: boolean; readonly reason?: string };
}

/** The task verdict's optional worker section (section 3; changes no per-call verdict and not `summary.quotes`). */
export interface TaskVerdictWorker {
  readonly ensName: string;
  readonly address: string;
  readonly block: string;
  readonly acceptanceValid: boolean;
  readonly answerSignatureValid: boolean;
  readonly reason?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Interfaces implemented by other lanes (4.3, 4.5, 6.1, 9)
// ---------------------------------------------------------------------------------------------------------------

/** 4.3: what the gateway reads about one purchase (caller-authorized lookup, then the loopback facts read). */
export interface PurchaseFacts {
  readonly paymentId: string;
  /** Public status: "awaiting_session", "attesting", "delivered_private", ... */
  readonly status: string;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly headerSha256: string;
  /** The exact final-order bytes the Router started its Verifier with (4.4). Bearer: never logged; only while awaiting_session. */
  readonly finalOrderB64?: string;
  readonly target: { readonly host: string; readonly port: 443; readonly path: string; readonly method: "GET" };
  readonly tlsMode: "proxy" | "mpc";
  /** Loopback address served for this purchase. */
  readonly verifierAddress: string;
  /** Inbound EIP-3009 `from`; absent for purchases made before T3b (refused at 4.2 step 9). */
  readonly payer?: string;
  readonly profileId: string;
  readonly requestId: string;
  readonly attest?: { readonly bundleSha256: string; readonly result: "delivered_private" | "unknown" };
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number };
}
export interface RouterFactsPort {
  /** Unknown and unauthorized purchases give the same answer. */
  purchase(paymentId: string, caller: { readonly principalId: string; readonly token: string; readonly ownerKey: string }): Promise<PurchaseFacts | "not_found">;
}

/** 4.5: capacity is owned by the scheduler through a reservation contract. */
export interface Scheduler {
  reserve(kind: "witness" | "live"): { readonly ticket: string } | "full";
  /** Never refuses a ticketed job. */
  enqueue(ticket: string, job: () => Promise<void>): void;
  release(ticket: string): void;
  stopAdmission(): void;
  drain(): Promise<void>;
}

/** What today's hand-off package needs beyond the call record. Persisted by plan-call as calls/<n>/local-handoff.json (0600). */
export interface LocalHandoffInput {
  readonly verifierAddress: string;
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
}

/**
 * The fields of R's call record (`agents/requester/src/plan-call.ts` `CallRecord`, lane R) that a transport reads.
 * Declared structurally here because the protocol package does not import from agents; `CallRecord` (with the
 * `finalOrderSha256` and `execution` fields of 6.1) satisfies it.
 */
/**
 * What a call record stores as its transport (requester-executor design 6). Not the user's execution mode: mode
 * `witness-executor` is kind `witness`, mode `requester-executor` is kind `requester-executor`, and `local` has no mode.
 * `worker-executor` (worker-executor design 9, an additive member): the hired worker runs the session and the proof.
 */
export type ExecutionTransportKind = "local" | "witness" | "requester-executor" | "worker-executor";

export interface ExecutionCallRef {
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly paymentId: string;
  readonly finalOrderSha256?: string;
  readonly deadlines?: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
  readonly execution?: { readonly transport: ExecutionTransportKind; readonly idempotencyKey: string; readonly witnessOrigin?: string };
}

/**
 * `expiresAtMs` (worker-executor design 9, optional; ms since the epoch): until when the capacity that was reserved
 * can still be used. A transport that never returns it behaves exactly as before the member existed.
 */
export type TransportReserveResult =
  | { readonly ok: true; readonly slotId?: string; readonly expiresAtMs?: number }
  | { readonly ok: false; readonly reason: string; readonly retryAfterMs?: number };
export type TransportStartResult = { readonly outcome: "started" | "exists" | "unknown" } | { readonly outcome: "refused"; readonly reason: string };
export type TransportCollectResult =
  | { readonly bundle: Buffer; readonly bundleSha256: string; readonly result?: WorkResult }
  | { readonly earlyReason: "no_bundle" | "execution_failed" | "execution_unreachable"; readonly detail?: string; readonly result?: WorkResult };

/** 6.1. `plan-call` and `verify` depend only on this. */
export interface ExecutionTransport<C extends ExecutionCallRef = ExecutionCallRef> {
  /**
   * Before the quote. Local transport: always ok. `worker` (worker-executor design 9, optional): the hire's seq this
   * call answers; a transport that does not need it ignores it.
   */
  reserve(input: { readonly profileId: string; readonly requestId: string; readonly worker?: { readonly seq: number } }): Promise<TransportReserveResult>;
  /** After finalize. Starts (or re-finds) the one execution of this purchase. Never throws on ambiguity: returns "unknown". */
  start(
    call: C,
    ctx: {
      readonly ownerKey: string;
      readonly finalOrder: Buffer;
      readonly idempotencyKey: string;
      readonly slotId?: string;
      /** Local transport only; never sent over HTTP. */
      readonly local?: LocalHandoffInput;
    },
  ): Promise<TransportStartResult>;
  /** Waits (bounded by returnBundleBy) and returns the bundle bytes (and, local transport only, the worker's result). */
  collect(call: C, ctx: { readonly ownerKey: string }): Promise<TransportCollectResult>;
}

/** 9: what a brain gets back from one call. Same type as `agents/worker/src/agent.ts` `CallOutcome` (unchanged). */
export type CallOutcome =
  /** responseText = the exact supplied text. */
  | { readonly ok: true; readonly callNumber: number; readonly apiId: string; readonly responseText: string }
  /** Refusal or failure code. */
  | { readonly ok: false; readonly reason: string; readonly callNumber?: number };

export interface CallPort {
  /**
   * One call per invocation, strictly one at a time; resolves when R supplies the result for that seq, or with
   * { ok: false, reason: "supply_timeout" } after the bounded wait. Never throws.
   */
  callApi(apiId: string): Promise<CallOutcome>;
}

/**
 * 9: the worker service's mapping of a supply payload to a `CallOutcome`: `verified` → ok with the supplied text;
 * anything else → not ok with the reason (and the call number when present).
 */
export function callOutcomeOf(input: SupplyResultInput, apiId: string): CallOutcome {
  if (input.outcome === "verified" && input.callNumber !== undefined && input.text !== undefined) {
    return { ok: true, callNumber: input.callNumber, apiId, responseText: input.text };
  }
  return { ok: false, reason: input.reason ?? input.outcome, ...(input.callNumber === undefined ? {} : { callNumber: input.callNumber }) };
}

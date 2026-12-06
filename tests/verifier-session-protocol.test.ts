/**
 * RT-1 of specs/requester-executor-design.md: the 3.1 signing text and the whole wire contract of section 3 (3.1 to
 * 3.7), frozen as literals. A change to any literal here is a protocol change.
 */
import { recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import {
  ATTEMPT_NEUTRAL_SESSION_ERRORS,
  attachRequestHeaders,
  canonicalJson,
  CLAIM_CONSUMED_SESSION_ERRORS,
  classifySessionRequest,
  decodeSessionRequest,
  decodeSessionRequestDetailed,
  encodeSessionRequest,
  EXECUTION_TEXT_HEADER,
  executionRequestText,
  GATEWAY_ERRORS,
  HEADER_SESSION_NONCE,
  HEADER_SESSION_REQUEST,
  isSignatureHex,
  MAX_ATTACH_ATTEMPTS,
  MAX_PROVE_ATTEMPTS,
  MAX_RETRY_AFTER_MS,
  MAX_SESSION_BUFFERED_BYTES,
  MAX_SESSION_BYTES_EACH_WAY,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_HEADER_LINES,
  MAX_SESSION_JSON_DEPTH,
  MAX_SESSION_REQUEST_CHARS,
  MAX_SESSION_RESPONSE_BYTES,
  MAX_SESSION_SIGNATURE_AHEAD_MS,
  MIN_ATTACH_MS,
  MIN_CREDENTIAL_REMAINING_MS,
  MIN_DIAL_MS,
  MIN_GATE_MS,
  parseSessionError,
  parseSessionJson,
  parseSwitchingProtocols,
  parseVerifierSessionRequest,
  parseVerifierSessionView,
  readSessionAnswer,
  SESSION_END_REASONS,
  SESSION_ERRORS,
  SESSION_IDLE_MS,
  SESSION_JSON_HEADERS,
  SESSION_PAYMENT_ID,
  SESSION_REQUEST_VERSION,
  SESSION_TEXT_HEADER,
  SESSION_UPGRADE_TOKEN,
  SESSION_VIEW_VERSION,
  sessionErrorBody,
  sessionErrorHeaders,
  sessionJsonWithinBounds,
  sessionPath,
  sessionRequestText,
  sessionRequestTextOf,
  sessionResponseHeadValid,
  sessionSignatureFresh,
  sessionViewBody,
  sessionViewIsOwn,
  sha256Hex,
  switchingProtocolsHead,
  TERMINAL_SESSION_ERRORS,
  viewRequestHeaders,
  WitnessFormatError,
  type ExecutionCallRef,
  type ExecutionTransportKind,
  type SessionError,
  type VerifierSessionRequest,
  type VerifierSessionView,
} from "../packages/protocol/src/index.js";

const ORIGIN = "https://witness.example";
const HOST = "witness.example";
const PAYMENT_ID = "pay_7f3a9c21";
const TARGET = "/v1/verifier-sessions/pay_7f3a9c21";
const NONCE = "0123456789abcdef0123456789abcdef";
const RECIPIENT = "0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB";
const SIG = `0x${"11".repeat(32)}${"22".repeat(32)}1b`;

const REQUEST: VerifierSessionRequest = {
  version: "subetha-verifier-session-request-v1",
  paymentId: PAYMENT_ID,
  orderId: `${"0".repeat(32)}00112233445566778899aabbccddeeff`,
  intentSha256: "11".repeat(32),
  finalOrderSha256: "22".repeat(32),
  nonce: NONCE,
  expiresAtMs: 1796472000000,
  payerSignature: SIG,
};
const TEXT_FIELDS = { witnessOrigin: ORIGIN, paymentId: PAYMENT_ID, orderId: REQUEST.orderId, intentSha256: REQUEST.intentSha256, finalOrderSha256: REQUEST.finalOrderSha256, nonce: NONCE, expiresAtMs: REQUEST.expiresAtMs };
const OWN = { paymentId: PAYMENT_ID, nonce: NONCE, finalOrderSha256: REQUEST.finalOrderSha256, witnessOrigin: ORIGIN };

const TEXT =
  "SubEtha witness - verifier session v1\n" +
  "witness: https://witness.example\n" +
  "payment: pay_7f3a9c21\n" +
  "order: 0000000000000000000000000000000000112233445566778899aabbccddeeff\n" +
  "intent sha256: 1111111111111111111111111111111111111111111111111111111111111111\n" +
  "final order sha256: 2222222222222222222222222222222222222222222222222222222222222222\n" +
  "nonce: 0123456789abcdef0123456789abcdef\n" +
  "expires: 1796472000000";

/** A signature over TEXT made once with a key that was generated for it and discarded: no private key is kept anywhere. */
const TEXT_SIGNATURE = "0x1ff7d43fb8bbacc8e8105c3d36e3fcc232fe4fef3766c558331e7677c81bab670904b343b0c6c69a5583f04ac094b37b6c21078dec2ca33d7c0dacf5fdc753571c";
const TEXT_SIGNER = "0x15C70792713AD797DAC997167EA0A973822dE676";

const CANONICAL =
  '{"expiresAtMs":1796472000000,"finalOrderSha256":"2222222222222222222222222222222222222222222222222222222222222222","intentSha256":"1111111111111111111111111111111111111111111111111111111111111111","nonce":"0123456789abcdef0123456789abcdef","orderId":"0000000000000000000000000000000000112233445566778899aabbccddeeff","payerSignature":"0x111111111111111111111111111111111111111111111111111111111111111122222222222222222222222222222222222222222222222222222222222222221b","paymentId":"pay_7f3a9c21","version":"subetha-verifier-session-request-v1"}';

const ENCODED =
  "eyJleHBpcmVzQXRNcyI6MTc5NjQ3MjAwMDAwMCwiZmluYWxPcmRlclNoYTI1NiI6IjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIiLCJpbnRlbnRTaGEyNTYiOiIxMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExIiwibm9uY2UiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiIsIm9yZGVySWQiOiIwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMTEyMjMzNDQ1NTY2Nzc4ODk5YWFiYmNjZGRlZWZmIiwicGF5ZXJTaWduYXR1cmUiOiIweDExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTEyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMWIiLCJwYXltZW50SWQiOiJwYXlfN2YzYTljMjEiLCJ2ZXJzaW9uIjoic3ViZXRoYS12ZXJpZmllci1zZXNzaW9uLXJlcXVlc3QtdjEifQ";

const b64url = (text: string | Uint8Array): string => Buffer.from(text).toString("base64url");
const detailOf = (result: { readonly ok: boolean; readonly reason?: string; readonly detail?: string }): string => (result.ok ? "ok" : `${result.reason}/${result.detail}`);
/** `undefined` members stand for absent keys, as after a JSON round trip. */
const json = (value: unknown): unknown => (value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown));
const nested = (depth: number): unknown => {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) value = level % 2 === 0 ? [value] : { a: value };
  return value;
};

const VIEW_BASE = { version: "subetha-verifier-session-view-v1", paymentId: PAYMENT_ID, nonce: NONCE, finalOrderSha256: REQUEST.finalOrderSha256, createdAtMs: 1796471900000, witness: { origin: ORIGIN, routerRecipient: RECIPIENT } } as const;
const ATTACHED_AT = 1796471900250;
const VIEWS = {
  attaching: { ...VIEW_BASE, state: "attaching" },
  attached: { ...VIEW_BASE, state: "attached", attachedAtMs: ATTACHED_AT },
  closed: { ...VIEW_BASE, state: "closed", attachedAtMs: ATTACHED_AT, endedAtMs: 1796471900650, bytes: { toVerifier: 631002, fromVerifier: 1640113 }, end: { reason: "peer_closed" } },
  failed: { ...VIEW_BASE, state: "failed", endedAtMs: 1796471902300, end: { reason: "verifier_unreachable" } },
  lapsed: { ...VIEW_BASE, state: "failed", endedAtMs: 1796471902300, end: { reason: "lapsed_before_dial" } },
  interruptedAttached: { ...VIEW_BASE, state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: 1796471930000, end: { reason: "interrupted" } },
  interruptedBare: { ...VIEW_BASE, state: "failed", endedAtMs: 1796471930000, end: { reason: "interrupted" } },
  internalAttached: { ...VIEW_BASE, state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: 1796471930000, bytes: { toVerifier: 2048, fromVerifier: 512 }, end: { reason: "internal_error" } },
  internalBare: { ...VIEW_BASE, state: "failed", endedAtMs: 1796471930000, end: { reason: "internal_error" } },
} as const satisfies Record<string, VerifierSessionView>;

const VIEW_TAIL = '"finalOrderSha256":"2222222222222222222222222222222222222222222222222222222222222222","nonce":"0123456789abcdef0123456789abcdef","paymentId":"pay_7f3a9c21","state":"STATE","version":"subetha-verifier-session-view-v1","witness":{"origin":"https://witness.example","routerRecipient":"0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB"}}';
const tail = (state: string): string => VIEW_TAIL.replace("STATE", state);
const VIEW_BODIES: Record<keyof typeof VIEWS, string> = {
  attaching: `{"createdAtMs":1796471900000,${tail("attaching")}`,
  attached: `{"attachedAtMs":1796471900250,"createdAtMs":1796471900000,${tail("attached")}`,
  closed: `{"attachedAtMs":1796471900250,"bytes":{"fromVerifier":1640113,"toVerifier":631002},"createdAtMs":1796471900000,"end":{"reason":"peer_closed"},"endedAtMs":1796471900650,${tail("closed")}`,
  failed: `{"createdAtMs":1796471900000,"end":{"reason":"verifier_unreachable"},"endedAtMs":1796471902300,${tail("failed")}`,
  lapsed: `{"createdAtMs":1796471900000,"end":{"reason":"lapsed_before_dial"},"endedAtMs":1796471902300,${tail("failed")}`,
  interruptedAttached: `{"attachedAtMs":1796471900250,"createdAtMs":1796471900000,"end":{"reason":"interrupted"},"endedAtMs":1796471930000,${tail("failed")}`,
  interruptedBare: `{"createdAtMs":1796471900000,"end":{"reason":"interrupted"},"endedAtMs":1796471930000,${tail("failed")}`,
  internalAttached: `{"attachedAtMs":1796471900250,"bytes":{"fromVerifier":512,"toVerifier":2048},"createdAtMs":1796471900000,"end":{"reason":"internal_error"},"endedAtMs":1796471930000,${tail("failed")}`,
  internalBare: `{"createdAtMs":1796471900000,"end":{"reason":"internal_error"},"endedAtMs":1796471930000,${tail("failed")}`,
};

describe("3.1 signing text", () => {
  it("is the frozen text: eight lines, LF only, no trailing newline", () => {
    expect(sessionRequestText(TEXT_FIELDS)).toBe(TEXT);
    expect(sessionRequestTextOf(REQUEST, ORIGIN)).toBe(TEXT);
    expect(sha256Hex(TEXT)).toBe("ead59b9aa3f63ed1353c32c9106fe4397dd9a5a48df88043a1261b09f357c79d");
    expect(TEXT.split("\n")).toHaveLength(8);
    expect(TEXT.endsWith("\n")).toBe(false);
    expect(TEXT.includes("\r")).toBe(false);
    expect(TEXT.split("\n")[0]).toBe(SESSION_TEXT_HEADER);
    expect(SESSION_TEXT_HEADER).toBe("SubEtha witness - verifier session v1");
  });

  it("deterministic EIP-191 vector: the fixed text, its signature and the recovered address", async () => {
    expect(isSignatureHex(TEXT_SIGNATURE)).toBe(true);
    expect(await recoverMessageAddress({ message: TEXT, signature: TEXT_SIGNATURE })).toBe(TEXT_SIGNER);
    expect(await recoverMessageAddress({ message: sessionRequestTextOf({ ...REQUEST, payerSignature: TEXT_SIGNATURE }, ORIGIN), signature: TEXT_SIGNATURE })).toBe(TEXT_SIGNER);
    // The same signature under another witness origin, or one millisecond later, recovers another address.
    expect(await recoverMessageAddress({ message: sessionRequestTextOf(REQUEST, "https://other.example"), signature: TEXT_SIGNATURE })).not.toBe(TEXT_SIGNER);
    expect(await recoverMessageAddress({ message: sessionRequestTextOf({ ...REQUEST, expiresAtMs: REQUEST.expiresAtMs + 1 }, ORIGIN), signature: TEXT_SIGNATURE })).not.toBe(TEXT_SIGNER);
  });

  it("refuses any value that could add or split a line", () => {
    const bad: Record<string, unknown>[] = [
      { witnessOrigin: "https://witness.example\nnonce: 0" },
      { witnessOrigin: "https://witness.example/" },
      { witnessOrigin: "http://witness.example" },
      { paymentId: "pay\n1" },
      { paymentId: "pay 1" },
      { paymentId: "" },
      { orderId: "ab".repeat(32) },
      { intentSha256: "A".repeat(64) },
      { finalOrderSha256: "2".repeat(63) },
      { nonce: "0".repeat(64) },
      { nonce: `${"0".repeat(31)}\n` },
      { expiresAtMs: 0 },
      { expiresAtMs: 1.5 },
      { expiresAtMs: 2 ** 53 },
      { expiresAtMs: "1796472000000" },
    ];
    for (const change of bad) {
      expect(() => sessionRequestText({ ...TEXT_FIELDS, ...change } as typeof TEXT_FIELDS), JSON.stringify(change)).toThrow(WitnessFormatError);
    }
  });

  it("a signature over the text fails for every mutated line, a trailing newline and CRLF", async () => {
    const rows = TEXT.split("\n");
    const mutated: string[] = rows.map((line, index) => rows.map((other, at) => (at === index ? `${line.slice(0, -1)}${line.endsWith("0") ? "1" : "0"}` : other)).join("\n"));
    mutated.push(`${TEXT}\n`, TEXT.replaceAll("\n", "\r\n"), rows.slice(0, 7).join("\n"), [...rows.slice(0, 6), rows[7], rows[6]].join("\n"));
    expect(new Set(mutated).size).toBe(12);
    for (const message of mutated) {
      expect(message).not.toBe(TEXT);
      expect(await recoverMessageAddress({ message, signature: TEXT_SIGNATURE })).not.toBe(TEXT_SIGNER);
    }
    // One field changed at a time through the builder: a different text each time.
    const changes: Partial<typeof TEXT_FIELDS>[] = [{ witnessOrigin: "https://other.example" }, { paymentId: "pay_other" }, { orderId: `${"0".repeat(32)}${"f".repeat(32)}` }, { intentSha256: "33".repeat(32) }, { finalOrderSha256: "33".repeat(32) }, { nonce: "f".repeat(32) }, { expiresAtMs: 1796472000001 }];
    for (const change of changes) {
      const message = sessionRequestText({ ...TEXT_FIELDS, ...change });
      expect(await recoverMessageAddress({ message, signature: TEXT_SIGNATURE })).not.toBe(TEXT_SIGNER);
    }
  });

  it("a 7.3 text never verifies as a session text and the reverse", async () => {
    const execution = executionRequestText({ witnessOrigin: ORIGIN, paymentId: PAYMENT_ID, orderId: REQUEST.orderId, intentSha256: REQUEST.intentSha256, finalOrderSha256: REQUEST.finalOrderSha256, idempotencyKey: NONCE, expiresAtMs: REQUEST.expiresAtMs });
    expect(execution.split("\n")[0]).toBe(EXECUTION_TEXT_HEADER);
    expect(EXECUTION_TEXT_HEADER).not.toBe(SESSION_TEXT_HEADER);
    expect(EXECUTION_TEXT_HEADER.startsWith(SESSION_TEXT_HEADER) || SESSION_TEXT_HEADER.startsWith(EXECUTION_TEXT_HEADER)).toBe(false);
    expect(execution).not.toBe(TEXT);
    // A key generated for this run only; nothing of it is stored.
    const account = privateKeyToAccount(generatePrivateKey());
    const overExecution = await account.signMessage({ message: execution });
    const overSession = await account.signMessage({ message: TEXT });
    // The gateway recovers against the text it builds itself for the route that was called.
    expect(await recoverMessageAddress({ message: sessionRequestTextOf({ ...REQUEST, payerSignature: overExecution }, ORIGIN), signature: overExecution })).not.toBe(account.address);
    expect(await recoverMessageAddress({ message: execution, signature: overSession })).not.toBe(account.address);
    expect(await recoverMessageAddress({ message: execution, signature: TEXT_SIGNATURE })).not.toBe(TEXT_SIGNER);
    expect(await recoverMessageAddress({ message: sessionRequestTextOf({ ...REQUEST, payerSignature: overSession }, ORIGIN), signature: overSession })).toBe(account.address);
  });

  it("freshness, in milliseconds: strictly in the future, at most 120 s ahead", () => {
    const now = 1796471900000;
    expect(MAX_SESSION_SIGNATURE_AHEAD_MS).toBe(120_000);
    expect(sessionSignatureFresh(now + 1, now)).toBe(true);
    expect(sessionSignatureFresh(now + 120_000, now)).toBe(true);
    expect(sessionSignatureFresh(now + 120_001, now)).toBe(false);
    expect(sessionSignatureFresh(now, now)).toBe(false);
    expect(sessionSignatureFresh(now - 1, now)).toBe(false);
    expect(sessionSignatureFresh(Number.NaN, now)).toBe(false);
    expect(sessionSignatureFresh(now + 0.5, now)).toBe(false);
    expect(sessionSignatureFresh(now + 1, Number.NaN)).toBe(false);
    // An expiry given in seconds is long past for a clock in milliseconds.
    expect(sessionSignatureFresh(Math.floor(now / 1000) + 60, now)).toBe(false);
  });
});

describe("session request: canonical JSON and its header encoding", () => {
  it("encodes the fixed request to the frozen bytes", () => {
    expect(canonicalJson(REQUEST)).toBe(CANONICAL);
    expect(encodeSessionRequest(REQUEST)).toBe(ENCODED);
    expect(ENCODED).toHaveLength(726);
    expect(Buffer.from(ENCODED, "base64url").toString("utf8")).toBe(CANONICAL);
    expect(/^[A-Za-z0-9_-]+$/.test(ENCODED)).toBe(true);
    expect(SESSION_REQUEST_VERSION).toBe("subetha-verifier-session-request-v1");
    expect(HEADER_SESSION_REQUEST).toBe("x-subetha-session-request");
    expect(MAX_SESSION_REQUEST_CHARS).toBe(1024);
    // Key order of the input does not matter to the encoder.
    expect(encodeSessionRequest(Object.fromEntries(Object.entries(REQUEST).reverse()) as unknown as VerifierSessionRequest)).toBe(ENCODED);
  });

  it("decodes it, and only it", () => {
    expect(decodeSessionRequest(ENCODED, PAYMENT_ID)).toEqual({ ok: true, value: REQUEST });
    expect(decodeSessionRequestDetailed(ENCODED, PAYMENT_ID)).toEqual({ ok: true, value: REQUEST });
    // The one fixed reason, and nothing else, for every refusal.
    expect(decodeSessionRequest(`${ENCODED}=`, PAYMENT_ID)).toEqual({ ok: false, reason: "session_request_invalid" });
  });

  it("refuses every other encoding with the one fixed code", () => {
    const standard = Buffer.from(CANONICAL).toString("base64");
    expect(standard.endsWith("==")).toBe(true);
    const cases: [string, unknown, string][] = [
      ["padding (one)", `${ENCODED}=`, "header_alphabet"],
      ["padding (standard base64)", standard, "header_alphabet"],
      ["a plus", `${ENCODED.slice(0, 10)}+${ENCODED.slice(11)}`, "header_alphabet"],
      ["a slash", `${ENCODED.slice(0, 10)}/${ENCODED.slice(11)}`, "header_alphabet"],
      ["non-canonical final character", `${ENCODED.slice(0, -1)}R`, "base64url_not_canonical"],
      ["a dangling character (length 1 mod 4)", `${ENCODED}AAA`, "base64url_not_canonical"],
      ["a trailing NUL byte", `${ENCODED}A`, "not_json"],
      ["whitespace before", ` ${ENCODED}`, "header_alphabet"],
      ["whitespace inside", `${ENCODED.slice(0, 40)} ${ENCODED.slice(40)}`, "header_alphabet"],
      ["a line break after", `${ENCODED}\n`, "header_alphabet"],
      ["JSON with a space", b64url(CANONICAL.replace('"nonce":', '"nonce": ')), "not_canonical"],
      ["JSON with a trailing newline", b64url(`${CANONICAL}\n`), "not_canonical"],
      ["another key order", b64url(JSON.stringify(REQUEST)), "not_canonical"],
      ["a duplicate key", b64url(CANONICAL.replace('{"expiresAtMs":', '{"expiresAtMs":1,"expiresAtMs":')), "not_canonical"],
      ["an escaped character", b64url(CANONICAL.replace("pay_7f3a9c21", "pay\\u005f7f3a9c21")), "not_canonical"],
      ["a float", b64url(CANONICAL.replace("1796472000000", "1796472000000.5")), "not_canonical"],
      ["an exponent", b64url(CANONICAL.replace("1796472000000", "1796472e6")), "not_canonical"],
      ["2^53", b64url(CANONICAL.replace("1796472000000", "9007199254740992")), "not_canonical"],
      ["minus zero", b64url(CANONICAL.replace("1796472000000", "-0")), "not_canonical"],
      ["a negative expiry", b64url(CANONICAL.replace("1796472000000", "-1")), "expires"],
      ["an extra key", b64url(canonicalJson({ ...REQUEST, verifierAddress: "127.0.0.1:1" })), "shape"],
      ["a __proto__ key", b64url(CANONICAL.replace('{"expiresAtMs"', '{"__proto__":1,"expiresAtMs"')), "bounds"],
      ["a constructor key", b64url(CANONICAL.replace('"expiresAtMs"', '"constructor":1,"expiresAtMs"')), "bounds"],
      ["a prototype key", b64url(CANONICAL.replace(',"version"', ',"prototype":1,"version"')), "bounds"],
      ["nesting of depth 9", b64url(JSON.stringify(nested(9))), "bounds"],
      ["1,025 characters", "A".repeat(1025), "header_too_long"],
      ["1,024 characters that are not JSON", "A".repeat(1024), "not_json"],
      ["invalid UTF-8", b64url(Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])), "not_utf8"],
      ["a byte order mark", b64url(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(CANONICAL)])), "not_json"],
      ["not JSON", b64url("hello"), "not_json"],
      ["an array", b64url("[]"), "shape"],
      ["empty", "", "header_missing"],
      ["absent", undefined, "header_missing"],
      ["an array of values", [ENCODED, ENCODED], "header_missing"],
    ];
    for (const [name, value, detail] of cases) {
      expect(detailOf(decodeSessionRequestDetailed(value, PAYMENT_ID)), name).toBe(`session_request_invalid/${detail}`);
      expect(decodeSessionRequest(value, PAYMENT_ID), name).toEqual({ ok: false, reason: "session_request_invalid" });
    }
    // A missing key, each of the eight in turn.
    for (const key of Object.keys(REQUEST)) {
      const missing = Object.fromEntries(Object.entries(REQUEST).filter(([name]) => name !== key));
      expect(detailOf(decodeSessionRequestDetailed(b64url(canonicalJson(missing)), PAYMENT_ID)), key).toBe("session_request_invalid/shape");
    }
    // The non-canonical final character decodes to the same bytes: only the spelling differs.
    expect(Buffer.from(`${ENCODED.slice(0, -1)}R`, "base64url").toString("utf8")).toBe(CANONICAL);
    // The expiry may be the largest safe integer, and no larger.
    const largest = { ...REQUEST, expiresAtMs: 2 ** 53 - 1 };
    expect(decodeSessionRequest(b64url(canonicalJson(largest)), PAYMENT_ID)).toEqual({ ok: true, value: largest });
  });

  it("refuses each field outside its pattern, and nothing but the eight keys", () => {
    expect(parseVerifierSessionRequest(REQUEST)).toEqual({ ok: true, value: REQUEST });
    const changes: [Record<string, unknown>, string][] = [
      [{ version: "subetha-exec-request-v1" }, "version"],
      [{ paymentId: "a/b" }, "payment_id"],
      [{ paymentId: "p".repeat(65) }, "payment_id"],
      [{ orderId: "ab".repeat(32) }, "order_id"],
      [{ intentSha256: "A".repeat(64) }, "intent_sha256"],
      [{ finalOrderSha256: "2".repeat(63) }, "final_order_sha256"],
      [{ nonce: "0".repeat(64) }, "nonce"],
      [{ nonce: "G".repeat(32) }, "nonce"],
      [{ nonce: NONCE.toUpperCase() }, "nonce"],
      [{ expiresAtMs: 0 }, "expires"],
      [{ expiresAtMs: -1 }, "expires"],
      [{ expiresAtMs: "1796472000000" }, "expires"],
      [{ payerSignature: "0x00" }, "payer_signature"],
      [{ payerSignature: `0x${"11".repeat(32)}${"ff".repeat(32)}1b` }, "payer_signature"],
      [{ payerSignature: `0x${"11".repeat(32)}${"22".repeat(32)}00` }, "payer_signature"],
      [{ payerSignature: SIG.toUpperCase() }, "payer_signature"],
    ];
    for (const [change, detail] of changes) {
      const value = { ...REQUEST, ...change };
      expect(detailOf(parseVerifierSessionRequest(value)), JSON.stringify(change)).toBe(`session_request_invalid/${detail}`);
      expect(detailOf(decodeSessionRequestDetailed(b64url(canonicalJson(value)), PAYMENT_ID)), JSON.stringify(change)).toBe(`session_request_invalid/${detail}`);
      expect(() => encodeSessionRequest(value as VerifierSessionRequest)).toThrow(WitnessFormatError);
    }
    for (const bad of [1.5, 2 ** 53, -0]) {
      expect(parseVerifierSessionRequest({ ...REQUEST, expiresAtMs: bad }).ok, String(bad)).toBe(false);
    }
    for (const extra of [{ verifierAddress: "127.0.0.1:1" }, { port: 443 }, { host: "x" }, { sessionBy: 1 }, { slotId: "s".repeat(20) }, { idempotencyKey: NONCE }, { witnessOrigin: ORIGIN }]) {
      expect(detailOf(parseVerifierSessionRequest({ ...REQUEST, ...extra })), JSON.stringify(extra)).toBe("session_request_invalid/shape");
    }
    for (const value of [null, undefined, "x", 1, [], [REQUEST], new Map()]) expect(parseVerifierSessionRequest(value).ok).toBe(false);
  });

  it("path and body paymentId must be equal, and routable", () => {
    expect(detailOf(decodeSessionRequestDetailed(ENCODED, "pay_7f3a9c22"))).toBe("session_request_invalid/payment_id_mismatch");
    expect(detailOf(decodeSessionRequestDetailed(ENCODED, "PAY_7f3a9c21"))).toBe("session_request_invalid/payment_id_mismatch");
    expect(detailOf(decodeSessionRequestDetailed(ENCODED, ""))).toBe("session_request_invalid/payment_id_mismatch");
    expect(detailOf(decodeSessionRequestDetailed(ENCODED, `${PAYMENT_ID}/`))).toBe("session_request_invalid/payment_id_mismatch");
    // A leading-dot payment id is a valid id of 7.3 but is not on this route: it can be neither encoded nor attached.
    const dotted = { ...REQUEST, paymentId: ".hidden" };
    expect(parseVerifierSessionRequest(dotted).ok).toBe(true);
    expect(() => encodeSessionRequest(dotted)).toThrow(WitnessFormatError);
    expect(detailOf(decodeSessionRequestDetailed(b64url(canonicalJson(dotted)), ".hidden"))).toBe("session_request_invalid/payment_id_mismatch");
    expect(SESSION_PAYMENT_ID.source).toBe("^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$");
    expect(sessionPath(PAYMENT_ID)).toBe(TARGET);
    for (const bad of ["..", ".a", "a/b", "a?b", "a%2Fb", "", "p".repeat(65)]) expect(() => sessionPath(bad), bad).toThrow(WitnessFormatError);
  });
});

describe("request classification: the precedence of 3.6", () => {
  const CREDENTIALS = { principalId: "demo-principal", token: "test-token-1", ownerKey: "owner-key-1" };
  type Header = readonly [string, string];
  const ATTACH_HEADERS: Header[] = [
    ["Host", HOST],
    ["Connection", "Upgrade"],
    ["Upgrade", "subetha-verifier-stream/1"],
    ["X-Router-Principal", "demo-principal"],
    ["Authorization", "Bearer test-token-1"],
    ["X-Router-Owner-Key", "owner-key-1"],
    ["X-Subetha-Session-Request", ENCODED],
  ];
  const VIEW_HEADERS: Header[] = [ATTACH_HEADERS[0]!, ATTACH_HEADERS[3]!, ATTACH_HEADERS[4]!, ATTACH_HEADERS[5]!];
  const without = (headers: readonly Header[], name: string): Header[] => headers.filter(([key]) => key.toLowerCase() !== name);
  const replaced = (headers: readonly Header[], name: string, value: string): Header[] => headers.map(([key, old]) => [key, key.toLowerCase() === name ? value : old] as const);
  interface Change {
    readonly method?: string;
    readonly target?: string;
    readonly head?: number;
    readonly hosts?: readonly string[] | null;
  }
  const outcome = (headers: readonly Header[], change: Change = {}): string => {
    const hosts = change.hosts === null ? undefined : (change.hosts ?? [HOST]);
    const result = classifySessionRequest(change.method ?? "GET", change.target ?? TARGET, headers.flat(), change.head ?? 0, hosts);
    return result.route === "refuse" ? `${result.status} ${result.code}` : `${result.route} ${result.paymentId}`;
  };
  /** The request as HTTP/1.1 puts it on the wire: the count the 8 KiB bound is about. */
  const wireBytes = (headers: readonly Header[], target = TARGET): number => Buffer.byteLength(`GET ${target} HTTP/1.1\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`, "latin1");
  const INVALID = "400 session_request_invalid";

  it("R's request headers are the frozen ones", () => {
    expect(attachRequestHeaders(CREDENTIALS, REQUEST)).toEqual({
      connection: "Upgrade",
      upgrade: "subetha-verifier-stream/1",
      "x-router-principal": "demo-principal",
      authorization: "Bearer test-token-1",
      "x-router-owner-key": "owner-key-1",
      "x-subetha-session-request": ENCODED,
    });
    expect(viewRequestHeaders(CREDENTIALS)).toEqual({ "x-router-principal": "demo-principal", authorization: "Bearer test-token-1", "x-router-owner-key": "owner-key-1" });
    expect(SESSION_UPGRADE_TOKEN).toBe("subetha-verifier-stream/1");
    for (const bad of [{ principalId: "a b" }, { token: "" }, { ownerKey: "k\r\nx: y" }, { token: "t".repeat(513) }]) {
      expect(() => viewRequestHeaders({ ...CREDENTIALS, ...bad })).toThrow(WitnessFormatError);
      expect(() => attachRequestHeaders({ ...CREDENTIALS, ...bad }, REQUEST)).toThrow(WitnessFormatError);
    }
  });

  it("accepts the attach and the view read, and what R builds", () => {
    expect(classifySessionRequest("GET", TARGET, ATTACH_HEADERS.flat(), 0, [HOST])).toEqual({ route: "attach", paymentId: PAYMENT_ID });
    expect(classifySessionRequest("GET", TARGET, VIEW_HEADERS.flat(), 0, [HOST])).toEqual({ route: "view", paymentId: PAYMENT_ID });
    // The four arguments of the interface: the host allowlist is then the caller's step.
    expect(classifySessionRequest("GET", TARGET, ATTACH_HEADERS.flat(), 0)).toEqual({ route: "attach", paymentId: PAYMENT_ID });
    expect(classifySessionRequest("GET", TARGET, without(VIEW_HEADERS, "host").flat(), 0)).toEqual({ route: "view", paymentId: PAYMENT_ID });
    expect(outcome([["host", HOST], ...Object.entries(attachRequestHeaders(CREDENTIALS, REQUEST))])).toBe("attach pay_7f3a9c21");
    expect(outcome([["host", HOST], ...Object.entries(viewRequestHeaders(CREDENTIALS))])).toBe("view pay_7f3a9c21");
    // Tolerated: header-name case, a connection token list, content-length 0, unrelated headers (repeated or not).
    expect(outcome(replaced(ATTACH_HEADERS, "connection", "keep-alive, UPGRADE"))).toBe("attach pay_7f3a9c21");
    expect(outcome([...ATTACH_HEADERS, ["Content-Length", "0"], ["X-Forwarded-For", "203.0.113.7"], ["X-Forwarded-For", "203.0.113.8"], ["Accept", "*/*"]])).toBe("attach pay_7f3a9c21");
    expect(outcome([...VIEW_HEADERS, ["Connection", "keep-alive"], ["Content-Length", "0"]])).toBe("view pay_7f3a9c21");
    // A view read is defined by the absence of `upgrade` and of the session request; its head length is not looked at.
    expect(outcome([...VIEW_HEADERS, ["Connection", "Upgrade"]])).toBe("view pay_7f3a9c21");
    expect(outcome(VIEW_HEADERS, { head: 3 })).toBe("view pay_7f3a9c21");
  });

  it("step 1: a host that is not allowed -> 421, before the route", () => {
    expect(outcome(without(ATTACH_HEADERS, "host"))).toBe("421 host_not_allowed");
    expect(outcome(ATTACH_HEADERS, { hosts: [] })).toBe("421 host_not_allowed");
    expect(outcome(replaced(VIEW_HEADERS, "host", "Witness.example"))).toBe("421 host_not_allowed");
    expect(outcome(replaced(VIEW_HEADERS, "host", `${HOST}:443`))).toBe("421 host_not_allowed");
    // Adjacent pair 1 / 2: another host learns nothing about paths; the allowed host gets the 404.
    expect(outcome(replaced(VIEW_HEADERS, "host", "other.example"), { target: "/nothing" })).toBe("421 host_not_allowed");
    expect(outcome(VIEW_HEADERS, { target: "/nothing" })).toBe("404 not_found");
    // The first `host` is the one compared; the duplicate itself is step 4's.
    expect(outcome([["Host", "evil.example"], ...ATTACH_HEADERS])).toBe("421 host_not_allowed");
    expect(outcome([...ATTACH_HEADERS, ["Host", "evil.example"]])).toBe(INVALID);
    expect(SESSION_ERRORS.host_not_allowed).toBe(421);
  });

  it("step 2: an unknown route under the prefix, or another method -> 404 not_found (not 400)", () => {
    const routes = [
      "/v1/verifier-sessions/",
      "/v1/verifier-sessions",
      "/v1/verifier-sessions/a/b",
      "/v1/verifier-sessions/pay_7f3a9c21/",
      "/v1/verifier-sessions/..",
      "/v1/verifier-sessions/.pay",
      "/v1/verifier-sessions/.hidden",
      "/v1/verifier-sessions/pay%5F7f3a9c21",
      "/V1/verifier-sessions/pay_7f3a9c21",
      "//v1/verifier-sessions/pay_7f3a9c21",
      "http://witness.example/v1/verifier-sessions/pay_7f3a9c21",
      `/v1/verifier-sessions/${"p".repeat(65)}`,
      "/v1/verifier-sessions/.pay?x=1",
      "/v1/executions/pay_7f3a9c21",
      "*",
      "",
    ];
    for (const target of routes) {
      expect(outcome(VIEW_HEADERS, { target }), target).toBe("404 not_found");
      expect(outcome(ATTACH_HEADERS, { target }), target).toBe("404 not_found");
    }
    for (const method of ["POST", "HEAD", "get", "CONNECT", "OPTIONS", ""]) expect(outcome(ATTACH_HEADERS, { method }), method).toBe("404 not_found");
    expect(outcome(VIEW_HEADERS, { target: `/v1/verifier-sessions/${"p".repeat(64)}` })).toBe(`view ${"p".repeat(64)}`);
    expect(outcome(VIEW_HEADERS, { target: "/v1/verifier-sessions/a.b-c_d" })).toBe("view a.b-c_d");
    // Adjacent pair 2 / 3: a route that is not ours stays 404 however large the request is.
    const many: Header[] = [...VIEW_HEADERS, ...Array.from({ length: 61 }, (_, index): Header => [`X-Pad-${index}`, "x"])];
    expect(many).toHaveLength(65);
    expect(outcome(many, { target: "/nothing" })).toBe("404 not_found");
    expect(outcome(many)).toBe(INVALID);
  });

  it("step 3: more than 64 header lines or 8 KiB of header bytes -> 400, before anything is parsed", () => {
    expect([MAX_SESSION_HEADER_LINES, MAX_SESSION_HEADER_BYTES]).toEqual([64, 8192]);
    const pad = (count: number): Header[] => Array.from({ length: count }, (_, index): Header => [`X-Pad-${index}`, "x"]);
    expect(outcome([...VIEW_HEADERS, ...pad(60)])).toBe("view pay_7f3a9c21");
    expect(outcome([...VIEW_HEADERS, ...pad(61)])).toBe(INVALID);
    expect(outcome([...ATTACH_HEADERS, ...pad(57)])).toBe("attach pay_7f3a9c21");
    expect(outcome([...ATTACH_HEADERS, ...pad(58)])).toBe(INVALID);

    const filler = (headers: readonly Header[], total: number): Header[] => [...headers, ["X-Fill", "f".repeat(total - wireBytes([...headers, ["X-Fill", ""]]))]];
    const atLimit = filler(ATTACH_HEADERS, 8192);
    expect(wireBytes(atLimit)).toBe(8192);
    expect(outcome(atLimit)).toBe("attach pay_7f3a9c21");
    const over = filler(ATTACH_HEADERS, 8193);
    expect(wireBytes(over)).toBe(8193);
    expect(outcome(over)).toBe(INVALID);
    expect(outcome(filler(VIEW_HEADERS, 8192))).toBe("view pay_7f3a9c21");
    expect(outcome(filler(VIEW_HEADERS, 8193))).toBe(INVALID);
    // Adjacent pair 3 / 5: an oversized request with another upgrade token is 400, not 426.
    expect(outcome(filler(replaced(ATTACH_HEADERS, "upgrade", "websocket"), 8193))).toBe(INVALID);
    expect(outcome([...replaced(ATTACH_HEADERS, "upgrade", "websocket"), ...pad(58)])).toBe(INVALID);
    // A raw header list that is not names and values of strings never throws.
    expect(outcome([["Host"] as unknown as Header], { hosts: null })).toBe(INVALID);
    expect(classifySessionRequest("GET", TARGET, undefined as unknown as string[], 0)).toEqual({ route: "refuse", status: 400, code: "session_request_invalid" });
    expect(classifySessionRequest("GET", TARGET, ["host", 1] as unknown as string[], 0)).toEqual({ route: "refuse", status: 400, code: "session_request_invalid" });
    expect(classifySessionRequest("GET", TARGET, undefined as unknown as string[], 0, [HOST])).toEqual({ route: "refuse", status: 421, code: "host_not_allowed" });
    expect(classifySessionRequest(1 as unknown as string, 2 as unknown as string, {} as unknown as string[], Number.NaN)).toEqual({ route: "refuse", status: 404, code: "not_found" });
  });

  it("step 4: a query, a duplicated header of 3.2 or host, a body -> 400", () => {
    expect(outcome(ATTACH_HEADERS, { target: `${TARGET}?x=1` })).toBe(INVALID);
    expect(outcome(VIEW_HEADERS, { target: `${TARGET}?` })).toBe(INVALID);
    for (const name of ["connection", "upgrade", "x-router-principal", "authorization", "x-router-owner-key", "x-subetha-session-request", "host"]) {
      const same = ATTACH_HEADERS.find(([key]) => key.toLowerCase() === name)!;
      expect(outcome([...ATTACH_HEADERS, same]), name).toBe(INVALID);
      expect(outcome([...ATTACH_HEADERS, [name.toUpperCase(), same[1]]]), name).toBe(INVALID);
    }
    for (const name of ["x-router-principal", "authorization", "x-router-owner-key", "host"]) {
      const same = VIEW_HEADERS.find(([key]) => key.toLowerCase() === name)!;
      expect(outcome([...VIEW_HEADERS, same]), name).toBe(INVALID);
    }
    for (const headers of [ATTACH_HEADERS, VIEW_HEADERS]) {
      expect(outcome([...headers, ["Content-Length", "1"]])).toBe(INVALID);
      expect(outcome([...headers, ["Content-Length", "00"]])).toBe(INVALID);
      expect(outcome([...headers, ["Content-Length", ""]])).toBe(INVALID);
      expect(outcome([...headers, ["Content-Length", "0"], ["content-length", "5"]])).toBe(INVALID);
      expect(outcome([...headers, ["Transfer-Encoding", "chunked"]])).toBe(INVALID);
      expect(outcome([...headers, ["Transfer-Encoding", "identity"]])).toBe(INVALID);
    }
    // Adjacent pair 4 / 5: each of them wins over a 426.
    const otherToken = replaced(ATTACH_HEADERS, "upgrade", "websocket");
    expect(outcome(otherToken)).toBe("426 upgrade_required");
    expect(outcome(otherToken, { target: `${TARGET}?x=1` })).toBe(INVALID);
    expect(outcome([...otherToken, ["Upgrade", "websocket"]])).toBe(INVALID);
    expect(outcome([...otherToken, ["Content-Length", "2"]])).toBe(INVALID);
    expect(outcome([...without(ATTACH_HEADERS, "upgrade"), ["Transfer-Encoding", "chunked"]])).toBe(INVALID);
  });

  it("step 5: another upgrade token, or a session request without an upgrade -> 426 with its Upgrade header", () => {
    for (const token of ["websocket", "subetha-verifier-stream/2", "Subetha-Verifier-Stream/1", "subetha-verifier-stream/1, websocket", " subetha-verifier-stream/1", ""]) {
      expect(outcome(replaced(ATTACH_HEADERS, "upgrade", token)), token).toBe("426 upgrade_required");
    }
    // A session request without an upgrade is 426, never a view read.
    expect(outcome(without(ATTACH_HEADERS, "upgrade"))).toBe("426 upgrade_required");
    expect(outcome(without(without(ATTACH_HEADERS, "upgrade"), "connection"))).toBe("426 upgrade_required");
    expect(outcome([...VIEW_HEADERS, ["X-Subetha-Session-Request", ""]])).toBe("426 upgrade_required");
    expect(SESSION_ERRORS.upgrade_required).toBe(426);
    expect(sessionErrorHeaders("upgrade_required")).toEqual({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", upgrade: "subetha-verifier-stream/1" });
    expect(sessionErrorBody("upgrade_required")).toBe('{"error":"upgrade_required"}');
    // Adjacent pair 5 / 6: 426 is decided before the credentials are looked at.
    expect(outcome(without(replaced(ATTACH_HEADERS, "upgrade", "websocket"), "authorization"))).toBe("426 upgrade_required");
    expect(outcome(without(without(ATTACH_HEADERS, "upgrade"), "x-router-principal"))).toBe("426 upgrade_required");
  });

  it("step 6: credential headers missing or malformed -> 401, attach and view read alike", () => {
    for (const headers of [ATTACH_HEADERS, VIEW_HEADERS]) {
      for (const name of ["x-router-principal", "authorization", "x-router-owner-key"]) {
        expect(outcome(without(headers, name)), name).toBe("401 unauthorized");
        expect(outcome(replaced(headers, name, "")), name).toBe("401 unauthorized");
        expect(outcome(replaced(headers, name, `Bearer ${"t".repeat(513)}`)), name).toBe("401 unauthorized");
      }
      for (const value of ["test-token-1", "bearer test-token-1", "Bearer ", "Bearer a b", "Bearer  test-token-1", "Basic dGVzdA=="]) {
        expect(outcome(replaced(headers, "authorization", value)), value).toBe("401 unauthorized");
      }
      expect(outcome(replaced(headers, "x-router-principal", "a b"))).toBe("401 unauthorized");
      expect(outcome(replaced(headers, "x-router-owner-key", "k".repeat(512)))).not.toBe("401 unauthorized");
    }
    // Adjacent pair 6 / 7: credentials come before the head, the connection and the session request.
    const noToken = without(ATTACH_HEADERS, "authorization");
    expect(outcome(noToken, { head: 1 })).toBe("401 unauthorized");
    expect(outcome(replaced(noToken, "x-subetha-session-request", "AAAA"))).toBe("401 unauthorized");
    expect(outcome(without(noToken, "x-subetha-session-request"))).toBe("401 unauthorized");
    expect(outcome(replaced(noToken, "connection", "keep-alive"))).toBe("401 unauthorized");
    expect(outcome(noToken, { target: "/v1/verifier-sessions/pay_7f3a9c22" })).toBe("401 unauthorized");
  });

  it("step 7, attach only: bytes after the header block, the connection token, the session request -> 400", () => {
    expect(outcome(ATTACH_HEADERS, { head: 1 })).toBe(INVALID);
    expect(outcome(ATTACH_HEADERS, { head: Number.NaN })).toBe(INVALID);
    expect(outcome(ATTACH_HEADERS, { head: -1 })).toBe(INVALID);
    expect(outcome(without(ATTACH_HEADERS, "connection"))).toBe(INVALID);
    expect(outcome(replaced(ATTACH_HEADERS, "connection", "keep-alive"))).toBe(INVALID);
    expect(outcome(replaced(ATTACH_HEADERS, "connection", "upgraded"))).toBe(INVALID);
    expect(outcome(without(ATTACH_HEADERS, "x-subetha-session-request"))).toBe(INVALID);
    expect(outcome(replaced(ATTACH_HEADERS, "x-subetha-session-request", `${ENCODED}=`))).toBe(INVALID);
    expect(outcome(replaced(ATTACH_HEADERS, "x-subetha-session-request", "AAAA"))).toBe(INVALID);
    expect(outcome(replaced(ATTACH_HEADERS, "x-subetha-session-request", "A".repeat(1025)))).toBe(INVALID);
    // A malformed request to the known route is 400; the path / body paymentId equality is part of it.
    expect(outcome(ATTACH_HEADERS, { target: "/v1/verifier-sessions/pay_7f3a9c22" })).toBe(INVALID);
    expect(SESSION_ERRORS.session_request_invalid).toBe(400);
  });
});

describe("101 Switching Protocols", () => {
  const HEAD = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: subetha-verifier-stream/1\r\nx-subetha-session-nonce: 0123456789abcdef0123456789abcdef\r\n\r\n";
  const GOOD = { connection: "Upgrade", upgrade: "subetha-verifier-stream/1", "x-subetha-session-nonce": NONCE };
  const RAW = ["Connection", "Upgrade", "Upgrade", "subetha-verifier-stream/1", "x-subetha-session-nonce", NONCE];
  type Name = keyof typeof GOOD;

  it("is the frozen header block", () => {
    expect(switchingProtocolsHead(NONCE)).toBe(HEAD);
    expect(Buffer.from(HEAD, "latin1")).toHaveLength(152);
    expect(HEADER_SESSION_NONCE).toBe("x-subetha-session-nonce");
    for (const bad of ["", "0".repeat(31), "0".repeat(33), "G".repeat(32), `${"0".repeat(32)}\r\nx: y`, NONCE.toUpperCase()]) expect(() => switchingProtocolsHead(bad)).toThrow(WitnessFormatError);
  });

  it("R accepts it only with all three headers, each once, and its own nonce", () => {
    expect(parseSwitchingProtocols(101, GOOD, RAW, NONCE)).toBe(true);
    expect(parseSwitchingProtocols(101, { ...GOOD, connection: "upgrade", date: "x", via: "1.1 proxy" }, ["connection", "upgrade", ...RAW.slice(2), "Date", "x", "Via", "1.1 proxy"], NONCE)).toBe(true);
    for (const name of Object.keys(GOOD) as Name[]) {
      const { [name]: _dropped, ...rest } = GOOD;
      const at = RAW.findIndex((entry) => entry.toLowerCase() === name);
      const rawWithout = [...RAW.slice(0, at), ...RAW.slice(at + 2)];
      // Lacking the header.
      expect(parseSwitchingProtocols(101, rest, rawWithout, NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, GOOD, rawWithout, NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, rest, RAW, NONCE), name).toBe(false);
      // The header twice: Node keeps one value (or joins them) in `headers`; the raw list shows both.
      expect(parseSwitchingProtocols(101, GOOD, [...RAW, name, GOOD[name]], NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, GOOD, [...RAW, name.toUpperCase(), "other"], NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, { ...GOOD, [name]: [GOOD[name], GOOD[name]] }, RAW, NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, { ...GOOD, [name]: `${GOOD[name]}, ${GOOD[name]}` }, RAW, NONCE), name).toBe(false);
    }
    // The other three single headers of 3.6, duplicated, make any answer unknown.
    for (const name of ["content-type", "content-length", "retry-after"]) {
      expect(parseSwitchingProtocols(101, GOOD, [...RAW, name, "1", name, "1"], NONCE), name).toBe(false);
      expect(parseSwitchingProtocols(101, GOOD, [...RAW, name, "1"], NONCE), name).toBe(true);
    }
    expect(parseSwitchingProtocols(101, { ...GOOD, "x-subetha-session-nonce": "f".repeat(32) }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, GOOD, RAW, "f".repeat(32))).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, "x-subetha-session-nonce": NONCE.toUpperCase() }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, upgrade: "websocket" }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, upgrade: "SUBETHA-VERIFIER-STREAM/1" }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, connection: "keep-alive" }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, connection: "keep-alive, Upgrade" }, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(200, GOOD, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(100, GOOD, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, GOOD, RAW, "not-a-nonce")).toBe(false);
    expect(parseSwitchingProtocols(101, { ...GOOD, "x-subetha-session-nonce": "not-a-nonce" }, RAW, "not-a-nonce")).toBe(false);
    expect(parseSwitchingProtocols(101, undefined as unknown as Record<string, string>, RAW, NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, GOOD, undefined as unknown as string[], NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, GOOD, [...RAW, "odd"], NONCE)).toBe(false);
  });

  it("a response head beyond 64 lines or 8 KiB is unknown", () => {
    const pad = (count: number): string[] => Array.from({ length: count }, (_, index) => [`x-pad-${index}`, "x"]).flat();
    expect(parseSwitchingProtocols(101, GOOD, [...RAW, ...pad(61)], NONCE)).toBe(true);
    expect(parseSwitchingProtocols(101, GOOD, [...RAW, ...pad(62)], NONCE)).toBe(false);
    expect(sessionResponseHeadValid(pad(64))).toBe(true);
    expect(sessionResponseHeadValid(pad(65))).toBe(false);
    // `name: value\r\n` is 6 + 4 + value bytes for the name `x-fill`.
    expect(sessionResponseHeadValid(["x-fill", "f".repeat(8192 - 10)])).toBe(true);
    expect(sessionResponseHeadValid(["x-fill", "f".repeat(8192 - 9)])).toBe(false);
    expect(sessionResponseHeadValid([])).toBe(true);
    for (const name of ["upgrade", "connection", "x-subetha-session-nonce", "content-type", "content-length", "retry-after"]) {
      expect(sessionResponseHeadValid([name, "a", name.toUpperCase(), "a"]), name).toBe(false);
      expect(sessionResponseHeadValid([name, "a", "cache-control", "no-store", "Cache-Control", "no-store"]), name).toBe(true);
    }
    for (const bad of [undefined, null, "x", ["a"], ["a", 1], { length: 2 }]) expect(sessionResponseHeadValid(bad as unknown as string[])).toBe(false);
  });
});

describe("session view", () => {
  it("the 200 body of each state is the frozen canonical JSON", () => {
    for (const key of Object.keys(VIEWS) as (keyof typeof VIEWS)[]) {
      expect(sessionViewBody(VIEWS[key]), key).toBe(VIEW_BODIES[key]);
      expect(parseVerifierSessionView(JSON.parse(VIEW_BODIES[key])), key).toEqual({ ok: true, value: VIEWS[key] });
    }
    expect(SESSION_VIEW_VERSION).toBe("subetha-verifier-session-view-v1");
    expect(SESSION_JSON_HEADERS).toEqual({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    expect(() => sessionViewBody({ ...VIEWS.attaching, state: "closed" })).toThrow(WitnessFormatError);
    expect(() => sessionViewBody({ ...VIEWS.attached, bytes: { toVerifier: 0, fromVerifier: 0 } })).toThrow(WitnessFormatError);
  });

  it("each state / reason / timestamp / byte combination: the allowed ones, and one of each kind refused", () => {
    const { attaching, attached, closed, failed, interruptedAttached, interruptedBare, internalAttached, internalBare } = VIEWS;
    const BYTES = { toVerifier: 1, fromVerifier: 2 };
    const bad: [string, unknown, string][] = [
      ["extra key", { ...attaching, executorVersion: "1" }, "view_shape"],
      ["extra witness key", { ...attaching, witness: { ...attaching.witness, executorVersion: "1" } }, "view_witness"],
      ["missing nonce", { ...attaching, nonce: undefined }, "view_shape"],
      ["nonce", { ...attaching, nonce: NONCE.toUpperCase() }, "nonce"],
      ["version", { ...attaching, version: "subetha-exec-view-v1" }, "view_version"],
      ["payment id", { ...attaching, paymentId: "a/b" }, "payment_id"],
      ["digest", { ...attaching, finalOrderSha256: "x" }, "final_order_sha256"],
      ["state", { ...attaching, state: "bundle_ready" }, "view_state"],
      ["created", { ...attaching, createdAtMs: 0 }, "view_times"],
      ["origin", { ...attaching, witness: { ...attaching.witness, origin: "https://witness.example/" } }, "view_witness_origin"],
      ["recipient not EIP-55", { ...attaching, witness: { ...attaching.witness, routerRecipient: RECIPIENT.toLowerCase() } }, "view_witness_recipient"],
      // attaching: none of them.
      ["attaching with attachedAtMs", { ...attached, state: "attaching" }, "view_combination"],
      ["attaching with bytes", { ...attaching, bytes: BYTES }, "view_combination"],
      ["attaching with end", { ...attaching, end: { reason: "interrupted" } }, "view_end"],
      ["attaching with endedAtMs", { ...attaching, endedAtMs: attaching.createdAtMs }, "view_times"],
      // attached: attachedAtMs only — a view in state attached carries no byte counts.
      ["attached with bytes", { ...attached, bytes: { toVerifier: 0, fromVerifier: 0 } }, "view_combination"],
      ["attached without attachedAtMs", { ...attaching, state: "attached" }, "view_combination"],
      ["attached with end", { ...attached, end: { reason: "peer_closed" }, endedAtMs: attached.attachedAtMs }, "view_end"],
      ["attached with endedAtMs", { ...attached, endedAtMs: attached.attachedAtMs }, "view_times"],
      // closed: a closed reason, attachedAtMs and bytes both.
      ["closed without end", { ...closed, end: undefined }, "view_end"],
      ["closed without endedAtMs", { ...closed, endedAtMs: undefined }, "view_times"],
      ["closed without bytes", { ...closed, bytes: undefined }, "view_combination"],
      ["closed without attachedAtMs", { ...closed, attachedAtMs: undefined }, "view_combination"],
      ["closed never attached", { ...failed, state: "closed", end: { reason: "peer_closed" } }, "view_combination"],
      ["closed with a failed reason", { ...closed, end: { reason: "interrupted" } }, "view_end_reason"],
      // failed: a failed reason, and its own presence rule.
      ["failed with a closed reason", { ...internalAttached, end: { reason: "deadline" } }, "view_end_reason"],
      ["failed without end", { ...failed, end: undefined }, "view_end"],
      ["failed without endedAtMs", { ...failed, endedAtMs: undefined }, "view_times"],
      ["verifier_unreachable yet attached", { ...interruptedAttached, end: { reason: "verifier_unreachable" } }, "view_combination"],
      ["verifier_unreachable with bytes", { ...failed, bytes: BYTES }, "view_combination"],
      ["lapsed_before_dial yet attached", { ...internalAttached, end: { reason: "lapsed_before_dial" } }, "view_combination"],
      ["lapsed_before_dial with bytes", { ...failed, bytes: BYTES, end: { reason: "lapsed_before_dial" } }, "view_combination"],
      ["internal_error with attachedAtMs only", { ...internalAttached, bytes: undefined }, "view_combination"],
      ["internal_error with bytes only", { ...internalBare, bytes: BYTES }, "view_combination"],
      // interrupted never has bytes: the counts died with the process.
      ["interrupted (attached) with bytes", { ...interruptedAttached, bytes: BYTES }, "view_combination"],
      ["interrupted (not attached) with bytes", { ...interruptedBare, bytes: BYTES }, "view_combination"],
      ["unknown reason", { ...closed, end: { reason: "timeout" } }, "view_end_reason"],
      ["end with a detail", { ...closed, end: { reason: "peer_closed", detail: "x" } }, "view_end"],
      // Times do not go back.
      ["attached before created", { ...attached, attachedAtMs: attached.createdAtMs - 1 }, "view_times"],
      ["ended before attached", { ...closed, endedAtMs: closed.attachedAtMs - 1 }, "view_times"],
      ["ended before created", { ...failed, endedAtMs: failed.createdAtMs - 1 }, "view_times"],
      // Byte counts: integers 0 to 8,388,608.
      ["bytes over the cap", { ...closed, bytes: { toVerifier: MAX_SESSION_BYTES_EACH_WAY + 1, fromVerifier: 0 } }, "view_bytes"],
      ["negative bytes", { ...closed, bytes: { toVerifier: 0, fromVerifier: -1 } }, "view_bytes"],
      ["fractional bytes", { ...closed, bytes: { toVerifier: 0.5, fromVerifier: 0 } }, "view_bytes"],
      ["bytes as a string", { ...closed, bytes: { toVerifier: "1", fromVerifier: 0 } }, "view_bytes"],
      ["bytes extra key", { ...closed, bytes: { toVerifier: 0, fromVerifier: 0, total: 0 } }, "view_bytes"],
      ["bytes missing a key", { ...closed, bytes: { toVerifier: 0 } }, "view_bytes"],
      ["not an object", [attaching], "view_shape"],
      ["null", null, "view_shape"],
    ];
    for (const [name, value, reason] of bad) {
      const parsed = parseVerifierSessionView(value === null ? null : json(value));
      expect(parsed.ok ? "ok" : parsed.reason, name).toBe(reason);
    }
    // Allowed: equal times, zero counts, counts at the cap.
    expect(parseVerifierSessionView({ ...closed, attachedAtMs: closed.createdAtMs, endedAtMs: closed.createdAtMs }).ok).toBe(true);
    expect(parseVerifierSessionView({ ...closed, bytes: { toVerifier: 0, fromVerifier: 0 } }).ok).toBe(true);
    expect(parseVerifierSessionView({ ...closed, bytes: { toVerifier: MAX_SESSION_BYTES_EACH_WAY, fromVerifier: MAX_SESSION_BYTES_EACH_WAY } }).ok).toBe(true);
    expect(MAX_SESSION_BYTES_EACH_WAY).toBe(8_388_608);

    // Every reason against the four shapes a terminal view can have.
    const shapes = {
      closedFull: (reason: string) => ({ ...closed, end: { reason } }),
      failedFull: (reason: string) => ({ ...internalAttached, end: { reason } }),
      failedAttachedNoBytes: (reason: string) => ({ ...interruptedAttached, end: { reason } }),
      failedBare: (reason: string) => ({ ...failed, end: { reason } }),
    };
    const allowed: Record<string, (keyof typeof shapes)[]> = {
      peer_closed: ["closedFull"],
      verifier_closed: ["closedFull"],
      idle_timeout: ["closedFull"],
      deadline: ["closedFull"],
      byte_cap: ["closedFull"],
      verifier_unreachable: ["failedBare"],
      lapsed_before_dial: ["failedBare"],
      interrupted: ["failedAttachedNoBytes", "failedBare"],
      internal_error: ["failedFull", "failedBare"],
    };
    expect(Object.keys(allowed)).toEqual([...SESSION_END_REASONS]);
    for (const reason of SESSION_END_REASONS) {
      const accepted = (Object.keys(shapes) as (keyof typeof shapes)[]).filter((shape) => parseVerifierSessionView(shapes[shape](reason)).ok);
      expect(accepted, reason).toEqual(allowed[reason]);
    }
  });

  it("integers at 2^53 - 1, 2^53, -0, a negative, a float", () => {
    const { attaching, closed } = VIEWS;
    const max = 2 ** 53 - 1;
    expect(parseVerifierSessionView(JSON.parse(`{"createdAtMs":9007199254740991,${tail("attaching")}`)).ok).toBe(true);
    expect(parseVerifierSessionView({ ...closed, createdAtMs: 1, attachedAtMs: max, endedAtMs: max }).ok).toBe(true);
    for (const text of ["9007199254740992", "-0", "0", "-1", "1796471900000.5", "1e400", '"1796471900000"', "null", "true"]) {
      const parsed = parseVerifierSessionView(JSON.parse(`{"createdAtMs":${text},${tail("attaching")}`));
      expect(parsed.ok ? "ok" : parsed.reason, text).toBe("view_times");
      expect(parseVerifierSessionView({ ...closed, endedAtMs: JSON.parse(text) as unknown }).ok, text).toBe(false);
      expect(parseVerifierSessionView({ ...closed, attachedAtMs: JSON.parse(text) as unknown }).ok, text).toBe(false);
    }
    for (const text of ["-0", "-1", "0.5", "8388609", "9007199254740992"]) {
      const parsed = parseVerifierSessionView({ ...closed, bytes: { toVerifier: JSON.parse(text) as unknown, fromVerifier: 0 } });
      expect(parsed.ok ? "ok" : parsed.reason, text).toBe("view_bytes");
    }
    expect(Object.is(JSON.parse("-0"), -0)).toBe(true);
    expect(parseVerifierSessionView({ ...attaching, createdAtMs: 2 ** 53 }).ok).toBe(false);
  });

  it("a nesting of depth 9 and the three prototype keys are refused before any field is read", () => {
    expect(MAX_SESSION_JSON_DEPTH).toBe(8);
    expect(sessionJsonWithinBounds(nested(8))).toBe(true);
    expect(sessionJsonWithinBounds(nested(9))).toBe(false);
    expect(sessionJsonWithinBounds(nested(200))).toBe(false);
    expect(sessionJsonWithinBounds(JSON.parse(`${"[".repeat(8)}${"]".repeat(8)}`))).toBe(true);
    expect(sessionJsonWithinBounds(JSON.parse(`${"[".repeat(9)}${"]".repeat(9)}`))).toBe(false);
    expect(sessionJsonWithinBounds(JSON.parse(`${'{"a":'.repeat(8)}1${"}".repeat(8)}`))).toBe(true);
    expect(sessionJsonWithinBounds(JSON.parse(`${'{"a":'.repeat(9)}1${"}".repeat(9)}`))).toBe(false);
    for (const scalar of [null, 1, "x", true, undefined]) expect(sessionJsonWithinBounds(scalar)).toBe(true);
    expect(sessionJsonWithinBounds(new Map())).toBe(false);

    for (const key of ["__proto__", "constructor", "prototype"]) {
      const top = JSON.parse(`{"${key}":{"polluted":true},"createdAtMs":1796471900000,${tail("attaching")}`) as unknown;
      expect(Object.hasOwn(top as object, key), key).toBe(true);
      expect(sessionJsonWithinBounds(top), key).toBe(false);
      expect(parseVerifierSessionView(top), key).toEqual({ ok: false, reason: "view_bounds" });
      const inner = JSON.parse(VIEW_BODIES.attaching.replace('"witness":{', `"witness":{"${key}":1,`)) as unknown;
      expect(parseVerifierSessionView(inner), key).toEqual({ ok: false, reason: "view_bounds" });
      expect(parseSessionError(503, JSON.parse(`{"error":"mode_off","${key}":1}`)), key).toBeUndefined();
      expect(parseSessionError(503, JSON.parse(`{"${key}":"mode_off"}`)), key).toBeUndefined();
      expect(parseSessionJson(`{"a":[{"${key}":1}]}`), key).toEqual({ ok: false, reason: "body_bounds" });
      expect(parseVerifierSessionRequest(JSON.parse(`{"${key}":1}`)).ok, key).toBe(false);
    }
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    const deepView = JSON.parse(VIEW_BODIES.attaching.replace('"state":"attaching"', `"state":${JSON.stringify(nested(9))}`)) as unknown;
    expect(parseVerifierSessionView(deepView)).toEqual({ ok: false, reason: "view_bounds" });
    expect(parseSessionError(409, { error: "session_exists", view: nested(8) })).toBeUndefined();
  });

  it("3.6: a 200 view is R's own only when it names its payment id, nonce, final-order digest and witness origin", () => {
    expect(sessionViewIsOwn(VIEWS.closed, OWN)).toBe(true);
    expect(sessionViewIsOwn(VIEWS.closed, { ...OWN, nonce: "f".repeat(32) })).toBe(false);
    expect(sessionViewIsOwn(VIEWS.closed, { ...OWN, finalOrderSha256: "33".repeat(32) })).toBe(false);
    expect(sessionViewIsOwn(VIEWS.closed, { ...OWN, paymentId: "pay_other" })).toBe(false);
    expect(sessionViewIsOwn(VIEWS.closed, { ...OWN, witnessOrigin: "https://other.example" })).toBe(false);
  });
});

describe("error envelopes and the status table (3.4)", () => {
  /** code: [status, did THIS attempt consume the claim, what R does, exact body] — the 3.4 table, frozen. */
  const TABLE: Record<SessionError, [number, "no" | "yes" | "unknown" | "n/a", "terminal" | "attempt-neutral" | "authoritative" | "unknown", string]> = {
    session_request_invalid: [400, "no", "terminal", '{"error":"session_request_invalid"}'],
    signature_expired: [400, "no", "attempt-neutral", '{"error":"signature_expired"}'],
    unauthorized: [401, "no", "terminal", '{"error":"unauthorized"}'],
    payer_mismatch: [403, "no", "terminal", '{"error":"payer_mismatch"}'],
    purchase_not_found: [404, "no", "terminal", '{"error":"purchase_not_found"}'],
    session_not_found: [404, "n/a", "authoritative", '{"error":"session_not_found"}'],
    execution_exists: [409, "no", "terminal", '{"error":"execution_exists"}'],
    session_exists: [409, "no", "terminal", `{"error":"session_exists","view":${VIEW_BODIES.closed}}`],
    purchase_not_executable: [409, "no", "terminal", '{"error":"purchase_not_executable"}'],
    deadline_too_close: [409, "no", "terminal", '{"error":"deadline_too_close"}'],
    order_mismatch: [409, "no", "terminal", '{"error":"order_mismatch"}'],
    final_order_mismatch: [409, "no", "terminal", '{"error":"final_order_mismatch"}'],
    claim_lapsed: [409, "yes", "terminal", '{"error":"claim_lapsed"}'],
    host_not_allowed: [421, "no", "terminal", '{"error":"host_not_allowed"}'],
    upgrade_required: [426, "no", "terminal", '{"error":"upgrade_required"}'],
    rate_limited: [429, "no", "attempt-neutral", '{"error":"rate_limited","retryAfterMs":2500}'],
    no_capacity: [429, "no", "attempt-neutral", '{"error":"no_capacity","retryAfterMs":2500}'],
    internal: [500, "unknown", "unknown", '{"error":"internal"}'],
    verifier_unreachable: [502, "yes", "terminal", '{"error":"verifier_unreachable"}'],
    mode_off: [503, "no", "attempt-neutral", '{"error":"mode_off"}'],
    final_order_unavailable: [503, "no", "attempt-neutral", '{"error":"final_order_unavailable"}'],
  };
  const extraOf = (code: SessionError) => (SESSION_ERRORS[code] === 429 ? { retryAfterMs: 2500 } : code === "session_exists" ? { view: VIEWS.closed } : {});

  it("every code: status, exact body and headers; R reads it back only with its own status", () => {
    expect(Object.keys(SESSION_ERRORS).sort()).toEqual(Object.keys(TABLE).sort());
    expect(Object.keys(TABLE)).toHaveLength(21);
    for (const code of Object.keys(TABLE) as SessionError[]) {
      const [status, , , body] = TABLE[code];
      expect(SESSION_ERRORS[code], code).toBe(status);
      expect(sessionErrorBody(code, extraOf(code)), code).toBe(body);
      expect(sessionErrorHeaders(code, extraOf(code)), code).toEqual({
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...(status === 429 ? { "retry-after": "3" } : {}),
        ...(status === 426 ? { upgrade: "subetha-verifier-stream/1" } : {}),
      });
      expect(parseSessionError(status, JSON.parse(body)), code).toEqual({ code, ...extraOf(code) });
      // A known code with another status is not an answer R acts on.
      expect(parseSessionError(status === 409 ? 400 : 409, JSON.parse(body)), code).toBeUndefined();
    }
  });

  it("the three sets: whether THIS attempt consumed the claim, never that no claim exists", () => {
    expect([...ATTEMPT_NEUTRAL_SESSION_ERRORS].sort()).toEqual(["final_order_unavailable", "mode_off", "no_capacity", "rate_limited", "signature_expired"]);
    expect([...CLAIM_CONSUMED_SESSION_ERRORS].sort()).toEqual(["claim_lapsed", "verifier_unreachable"]);
    expect([...TERMINAL_SESSION_ERRORS].sort()).toEqual([
      "deadline_too_close",
      "execution_exists",
      "final_order_mismatch",
      "host_not_allowed",
      "order_mismatch",
      "payer_mismatch",
      "purchase_not_executable",
      "purchase_not_found",
      "session_exists",
      "session_request_invalid",
      "unauthorized",
      "upgrade_required",
    ]);
    const inNone: string[] = [];
    for (const code of Object.keys(TABLE) as SessionError[]) {
      const [, consumed, action] = TABLE[code];
      const membership = [ATTEMPT_NEUTRAL_SESSION_ERRORS.has(code), TERMINAL_SESSION_ERRORS.has(code), CLAIM_CONSUMED_SESSION_ERRORS.has(code)];
      // Disjoint; and each set is exactly the table's rows of its kind.
      expect(membership.filter(Boolean).length, code).toBeLessThanOrEqual(1);
      expect(membership, code).toEqual([action === "attempt-neutral", action === "terminal" && consumed === "no", consumed === "yes"]);
      if (!membership.includes(true)) inNone.push(code);
    }
    // The view-read answer and `internal` are in no set: the first is the only authoritative "no claim", the second is unknown.
    expect(inNone).toEqual(["session_not_found", "internal"]);
    // An existing session or execution holds the claim, but this attempt did not consume it.
    expect(CLAIM_CONSUMED_SESSION_ERRORS.has("session_exists")).toBe(false);
    expect(CLAIM_CONSUMED_SESSION_ERRORS.has("execution_exists")).toBe(false);
    // No attempt-neutral code permits a retry by itself: none of them is the authoritative answer.
    expect(ATTEMPT_NEUTRAL_SESSION_ERRORS.has("session_not_found")).toBe(false);
  });

  it("the additions are exact: retryAfterMs (1 to 60,000 ms) on 429 only, view on session_exists only", () => {
    expect(MAX_RETRY_AFTER_MS).toBe(60_000);
    expect(() => sessionErrorBody("rate_limited")).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("no_capacity", { view: VIEWS.closed })).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("mode_off", { retryAfterMs: 1000 })).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("session_exists")).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("session_exists", { view: VIEWS.closed, retryAfterMs: 1000 })).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("claim_lapsed", { view: VIEWS.closed })).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("session_exists", { view: { ...VIEWS.closed, state: "attached" } })).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("not_found" as SessionError)).toThrow(WitnessFormatError);
    expect(() => sessionErrorBody("__proto__" as SessionError)).toThrow(WitnessFormatError);

    // retryAfterMs at 0, 1, 60,000, 60,001 — and on a non-429.
    for (const retryAfterMs of [1, 2500, 60_000]) {
      expect(sessionErrorBody("rate_limited", { retryAfterMs })).toBe(`{"error":"rate_limited","retryAfterMs":${retryAfterMs}}`);
      expect(parseSessionError(429, { error: "rate_limited", retryAfterMs })).toEqual({ code: "rate_limited", retryAfterMs });
      expect(parseSessionError(429, { error: "no_capacity", retryAfterMs })).toEqual({ code: "no_capacity", retryAfterMs });
    }
    for (const retryAfterMs of [0, -1, 1.5, 60_001, Number.NaN, 2 ** 53]) {
      expect(() => sessionErrorBody("rate_limited", { retryAfterMs }), String(retryAfterMs)).toThrow(WitnessFormatError);
      expect(() => sessionErrorHeaders("rate_limited", { retryAfterMs }), String(retryAfterMs)).toThrow(WitnessFormatError);
      expect(parseSessionError(429, { error: "rate_limited", retryAfterMs }), String(retryAfterMs)).toBeUndefined();
    }
    expect(parseSessionError(429, JSON.parse('{"error":"rate_limited","retryAfterMs":-0}'))).toBeUndefined();
    for (const [status, code] of [
      [503, "mode_off"],
      [503, "final_order_unavailable"],
      [400, "signature_expired"],
      [409, "claim_lapsed"],
      [500, "internal"],
    ] as const) {
      expect(parseSessionError(status, { error: code }), code).toEqual({ code });
      expect(parseSessionError(status, { error: code, retryAfterMs: 1 }), code).toBeUndefined();
    }
    // The header is the same duration in whole seconds, rounded up.
    expect(sessionErrorHeaders("rate_limited", { retryAfterMs: 1 })["retry-after"]).toBe("1");
    expect(sessionErrorHeaders("rate_limited", { retryAfterMs: 1000 })["retry-after"]).toBe("1");
    expect(sessionErrorHeaders("no_capacity", { retryAfterMs: 1001 })["retry-after"]).toBe("2");
    expect(sessionErrorHeaders("no_capacity", { retryAfterMs: 60_000 })["retry-after"]).toBe("60");

    // session_exists carries the view of any state; the view says how it ended, or that it has not.
    for (const key of Object.keys(VIEWS) as (keyof typeof VIEWS)[]) {
      const body = sessionErrorBody("session_exists", { view: VIEWS[key] });
      expect(body, key).toBe(`{"error":"session_exists","view":${VIEW_BODIES[key]}}`);
      expect(parseSessionError(409, JSON.parse(body)), key).toEqual({ code: "session_exists", view: VIEWS[key] });
    }

    const refused: [number, unknown][] = [
      [429, { error: "rate_limited" }],
      [429, { error: "rate_limited", retryAfterMs: "2500" }],
      [503, { error: "mode_off", retryAfterMs: 2500 }],
      [409, { error: "session_exists" }],
      [409, { error: "session_exists", view: { ...VIEWS.closed, state: "attached" } }],
      [409, { error: "session_exists", view: { ...VIEWS.attached, bytes: { toVerifier: 0, fromVerifier: 0 } } }],
      [409, { error: "claim_lapsed", view: VIEWS.closed }],
      [409, { error: "session_exists", view: VIEWS.closed, extra: 1 }],
      [400, { error: "bad_request" }],
      [404, { error: "not_found" }],
      [404, { error: "execution_not_found" }],
      [503, { error: "admission_off" }],
      [400, { reason: "signature_expired" }],
      [400, { error: ["signature_expired"] }],
      [400, { error: "toString" }],
      [400, "signature_expired"],
      [400, null],
      [400, undefined],
      [400, []],
      [101, { error: "mode_off" }],
      [200, { error: "mode_off" }],
    ];
    for (const [status, body] of refused) expect(parseSessionError(status, body), JSON.stringify(body)).toBeUndefined();
  });

  it("statuses shared with the execution route are the same there, and session_exists is known to it", () => {
    for (const code of ["signature_expired", "unauthorized", "payer_mismatch", "purchase_not_found", "execution_exists", "session_exists", "purchase_not_executable", "deadline_too_close", "order_mismatch", "final_order_mismatch", "rate_limited", "no_capacity", "final_order_unavailable"] as const) {
      expect(GATEWAY_ERRORS[code], code).toBe(SESSION_ERRORS[code]);
    }
    expect(GATEWAY_ERRORS.session_exists).toBe(409);
  });
});

describe("R's validation of a JSON answer (3.5, 3.6)", () => {
  const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  const RAW = ["Content-Type", "application/json; charset=utf-8", "Cache-Control", "no-store"];

  it("a body is bounded to 16 KiB before it is parsed, and never throws", () => {
    expect(MAX_SESSION_RESPONSE_BYTES).toBe(16_384);
    const fit = `"${"a".repeat(16_382)}"`;
    expect(Buffer.byteLength(fit)).toBe(16_384);
    expect(parseSessionJson(fit)).toEqual({ ok: true, value: "a".repeat(16_382) });
    expect(parseSessionJson(`"${"a".repeat(16_383)}"`)).toEqual({ ok: false, reason: "body_too_long" });
    expect(parseSessionJson(Buffer.from(fit))).toEqual({ ok: true, value: "a".repeat(16_382) });
    expect(parseSessionJson(Buffer.alloc(16_385, 0x20))).toEqual({ ok: false, reason: "body_too_long" });
    // Characters count as their UTF-8 bytes.
    expect(parseSessionJson(`"${"é".repeat(8_191)}"`).ok).toBe(true);
    expect(parseSessionJson(`"${"é".repeat(8_192)}"`)).toEqual({ ok: false, reason: "body_too_long" });
    expect(parseSessionJson(Uint8Array.from([0x22, 0xff, 0x22]))).toEqual({ ok: false, reason: "body_not_utf8" });
    expect(parseSessionJson("{")).toEqual({ ok: false, reason: "body_not_json" });
    expect(parseSessionJson("")).toEqual({ ok: false, reason: "body_not_json" });
    expect(parseSessionJson(JSON.stringify(nested(9)))).toEqual({ ok: false, reason: "body_bounds" });
    expect(parseSessionJson(JSON.stringify(nested(8))).ok).toBe(true);
    for (const bad of [undefined, null, 1, {}, [], ["{}"]]) expect(parseSessionJson(bad)).toEqual({ ok: false, reason: "body_missing" });
    expect(parseSessionJson(VIEW_BODIES.closed)).toEqual({ ok: true, value: VIEWS.closed });
  });

  it("the view read: 200 with R's own view; session_not_found; anything else is unknown", () => {
    for (const key of Object.keys(VIEWS) as (keyof typeof VIEWS)[]) {
      expect(readSessionAnswer(200, JSON_HEADERS, RAW, VIEW_BODIES[key], OWN), key).toEqual({ answer: "view", view: VIEWS[key] });
    }
    expect(readSessionAnswer(200, JSON_HEADERS, RAW, Buffer.from(VIEW_BODIES.closed), OWN)).toEqual({ answer: "view", view: VIEWS.closed });
    expect(readSessionAnswer(404, JSON_HEADERS, RAW, '{"error":"session_not_found"}', OWN)).toEqual({ answer: "error", code: "session_not_found" });
    expect(readSessionAnswer(429, { ...JSON_HEADERS, "retry-after": "3" }, [...RAW, "Retry-After", "3"], '{"error":"rate_limited","retryAfterMs":2500}', OWN)).toEqual({ answer: "error", code: "rate_limited", retryAfterMs: 2500 });
    expect(readSessionAnswer(409, JSON_HEADERS, RAW, `{"error":"session_exists","view":${VIEW_BODIES.failed}}`, OWN)).toEqual({ answer: "error", code: "session_exists", view: VIEWS.failed });

    const unknown = { answer: "unknown" };
    // A view that is not R's own, in each of the four ways.
    for (const change of [{ paymentId: "pay_other" }, { nonce: "f".repeat(32) }, { finalOrderSha256: "33".repeat(32) }, { witnessOrigin: "https://other.example" }]) {
      expect(readSessionAnswer(200, JSON_HEADERS, RAW, VIEW_BODIES.closed, { ...OWN, ...change }), JSON.stringify(change)).toEqual(unknown);
    }
    // An embedded view of another purchase or witness.
    const exists = `{"error":"session_exists","view":${VIEW_BODIES.failed}}`;
    expect(readSessionAnswer(409, JSON_HEADERS, RAW, exists, { ...OWN, paymentId: "pay_other" })).toEqual(unknown);
    expect(readSessionAnswer(409, JSON_HEADERS, RAW, exists, { ...OWN, witnessOrigin: "https://other.example" })).toEqual(unknown);
    // A view that breaks 3.5's combinations.
    expect(readSessionAnswer(200, JSON_HEADERS, RAW, VIEW_BODIES.attached.replace('"createdAtMs"', '"bytes":{"fromVerifier":0,"toVerifier":0},"createdAtMs"'), OWN)).toEqual(unknown);
    // The content type, exactly.
    for (const type of ["application/json", "application/json; charset=UTF-8", "text/plain", undefined, ["application/json; charset=utf-8"]]) {
      expect(readSessionAnswer(200, { ...JSON_HEADERS, "content-type": type as string }, RAW, VIEW_BODIES.closed, OWN), String(type)).toEqual(unknown);
    }
    // A duplicated header of 3.6's list.
    for (const name of ["content-type", "content-length", "retry-after", "connection", "upgrade", "x-subetha-session-nonce"]) {
      expect(readSessionAnswer(200, JSON_HEADERS, [...RAW, name, "1", name, "1"], VIEW_BODIES.closed, OWN), name).toEqual(unknown);
    }
    expect(readSessionAnswer(200, JSON_HEADERS, [...RAW, "Content-Type", "application/json; charset=utf-8"], VIEW_BODIES.closed, OWN)).toEqual(unknown);
    // A code with another status, an unknown code, a 429 without a valid retryAfterMs, an oversized or broken body.
    expect(readSessionAnswer(200, JSON_HEADERS, RAW, '{"error":"session_not_found"}', OWN)).toEqual(unknown);
    expect(readSessionAnswer(400, JSON_HEADERS, RAW, '{"error":"session_not_found"}', OWN)).toEqual(unknown);
    expect(readSessionAnswer(404, JSON_HEADERS, RAW, '{"error":"not_found"}', OWN)).toEqual(unknown);
    expect(readSessionAnswer(404, JSON_HEADERS, RAW, VIEW_BODIES.closed, OWN)).toEqual(unknown);
    expect(readSessionAnswer(429, JSON_HEADERS, RAW, '{"error":"rate_limited"}', OWN)).toEqual(unknown);
    expect(readSessionAnswer(429, JSON_HEADERS, RAW, '{"error":"rate_limited","retryAfterMs":60001}', OWN)).toEqual(unknown);
    expect(readSessionAnswer(500, JSON_HEADERS, RAW, "<html>", OWN)).toEqual(unknown);
    expect(readSessionAnswer(200, JSON_HEADERS, RAW, `${VIEW_BODIES.closed}${" ".repeat(16_384)}`, OWN)).toEqual(unknown);
    expect(readSessionAnswer(200, JSON_HEADERS, RAW, undefined, OWN)).toEqual(unknown);
    expect(readSessionAnswer(200, undefined as unknown as Record<string, string>, RAW, VIEW_BODIES.closed, OWN)).toEqual(unknown);
    expect(readSessionAnswer(200, JSON_HEADERS, undefined as unknown as string[], VIEW_BODIES.closed, OWN)).toEqual(unknown);
    // `internal` is a known code, and R still treats it as unknown: it is in none of the three sets.
    expect(readSessionAnswer(500, JSON_HEADERS, RAW, '{"error":"internal"}', OWN)).toEqual({ answer: "error", code: "internal" });
  });

  it("parsers and decoders never throw for a string or a JSON value", () => {
    const texts = ["null", "true", "0", "-0", "1e999", '""', '"x"', "[]", "{}", "[[]]", '{"error":null}', '{"error":{}}', '{"view":[]}', '{"state":"closed"}', '{"bytes":{"toVerifier":{}}}', '{"end":"x"}', '{"witness":null}', JSON.stringify(nested(50)), '{"__proto__":{"x":1}}', '{"constructor":{"prototype":{}}}', VIEW_BODIES.closed, CANONICAL];
    const values: unknown[] = [undefined, "", "x", ENCODED, CANONICAL, ...texts, ...texts.map((text) => JSON.parse(text) as unknown)];
    for (const value of values) {
      expect(() => {
        parseVerifierSessionRequest(value);
        decodeSessionRequest(value, PAYMENT_ID);
        decodeSessionRequestDetailed(value, value as string);
        if (typeof value === "string") decodeSessionRequest(b64url(value), PAYMENT_ID);
        parseVerifierSessionView(value);
        parseSessionError(409, value);
        parseSessionError(value as number, value);
        parseSessionJson(value);
        sessionJsonWithinBounds(value);
        parseSwitchingProtocols(101, value as Record<string, string>, value as string[], NONCE);
        parseSwitchingProtocols(value as number, {}, [], value as string);
        sessionResponseHeadValid(value as string[]);
        readSessionAnswer(200, value as Record<string, string>, value as string[], value, OWN);
        readSessionAnswer(409, { "content-type": "application/json; charset=utf-8" }, [], typeof value === "string" ? value : JSON.stringify(value), OWN);
        classifySessionRequest(value as string, value as string, value as string[], value as number, value as string[]);
        classifySessionRequest("GET", TARGET, value as string[], 0);
        sessionSignatureFresh(value as number, value as number);
      }, JSON.stringify(value)).not.toThrow();
    }
  });
});

describe("constants and units (3.7)", () => {
  it("every duration is in milliseconds and every size in bytes, with the design's values", () => {
    expect({ MAX_SESSION_SIGNATURE_AHEAD_MS, MAX_RETRY_AFTER_MS, MIN_ATTACH_MS, MIN_DIAL_MS, MIN_CREDENTIAL_REMAINING_MS, MIN_GATE_MS, SESSION_IDLE_MS }).toEqual({
      MAX_SESSION_SIGNATURE_AHEAD_MS: 120_000,
      MAX_RETRY_AFTER_MS: 60_000,
      MIN_ATTACH_MS: 15_000,
      MIN_DIAL_MS: 10_000,
      MIN_CREDENTIAL_REMAINING_MS: 30_000,
      MIN_GATE_MS: 10_000,
      SESSION_IDLE_MS: 30_000,
    });
    expect({ MAX_SESSION_REQUEST_CHARS, MAX_SESSION_HEADER_LINES, MAX_SESSION_HEADER_BYTES, MAX_SESSION_RESPONSE_BYTES, MAX_SESSION_JSON_DEPTH, MAX_SESSION_BYTES_EACH_WAY, MAX_SESSION_BUFFERED_BYTES }).toEqual({
      MAX_SESSION_REQUEST_CHARS: 1024,
      MAX_SESSION_HEADER_LINES: 64,
      MAX_SESSION_HEADER_BYTES: 8192,
      MAX_SESSION_RESPONSE_BYTES: 16_384,
      MAX_SESSION_JSON_DEPTH: 8,
      MAX_SESSION_BYTES_EACH_WAY: 8_388_608,
      MAX_SESSION_BUFFERED_BYTES: 65_536,
    });
    expect([MAX_ATTACH_ATTEMPTS, MAX_PROVE_ATTEMPTS]).toEqual([3, 2]);
    // R's margin before the attach covers the answer wait, the gate margin and the session itself (4.3).
    expect(MIN_CREDENTIAL_REMAINING_MS).toBe(10_000 + MIN_GATE_MS + 10_000);
  });

  it("the transport kind of a call record admits the third value", () => {
    const kinds: readonly ExecutionTransportKind[] = ["local", "witness", "requester-executor"];
    const call: ExecutionCallRef = { taskId: "t", callNumber: 1, orderId: REQUEST.orderId, intentSha256: REQUEST.intentSha256, paymentId: PAYMENT_ID, execution: { transport: "requester-executor", idempotencyKey: NONCE, witnessOrigin: ORIGIN } };
    expect(kinds).toContain(call.execution?.transport);
  });
});

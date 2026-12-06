/**
 * WET-1 of specs/worker-executor-design.md: the whole wire and signing contract of worker-executor mode (design 3.1
 * to 3.6, the constants of 2, the strings of 11), frozen as literals. A change to any literal here is a protocol
 * change. The committed session vectors (tests/verifier-session-protocol.test.ts) are not touched by this file.
 */
import { recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import {
  ACCEPTANCE_TEXT_HEADER,
  ACCEPTANCE_TEXT_HEADER_V2,
  acceptanceExecutorOf,
  acceptanceSha256,
  acceptanceSha256V2,
  acceptanceText,
  acceptanceTextV2,
  acceptedTargetOf,
  ANSWER_TEXT_HEADER,
  ANSWER_TEXT_HEADER_V2,
  answerText,
  answerTextV2,
  apiTargetsSha256,
  attributionLine,
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  canonicalFinalOrder,
  canonicalJson,
  classifyGrantRequest,
  classifySessionRequest,
  decodeGranteeRequest,
  decodeSessionRequest,
  encodeGranteeRequest,
  encodeSessionRequest,
  EXECUTION_REFUSAL_CODES,
  EXECUTION_STATEMENT_TEXT_HEADER,
  EXECUTION_TEXT_HEADER,
  executionRequestText,
  executionStatementText,
  GRANT_ERRORS,
  GRANT_NOT_REGISTERED_BODY,
  GRANT_PATH,
  GRANT_TEXT_HEADER,
  GRANT_UPGRADE_TOKEN,
  GRANT_VERSION,
  GRANT_VIEW_VERSION,
  GRANTEE_REQUEST_VERSION,
  GRANTEE_SESSION_TEXT_HEADER,
  granteeAttachHeaders,
  granteeSessionText,
  grantBody,
  grantErrorBody,
  grantErrorHeaders,
  grantExpiryFresh,
  grantSessionPath,
  grantSha256,
  grantSwitchingProtocolsHead,
  grantText,
  grantTextOf,
  grantViewBody,
  grantViewIsOwn,
  grantViewPath,
  finalOrderSha256,
  handoverOrderOf,
  handoverSha256,
  MIN_DIAL_MS,
  HEADER_GRANT_SESSION_REQUEST,
  isSignatureHex,
  MAX_BUNDLE_BYTES,
  MAX_EXECUTION_STATEMENT_CHARS,
  MAX_FINAL_ORDER_BYTES,
  MAX_GRANT_AHEAD_MS,
  MAX_GRANT_BODY_BYTES,
  MAX_SEQ,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_REQUEST_CHARS,
  MAX_SESSION_RESPONSE_BYTES,
  parseGrantJson,
  parseSessionJson,
  MAX_WORKER_EXECUTION_RESPONSE_BYTES,
  MAX_WORKER_PAYLOAD_BYTES,
  MAX_WORKER_RETRY_AFTER_MS,
  MIN_ATTACH_MS,
  MIN_GATE_MS,
  parseAcceptTaskInput,
  parseAcceptTaskInputV2,
  parseExecuteCallInput,
  parseExecutionGrant,
  parseExecutionStateAnswer,
  parseExecutionStateInput,
  parseExecutionStateOutput,
  parseGrantBody,
  parseGrantError,
  parseGrantSwitchingProtocols,
  parseGrantView,
  parseReserveExecutionInput,
  parseReserveExecutionOutput,
  parseSessionError,
  parseSupplyResultInput,
  parseSupplyResultInputV2,
  parseSwitchingProtocols,
  parseTaskBody,
  parseTaskBodyV2,
  parseVerifierSessionRequest,
  parseVerifierSessionView,
  parseWorkerExecutionJson,
  parseWorkerToolJson,
  RESERVE_REFUSAL_CODES,
  responseSha256,
  runLabel,
  SESSION_ERRORS,
  SESSION_TEXT_HEADER,
  SESSION_UPGRADE_TOKEN,
  sessionErrorBody,
  sessionRequestText,
  sha256Hex,
  suppliedRowsSha256V2,
  suppliedTextOf,
  switchingProtocolsHead,
  TASK_BODY_V2_VERSION,
  targetMatchesOrder,
  taskBodyV1Of,
  taskBodyV2Sha256,
  taskSha256,
  WITNESS_NON_CLAIMS,
  WitnessFormatError,
  witnessDisclosureWorkerExecutor,
  WORKER_EXECUTION_STATES,
  WORKER_EXECUTOR_BOUNDS_V1,
  WORKER_EXECUTOR_FORBIDDEN_PHRASES,
  WORKER_EXECUTOR_THRESHOLDS,
  WORKER_EXECUTOR_TOOLS,
  WORKER_FAILURE_STAGES,
  WORKER_REFUSAL_CODES,
  workerExecutorDisclosures,
  workerExecutorNonClaims,
  workerInstructionsExecutor,
  type AcceptedApiTarget,
  type AcceptTaskInputV2,
  type ApiTarget,
  type AttributionEvidence,
  type BodyPrivacyState,
  type ClaimPath,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateInput,
  type ExecutionStateOk,
  type ExecutionStateOutput,
  type ExecutorCommitment,
  type FinalOrder,
  type Parsed,
  type GranteeSessionRequest,
  type GrantError,
  type GrantRequestRoute,
  type GrantStatus,
  type GrantView,
  type HireBinding,
  type ReserveExecutionInput,
  type ReserveExecutionOutput,
  type SupplyResultInputV2,
  type TaskBodyV2,
  type VerifierSessionRequest,
  type VerifierSessionView,
  type WorkerExecutionState,
  type WorkerFailureStage,
  type WorkerRefusal,
  type WorkerRefusalCode,
} from "../packages/protocol/src/index.js";

const ORIGIN = "https://witness.example";
const OTHER_ORIGIN = "https://other.example";
const HOST = "witness.example";
const PAYMENT_ID = "pay_7f3a9c21";
const ORDER_ID = `${"0".repeat(32)}00112233445566778899aabbccddeeff`;
const NONCE = "0123456789abcdef0123456789abcdef";
const W_NONCE = "fedcba9876543210fedcba9876543210";
const RECIPIENT = "0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB";
const EXPIRES = 1796472000000;
const W_EXPIRES = 1796471990000;

/**
 * Two keys were generated once for these vectors and discarded: the payer's (it signed the 7.5 text) and the
 * worker's (it signed the 7.6, 7.7 and acceptance texts). No private key is kept anywhere; only the addresses and
 * the signatures are.
 */
const PAYER = "0x826edae8600642288B7E2f7499A6C68f6D76D782";
const WORKER = "0x908Ef57F2291b4E418f21119D587A72287AC2D76";

const GRANT_FIELDS = { witnessOrigin: ORIGIN, paymentId: PAYMENT_ID, orderId: ORDER_ID, intentSha256: "11".repeat(32), finalOrderSha256: "22".repeat(32), grantee: WORKER, nonce: NONCE, expiresAtMs: EXPIRES };
const GRANT_TEXT =
  "SubEtha witness - execution grant v1\n" +
  "witness: https://witness.example\n" +
  "payment: pay_7f3a9c21\n" +
  "order: 0000000000000000000000000000000000112233445566778899aabbccddeeff\n" +
  "intent sha256: 1111111111111111111111111111111111111111111111111111111111111111\n" +
  "final order sha256: 2222222222222222222222222222222222222222222222222222222222222222\n" +
  "grantee: 0x908Ef57F2291b4E418f21119D587A72287AC2D76\n" +
  "nonce: 0123456789abcdef0123456789abcdef\n" +
  "expires: 1796472000000";
const GRANT_SIGNATURE = "0x21e1ea355374f6ac4fd3637659931d11bafef1a6c466ecbbfe7a14cd295e401c0764d29d8762f2b8ad03a0ede9140865d6697f255738e6234e60fe508bc082a31b";
const GRANT_SHA256 = "b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df";
const GRANT: ExecutionGrant = { version: "subetha-execution-grant-v1", paymentId: PAYMENT_ID, orderId: ORDER_ID, intentSha256: "11".repeat(32), finalOrderSha256: "22".repeat(32), grantee: WORKER, nonce: NONCE, expiresAtMs: EXPIRES, payerSignature: GRANT_SIGNATURE };
const GRANT_CANONICAL =
  '{"expiresAtMs":1796472000000,"finalOrderSha256":"2222222222222222222222222222222222222222222222222222222222222222","grantee":"0x908Ef57F2291b4E418f21119D587A72287AC2D76","intentSha256":"1111111111111111111111111111111111111111111111111111111111111111","nonce":"0123456789abcdef0123456789abcdef","orderId":"0000000000000000000000000000000000112233445566778899aabbccddeeff","payerSignature":"0x21e1ea355374f6ac4fd3637659931d11bafef1a6c466ecbbfe7a14cd295e401c0764d29d8762f2b8ad03a0ede9140865d6697f255738e6234e60fe508bc082a31b","paymentId":"pay_7f3a9c21","version":"subetha-execution-grant-v1"}';

const GRANTEE_FIELDS = { witnessOrigin: ORIGIN, paymentId: PAYMENT_ID, grantSha256: GRANT_SHA256, nonce: W_NONCE, expiresAtMs: W_EXPIRES };
const GRANTEE_TEXT =
  "SubEtha witness - grantee session v1\n" +
  "witness: https://witness.example\n" +
  "payment: pay_7f3a9c21\n" +
  "grant sha256: b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df\n" +
  "nonce: fedcba9876543210fedcba9876543210\n" +
  "expires: 1796471990000";
const GRANTEE_SIGNATURE = "0x8ce80e1a15480351c62fb49726044d9aca6e0bb6ad970d7659322361b12e82515803ac2481a437dd8c360c0f8285ab12935e0d7cf878e2d75dc6644f31f996281b";
const GRANTEE_REQUEST: GranteeSessionRequest = { version: "subetha-grantee-session-request-v1", paymentId: PAYMENT_ID, grantSha256: GRANT_SHA256, nonce: W_NONCE, expiresAtMs: W_EXPIRES, granteeSignature: GRANTEE_SIGNATURE };
const GRANTEE_CANONICAL =
  '{"expiresAtMs":1796471990000,"grantSha256":"b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df","granteeSignature":"0x8ce80e1a15480351c62fb49726044d9aca6e0bb6ad970d7659322361b12e82515803ac2481a437dd8c360c0f8285ab12935e0d7cf878e2d75dc6644f31f996281b","nonce":"fedcba9876543210fedcba9876543210","paymentId":"pay_7f3a9c21","version":"subetha-grantee-session-request-v1"}';
const GRANTEE_ENCODED =
  "eyJleHBpcmVzQXRNcyI6MTc5NjQ3MTk5MDAwMCwiZ3JhbnRTaGEyNTYiOiJiMzM3Nzc1MGFmNGM0M2JhM2E4MmIwOTU1ZDAwNTJjYTY1MTZkYzIwZWFkNGFkNzkxZGI3YjkwYjQ4MWY3OGRmIiwiZ3JhbnRlZVNpZ25hdHVyZSI6IjB4OGNlODBlMWExNTQ4MDM1MWM2MmZiNDk3MjYwNDRkOWFjYTZlMGJiNmFkOTcwZDc2NTkzMjIzNjFiMTJlODI1MTU4MDNhYzI0ODFhNDM3ZGQ4YzM2MGMwZjgyODVhYjEyOTM1ZTBkN2NmODc4ZTJkNzVkYzY2NDRmMzFmOTk2MjgxYiIsIm5vbmNlIjoiZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTAiLCJwYXltZW50SWQiOiJwYXlfN2YzYTljMjEiLCJ2ZXJzaW9uIjoic3ViZXRoYS1ncmFudGVlLXNlc3Npb24tcmVxdWVzdC12MSJ9";

const HIRE: HireBinding = { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: "worker.subetha.eth", ensBlock: "7654321", endpoint: "https://worker.example/mcp", requester: PAYER, taskId: "task-1", mandateSha256: "33".repeat(32), nonce: "abcdef0123456789abcdef0123456789", expiresAtMs: 1796472600000 };
const PRICES: AcceptedApiTarget = { scheme: "https", host: "api.example.com", port: 443, path: "/v1/prices", method: "GET" };
const WEATHER: AcceptedApiTarget = { scheme: "https", host: "data.example.org", port: 443, path: "/weather/today", method: "GET" };
const TASK: TaskBodyV2 = {
  version: "subetha-task-body-v2",
  taskId: "task-1",
  instruction: "Report the spot price and today's weather.",
  apis: [
    { id: "prices", description: "Spot prices", target: PRICES },
    { id: "weather", description: "Daily weather", target: WEATHER },
  ],
  maxCalls: 3,
};
const TASK_CANONICAL =
  '{"apis":[{"description":"Spot prices","id":"prices","target":{"host":"api.example.com","method":"GET","path":"/v1/prices","port":443,"scheme":"https"}},{"description":"Daily weather","id":"weather","target":{"host":"data.example.org","method":"GET","path":"/weather/today","port":443,"scheme":"https"}}],"instruction":"Report the spot price and today\'s weather.","maxCalls":3,"taskId":"task-1","version":"subetha-task-body-v2"}';
const TASK_SHA256 = "4248403adb152d4e79e503f1e5ae4aa5be695b7d5ad1933634a4cbb37f0d8fbe";
const TARGET_ROWS = '[["prices","https","api.example.com",443,"/v1/prices","GET"],["weather","https","data.example.org",443,"/weather/today","GET"]]';
const TARGETS_SHA256 = "ce8e2e625c405cfd26ea7176fdbe61ee820a4cd458440304348691edd1b9b6b2";
const DELIVERY_SHA256 = "44".repeat(32);
const EXECUTOR = { deliverySha256: DELIVERY_SHA256, witnessOrigin: ORIGIN };

const ACCEPTANCE =
  "SubEtha Proof of Call - task acceptance v2\n" +
  "ens chain: 11155111\n" +
  "ens name: worker.subetha.eth\n" +
  "ens block: 7654321\n" +
  "endpoint: https://worker.example/mcp\n" +
  "requester: 0x826edae8600642288B7E2f7499A6C68f6D76D782\n" +
  "task: task-1\n" +
  "mandate sha256: 3333333333333333333333333333333333333333333333333333333333333333\n" +
  "task sha256: 4248403adb152d4e79e503f1e5ae4aa5be695b7d5ad1933634a4cbb37f0d8fbe\n" +
  "nonce: abcdef0123456789abcdef0123456789\n" +
  "expires: 1796472600000\n" +
  "mode: worker-executor\n" +
  "executor: delivery sha256 4444444444444444444444444444444444444444444444444444444444444444; witness https://witness.example\n" +
  "targets sha256: ce8e2e625c405cfd26ea7176fdbe61ee820a4cd458440304348691edd1b9b6b2";
const ACCEPTANCE_SHA256 = "f8fa72566106e25032a140ed0a46a1a9bfda68995efa28ff7739db8a711df906";
const ACCEPTANCE_SIGNATURE = "0x35d852a7d1c7b14bf086f48d524985044e02561624f7b71ebfd00e318f021c693713592a4f920829b25d8daf47c52dae288bb86612a85a45e301942384c9fed41c";

const BUNDLE_SHA256 = "55".repeat(32);
const STATEMENT_FIELDS = { acceptanceSha256: ACCEPTANCE_SHA256, taskId: "task-1", seq: 1, paymentId: PAYMENT_ID, grantSha256: GRANT_SHA256 };
const STATEMENT_BUNDLE =
  "SubEtha Proof of Call - execution statement v1\n" +
  "acceptance sha256: f8fa72566106e25032a140ed0a46a1a9bfda68995efa28ff7739db8a711df906\n" +
  "task: task-1\n" +
  "seq: 1\n" +
  "payment: pay_7f3a9c21\n" +
  "grant sha256: b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df\n" +
  "outcome: bundle\n" +
  "bundle sha256: 5555555555555555555555555555555555555555555555555555555555555555\n" +
  "reason: -";
const STATEMENT_BUNDLE_SIGNATURE = "0x90b5060e5adaf7fc5a304b2188f936eb2636799b755a85d91167269ad8d1454a41b31bf7f00599b223e66e05a6a8dd9d6163d37bd073d1c58d8c400b166e37f51b";
const STATEMENT_FAILED =
  "SubEtha Proof of Call - execution statement v1\n" +
  "acceptance sha256: f8fa72566106e25032a140ed0a46a1a9bfda68995efa28ff7739db8a711df906\n" +
  "task: task-1\n" +
  "seq: 1\n" +
  "payment: pay_7f3a9c21\n" +
  "grant sha256: b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df\n" +
  "outcome: failed\n" +
  "bundle sha256: -\n" +
  "reason: attach:deadline_before_gate";
const STATEMENT_FAILED_SIGNATURE = "0x6dde26d5ca03fa83603b0d52d07089bb084f3c5046d6307ff4fc1eaee917c0fa42423493517c39bca54ac87566b158d39cc93d7f1842b9e216784228e69b0d811c";

const SUPPLIED_ROWS = [
  [1, "verified", 1, "66".repeat(32)],
  [2, "not_verified", 2, null],
  [3, "refused", null, null],
] as const;
const SUPPLIED_CANONICAL = '[[1,"verified",1,"6666666666666666666666666666666666666666666666666666666666666666"],[2,"not_verified",2,null],[3,"refused",null,null]]';
const SUPPLIED_SHA256 = "ae753872ceeb29b5eaafdb4720a1e644dd54ee76b0a026571ec939c6cfc88f58";
const ANSWER_DIGESTS = { acceptanceSha256: ACCEPTANCE_SHA256, taskId: "task-1", answerSha256: "77".repeat(32), claimsSha256: "88".repeat(32), suppliedSha256: SUPPLIED_SHA256 };
const ANSWER =
  "SubEtha Proof of Call - task answer v2\n" +
  "acceptance sha256: f8fa72566106e25032a140ed0a46a1a9bfda68995efa28ff7739db8a711df906\n" +
  "task: task-1\n" +
  "answer sha256: 7777777777777777777777777777777777777777777777777777777777777777\n" +
  "claims sha256: 8888888888888888888888888888888888888888888888888888888888888888\n" +
  "supplied sha256: ae753872ceeb29b5eaafdb4720a1e644dd54ee76b0a026571ec939c6cfc88f58";

const FINAL_ORDER_JSON =
  '{"order_id":"0000000000000000000000000000000000112233445566778899aabbccddeeff","payer_pk":{"x":"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a","y":"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b"},"curve":"grumpkin","target":{"host":"api.example.com","port":443,"path":"/v1/prices"},"request":{"framing":"phase5-get-public-v1","method":"GET","content_type":"","body_len":0,"body_commitment_hex":"","executor_header":"","max_executor_value_len":0,"payment_header":{"name":"PAYMENT-SIGNATURE","value":"header-value-1"}}}';
const FINAL_ORDER_B64 = Buffer.from(FINAL_ORDER_JSON).toString("base64");
const TASK_SECRET = "99".repeat(32);
const RESERVATION_ID = "res_0123456789abcdef";
const HANDOVER: ExecuteCallInput = {
  taskId: "task-1",
  taskSecret: TASK_SECRET,
  seq: 1,
  reservationId: RESERVATION_ID,
  grant: GRANT,
  finalOrderB64: FINAL_ORDER_B64,
  target: { host: "api.example.com", port: 443, path: "/v1/prices", method: "GET" },
  deadlines: { credentialExpiresAt: 1796472030000, sessionBy: 1796472170000 },
};
const HANDOVER_SHA256 = "8dff829a02d0add19f9c69e62f5a40a8d795cbc4c30c09c8d9929bdc6841a132";

const b64url = (text: string | Uint8Array): string => Buffer.from(text).toString("base64url");
const detailOf = (result: { readonly ok: boolean; readonly reason?: string; readonly detail?: string }): string => (result.ok ? "ok" : `${result.reason}/${result.detail}`);
const reasonOf = (result: { readonly ok: boolean; readonly reason?: string }): string => (result.ok ? "ok" : (result.reason ?? ""));
const nested = (depth: number): unknown => {
  let value: unknown = 1;
  for (let level = 0; level < depth; level += 1) value = level % 2 === 0 ? [value] : { a: value };
  return value;
};
const recover = (message: string, signature: string): Promise<string> => recoverMessageAddress({ message, signature: signature as `0x${string}` });
/** Each line changed alone (its last character), plus a trailing newline, CRLF, a dropped line and two lines swapped. */
const mutations = (text: string): string[] => {
  const rows = text.split("\n");
  const flip = (line: string): string => `${line.slice(0, -1)}${line.endsWith("0") ? "1" : "0"}`;
  const out = rows.map((_, index) => rows.map((other, at) => (at === index ? flip(other) : other)).join("\n"));
  out.push(`${text}\n`, text.replaceAll("\n", "\r\n"), rows.slice(0, -1).join("\n"), [...rows.slice(0, -2), rows[rows.length - 1], rows[rows.length - 2]].join("\n"));
  return out;
};
const HOSTILE: readonly unknown[] = [null, undefined, "x", "", 0, 1, -1, 1.5, true, false, [], [[]], {}, { ok: true }, { ok: false }, { error: "x" }, nested(9), JSON.parse('{"__proto__":1}'), JSON.parse('{"a":{"constructor":1}}'), "\ud800", new Map(), new Date(0), Symbol.iterator, () => 1, 10n];

// ---------------------------------------------------------------------------------------------------------------
// 3.1, 3.2: versions and the grant
// ---------------------------------------------------------------------------------------------------------------

describe("3.1 the new path family, versions and token", () => {
  it("are the frozen values, all different from the session contract's", () => {
    expect(GRANT_VERSION).toBe("subetha-execution-grant-v1");
    expect(GRANT_VIEW_VERSION).toBe("subetha-grant-view-v1");
    expect(GRANTEE_REQUEST_VERSION).toBe("subetha-grantee-session-request-v1");
    expect(GRANT_UPGRADE_TOKEN).toBe("subetha-verifier-grant-stream/1");
    expect(HEADER_GRANT_SESSION_REQUEST).toBe("x-subetha-grant-session-request");
    expect(GRANT_PATH).toBe("/v1/verifier-grants");
    expect(MAX_GRANT_AHEAD_MS).toBe(120000);
    expect(MAX_GRANT_BODY_BYTES).toBe(2048);
    expect(GRANT_UPGRADE_TOKEN).not.toBe(SESSION_UPGRADE_TOKEN);
    expect(GRANT_TEXT_HEADER).toBe("SubEtha witness - execution grant v1");
    expect(GRANTEE_SESSION_TEXT_HEADER).toBe("SubEtha witness - grantee session v1");
    expect(EXECUTION_STATEMENT_TEXT_HEADER).toBe("SubEtha Proof of Call - execution statement v1");
    expect(ACCEPTANCE_TEXT_HEADER_V2).toBe("SubEtha Proof of Call - task acceptance v2");
    expect(ANSWER_TEXT_HEADER_V2).toBe("SubEtha Proof of Call - task answer v2");
  });

  it("the paths take a routable payment id only", () => {
    expect(grantViewPath(PAYMENT_ID)).toBe("/v1/verifier-grants/pay_7f3a9c21");
    expect(grantSessionPath(PAYMENT_ID)).toBe("/v1/verifier-grants/pay_7f3a9c21/session");
    for (const bad of ["..", ".a", "a/b", "a?b", "a%2Fb", "", "p".repeat(65), "a/session"]) {
      expect(() => grantViewPath(bad), bad).toThrow(WitnessFormatError);
      expect(() => grantSessionPath(bad), bad).toThrow(WitnessFormatError);
    }
  });

  it("no signing text's first line equals, or is a prefix of, another's (every text of the package)", () => {
    const headers = [EXECUTION_TEXT_HEADER, SESSION_TEXT_HEADER, ACCEPTANCE_TEXT_HEADER, ANSWER_TEXT_HEADER, GRANT_TEXT_HEADER, GRANTEE_SESSION_TEXT_HEADER, EXECUTION_STATEMENT_TEXT_HEADER, ACCEPTANCE_TEXT_HEADER_V2, ANSWER_TEXT_HEADER_V2];
    expect(new Set(headers).size).toBe(9);
    for (const a of headers) {
      for (const b of headers) {
        if (a !== b) expect(`${b}\n`.startsWith(a), `${a} / ${b}`).toBe(false);
      }
    }
    // Each builder of this module emits its own first line.
    expect(GRANT_TEXT.split("\n")[0]).toBe(GRANT_TEXT_HEADER);
    expect(GRANTEE_TEXT.split("\n")[0]).toBe(GRANTEE_SESSION_TEXT_HEADER);
    expect(STATEMENT_BUNDLE.split("\n")[0]).toBe(EXECUTION_STATEMENT_TEXT_HEADER);
    expect(ACCEPTANCE.split("\n")[0]).toBe(ACCEPTANCE_TEXT_HEADER_V2);
    expect(ANSWER.split("\n")[0]).toBe(ANSWER_TEXT_HEADER_V2);
  });
});

describe("3.2 execution grant: text 7.5", () => {
  it("is the frozen text, line for line: nine lines, LF only, no trailing newline", () => {
    expect(grantText(GRANT_FIELDS)).toBe(GRANT_TEXT);
    expect(grantTextOf(GRANT, ORIGIN)).toBe(GRANT_TEXT);
    expect(GRANT_TEXT.split("\n")).toHaveLength(9);
    expect(GRANT_TEXT.split("\n").map((line) => line.split(": ")[0])).toEqual(["SubEtha witness - execution grant v1", "witness", "payment", "order", "intent sha256", "final order sha256", "grantee", "nonce", "expires"]);
    expect(GRANT_TEXT.endsWith("\n")).toBe(false);
    expect(GRANT_TEXT.includes("\r")).toBe(false);
    expect(grantSha256(GRANT_TEXT)).toBe(GRANT_SHA256);
    expect(sha256Hex(Buffer.from(GRANT_TEXT, "utf8"))).toBe(GRANT_SHA256);
  });

  it("deterministic EIP-191 vector: the fixed text, the payer's signature, the recovered address", async () => {
    expect(isSignatureHex(GRANT_SIGNATURE)).toBe(true);
    expect(await recover(GRANT_TEXT, GRANT_SIGNATURE)).toBe(PAYER);
    expect(await recover(grantTextOf(GRANT, ORIGIN), GRANT.payerSignature)).toBe(PAYER);
  });

  it("one mutation per bound field: each field changed alone recovers another signer", async () => {
    const changes: [string, Partial<typeof GRANT_FIELDS>][] = [
      ["witness origin (cross-origin replay)", { witnessOrigin: OTHER_ORIGIN }],
      ["payment id (cross-purchase replay)", { paymentId: "pay_7f3a9c22" }],
      ["order id", { orderId: `${"0".repeat(32)}${"f".repeat(32)}` }],
      ["intent digest", { intentSha256: "33".repeat(32) }],
      ["final-order digest", { finalOrderSha256: "33".repeat(32) }],
      ["grantee", { grantee: PAYER }],
      ["nonce", { nonce: "f".repeat(32) }],
      ["expiry", { expiresAtMs: EXPIRES + 1 }],
    ];
    expect(changes.map(([, change]) => Object.keys(change)[0]).sort()).toEqual(Object.keys(GRANT_FIELDS).sort());
    const texts = new Set<string>([GRANT_TEXT]);
    for (const [name, change] of changes) {
      const message = grantText({ ...GRANT_FIELDS, ...change });
      texts.add(message);
      expect(await recover(message, GRANT_SIGNATURE), name).not.toBe(PAYER);
      expect(grantSha256(message), name).not.toBe(GRANT_SHA256);
    }
    expect(texts.size).toBe(9);
    // The text itself: every line changed alone, a trailing newline, CRLF, a dropped line, two lines swapped.
    const mutated = mutations(GRANT_TEXT);
    expect(new Set(mutated).size).toBe(13);
    for (const message of mutated) expect(await recover(message, GRANT_SIGNATURE)).not.toBe(PAYER);
  });

  it("cross-origin and cross-purchase replay: the verifier builds the text from its own origin and the path it serves", async () => {
    // A grant signed for one origin, presented at another: the other witness builds the text with ITS origin.
    expect(await recover(grantTextOf(GRANT, OTHER_ORIGIN), GRANT.payerSignature)).not.toBe(PAYER);
    expect(await recover(grantTextOf(GRANT, "http://127.0.0.1:8080"), GRANT.payerSignature)).not.toBe(PAYER);
    // The signature of one purchase's grant inside a grant naming another purchase, order or digest.
    for (const other of [{ paymentId: "pay_other" }, { orderId: `${"0".repeat(32)}${"e".repeat(32)}` }, { intentSha256: "ab".repeat(32) }, { finalOrderSha256: "cd".repeat(32) }, { grantee: RECIPIENT }]) {
      const forged = { ...GRANT, ...other };
      expect(parseExecutionGrant(forged).ok).toBe(true);
      expect(await recover(grantTextOf(forged, ORIGIN), forged.payerSignature), JSON.stringify(other)).not.toBe(PAYER);
    }
  });

  it("refuses any value that could add or split a line", () => {
    const bad: Record<string, unknown>[] = [
      { witnessOrigin: "https://witness.example\nnonce: 0" },
      { witnessOrigin: "https://witness.example/" },
      { witnessOrigin: "http://witness.example" },
      { paymentId: "pay\n1" },
      { paymentId: "pay 1" },
      { paymentId: "" },
      { paymentId: ".hidden" },
      { orderId: "ab".repeat(32) },
      { intentSha256: "A".repeat(64) },
      { finalOrderSha256: "2".repeat(63) },
      { grantee: WORKER.toLowerCase() },
      { grantee: `${WORKER}\n` },
      { grantee: "0x00" },
      { nonce: "0".repeat(64) },
      { nonce: `${"0".repeat(31)}\n` },
      { expiresAtMs: 0 },
      { expiresAtMs: 1.5 },
      { expiresAtMs: 2 ** 53 },
      { expiresAtMs: "1796472000000" },
    ];
    for (const change of bad) expect(() => grantText({ ...GRANT_FIELDS, ...change } as typeof GRANT_FIELDS), JSON.stringify(change)).toThrow(WitnessFormatError);
    for (const text of ["", "x", SESSION_TEXT_HEADER, `${SESSION_TEXT_HEADER}\n`, GRANT_TEXT_HEADER, GRANTEE_TEXT, ` ${GRANT_TEXT}`]) expect(() => grantSha256(text), text).toThrow(WitnessFormatError);
    expect(() => grantSha256(undefined as unknown as string)).toThrow(WitnessFormatError);
  });

  it("freshness, in milliseconds: strictly in the future, at most 120 s ahead", () => {
    const now = 1796471900000;
    expect(grantExpiryFresh(now + 1, now)).toBe(true);
    expect(grantExpiryFresh(now + 120000, now)).toBe(true);
    expect(grantExpiryFresh(now + 120001, now)).toBe(false);
    expect(grantExpiryFresh(now, now)).toBe(false);
    expect(grantExpiryFresh(now - 1, now)).toBe(false);
    expect(grantExpiryFresh(1.5, 1)).toBe(false);
    expect(grantExpiryFresh(now + 1, Number.NaN)).toBe(false);
  });

  it("the grant object: canonical JSON, exactly nine keys, each field under its pattern", () => {
    expect(canonicalJson(GRANT)).toBe(GRANT_CANONICAL);
    expect(parseExecutionGrant(GRANT)).toEqual({ ok: true, value: GRANT });
    expect(parseExecutionGrant(JSON.parse(GRANT_CANONICAL))).toEqual({ ok: true, value: GRANT });
    const changes: [Record<string, unknown>, string][] = [
      [{ version: "subetha-verifier-session-request-v1" }, "version"],
      [{ version: "subetha-execution-grant-v2" }, "version"],
      [{ paymentId: "a/b" }, "payment_id"],
      [{ paymentId: "p".repeat(65) }, "payment_id"],
      [{ paymentId: ".hidden" }, "payment_id"],
      [{ orderId: "ab".repeat(32) }, "order_id"],
      [{ intentSha256: "A".repeat(64) }, "intent_sha256"],
      [{ finalOrderSha256: "2".repeat(63) }, "final_order_sha256"],
      [{ grantee: WORKER.toLowerCase() }, "grantee"],
      [{ grantee: WORKER.toUpperCase().replace("0X", "0x") }, "grantee"],
      [{ grantee: "worker.subetha.eth" }, "grantee"],
      [{ grantee: [WORKER] }, "grantee"],
      [{ nonce: "0".repeat(64) }, "nonce"],
      [{ nonce: NONCE.toUpperCase() }, "nonce"],
      [{ expiresAtMs: 0 }, "expires"],
      [{ expiresAtMs: -1 }, "expires"],
      [{ expiresAtMs: 1.5 }, "expires"],
      [{ expiresAtMs: 2 ** 53 }, "expires"],
      [{ expiresAtMs: "1796472000000" }, "expires"],
      [{ payerSignature: "0x00" }, "payer_signature"],
      [{ payerSignature: `0x${"11".repeat(32)}${"ff".repeat(32)}1b` }, "payer_signature"],
      [{ payerSignature: GRANT_SIGNATURE.toUpperCase() }, "payer_signature"],
    ];
    for (const [change, detail] of changes) expect(detailOf(parseExecutionGrant({ ...GRANT, ...change })), JSON.stringify(change)).toBe(`grant_invalid/${detail}`);
    for (const extra of [{ verifierAddress: "127.0.0.1:1" }, { host: "x" }, { witnessOrigin: ORIGIN }, { grantees: [WORKER] }, { scope: "all" }, { granteeSignature: GRANTEE_SIGNATURE }, { sessionBy: 1 }]) {
      expect(detailOf(parseExecutionGrant({ ...GRANT, ...extra })), JSON.stringify(extra)).toBe("grant_invalid/shape");
    }
    for (const key of Object.keys(GRANT)) {
      const missing = Object.fromEntries(Object.entries(GRANT).filter(([name]) => name !== key));
      expect(detailOf(parseExecutionGrant(missing)), key).toBe("grant_invalid/shape");
    }
    expect(detailOf(parseExecutionGrant(JSON.parse(GRANT_CANONICAL.replace('{"expiresAtMs"', '{"__proto__":1,"expiresAtMs"'))))).toBe("grant_invalid/bounds");
    expect(detailOf(parseExecutionGrant({ ...GRANT, grantee: nested(9) }))).toBe("grant_invalid/bounds");
    for (const value of HOSTILE) expect(reasonOf(parseExecutionGrant(value))).toBe("grant_invalid");
  });

  it("the registration body is the canonical JSON of the grant, and the largest grant fits its 2 KiB", () => {
    expect(grantBody(GRANT)).toBe(GRANT_CANONICAL);
    expect(grantBody(Object.fromEntries(Object.entries(GRANT).reverse()) as unknown as ExecutionGrant)).toBe(GRANT_CANONICAL);
    expect(parseGrantBody(Buffer.from(GRANT_CANONICAL))).toEqual({ ok: true, value: GRANT });
    expect(parseGrantBody(GRANT_CANONICAL)).toEqual({ ok: true, value: GRANT });
    const largest = { ...GRANT, paymentId: "p".repeat(64), expiresAtMs: 2 ** 53 - 1 };
    expect(Buffer.byteLength(grantBody(largest))).toBeLessThan(MAX_GRANT_BODY_BYTES / 2);
    expect(parseGrantBody(grantBody(largest))).toEqual({ ok: true, value: largest });
    expect(() => grantBody({ ...GRANT, grantee: WORKER.toLowerCase() })).toThrow(WitnessFormatError);
    expect(() => grantBody({ ...GRANT, witnessOrigin: ORIGIN } as unknown as ExecutionGrant)).toThrow(WitnessFormatError);
  });

  it("refuses every other encoding of the registration body (RT-1's list) with the one fixed code", () => {
    const C = GRANT_CANONICAL;
    const cases: [string, unknown, string][] = [
      ["JSON with a space", C.replace('"nonce":', '"nonce": '), "not_canonical"],
      ["JSON with a trailing newline", `${C}\n`, "not_canonical"],
      ["pretty-printed", JSON.stringify(GRANT, null, 2), "not_canonical"],
      ["another key order", JSON.stringify(GRANT), "not_canonical"],
      ["a duplicate key", C.replace('{"expiresAtMs":', '{"expiresAtMs":1,"expiresAtMs":'), "not_canonical"],
      ["a duplicate grantee", C.replace('"grantee":', `"grantee":"${PAYER}","grantee":`), "not_canonical"],
      ["an escaped character", C.replace("pay_7f3a9c21", "pay\\u005f7f3a9c21"), "not_canonical"],
      ["a float", C.replace("1796472000000", "1796472000000.5"), "not_canonical"],
      ["an exponent", C.replace("1796472000000", "1796472e6"), "not_canonical"],
      ["2^53", C.replace("1796472000000", "9007199254740992"), "not_canonical"],
      ["minus zero", C.replace("1796472000000", "-0"), "not_canonical"],
      ["a negative expiry", C.replace("1796472000000", "-1"), "expires"],
      ["an extra key", canonicalJson({ ...GRANT, verifierAddress: "127.0.0.1:1" }), "shape"],
      ["a __proto__ key", C.replace('{"expiresAtMs"', '{"__proto__":1,"expiresAtMs"'), "bounds"],
      ["a constructor key", C.replace('"expiresAtMs"', '"constructor":1,"expiresAtMs"'), "bounds"],
      ["a prototype key", C.replace(',"version"', ',"prototype":1,"version"'), "bounds"],
      ["nesting of depth 9", JSON.stringify(nested(9)), "bounds"],
      ["2,049 bytes", " ".repeat(MAX_GRANT_BODY_BYTES + 1), "body_too_long"],
      ["2,049 bytes of two-byte characters", Buffer.from("é".repeat(1025)), "body_too_long"],
      ["2,048 bytes that are not JSON", "A".repeat(MAX_GRANT_BODY_BYTES), "not_json"],
      ["invalid UTF-8", Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d]), "not_utf8"],
      ["a byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(C)]), "not_json"],
      ["base64url of the grant (the header encoding)", b64url(C), "not_json"],
      ["not JSON", "hello", "not_json"],
      ["an array", "[]", "shape"],
      ["a list holding the grant", `[${C}]`, "shape"],
      ["a grantee session request", GRANTEE_CANONICAL, "shape"],
      ["empty", "", "body_missing"],
      ["empty bytes", new Uint8Array(0), "body_missing"],
      ["absent", undefined, "body_missing"],
      ["an already parsed object", GRANT, "body_missing"],
    ];
    for (const [name, value, detail] of cases) expect(detailOf(parseGrantBody(value)), name).toBe(`grant_invalid/${detail}`);
    for (const key of Object.keys(GRANT)) {
      const missing = Object.fromEntries(Object.entries(GRANT).filter(([name]) => name !== key));
      expect(detailOf(parseGrantBody(canonicalJson(missing))), key).toBe("grant_invalid/shape");
    }
    for (const value of HOSTILE) expect(reasonOf(parseGrantBody(value))).toBe("grant_invalid");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Cross-domain refusals
// ---------------------------------------------------------------------------------------------------------------

describe("cross-domain: no signature of one text verifies as another", () => {
  const SHARED = { witnessOrigin: ORIGIN, paymentId: PAYMENT_ID, orderId: ORDER_ID, intentSha256: "11".repeat(32), finalOrderSha256: "22".repeat(32) };

  it("a 7.3 or session-request signature presented as a grant, and the reverse", async () => {
    // A key generated for this run only; nothing of it is stored. The same payer signs all three texts.
    const payer = privateKeyToAccount(generatePrivateKey());
    const execution = executionRequestText({ ...SHARED, idempotencyKey: NONCE, expiresAtMs: EXPIRES });
    const session = sessionRequestText({ ...SHARED, nonce: NONCE, expiresAtMs: EXPIRES });
    const grant = grantText({ ...SHARED, grantee: WORKER, nonce: NONCE, expiresAtMs: EXPIRES });
    expect(new Set([execution, session, grant]).size).toBe(3);
    const overExecution = await payer.signMessage({ message: execution });
    const overSession = await payer.signMessage({ message: session });
    const overGrant = await payer.signMessage({ message: grant });
    // The witness recovers against the text it builds itself for the route that was called.
    const asGrant = (signature: string): Promise<string> => recover(grantTextOf({ ...GRANT, payerSignature: signature }, ORIGIN), signature);
    expect(await asGrant(overGrant)).toBe(payer.address);
    expect(await asGrant(overExecution)).not.toBe(payer.address);
    expect(await asGrant(overSession)).not.toBe(payer.address);
    expect(await recover(execution, overGrant)).not.toBe(payer.address);
    expect(await recover(session, overGrant)).not.toBe(payer.address);
    // The frozen grant signature under every other text of the same purchase.
    for (const message of [execution, session, GRANTEE_TEXT, STATEMENT_BUNDLE, ACCEPTANCE, ANSWER]) expect(await recover(message, GRANT_SIGNATURE)).not.toBe(PAYER);
  });

  it("a grant as a grantee request and the reverse; the worker's four texts never stand in for each other", async () => {
    const key = privateKeyToAccount(generatePrivateKey());
    const grant = grantText({ ...GRANT_FIELDS, grantee: key.address });
    const digest = grantSha256(grant);
    const grantee = granteeSessionText({ ...GRANTEE_FIELDS, grantSha256: digest });
    const overGrant = await key.signMessage({ message: grant });
    const overGrantee = await key.signMessage({ message: grantee });
    // A payer that is also the grantee: its grant signature is not a grantee signature, and the reverse.
    expect(await recover(grantee, overGrant)).not.toBe(key.address);
    expect(await recover(grant, overGrantee)).not.toBe(key.address);
    expect(await recover(grantee, overGrantee)).toBe(key.address);
    // The frozen worker signatures: each verifies its own text and none of the others.
    const own: [string, string][] = [
      [GRANTEE_TEXT, GRANTEE_SIGNATURE],
      [STATEMENT_BUNDLE, STATEMENT_BUNDLE_SIGNATURE],
      [STATEMENT_FAILED, STATEMENT_FAILED_SIGNATURE],
      [ACCEPTANCE, ACCEPTANCE_SIGNATURE],
    ];
    for (const [text, signature] of own) {
      for (const [other] of own) {
        const signer = await recover(other, signature);
        if (other === text) expect(signer).toBe(WORKER);
        else expect(signer).not.toBe(WORKER);
      }
      expect(await recover(GRANT_TEXT, signature)).not.toBe(WORKER);
      expect(await recover(ANSWER, signature)).not.toBe(WORKER);
    }
  });

  it("the objects and encodings are not interchangeable either", () => {
    const session: VerifierSessionRequest = { version: "subetha-verifier-session-request-v1", paymentId: PAYMENT_ID, orderId: ORDER_ID, intentSha256: "11".repeat(32), finalOrderSha256: "22".repeat(32), nonce: NONCE, expiresAtMs: EXPIRES, payerSignature: GRANT_SIGNATURE };
    expect(parseVerifierSessionRequest(session).ok).toBe(true);
    expect(detailOf(parseExecutionGrant(session))).toBe("grant_invalid/shape");
    expect(detailOf(parseExecutionGrant({ ...session, grantee: WORKER }))).toBe("grant_invalid/version");
    expect(parseVerifierSessionRequest(GRANT).ok).toBe(false);
    expect(parseVerifierSessionRequest({ ...GRANT, version: "subetha-verifier-session-request-v1" }).ok).toBe(false);
    // A grant, and a session request, in the grantee request header; a grantee request in the session request header.
    expect(detailOf(decodeGranteeRequest(b64url(GRANT_CANONICAL), PAYMENT_ID))).toBe("session_request_invalid/shape");
    expect(detailOf(decodeGranteeRequest(encodeSessionRequest(session), PAYMENT_ID))).toBe("session_request_invalid/shape");
    expect(decodeSessionRequest(GRANTEE_ENCODED, PAYMENT_ID)).toEqual({ ok: false, reason: "session_request_invalid" });
    expect(detailOf(parseExecutionGrant(GRANTEE_REQUEST))).toBe("grant_invalid/shape");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3.4: the grantee's attach
// ---------------------------------------------------------------------------------------------------------------

describe("3.4 grantee session request: text 7.6 and its header encoding", () => {
  it("is the frozen text: six lines, LF only, no trailing newline", () => {
    expect(granteeSessionText(GRANTEE_FIELDS)).toBe(GRANTEE_TEXT);
    expect(GRANTEE_TEXT.split("\n")).toHaveLength(6);
    expect(GRANTEE_TEXT.split("\n").map((line) => line.split(": ")[0])).toEqual(["SubEtha witness - grantee session v1", "witness", "payment", "grant sha256", "nonce", "expires"]);
    expect(GRANTEE_TEXT.endsWith("\n")).toBe(false);
    expect(sha256Hex(GRANTEE_TEXT)).toBe("8097add5ab9b6fb46704a91631113178ff28e59f7ecf4198adf18f32857bb922");
  });

  it("deterministic EIP-191 vector: the worker's signature recovers the grant's grantee", async () => {
    expect(isSignatureHex(GRANTEE_SIGNATURE)).toBe(true);
    expect(await recover(GRANTEE_TEXT, GRANTEE_SIGNATURE)).toBe(WORKER);
    expect(await recover(GRANTEE_TEXT, GRANTEE_SIGNATURE)).toBe(GRANT.grantee);
  });

  it("one mutation per bound field, the witness origin included (cross-origin replay)", async () => {
    const changes: [string, Partial<typeof GRANTEE_FIELDS>][] = [
      ["witness origin (cross-origin replay)", { witnessOrigin: OTHER_ORIGIN }],
      ["payment id (cross-purchase replay)", { paymentId: "pay_7f3a9c22" }],
      ["grant digest (another grant of the same payer)", { grantSha256: "ab".repeat(32) }],
      ["nonce", { nonce: "f".repeat(32) }],
      ["expiry", { expiresAtMs: W_EXPIRES + 1 }],
    ];
    expect(changes.map(([, change]) => Object.keys(change)[0]).sort()).toEqual(Object.keys(GRANTEE_FIELDS).sort());
    for (const [name, change] of changes) expect(await recover(granteeSessionText({ ...GRANTEE_FIELDS, ...change }), GRANTEE_SIGNATURE), name).not.toBe(WORKER);
    const mutated = mutations(GRANTEE_TEXT);
    expect(new Set(mutated).size).toBe(10);
    for (const message of mutated) expect(await recover(message, GRANTEE_SIGNATURE)).not.toBe(WORKER);
  });

  it("refuses any value that could add or split a line", () => {
    for (const change of [{ witnessOrigin: "https://witness.example/" }, { witnessOrigin: "https://w.example\npayment: x" }, { paymentId: "pay 1" }, { paymentId: ".hidden" }, { grantSha256: "A".repeat(64) }, { grantSha256: `${"a".repeat(63)}\n` }, { nonce: "0".repeat(31) }, { expiresAtMs: 0 }, { expiresAtMs: "1" }]) {
      expect(() => granteeSessionText({ ...GRANTEE_FIELDS, ...change } as typeof GRANTEE_FIELDS), JSON.stringify(change)).toThrow(WitnessFormatError);
    }
  });

  it("encodes the fixed request to the frozen bytes, and decodes it and only it", () => {
    expect(canonicalJson(GRANTEE_REQUEST)).toBe(GRANTEE_CANONICAL);
    expect(encodeGranteeRequest(GRANTEE_REQUEST)).toBe(GRANTEE_ENCODED);
    expect(Buffer.from(GRANTEE_ENCODED, "base64url").toString("utf8")).toBe(GRANTEE_CANONICAL);
    expect(GRANTEE_ENCODED.length).toBeLessThanOrEqual(MAX_SESSION_REQUEST_CHARS);
    expect(decodeGranteeRequest(GRANTEE_ENCODED, PAYMENT_ID)).toEqual({ ok: true, value: GRANTEE_REQUEST });
    expect(granteeAttachHeaders(GRANTEE_REQUEST)).toEqual({ connection: "Upgrade", upgrade: "subetha-verifier-grant-stream/1", "x-subetha-grant-session-request": GRANTEE_ENCODED });
    // The largest request still fits the header bound.
    const largest = { ...GRANTEE_REQUEST, paymentId: "p".repeat(64), expiresAtMs: 2 ** 53 - 1 };
    expect(encodeGranteeRequest(largest).length).toBeLessThanOrEqual(MAX_SESSION_REQUEST_CHARS);
    expect(decodeGranteeRequest(encodeGranteeRequest(largest), "p".repeat(64))).toEqual({ ok: true, value: largest });
  });

  it("refuses every other encoding (RT-1's list) with the one fixed code", () => {
    const standard = Buffer.from(`${GRANTEE_CANONICAL} `).toString("base64");
    expect(standard.endsWith("=")).toBe(true);
    const E = GRANTEE_ENCODED;
    const C = GRANTEE_CANONICAL;
    const cases: [string, unknown, string][] = [
      ["padding (one)", `${E}=`, "header_alphabet"],
      ["padding (standard base64)", standard, "header_alphabet"],
      ["a plus", `${E.slice(0, 10)}+${E.slice(11)}`, "header_alphabet"],
      ["a slash", `${E.slice(0, 10)}/${E.slice(11)}`, "header_alphabet"],
      ["a dangling character (length 1 mod 4)", `${E}A`, "base64url_not_canonical"],
      ["a trailing NUL byte", `${E}AA`, "not_json"],
      ["whitespace before", ` ${E}`, "header_alphabet"],
      ["whitespace inside", `${E.slice(0, 40)} ${E.slice(40)}`, "header_alphabet"],
      ["a line break after", `${E}\n`, "header_alphabet"],
      ["JSON with a space", b64url(C.replace('"nonce":', '"nonce": ')), "not_canonical"],
      ["JSON with a trailing newline", b64url(`${C}\n`), "not_canonical"],
      ["another key order", b64url(JSON.stringify(GRANTEE_REQUEST)), "not_canonical"],
      ["a duplicate key", b64url(C.replace('{"expiresAtMs":', '{"expiresAtMs":1,"expiresAtMs":')), "not_canonical"],
      ["an escaped character", b64url(C.replace("pay_7f3a9c21", "pay\\u005f7f3a9c21")), "not_canonical"],
      ["a float", b64url(C.replace("1796471990000", "1796471990000.5")), "not_canonical"],
      ["an exponent", b64url(C.replace("1796471990000", "179647199e4")), "not_canonical"],
      ["2^53", b64url(C.replace("1796471990000", "9007199254740992")), "not_canonical"],
      ["minus zero", b64url(C.replace("1796471990000", "-0")), "not_canonical"],
      ["a negative expiry", b64url(C.replace("1796471990000", "-1")), "expires"],
      ["an extra key", b64url(canonicalJson({ ...GRANTEE_REQUEST, verifierAddress: "127.0.0.1:1" })), "shape"],
      ["a grantee named in the request", b64url(canonicalJson({ ...GRANTEE_REQUEST, grantee: WORKER })), "shape"],
      ["a __proto__ key", b64url(C.replace('{"expiresAtMs"', '{"__proto__":1,"expiresAtMs"')), "bounds"],
      ["a constructor key", b64url(C.replace('"expiresAtMs"', '"constructor":1,"expiresAtMs"')), "bounds"],
      ["a prototype key", b64url(C.replace(',"version"', ',"prototype":1,"version"')), "bounds"],
      ["nesting of depth 9", b64url(JSON.stringify(nested(9))), "bounds"],
      ["1,025 characters", "A".repeat(1025), "header_too_long"],
      ["1,024 characters that are not JSON", "A".repeat(1024), "not_json"],
      ["invalid UTF-8", b64url(Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])), "not_utf8"],
      ["a byte order mark", b64url(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(C)])), "not_json"],
      ["not JSON", b64url("hello"), "not_json"],
      ["an array", b64url("[]"), "shape"],
      ["empty", "", "header_missing"],
      ["absent", undefined, "header_missing"],
      ["an array of values", [E, E], "header_missing"],
    ];
    for (const [name, value, detail] of cases) {
      const result = decodeGranteeRequest(value, PAYMENT_ID);
      expect(detailOf(result), name).toBe(`session_request_invalid/${detail}`);
    }
    // A non-canonical final character decodes to the same bytes: only the spelling differs.
    const last = E.slice(-1);
    const sameBytes = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".split("").find((char) => char !== last && Buffer.from(`${E.slice(0, -1)}${char}`, "base64url").toString("utf8") === C);
    if (sameBytes !== undefined) expect(detailOf(decodeGranteeRequest(`${E.slice(0, -1)}${sameBytes}`, PAYMENT_ID))).toBe("session_request_invalid/base64url_not_canonical");
    expect(E.length % 4 === 0 || sameBytes !== undefined).toBe(true);
    for (const key of Object.keys(GRANTEE_REQUEST)) {
      const missing = Object.fromEntries(Object.entries(GRANTEE_REQUEST).filter(([name]) => name !== key));
      expect(detailOf(decodeGranteeRequest(b64url(canonicalJson(missing)), PAYMENT_ID)), key).toBe("session_request_invalid/shape");
    }
    const changes: [Record<string, unknown>, string][] = [
      [{ version: "subetha-verifier-session-request-v1" }, "version"],
      [{ paymentId: "p".repeat(65) }, "payment_id"],
      [{ grantSha256: "A".repeat(64) }, "grant_sha256"],
      [{ nonce: W_NONCE.toUpperCase() }, "nonce"],
      [{ expiresAtMs: 0 }, "expires"],
      [{ granteeSignature: "0x00" }, "grantee_signature"],
      [{ granteeSignature: `0x${"11".repeat(32)}${"ff".repeat(32)}1b` }, "grantee_signature"],
    ];
    for (const [change, detail] of changes) {
      const value = { ...GRANTEE_REQUEST, ...change };
      expect(detailOf(decodeGranteeRequest(b64url(canonicalJson(value)), PAYMENT_ID)), JSON.stringify(change)).toBe(`session_request_invalid/${detail}`);
      expect(() => encodeGranteeRequest(value as GranteeSessionRequest)).toThrow(WitnessFormatError);
    }
    for (const value of HOSTILE) expect(reasonOf(decodeGranteeRequest(value, PAYMENT_ID))).toBe("session_request_invalid");
  });

  it("path and body paymentId must be equal, and routable", () => {
    for (const path of ["pay_7f3a9c22", "PAY_7f3a9c21", "", `${PAYMENT_ID}/`, `${PAYMENT_ID}/session`]) expect(detailOf(decodeGranteeRequest(GRANTEE_ENCODED, path)), path).toBe("session_request_invalid/payment_id_mismatch");
    expect(() => encodeGranteeRequest({ ...GRANTEE_REQUEST, paymentId: ".hidden" })).toThrow(WitnessFormatError);
    expect(detailOf(decodeGranteeRequest(b64url(canonicalJson({ ...GRANTEE_REQUEST, paymentId: ".hidden" })), ".hidden"))).toBe("session_request_invalid/payment_id");
  });
});

describe("3.4 request classification: RE 3.6's precedence on the grant path family", () => {
  type Header = readonly [string, string];
  const ATTACH_TARGET = "/v1/verifier-grants/pay_7f3a9c21/session";
  const VIEW_TARGET = "/v1/verifier-grants/pay_7f3a9c21";
  const CREDENTIALS: Header[] = [
    ["X-Router-Principal", "demo-principal"],
    ["Authorization", "Bearer test-token-1"],
    ["X-Router-Owner-Key", "owner-key-1"],
  ];
  const ATTACH_HEADERS: Header[] = [
    ["Host", HOST],
    ["Connection", "Upgrade"],
    ["Upgrade", "subetha-verifier-grant-stream/1"],
    ["X-Subetha-Grant-Session-Request", GRANTEE_ENCODED],
  ];
  const VIEW_HEADERS: Header[] = [["Host", HOST], ...CREDENTIALS];
  const REGISTER_HEADERS: Header[] = [["Host", HOST], ...CREDENTIALS, ["Content-Type", "application/json"], ["Content-Length", String(Buffer.byteLength(GRANT_CANONICAL))]];
  const without = (headers: readonly Header[], name: string): Header[] => headers.filter(([key]) => key.toLowerCase() !== name);
  const replaced = (headers: readonly Header[], name: string, value: string): Header[] => headers.map(([key, old]) => [key, key.toLowerCase() === name ? value : old] as const);
  interface Change {
    readonly method?: string;
    readonly target?: string;
    readonly head?: number;
    readonly hosts?: readonly string[] | null;
  }
  const outcome = (kind: "register" | "view" | "attach", headers: readonly Header[], change: Change = {}): string => {
    const hosts = change.hosts === null ? undefined : (change.hosts ?? [HOST]);
    const method = change.method ?? (kind === "register" ? "POST" : "GET");
    const target = change.target ?? (kind === "register" ? GRANT_PATH : kind === "view" ? VIEW_TARGET : ATTACH_TARGET);
    const result = classifyGrantRequest(method, target, headers.flat(), change.head ?? 0, hosts);
    return result.route === "refuse" ? `${result.status} ${result.code}` : result.route === "register" ? "register" : `${result.route} ${result.paymentId}`;
  };
  const BASE = { register: REGISTER_HEADERS, view: VIEW_HEADERS, attach: ATTACH_HEADERS } as const;
  const INVALID = { register: "400 grant_invalid", view: "400 grant_invalid", attach: "400 session_request_invalid" } as const;
  const KINDS = ["register", "view", "attach"] as const;

  it("accepts the three requests, and what the grantee builds", () => {
    expect(outcome("register", REGISTER_HEADERS)).toBe("register");
    expect(outcome("view", VIEW_HEADERS)).toBe("view pay_7f3a9c21");
    expect(outcome("attach", ATTACH_HEADERS)).toBe("attach pay_7f3a9c21");
    for (const kind of KINDS) expect(outcome(kind, BASE[kind], { hosts: null }), kind).not.toMatch(/^\d/);
    const built = Object.entries({ host: HOST, ...granteeAttachHeaders(GRANTEE_REQUEST) });
    expect(outcome("attach", built)).toBe("attach pay_7f3a9c21");
    expect(outcome("attach", replaced(ATTACH_HEADERS, "connection", "keep-alive, upgrade"))).toBe("attach pay_7f3a9c21");
    expect(outcome("attach", [...ATTACH_HEADERS, ["Content-Length", "0"]])).toBe("attach pay_7f3a9c21");
    expect(outcome("view", [...VIEW_HEADERS, ["Content-Length", "0"]])).toBe("view pay_7f3a9c21");
    // A payment id that is the word "session" is a view of that id; its attach is one level below.
    expect(outcome("view", VIEW_HEADERS, { target: "/v1/verifier-grants/session" })).toBe("view session");
    expect(outcome("attach", replaced(ATTACH_HEADERS, "x-subetha-grant-session-request", encodeGranteeRequest({ ...GRANTEE_REQUEST, paymentId: "session" })), { target: "/v1/verifier-grants/session/session" })).toBe("attach session");
  });

  it("step 1: a host that is not allowed -> 421, before the route", () => {
    for (const kind of KINDS) {
      expect(outcome(kind, replaced(BASE[kind], "host", "evil.example")), kind).toBe("421 host_not_allowed");
      expect(outcome(kind, without(BASE[kind], "host")), kind).toBe("421 host_not_allowed");
      expect(outcome(kind, BASE[kind], { hosts: [] }), kind).toBe("421 host_not_allowed");
    }
    expect(outcome("view", replaced(VIEW_HEADERS, "host", "evil.example"), { target: "/nowhere" })).toBe("421 host_not_allowed");
    expect(outcome("view", VIEW_HEADERS, { target: "/nowhere", hosts: null })).toBe("404 not_found");
  });

  it("step 2: another path or method -> 404 not_found, and the session route is not this family's", () => {
    const targets = ["/v1/verifier-grants/", "/v1/verifier-grants/.hidden", "/v1/verifier-grants/a/b", "/v1/verifier-grants/a/session/x", "/v1/verifier-grants//session", "/v1/verifier-grants/.a/session", `/v1/verifier-grants/${"p".repeat(65)}`, "/v1/verifier-grant", "/v1/verifier-grantsx", "/v1/verifier-sessions/pay_7f3a9c21", "/V1/verifier-grants/pay_7f3a9c21", "", "/"];
    for (const target of targets) {
      for (const method of ["GET", "POST"]) expect(outcome("view", VIEW_HEADERS, { target, method }), `${method} ${target}`).toBe("404 not_found");
    }
    expect(outcome("register", REGISTER_HEADERS, { method: "GET" })).toBe("404 not_found");
    expect(outcome("register", REGISTER_HEADERS, { method: "PUT" })).toBe("404 not_found");
    expect(outcome("register", REGISTER_HEADERS, { method: "post" })).toBe("404 not_found");
    for (const method of ["POST", "HEAD", "PUT", "DELETE", "OPTIONS", "get"]) {
      expect(outcome("view", VIEW_HEADERS, { method }), method).toBe("404 not_found");
      expect(outcome("attach", ATTACH_HEADERS, { method }), method).toBe("404 not_found");
    }
    // The committed classifier does not know these paths, and this one does not know the session path.
    expect(classifySessionRequest("GET", VIEW_TARGET, VIEW_HEADERS.flat(), 0, [HOST])).toEqual({ route: "refuse", status: 404, code: "not_found" });
    expect(classifySessionRequest("GET", ATTACH_TARGET, ATTACH_HEADERS.flat(), 0, [HOST])).toEqual({ route: "refuse", status: 404, code: "not_found" });
  });

  it("step 3: more than 64 header lines or 8 KiB of header bytes -> 400, before anything is parsed", () => {
    const filler = (count: number): Header[] => Array.from({ length: count }, (_, index) => [`X-Filler-${index}`, "v"] as const);
    for (const kind of KINDS) {
      const base = BASE[kind];
      expect(outcome(kind, [...base, ...filler(64 - base.length)]), kind).not.toMatch(/^\d/);
      expect(outcome(kind, [...base, ...filler(65 - base.length)]), kind).toBe(INVALID[kind]);
      const method = kind === "register" ? "POST" : "GET";
      const target = kind === "register" ? GRANT_PATH : kind === "view" ? VIEW_TARGET : ATTACH_TARGET;
      const wire = (headers: readonly Header[]): number => Buffer.byteLength(`${method} ${target} HTTP/1.1\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`, "latin1");
      const pad = MAX_SESSION_HEADER_BYTES - wire([...base, ["X-Pad", ""]]);
      const atLimit: Header[] = [...base, ["X-Pad", "p".repeat(pad)]];
      expect(wire(atLimit)).toBe(MAX_SESSION_HEADER_BYTES);
      expect(outcome(kind, atLimit), kind).not.toMatch(/^\d/);
      expect(outcome(kind, [...base, ["X-Pad", "p".repeat(pad + 1)]]), kind).toBe(INVALID[kind]);
      // The bound decides before the credentials or the upgrade are looked at.
      expect(outcome(kind, [["Host", HOST], ...filler(64)]), kind).toBe(INVALID[kind]);
    }
    const odd = ["Host", HOST, "Dangling"];
    expect(classifyGrantRequest("GET", VIEW_TARGET, odd, 0)).toEqual({ route: "refuse", status: 400, code: "grant_invalid" });
    expect(classifyGrantRequest("GET", ATTACH_TARGET, ["Host", 1 as unknown as string], 0)).toEqual({ route: "refuse", status: 400, code: "session_request_invalid" });
    expect(classifyGrantRequest("GET", ATTACH_TARGET, "x" as unknown as string[], 0)).toEqual({ route: "refuse", status: 400, code: "session_request_invalid" });
  });

  it("step 4: a query, a duplicated header, a body framing that is not the route's -> 400", () => {
    for (const kind of KINDS) {
      const base = BASE[kind];
      const target = kind === "register" ? GRANT_PATH : kind === "view" ? VIEW_TARGET : ATTACH_TARGET;
      expect(outcome(kind, base, { target: `${target}?` }), kind).toBe(INVALID[kind]);
      expect(outcome(kind, base, { target: `${target}?a=1` }), kind).toBe(INVALID[kind]);
      for (const [name, value] of base) expect(outcome(kind, [...base, [name.toLowerCase(), value]]), `${kind} ${name}`).toBe(INVALID[kind]);
      expect(outcome(kind, [...base, ["Transfer-Encoding", "chunked"]]), kind).toBe(INVALID[kind]);
    }
    for (const kind of ["view", "attach"] as const) {
      for (const length of ["1", "00", " 0", "0, 0", ""]) expect(outcome(kind, [...BASE[kind], ["Content-Length", length]]), `${kind} ${length}`).toBe(INVALID[kind]);
    }
    // Registration: one canonical content-length from 1 to 2,048, and exactly application/json.
    for (const length of ["1", "2048"]) expect(outcome("register", replaced(REGISTER_HEADERS, "content-length", length)), length).toBe("register");
    for (const length of ["0", "2049", "02", " 2", "2 ", "1e2", "-1", "0x10", "99999", ""]) expect(outcome("register", replaced(REGISTER_HEADERS, "content-length", length)), length).toBe("400 grant_invalid");
    expect(outcome("register", without(REGISTER_HEADERS, "content-length"))).toBe("400 grant_invalid");
    expect(outcome("register", without(REGISTER_HEADERS, "content-type"))).toBe("400 grant_invalid");
    for (const type of ["application/json; charset=utf-8", "Application/JSON", "text/plain", "application/x-www-form-urlencoded", ""]) expect(outcome("register", replaced(REGISTER_HEADERS, "content-type", type)), type).toBe("400 grant_invalid");
    // Step 4 is before the credential and upgrade checks.
    expect(outcome("view", without(VIEW_HEADERS, "authorization"), { target: `${VIEW_TARGET}?x` })).toBe("400 grant_invalid");
    expect(outcome("attach", without(ATTACH_HEADERS, "upgrade"), { target: `${ATTACH_TARGET}?x` })).toBe("400 session_request_invalid");
  });

  it("step 5, attach: without the grant token the path is not an attach -> 426", () => {
    expect(outcome("attach", without(ATTACH_HEADERS, "upgrade"))).toBe("426 upgrade_required");
    for (const token of [SESSION_UPGRADE_TOKEN, "websocket", "subetha-verifier-grant-stream/2", "Subetha-Verifier-Grant-Stream/1", "subetha-verifier-grant-stream/1 ", ""]) expect(outcome("attach", replaced(ATTACH_HEADERS, "upgrade", token)), token).toBe("426 upgrade_required");
    expect(outcome("attach", [["Host", HOST]])).toBe("426 upgrade_required");
    expect(grantErrorHeaders("upgrade_required")).toEqual({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", upgrade: "subetha-verifier-grant-stream/1" });
  });

  it("step 5, register and view: credential headers missing or malformed -> 401; a grantee cannot read", () => {
    for (const kind of ["register", "view"] as const) {
      const base = BASE[kind];
      for (const name of ["x-router-principal", "authorization", "x-router-owner-key"]) {
        expect(outcome(kind, without(base, name)), `${kind} ${name}`).toBe("401 unauthorized");
        expect(outcome(kind, replaced(base, name, "")), `${kind} ${name}`).toBe("401 unauthorized");
      }
      for (const authorization of ["test-token-1", "bearer test-token-1", "Bearer ", "Bearer a b", `Bearer ${"t".repeat(513)}`]) expect(outcome(kind, replaced(base, "authorization", authorization)), authorization).toBe("401 unauthorized");
      // A grantee's signed request in place of the credentials is not a credential: 401, with or without an upgrade.
      const bare = [...without(without(without(base, "x-router-principal"), "authorization"), "x-router-owner-key")];
      expect(outcome(kind, [...bare, ["X-Subetha-Grant-Session-Request", GRANTEE_ENCODED]]), kind).toBe("401 unauthorized");
      expect(outcome(kind, [...bare, ["Connection", "Upgrade"], ["Upgrade", GRANT_UPGRADE_TOKEN], ["X-Subetha-Grant-Session-Request", GRANTEE_ENCODED]]), kind).toBe("401 unauthorized");
    }
  });

  it("step 6: no Router credential on the grantee path; no upgrade or grantee request on the owner's routes", () => {
    for (const credential of CREDENTIALS) expect(outcome("attach", [...ATTACH_HEADERS, credential]), credential[0]).toBe("400 session_request_invalid");
    expect(outcome("attach", [...ATTACH_HEADERS, ...CREDENTIALS])).toBe("400 session_request_invalid");
    for (const kind of ["register", "view"] as const) {
      expect(outcome(kind, [...BASE[kind], ["Upgrade", GRANT_UPGRADE_TOKEN]]), kind).toBe("400 grant_invalid");
      expect(outcome(kind, [...BASE[kind], ["Upgrade", SESSION_UPGRADE_TOKEN]]), kind).toBe("400 grant_invalid");
      expect(outcome(kind, [...BASE[kind], ["X-Subetha-Grant-Session-Request", GRANTEE_ENCODED]]), kind).toBe("400 grant_invalid");
    }
  });

  it("step 7, attach only: bytes after the header block, the connection token, the grantee request -> 400", () => {
    expect(outcome("attach", ATTACH_HEADERS, { head: 1 })).toBe("400 session_request_invalid");
    expect(outcome("attach", without(ATTACH_HEADERS, "connection"))).toBe("400 session_request_invalid");
    expect(outcome("attach", replaced(ATTACH_HEADERS, "connection", "keep-alive"))).toBe("400 session_request_invalid");
    expect(outcome("attach", without(ATTACH_HEADERS, "x-subetha-grant-session-request"))).toBe("400 session_request_invalid");
    expect(outcome("attach", replaced(ATTACH_HEADERS, "x-subetha-grant-session-request", `${GRANTEE_ENCODED}=`))).toBe("400 session_request_invalid");
    expect(outcome("attach", replaced(ATTACH_HEADERS, "x-subetha-grant-session-request", b64url(GRANT_CANONICAL)))).toBe("400 session_request_invalid");
    // The path / body payment id equality.
    expect(outcome("attach", ATTACH_HEADERS, { target: "/v1/verifier-grants/pay_7f3a9c22/session" })).toBe("400 session_request_invalid");
    // The session contract's request header is not this one.
    expect(outcome("attach", [...without(ATTACH_HEADERS, "x-subetha-grant-session-request"), ["X-Subetha-Session-Request", GRANTEE_ENCODED]])).toBe("400 session_request_invalid");
  });
});

describe("3.4 the 101 of the grant stream", () => {
  const HEAD = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: subetha-verifier-grant-stream/1\r\nx-subetha-session-nonce: fedcba9876543210fedcba9876543210\r\n\r\n";
  const RAW = ["Connection", "Upgrade", "Upgrade", "subetha-verifier-grant-stream/1", "x-subetha-session-nonce", W_NONCE];
  const HEADERS = { connection: "Upgrade", upgrade: "subetha-verifier-grant-stream/1", "x-subetha-session-nonce": W_NONCE };

  it("is the frozen header block, with the new token", () => {
    expect(grantSwitchingProtocolsHead(W_NONCE)).toBe(HEAD);
    expect(grantSwitchingProtocolsHead(W_NONCE)).toBe(switchingProtocolsHead(W_NONCE).replace(SESSION_UPGRADE_TOKEN, GRANT_UPGRADE_TOKEN));
    for (const bad of ["", "0".repeat(31), W_NONCE.toUpperCase(), `${W_NONCE}\r\nx: y`]) expect(() => grantSwitchingProtocolsHead(bad), bad).toThrow(WitnessFormatError);
  });

  it("the grantee accepts it only with all three headers, each once, the grant token and its own nonce", () => {
    expect(parseGrantSwitchingProtocols(101, HEADERS, RAW, W_NONCE)).toBe(true);
    expect(parseGrantSwitchingProtocols(101, { ...HEADERS, connection: "upgrade" }, RAW, W_NONCE)).toBe(true);
    expect(parseGrantSwitchingProtocols(200, HEADERS, RAW, W_NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, HEADERS, RAW, NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, { ...HEADERS, "x-subetha-session-nonce": NONCE }, RAW, W_NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, { ...HEADERS, connection: "keep-alive, Upgrade" }, RAW, W_NONCE)).toBe(false);
    for (const name of ["connection", "upgrade", "x-subetha-session-nonce"]) {
      const { [name]: _dropped, ...rest } = HEADERS as Record<string, string>;
      expect(parseGrantSwitchingProtocols(101, rest, RAW.filter((_, index) => RAW[index - (index % 2)]!.toLowerCase() !== name), W_NONCE), name).toBe(false);
      expect(parseGrantSwitchingProtocols(101, HEADERS, [...RAW, name, "x"], W_NONCE), name).toBe(false);
    }
    expect(parseGrantSwitchingProtocols(101, HEADERS, [...RAW, "Dangling"], W_NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, HEADERS, [...RAW, ...Array.from({ length: 62 }, (_, index) => [`x-${index}`, "v"]).flat()], W_NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, null as unknown as Record<string, string>, RAW, W_NONCE)).toBe(false);
    expect(parseGrantSwitchingProtocols(101, HEADERS, undefined as unknown as string[], W_NONCE)).toBe(false);
  });

  it("the two streams' 101 blocks are not interchangeable", () => {
    const sessionRaw = ["Connection", "Upgrade", "Upgrade", SESSION_UPGRADE_TOKEN, "x-subetha-session-nonce", W_NONCE];
    const sessionHeaders = { ...HEADERS, upgrade: SESSION_UPGRADE_TOKEN };
    expect(parseSwitchingProtocols(101, sessionHeaders, sessionRaw, W_NONCE)).toBe(true);
    expect(parseGrantSwitchingProtocols(101, sessionHeaders, sessionRaw, W_NONCE)).toBe(false);
    expect(parseSwitchingProtocols(101, HEADERS, RAW, W_NONCE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3.3: the grant view and the error envelopes
// ---------------------------------------------------------------------------------------------------------------

const REGISTERED_AT = 1796471900000;
const ATTACHED_AT = 1796471905250;
const ENDED_AT = 1796471930000;
const VIEW_BASE = { version: "subetha-grant-view-v1", paymentId: PAYMENT_ID, grantSha256: GRANT_SHA256, grantee: WORKER, expiresAtMs: EXPIRES, registeredAtMs: REGISTERED_AT, witness: { origin: ORIGIN, routerRecipient: RECIPIENT } } as const;
const GRANTEE_CLAIM = { path: "grantee", grantSha256: GRANT_SHA256, attachedBy: WORKER, nonce: W_NONCE } as const;
const BYTES = { toVerifier: 631002, fromVerifier: 1640113 } as const;
/** Every row of the 3.3 table, and for the two session paths every state a session record can be in. */
const VIEWS = {
  registered: { ...VIEW_BASE, status: "registered" },
  lapsed: { ...VIEW_BASE, status: "lapsed" },
  granteeAttaching: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "attaching" } },
  granteeAttached: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "attached", attachedAtMs: ATTACHED_AT } },
  granteeClosed: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "closed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, bytes: BYTES, end: { reason: "peer_closed" } } },
  granteeFailedBeforeDial: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "failed", endedAtMs: ENDED_AT, end: { reason: "verifier_unreachable" } } },
  granteeLapsedBeforeDial: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "failed", endedAtMs: ENDED_AT, end: { reason: "lapsed_before_dial" } } },
  granteeInterruptedAfterDial: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, end: { reason: "interrupted" } } },
  granteeInterruptedBeforeDial: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "failed", endedAtMs: ENDED_AT, end: { reason: "interrupted" } } },
  granteeInternalAttached: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, bytes: { toVerifier: 2048, fromVerifier: 512 }, end: { reason: "internal_error" } } },
  granteeOtherDigestAndKey: { ...VIEW_BASE, status: "claimed", claim: { ...GRANTEE_CLAIM, grantSha256: "ab".repeat(32), attachedBy: RECIPIENT, state: "attached", attachedAtMs: ATTACHED_AT } },
  payerAttaching: { ...VIEW_BASE, status: "claimed", claim: { path: "payer", state: "attaching" } },
  payerAttached: { ...VIEW_BASE, status: "claimed", claim: { path: "payer", state: "attached", attachedAtMs: ATTACHED_AT } },
  payerClosed: { ...VIEW_BASE, status: "claimed", claim: { path: "payer", state: "closed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, bytes: BYTES, end: { reason: "verifier_closed" } } },
  payerFailed: { ...VIEW_BASE, status: "claimed", claim: { path: "payer", state: "failed", endedAtMs: ENDED_AT, end: { reason: "verifier_unreachable" } } },
  witnessExecutor: { ...VIEW_BASE, status: "claimed", claim: { path: "witness-executor" } },
} as const satisfies Record<string, GrantView>;

describe("3.3 grant view", () => {
  const TAIL = '"expiresAtMs":1796472000000,"grantSha256":"b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df","grantee":"0x908Ef57F2291b4E418f21119D587A72287AC2D76","paymentId":"pay_7f3a9c21","registeredAtMs":1796471900000,"status":"STATUS","version":"subetha-grant-view-v1","witness":{"origin":"https://witness.example","routerRecipient":"0xABaBaBaBABabABabAbAbABAbABabababaBaBABaB"}}';
  const GRANTEE_HEAD = '"attachedBy":"0x908Ef57F2291b4E418f21119D587A72287AC2D76"';
  const GRANTEE_MID = '"grantSha256":"b3377750af4c43ba3a82b0955d0052ca6516dc20ead4ad791db7b90b481f78df","nonce":"fedcba9876543210fedcba9876543210","path":"grantee"';

  it("every row of the table parses, and its body is the frozen canonical JSON", () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      expect(parseGrantView(view), name).toEqual({ ok: true, value: view });
      expect(parseGrantView(JSON.parse(grantViewBody(view))), name).toEqual({ ok: true, value: view });
      expect(grantViewBody(view), name).toBe(canonicalJson(view));
    }
    expect(grantViewBody(VIEWS.registered)).toBe(`{${TAIL.replace("STATUS", "registered")}`);
    expect(grantViewBody(VIEWS.lapsed)).toBe(`{${TAIL.replace("STATUS", "lapsed")}`);
    expect(grantViewBody(VIEWS.witnessExecutor)).toBe(`{"claim":{"path":"witness-executor"},${TAIL.replace("STATUS", "claimed")}`);
    expect(grantViewBody(VIEWS.payerAttached)).toBe(`{"claim":{"attachedAtMs":1796471905250,"path":"payer","state":"attached"},${TAIL.replace("STATUS", "claimed")}`);
    expect(grantViewBody(VIEWS.granteeAttaching)).toBe(`{"claim":{${GRANTEE_HEAD},${GRANTEE_MID},"state":"attaching"},${TAIL.replace("STATUS", "claimed")}`);
    expect(grantViewBody(VIEWS.granteeClosed)).toBe(
      `{"claim":{"attachedAtMs":1796471905250,${GRANTEE_HEAD},"bytes":{"fromVerifier":1640113,"toVerifier":631002},"end":{"reason":"peer_closed"},"endedAtMs":1796471930000,${GRANTEE_MID},"state":"closed"},${TAIL.replace("STATUS", "claimed")}`,
    );
    expect(grantViewBody(VIEWS.granteeInterruptedAfterDial)).toBe(`{"claim":{"attachedAtMs":1796471905250,${GRANTEE_HEAD},"end":{"reason":"interrupted"},"endedAtMs":1796471930000,${GRANTEE_MID},"state":"failed"},${TAIL.replace("STATUS", "claimed")}`);
    // A grant that expired after a claim stays claimed: nothing in the view depends on the clock.
    expect(parseGrantView({ ...VIEWS.granteeClosed, claim: { ...VIEWS.granteeClosed.claim, endedAtMs: EXPIRES + 60000 } }).ok).toBe(true);
  });

  it("claim exactly when claimed", () => {
    expect(reasonOf(parseGrantView({ ...VIEWS.registered, claim: VIEWS.witnessExecutor.claim }))).toBe("view_claim");
    expect(reasonOf(parseGrantView({ ...VIEWS.lapsed, claim: VIEWS.granteeAttached.claim }))).toBe("view_claim");
    expect(reasonOf(parseGrantView({ ...VIEW_BASE, status: "claimed" }))).toBe("view_claim");
    for (const status of ["attached", "expired", "", "Registered", 1, null]) expect(reasonOf(parseGrantView({ ...VIEW_BASE, status })), String(status)).toBe("view_status");
    for (const claim of [null, "grantee", [], [VIEWS.witnessExecutor.claim]]) expect(reasonOf(parseGrantView({ ...VIEW_BASE, status: "claimed", claim })), JSON.stringify(claim)).toBe("view_claim");
    for (const path of ["worker", "requester-executor", "", "Grantee", undefined, 1]) expect(reasonOf(parseGrantView({ ...VIEW_BASE, status: "claimed", claim: { path, state: "attaching" } })), String(path)).toBe("view_claim_path");
  });

  it("per path: a member of another path is refused, and every required member is required", () => {
    const claimed = (claim: Record<string, unknown>): string => reasonOf(parseGrantView({ ...VIEW_BASE, status: "claimed", claim }));
    // witness-executor: the path only.
    for (const extra of [{ state: "attached" }, { attachedAtMs: ATTACHED_AT }, { attachedBy: WORKER }, { grantSha256: GRANT_SHA256 }, { nonce: W_NONCE }, { endedAtMs: ENDED_AT }, { bytes: BYTES }, { end: { reason: "peer_closed" } }, { executionState: "bundle_ready" }]) {
      expect(claimed({ path: "witness-executor", ...extra }), JSON.stringify(extra)).toBe("view_claim_members");
    }
    // payer: the state members only — never the three grantee members.
    for (const extra of [{ grantSha256: GRANT_SHA256 }, { attachedBy: WORKER }, { nonce: W_NONCE }, { attachedBy: PAYER, grantSha256: GRANT_SHA256, nonce: W_NONCE }, { finalOrderSha256: "22".repeat(32) }, { createdAtMs: REGISTERED_AT }]) {
      expect(claimed({ ...VIEWS.payerAttached.claim, ...extra }), JSON.stringify(extra)).toBe("view_claim_members");
    }
    expect(claimed({ path: "payer" })).toBe("view_claim_members");
    // grantee: all three of its own members and the state.
    for (const key of ["grantSha256", "attachedBy", "nonce", "state"]) {
      const { [key]: _dropped, ...rest } = VIEWS.granteeAttached.claim as Record<string, unknown>;
      expect(claimed(rest), key).toBe("view_claim_members");
    }
    for (const extra of [{ createdAtMs: REGISTERED_AT }, { finalOrderSha256: "22".repeat(32) }, { grantee: WORKER }, { payer: PAYER }, { signature: GRANTEE_SIGNATURE }]) expect(claimed({ ...VIEWS.granteeAttached.claim, ...extra }), JSON.stringify(extra)).toBe("view_claim_members");
    expect(claimed({ ...VIEWS.granteeAttached.claim, grantSha256: "A".repeat(64) })).toBe("view_claim_grant_sha256");
    expect(claimed({ ...VIEWS.granteeAttached.claim, attachedBy: WORKER.toLowerCase() })).toBe("view_claim_attached_by");
    expect(claimed({ ...VIEWS.granteeAttached.claim, nonce: "0".repeat(31) })).toBe("view_claim_nonce");
    for (const state of ["bundle_ready", "admitted", "", 1, null]) expect(claimed({ ...GRANTEE_CLAIM, state }), String(state)).toBe("view_claim_state");
  });

  it("state members follow RE 3.5 on both session paths; times never go back", () => {
    for (const base of [GRANTEE_CLAIM, { path: "payer" }] as const) {
      const claimed = (claim: Record<string, unknown>): boolean => parseGrantView({ ...VIEW_BASE, status: "claimed", claim: { ...base, ...claim } }).ok;
      const closed = { state: "closed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, bytes: BYTES, end: { reason: "peer_closed" } };
      expect(claimed(closed)).toBe(true);
      // attaching: neither attachedAtMs nor bytes; attached: attachedAtMs, no bytes, no end.
      expect(claimed({ state: "attaching", attachedAtMs: ATTACHED_AT })).toBe(false);
      expect(claimed({ state: "attaching", endedAtMs: ENDED_AT, end: { reason: "interrupted" } })).toBe(false);
      expect(claimed({ state: "attached" })).toBe(false);
      expect(claimed({ state: "attached", attachedAtMs: ATTACHED_AT, bytes: BYTES })).toBe(false);
      expect(claimed({ state: "attached", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT })).toBe(false);
      // closed <=> a closed reason with attachedAtMs and bytes.
      for (const key of ["attachedAtMs", "endedAtMs", "bytes", "end"]) {
        const { [key]: _dropped, ...rest } = closed as Record<string, unknown>;
        expect(claimed(rest), key).toBe(false);
      }
      for (const reason of ["verifier_unreachable", "lapsed_before_dial", "interrupted", "internal_error", "done"]) expect(claimed({ ...closed, end: { reason } }), reason).toBe(false);
      for (const reason of ["peer_closed", "verifier_closed", "idle_timeout", "deadline", "byte_cap"]) {
        expect(claimed({ ...closed, end: { reason } }), reason).toBe(true);
        expect(claimed({ state: "failed", endedAtMs: ENDED_AT, end: { reason } }), reason).toBe(false);
      }
      // failed: no attachedAtMs before the dial; interrupted never has bytes; internal_error both or neither.
      expect(claimed({ state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, end: { reason: "verifier_unreachable" } })).toBe(false);
      expect(claimed({ state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, end: { reason: "lapsed_before_dial" } })).toBe(false);
      expect(claimed({ state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, bytes: BYTES, end: { reason: "interrupted" } })).toBe(false);
      expect(claimed({ state: "failed", endedAtMs: ENDED_AT, end: { reason: "internal_error" } })).toBe(true);
      expect(claimed({ state: "failed", attachedAtMs: ATTACHED_AT, endedAtMs: ENDED_AT, end: { reason: "internal_error" } })).toBe(false);
      expect(claimed({ state: "failed", endedAtMs: ENDED_AT })).toBe(false);
      // Times: registeredAtMs <= attachedAtMs <= endedAtMs.
      expect(claimed({ state: "attached", attachedAtMs: REGISTERED_AT })).toBe(true);
      expect(claimed({ state: "attached", attachedAtMs: REGISTERED_AT - 1 })).toBe(false);
      expect(claimed({ ...closed, endedAtMs: ATTACHED_AT })).toBe(true);
      expect(claimed({ ...closed, endedAtMs: ATTACHED_AT - 1 })).toBe(false);
      expect(claimed({ state: "failed", endedAtMs: REGISTERED_AT - 1, end: { reason: "verifier_unreachable" } })).toBe(false);
      // Byte counts: integers from 0 to 8 MiB, exactly the two keys, never -0.
      expect(claimed({ ...closed, bytes: { toVerifier: 0, fromVerifier: 8 * 1024 * 1024 } })).toBe(true);
      for (const bytes of [{ toVerifier: -1, fromVerifier: 0 }, { toVerifier: 8 * 1024 * 1024 + 1, fromVerifier: 0 }, { toVerifier: -0, fromVerifier: 0 }, { toVerifier: 1.5, fromVerifier: 0 }, { toVerifier: 1 }, { toVerifier: 1, fromVerifier: 1, total: 2 }]) {
        expect(claimed({ ...closed, bytes }), JSON.stringify(bytes)).toBe(false);
      }
      expect(claimed({ ...closed, end: { reason: "peer_closed", detail: "x" } })).toBe(false);
    }
  });

  it("the registration members: exact keys, patterns, and an expiry at most 120 s after the registration", () => {
    const changes: [Record<string, unknown>, string][] = [
      [{ version: "subetha-verifier-session-view-v1" }, "view_version"],
      [{ paymentId: ".hidden" }, "payment_id"],
      [{ paymentId: "a/b" }, "payment_id"],
      [{ grantSha256: "A".repeat(64) }, "grant_sha256"],
      [{ grantee: WORKER.toLowerCase() }, "grantee"],
      [{ expiresAtMs: 0 }, "view_times"],
      [{ registeredAtMs: 1.5 }, "view_times"],
      [{ registeredAtMs: EXPIRES }, "view_times"],
      [{ registeredAtMs: EXPIRES + 1 }, "view_times"],
      [{ registeredAtMs: EXPIRES - 120001 }, "view_times"],
      [{ witness: { origin: "https://witness.example/", routerRecipient: RECIPIENT } }, "view_witness_origin"],
      [{ witness: { origin: ORIGIN, routerRecipient: RECIPIENT.toLowerCase() } }, "view_witness_recipient"],
      [{ witness: { origin: ORIGIN } }, "view_witness"],
      [{ witness: { origin: ORIGIN, routerRecipient: RECIPIENT, executorVersion: "1" } }, "view_witness"],
    ];
    for (const [change, reason] of changes) expect(reasonOf(parseGrantView({ ...VIEWS.registered, ...change })), JSON.stringify(change)).toBe(reason);
    expect(parseGrantView({ ...VIEWS.registered, registeredAtMs: EXPIRES - 120000 }).ok).toBe(true);
    expect(parseGrantView({ ...VIEWS.registered, registeredAtMs: EXPIRES - 1 }).ok).toBe(true);
    for (const extra of [{ payer: PAYER }, { payerSignature: GRANT_SIGNATURE }, { nonce: NONCE }, { orderId: ORDER_ID }, { finalOrderSha256: "22".repeat(32) }, { attachedBy: WORKER }, { state: "attached" }, { ownerKey: "k" }]) {
      expect(reasonOf(parseGrantView({ ...VIEWS.registered, ...extra })), JSON.stringify(extra)).toBe("view_shape");
    }
    for (const key of Object.keys(VIEWS.registered)) {
      const { [key]: _dropped, ...rest } = VIEWS.registered as Record<string, unknown>;
      expect(reasonOf(parseGrantView(rest)), key).toBe("view_shape");
    }
    expect(reasonOf(parseGrantView({ ...VIEWS.registered, witness: nested(9) }))).toBe("view_bounds");
    expect(reasonOf(parseGrantView(JSON.parse('{"__proto__":{}}')))).toBe("view_bounds");
    for (const value of HOSTILE) expect(parseGrantView(value).ok).toBe(false);
    expect(() => grantViewBody({ ...VIEWS.registered, claim: { path: "payer", state: "attached", attachedAtMs: ATTACHED_AT } })).toThrow(WitnessFormatError);
    expect(() => grantViewBody({ ...VIEWS.payerAttached, claim: { ...VIEWS.payerAttached.claim, attachedBy: PAYER } })).toThrow(WitnessFormatError);
  });

  it("a view is the requester's own only when it names its witness origin and its payment id", () => {
    const own = { origin: ORIGIN, paymentId: PAYMENT_ID };
    expect(grantViewIsOwn(VIEWS.granteeAttached, own)).toBe(true);
    expect(grantViewIsOwn(VIEWS.granteeAttached, { ...own, origin: OTHER_ORIGIN })).toBe(false);
    expect(grantViewIsOwn(VIEWS.granteeAttached, { ...own, paymentId: "pay_other" })).toBe(false);
    expect(grantViewIsOwn({ ...VIEWS.granteeAttached, witness: { origin: OTHER_ORIGIN, routerRecipient: RECIPIENT } }, own)).toBe(false);
  });

  it("WF-6: the two view contracts never read each other", () => {
    const session: VerifierSessionView = { version: "subetha-verifier-session-view-v1", paymentId: PAYMENT_ID, nonce: W_NONCE, finalOrderSha256: "22".repeat(32), state: "attached", createdAtMs: REGISTERED_AT, attachedAtMs: ATTACHED_AT, witness: { origin: ORIGIN, routerRecipient: RECIPIENT } };
    expect(parseVerifierSessionView(session)).toEqual({ ok: true, value: session });
    expect(reasonOf(parseGrantView(session))).toBe("view_shape");
    for (const view of Object.values(VIEWS)) expect(parseVerifierSessionView(view).ok).toBe(false);
    // The old view of a grantee-attached purchase carries no new key: any of them makes the committed parser refuse it.
    for (const extra of [{ attachedBy: WORKER }, { grantSha256: GRANT_SHA256 }, { path: "grantee" }, { claim: VIEWS.granteeAttached.claim }]) expect(parseVerifierSessionView({ ...session, ...extra }).ok, JSON.stringify(extra)).toBe(false);
  });
});

describe("3.3, 3.4 error envelopes", () => {
  it("the status table: the session codes unchanged, and the four new ones", () => {
    for (const [code, status] of Object.entries(SESSION_ERRORS)) expect(GRANT_ERRORS[code as GrantError], code).toBe(status);
    expect(Object.keys(GRANT_ERRORS).filter((code) => !Object.hasOwn(SESSION_ERRORS, code)).sort()).toEqual(["grant_exists", "grant_invalid", "grant_not_found", "grant_not_registered"]);
    expect(GRANT_ERRORS.grant_invalid).toBe(400);
    expect(GRANT_ERRORS.grant_not_found).toBe(404);
    expect(GRANT_ERRORS.grant_exists).toBe(409);
    expect(GRANT_ERRORS.grant_not_registered).toBe(404);
    expect(Object.isFrozen(GRANT_ERRORS)).toBe(true);
    // The committed table did not learn the new codes, and there is no grantee_mismatch code anywhere.
    for (const code of ["grant_invalid", "grant_not_found", "grant_exists", "grant_not_registered"]) expect(Object.hasOwn(SESSION_ERRORS, code), code).toBe(false);
    expect(Object.keys(SESSION_ERRORS)).toHaveLength(21);
    expect(Object.hasOwn(GRANT_ERRORS, "grantee_mismatch")).toBe(false);
  });

  it("the one byte-identical 404 body of the grantee path", () => {
    expect(GRANT_NOT_REGISTERED_BODY).toBe('{"error":"grant_not_registered"}');
    expect(grantErrorBody("grant_not_registered")).toBe(GRANT_NOT_REGISTERED_BODY);
    expect(parseGrantError(404, JSON.parse(GRANT_NOT_REGISTERED_BODY))).toEqual({ code: "grant_not_registered" });
    expect(grantErrorHeaders("grant_not_registered")).toEqual({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    // Nothing can be added to it.
    expect(() => grantErrorBody("grant_not_registered", { retryAfterMs: 1000 })).toThrow(WitnessFormatError);
    expect(() => grantErrorBody("grant_not_registered", { view: VIEWS.registered })).toThrow(WitnessFormatError);
  });

  it("every code: status, exact body; read back only with its own status", () => {
    for (const [code, status] of Object.entries(GRANT_ERRORS) as [GrantError, number][]) {
      const extra = status === 429 ? { retryAfterMs: 1500 } : code === "grant_exists" ? { view: VIEWS.granteeAttached } : {};
      const body = grantErrorBody(code, extra);
      const expected = status === 429 ? `{"error":"${code}","retryAfterMs":1500}` : code === "grant_exists" ? `{"error":"grant_exists","view":${grantViewBody(VIEWS.granteeAttached)}}` : `{"error":"${code}"}`;
      expect(body, code).toBe(expected);
      expect(parseGrantError(status, JSON.parse(body)), code).toEqual({ code, ...extra });
      expect(parseGrantError(status === 400 ? 409 : 400, JSON.parse(body)), code).toBeUndefined();
      expect(grantErrorHeaders(code, extra)["retry-after"], code).toBe(status === 429 ? "2" : undefined);
    }
  });

  it("codes only: no builder of this path family can emit a view, except grant_exists on the owner path", () => {
    const sessionView: VerifierSessionView = { version: "subetha-verifier-session-view-v1", paymentId: PAYMENT_ID, nonce: W_NONCE, finalOrderSha256: "22".repeat(32), state: "attaching", createdAtMs: REGISTERED_AT, witness: { origin: ORIGIN, routerRecipient: RECIPIENT } };
    // The codes an authenticated grantee can get (3.4), and every other code: a view of either kind is refused.
    for (const code of Object.keys(GRANT_ERRORS) as GrantError[]) {
      if (code === "grant_exists") continue;
      const retry = GRANT_ERRORS[code] === 429 ? { retryAfterMs: 1000 } : {};
      expect(() => grantErrorBody(code, { ...retry, view: VIEWS.granteeAttached }), code).toThrow(WitnessFormatError);
      expect(() => grantErrorBody(code, { ...retry, view: sessionView as unknown as GrantView }), code).toThrow(WitnessFormatError);
      expect(grantErrorBody(code, retry).includes("view"), code).toBe(false);
    }
    // session_exists is a code only here, where the session contract requires a view with it.
    expect(grantErrorBody("session_exists")).toBe('{"error":"session_exists"}');
    expect(() => sessionErrorBody("session_exists")).toThrow(WitnessFormatError);
    expect(parseGrantError(409, { error: "session_exists" })).toEqual({ code: "session_exists" });
    expect(parseGrantError(409, { error: "session_exists", view: sessionView })).toBeUndefined();
    expect(parseGrantError(409, { error: "session_exists", view: VIEWS.granteeAttached })).toBeUndefined();
    expect(parseSessionError(409, { error: "session_exists" })).toBeUndefined();
    // grant_exists needs a grant view, and only a valid one.
    expect(() => grantErrorBody("grant_exists")).toThrow(WitnessFormatError);
    expect(() => grantErrorBody("grant_exists", { view: sessionView as unknown as GrantView })).toThrow(WitnessFormatError);
    expect(parseGrantError(409, { error: "grant_exists" })).toBeUndefined();
    expect(parseGrantError(409, { error: "grant_exists", view: sessionView })).toBeUndefined();
    expect(parseGrantError(409, { error: "grant_exists", view: { ...VIEWS.payerAttached, claim: { ...VIEWS.payerAttached.claim, attachedBy: PAYER } } })).toBeUndefined();
  });

  it("grant answers are read by parseGrantJson first: 16 KiB at most, and no key twice at any depth", () => {
    expect(MAX_SESSION_RESPONSE_BYTES).toBe(16 * 1024);
    // What the committed session reader does with a duplicated key: it keeps the last one.
    const twoErrors = '{"error":"grant_not_registered","error":"grant_not_found"}';
    const collapsed = parseSessionJson(twoErrors);
    expect(collapsed.ok && parseGrantError(404, collapsed.value)).toEqual({ code: "grant_not_found" });
    expect(reasonOf(parseGrantJson(twoErrors))).toBe("body_duplicate_key");
    expect(reasonOf(parseGrantJson(Buffer.from(twoErrors)))).toBe("body_duplicate_key");
    // A view whose claim names two paths, or two attaching keys: either would decide attribution.
    const body = grantViewBody(VIEWS.granteeAttached);
    const twoPaths = body.replace('"path":"grantee"', '"path":"payer","path":"grantee"');
    const twoKeys = body.replace(`"attachedBy":"${WORKER}"`, `"attachedBy":"${RECIPIENT}","attachedBy":"${WORKER}"`);
    const escapedKey = body.replace(`"attachedBy":"${WORKER}"`, `"attachedBy":"${WORKER}","attached\\u0042y":"${RECIPIENT}"`);
    const twoClaims = body.replace('{"claim":', '{"claim":{"path":"witness-executor"},"claim":');
    const twoStatuses = body.replace('"status":"claimed"', '"status":"claimed","status":"claimed"');
    const inError = `{"error":"grant_exists","view":${twoKeys}}`;
    for (const [name, text] of Object.entries({ twoPaths, twoKeys, escapedKey, twoClaims, twoStatuses, inError })) {
      expect(text, name).not.toBe(body);
      // The committed reader accepts it, and the collapsed value then parses as an ordinary view or error.
      const loose = parseSessionJson(text);
      expect(loose.ok, name).toBe(true);
      expect(reasonOf(parseGrantJson(text)), name).toBe("body_duplicate_key");
      expect(reasonOf(parseGrantJson(Buffer.from(text))), name).toBe("body_duplicate_key");
    }
    const looseKeys = parseSessionJson(twoKeys);
    expect(looseKeys.ok && parseGrantView(looseKeys.value).ok).toBe(true);
    // Every view and every error body this module builds is read, and then parses to itself; so does a pretty-printed one.
    for (const [name, view] of Object.entries(VIEWS)) {
      for (const text of [grantViewBody(view), JSON.stringify(view, null, 2)]) {
        const read = parseGrantJson(text);
        expect(read.ok && parseGrantView(read.value), name).toEqual({ ok: true, value: view });
      }
    }
    const exists = parseGrantJson(grantErrorBody("grant_exists", { view: VIEWS.granteeClosed }));
    expect(exists.ok && parseGrantError(409, exists.value)).toEqual({ code: "grant_exists", view: VIEWS.granteeClosed });
    const notRegistered = parseGrantJson(GRANT_NOT_REGISTERED_BODY);
    expect(notRegistered.ok && parseGrantError(404, notRegistered.value)).toEqual({ code: "grant_not_registered" });
    // The bound, before parsing: exactly 16 KiB is read, one byte more is not (string and bytes; bytes, not characters).
    const pad = (total: number): string => `{"p":"${"x".repeat(total - 8)}"}`;
    expect(Buffer.byteLength(pad(MAX_SESSION_RESPONSE_BYTES))).toBe(MAX_SESSION_RESPONSE_BYTES);
    expect(parseGrantJson(pad(MAX_SESSION_RESPONSE_BYTES)).ok).toBe(true);
    expect(parseGrantJson(Buffer.from(pad(MAX_SESSION_RESPONSE_BYTES))).ok).toBe(true);
    expect(reasonOf(parseGrantJson(pad(MAX_SESSION_RESPONSE_BYTES + 1)))).toBe("body_too_long");
    expect(reasonOf(parseGrantJson(Buffer.from(pad(MAX_SESSION_RESPONSE_BYTES + 1))))).toBe("body_too_long");
    expect(reasonOf(parseGrantJson(`{"p":"${"é".repeat(MAX_SESSION_RESPONSE_BYTES / 2)}"}`))).toBe("body_too_long");
    // The largest view (a closed grantee claim, the longest ids and origin) is far inside the bound.
    expect(Buffer.byteLength(grantErrorBody("grant_exists", { view: { ...VIEWS.granteeClosed, paymentId: "p".repeat(64), witness: { origin: `https://${"w".repeat(60)}.example`, routerRecipient: RECIPIENT } } }))).toBeLessThan(2048);
    for (const [value, reason] of [[Uint8Array.from([0x7b, 0xff, 0x7d]), "body_not_utf8"], ["{", "body_not_json"], [JSON.stringify(nested(9)), "body_bounds"], [undefined, "body_missing"], [VIEWS.registered, "body_missing"], ["", "body_not_json"]] as const) {
      expect(reasonOf(parseGrantJson(value)), reason).toBe(reason);
    }
    for (const value of HOSTILE) expect(() => parseGrantJson(value)).not.toThrow();
  });

  it("the additions are exact: retryAfterMs (1 to 60,000 ms) on 429 only, no other key", () => {
    for (const code of ["rate_limited", "no_capacity"] as const) {
      expect(() => grantErrorBody(code), code).toThrow(WitnessFormatError);
      for (const bad of [0, 60001, 1.5, -1]) expect(() => grantErrorBody(code, { retryAfterMs: bad }), String(bad)).toThrow(WitnessFormatError);
      expect(parseGrantError(429, { error: code })).toBeUndefined();
      expect(parseGrantError(429, { error: code, retryAfterMs: 60001 })).toBeUndefined();
      expect(parseGrantError(429, { error: code, retryAfterMs: 60000 })).toEqual({ code, retryAfterMs: 60000 });
      expect(grantErrorHeaders(code, { retryAfterMs: 1 })["retry-after"]).toBe("1");
      expect(grantErrorHeaders(code, { retryAfterMs: 60000 })["retry-after"]).toBe("60");
    }
    expect(() => grantErrorBody("mode_off", { retryAfterMs: 1000 })).toThrow(WitnessFormatError);
    expect(() => grantErrorBody("grantee_mismatch" as GrantError)).toThrow(WitnessFormatError);
    expect(() => grantErrorBody("mode_off", { detail: "x" } as unknown as { retryAfterMs?: number })).toThrow(WitnessFormatError);
    expect(parseGrantError(503, { error: "mode_off", retryAfterMs: 1000 })).toBeUndefined();
    expect(parseGrantError(503, { error: "mode_off", detail: "x" })).toBeUndefined();
    expect(parseGrantError(404, { error: "not_found" })).toBeUndefined();
    expect(parseGrantError(404, { error: "grantee_mismatch" })).toBeUndefined();
    expect(parseGrantError(404, { error: "__proto__" })).toBeUndefined();
    for (const value of HOSTILE) expect(parseGrantError(404, value)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3.5: the worker tools
// ---------------------------------------------------------------------------------------------------------------

describe("3.5 worker tools: inputs", () => {
  it("the tool names, the refusal codes and the sets per tool are frozen", () => {
    expect(WORKER_EXECUTOR_TOOLS).toEqual({ reserve: "reserve_execution", execute: "execute_call", state: "execution_state" });
    expect([...WORKER_REFUSAL_CODES]).toEqual([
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
    ]);
    expect([...RESERVE_REFUSAL_CODES]).toEqual(["no_capacity", "executor_off", "seq_not_current", "reservation_consumed", "reservation_expired"]);
    // Every check of design 7.2 with a code, the replay conflict and the expiry answer.
    expect([...EXECUTION_REFUSAL_CODES].sort()).toEqual(
      ["handover_invalid", "seq_not_current", "reservation_unknown", "reservation_expired", "grant_invalid", "grant_signer", "grant_grantee", "witness_not_allowed", "deadline_too_close", "order_not_canonical", "order_digest", "order_mismatch", "target_mismatch", "binary_pin", "executor_off", "handover_conflict", "execution_not_found"].sort(),
    );
    expect([...WORKER_EXECUTION_STATES]).toEqual(["admitted", "attached", "session_done", "proving", "bundle_ready", "failed"]);
    expect([...WORKER_FAILURE_STAGES]).toEqual(["attach", "session", "prove", "restart", "timeout", "storage"]);
  });

  it("reserve_execution and execution_state: exactly task, secret and seq", () => {
    const input = { taskId: "task-1", taskSecret: TASK_SECRET, seq: 1 };
    for (const parse of [parseReserveExecutionInput, parseExecutionStateInput]) {
      expect(parse(input)).toEqual({ ok: true, value: input });
      expect(parse({ ...input, seq: MAX_SEQ }).ok).toBe(true);
      for (const change of [{ taskId: "a b" }, { taskId: "" }, { taskSecret: "99".repeat(31) }, { taskSecret: "AB".repeat(32) }, { seq: 0 }, { seq: MAX_SEQ + 1 }, { seq: 1.5 }, { seq: "1" }, { seq: -0 }, { reservationId: RESERVATION_ID }, { apiId: "prices" }]) {
        expect(parse({ ...input, ...change }).ok, JSON.stringify(change)).toBe(false);
      }
      for (const key of Object.keys(input)) {
        const { [key]: _dropped, ...rest } = input as Record<string, unknown>;
        expect(parse(rest).ok, key).toBe(false);
      }
      for (const value of HOSTILE) expect(parse(value).ok).toBe(false);
    }
    expect(reasonOf(parseReserveExecutionInput({}))).toBe("reserve_invalid");
    expect(reasonOf(parseExecutionStateInput({}))).toBe("state_invalid");
  });

  it("execute_call: the frozen hand-over parses, and its final order is the canonical one the grant binds", () => {
    expect(parseExecuteCallInput(HANDOVER)).toEqual({ ok: true, value: HANDOVER });
    expect(parseExecuteCallInput(JSON.parse(JSON.stringify(HANDOVER)))).toEqual({ ok: true, value: HANDOVER });
    const order = canonicalFinalOrder(Buffer.from(FINAL_ORDER_B64, "base64"), "exact");
    expect(order.ok && order.value.order.order_id).toBe(GRANT.orderId);
    expect(order.ok && order.value.sha256).toBe("d3905e0733a988ca121d4e6f90227076cf482585cb97a81a3aabd4a23595e43e");
    expect(order.ok && targetMatchesOrder(PRICES, order.value.order.target)).toBe(true);
  });

  it("execute_call: bounded and strict; the reason is the worker's refusal code", () => {
    const changes: [Record<string, unknown>, string][] = [
      [{ taskId: "a b" }, "handover_invalid/task_id"],
      [{ taskSecret: "x" }, "handover_invalid/task_secret"],
      [{ seq: 0 }, "handover_invalid/seq"],
      [{ seq: MAX_SEQ + 1 }, "handover_invalid/seq"],
      [{ reservationId: "short" }, "handover_invalid/reservation_id"],
      [{ reservationId: "r".repeat(65) }, "handover_invalid/reservation_id"],
      [{ reservationId: "res 0123456789abcdef" }, "handover_invalid/reservation_id"],
      [{ finalOrderB64: "" }, "handover_invalid/final_order_b64"],
      [{ finalOrderB64: `${FINAL_ORDER_B64.slice(0, -1)}!` }, "handover_invalid/final_order_b64"],
      [{ finalOrderB64: Buffer.from(FINAL_ORDER_JSON).toString("base64url").replace(/[-_]/g, "+") + "=" }, "handover_invalid/final_order_b64"],
      [{ finalOrderB64: FINAL_ORDER_B64.replace(/=+$/, "") + (FINAL_ORDER_B64.endsWith("=") ? "" : "=") }, "handover_invalid/final_order_b64"],
      [{ finalOrderB64: Buffer.alloc(MAX_FINAL_ORDER_BYTES + 1, 0x61).toString("base64") }, "handover_invalid/final_order_b64"],
      [{ finalOrderB64: 1 }, "handover_invalid/final_order_b64"],
      [{ target: { ...HANDOVER.target, scheme: "https" } }, "handover_invalid/target"],
      [{ target: { ...HANDOVER.target, port: 8443 } }, "handover_invalid/target"],
      [{ target: { ...HANDOVER.target, method: "POST" } }, "handover_invalid/target"],
      [{ target: { ...HANDOVER.target, host: "API.example.com" } }, "handover_invalid/target"],
      [{ target: { ...HANDOVER.target, host: "127.0.0.1" } }, "handover_invalid/target"],
      [{ target: { ...HANDOVER.target, path: "/v1/prices?x=1" } }, "handover_invalid/target"],
      [{ target: { host: "api.example.com", port: 443, path: "/v1/prices" } }, "handover_invalid/target"],
      [{ target: "https://api.example.com/v1/prices" }, "handover_invalid/target"],
      [{ deadlines: { credentialExpiresAt: 0, sessionBy: 1 } }, "handover_invalid/deadlines"],
      [{ deadlines: { credentialExpiresAt: 1, sessionBy: 1, returnBundleBy: 2 } }, "handover_invalid/deadlines"],
      [{ deadlines: { credentialExpiresAt: 1 } }, "handover_invalid/deadlines"],
      [{ deadlines: { credentialExpiresAt: "1", sessionBy: 1 } }, "handover_invalid/deadlines"],
      // The grant alone malformed: the code of design 7.2 step 6.
      [{ grant: { ...GRANT, grantee: WORKER.toLowerCase() } }, "grant_invalid/grantee"],
      [{ grant: { ...GRANT, witnessOrigin: ORIGIN } }, "grant_invalid/shape"],
      [{ grant: GRANTEE_REQUEST }, "grant_invalid/shape"],
      [{ grant: null }, "grant_invalid/shape"],
      [{ grant: GRANT_CANONICAL }, "grant_invalid/shape"],
      // Anything else malformed decides first, whatever the grant is.
      [{ grant: null, seq: 0 }, "handover_invalid/seq"],
    ];
    for (const [change, detail] of changes) expect(detailOf(parseExecuteCallInput({ ...HANDOVER, ...change })), JSON.stringify(change).slice(0, 80)).toBe(detail);
    for (const extra of [{ witnessOrigin: ORIGIN }, { apiId: "prices" }, { verifierAddress: "127.0.0.1:1" }, { ownerKey: "k" }, { token: "t" }, { release: {} }, { header: "h" }]) {
      expect(detailOf(parseExecuteCallInput({ ...HANDOVER, ...extra })), JSON.stringify(extra)).toBe("handover_invalid/shape");
    }
    for (const key of Object.keys(HANDOVER)) {
      const { [key]: _dropped, ...rest } = HANDOVER as unknown as Record<string, unknown>;
      expect(detailOf(parseExecuteCallInput(rest)), key).toBe("handover_invalid/shape");
    }
    expect(detailOf(parseExecuteCallInput({ ...HANDOVER, deadlines: nested(8) }))).toBe("handover_invalid/bounds");
    for (const value of HOSTILE) expect(reasonOf(parseExecuteCallInput(value))).toBe("handover_invalid");
    // The largest final order the order grammar allows is accepted here; whether it is canonical is the next check.
    expect(parseExecuteCallInput({ ...HANDOVER, finalOrderB64: Buffer.alloc(MAX_FINAL_ORDER_BYTES, 0x61).toString("base64") }).ok).toBe(true);
  });

  it("handoverOrderOf: the canonical order bytes are accepted, and their digest is the one R and the front compute", () => {
    const FINAL_ORDER_SHA256 = "d3905e0733a988ca121d4e6f90227076cf482585cb97a81a3aabd4a23595e43e";
    const canonical = Buffer.from(FINAL_ORDER_JSON, "utf8");
    // The digest of the canonical bytes, by plain sha256 and by the committed helper.
    expect(sha256Hex(canonical)).toBe(FINAL_ORDER_SHA256);
    expect(finalOrderSha256(canonical)).toBe(FINAL_ORDER_SHA256);
    const order = handoverOrderOf(HANDOVER);
    expect(order.ok).toBe(true);
    if (!order.ok) return;
    expect(order.value.sha256).toBe(FINAL_ORDER_SHA256);
    expect(order.value.bytes.equals(canonical)).toBe(true);
    expect(order.value.order.order_id).toBe(GRANT.orderId);
    expect(order.value.order.target).toEqual({ host: "api.example.com", port: 443, path: "/v1/prices" });
    // It is the committed function's own answer: no other canonical form, no other hashing rule.
    expect(order).toEqual(canonicalFinalOrder(Buffer.from(HANDOVER.finalOrderB64, "base64"), "exact"));
    // The front's side (S): the Router facts' finalOrderB64, decoded, in "exact" mode — the same digest.
    const front = canonicalFinalOrder(Buffer.from(FINAL_ORDER_B64, "base64"), "exact");
    expect(front.ok && front.value.sha256).toBe(FINAL_ORDER_SHA256);
    // R's side: its own order_final.json as the lab writes it (pretty-printed, a trailing newline), in "lab" mode.
    // Cross-form equality: another byte form of the same order, the same canonical bytes out, the same sha256 —
    // and NOT the sha256 of the file R holds (what WX-2a's first trial compared).
    const prettyFile = Buffer.from(`${JSON.stringify(JSON.parse(FINAL_ORDER_JSON), null, 2)}\n`, "utf8");
    expect(prettyFile.equals(canonical)).toBe(false);
    const requester = canonicalFinalOrder(prettyFile, "lab");
    expect(requester.ok).toBe(true);
    if (!requester.ok) return;
    expect(requester.value.sha256).toBe(order.value.sha256);
    expect(requester.value.sha256).toBe(FINAL_ORDER_SHA256);
    expect(requester.value.bytes.equals(order.value.bytes)).toBe(true);
    expect(sha256Hex(prettyFile)).not.toBe(FINAL_ORDER_SHA256);
    // What R sends W is the canonical bytes, base64: exactly the hand-over's finalOrderB64, so a replay is identical.
    expect(requester.value.bytes.toString("base64")).toBe(HANDOVER.finalOrderB64);
    expect(handoverSha256({ ...HANDOVER, finalOrderB64: requester.value.bytes.toString("base64") })).toBe(HANDOVER_SHA256);
    // The digest binds the order: one byte of the payment header, and it is another.
    const other = handoverOrderOf({ ...HANDOVER, finalOrderB64: Buffer.from(FINAL_ORDER_JSON.replace("header-value-1", "header-value-2")).toString("base64") });
    expect(other.ok && other.value.sha256).not.toBe(FINAL_ORDER_SHA256);
    expect(other.ok).toBe(true);
  });

  it("handoverOrderOf: any other byte form of the same order is order_not_canonical, distinct from handover_invalid", () => {
    const value = JSON.parse(FINAL_ORDER_JSON) as Record<string, unknown>;
    const reversedKeys = JSON.stringify(Object.fromEntries(Object.entries(value).reverse()));
    const targetReordered = FINAL_ORDER_JSON.replace('{"host":"api.example.com","port":443,"path":"/v1/prices"}', '{"path":"/v1/prices","host":"api.example.com","port":443}');
    const sortedKeys = canonicalJson(value);
    expect(new Set([FINAL_ORDER_JSON, reversedKeys, targetReordered, sortedKeys]).size).toBe(4);
    const forms: [string, string | Uint8Array, string][] = [
      ["pretty-printed (R's file as the lab writes it)", JSON.stringify(value, null, 2), "final_order_not_canonical"],
      ["pretty-printed with a trailing newline", `${JSON.stringify(value, null, 2)}\n`, "final_order_not_canonical"],
      ["a trailing newline", `${FINAL_ORDER_JSON}\n`, "final_order_not_canonical"],
      ["a trailing space", `${FINAL_ORDER_JSON} `, "final_order_not_canonical"],
      ["a leading space", ` ${FINAL_ORDER_JSON}`, "final_order_not_canonical"],
      ["one space after a colon", FINAL_ORDER_JSON.replace('"curve":', '"curve": '), "final_order_not_canonical"],
      ["another key order (top level)", reversedKeys, "final_order_not_canonical"],
      ["another key order (nested)", targetReordered, "final_order_not_canonical"],
      ["the sorted-keys form of WX-2a's stand-ins", sortedKeys, "final_order_not_canonical"],
      ["an escaped spelling of a character", FINAL_ORDER_JSON.replace("grumpkin", "grumpki\\u006e"), "final_order_not_canonical"],
      ["a duplicate key", FINAL_ORDER_JSON.replace('"curve":"grumpkin"', '"curve":"grumpkin","curve":"grumpkin"'), "final_order_not_canonical"],
      ["a number as a float", FINAL_ORDER_JSON.replace('"port":443', '"port":443.0'), "final_order_not_canonical"],
      ["a byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(FINAL_ORDER_JSON)]), "final_order_bom"],
      ["invalid UTF-8", Uint8Array.from([0x7b, 0xff, 0x7d]), "final_order_not_utf8"],
      ["not JSON", "order", "final_order_not_json"],
      ["an extra member", FINAL_ORDER_JSON.replace('"curve":"grumpkin"', '"curve":"grumpkin","note":"x"'), "final_order_shape"],
      ["another port", FINAL_ORDER_JSON.replace('"port":443', '"port":8443'), "final_order_target"],
      ["a POST order", FINAL_ORDER_JSON.replace('"method":"GET"', '"method":"POST"'), "final_order_framing"],
      ["the largest input the hand-over allows, not an order", Buffer.alloc(MAX_FINAL_ORDER_BYTES, 0x61), "final_order_not_json"],
    ];
    for (const [name, form, detail] of forms) {
      const input = { ...HANDOVER, finalOrderB64: Buffer.from(form).toString("base64") };
      // The hand-over itself is well formed: the base64 and the size are all parseExecuteCallInput checks.
      expect(parseExecuteCallInput(input).ok, name).toBe(true);
      expect(detailOf(handoverOrderOf(input)), name).toBe(`order_not_canonical/${detail}`);
    }
    // The whitespace-only forms are the SAME order to R ("lab" accepts them, same digest) and are still refused
    // from a hand-over: W requires the bytes to be already canonical.
    for (const [, form] of forms.slice(0, 6)) {
      const lab = canonicalFinalOrder(Buffer.from(form), "lab");
      expect(lab.ok && lab.value.sha256).toBe("d3905e0733a988ca121d4e6f90227076cf482585cb97a81a3aabd4a23595e43e");
    }
    // Another key order is not the same order even to R.
    expect(canonicalFinalOrder(Buffer.from(reversedKeys), "lab").ok).toBe(false);
    // A finalOrderB64 that is not canonical base64, empty, or over the size is the earlier refusal.
    for (const bad of ["", "####", FINAL_ORDER_B64.replace(/=+$/, "") + (FINAL_ORDER_B64.endsWith("=") ? "" : "="), Buffer.alloc(MAX_FINAL_ORDER_BYTES + 1, 0x61).toString("base64"), 1, null, undefined]) {
      expect(detailOf(handoverOrderOf({ ...HANDOVER, finalOrderB64: bad as string })), String(bad).slice(0, 20)).toBe("handover_invalid/final_order_b64");
    }
    for (const value2 of HOSTILE) expect(reasonOf(handoverOrderOf(value2 as ExecuteCallInput))).toBe("handover_invalid");
    // order_digest stays a distinct, later refusal: a canonical order whose digest is not the grant's parses here.
    const mismatched = handoverOrderOf({ ...HANDOVER, grant: { ...GRANT, finalOrderSha256: "ab".repeat(32) } });
    expect(mismatched.ok && mismatched.value.sha256 !== "ab".repeat(32)).toBe(true);
  });

  it("handoverSha256 ignores taskSecret and nothing else", () => {
    expect(handoverSha256(HANDOVER)).toBe(HANDOVER_SHA256);
    const { taskSecret: _secret, ...rest } = HANDOVER;
    expect(sha256Hex(canonicalJson(rest))).toBe(HANDOVER_SHA256);
    // Another secret, another key order: an identical replay has the same digest.
    expect(handoverSha256({ ...HANDOVER, taskSecret: "aa".repeat(32) })).toBe(HANDOVER_SHA256);
    expect(handoverSha256(Object.fromEntries(Object.entries(HANDOVER).reverse()) as unknown as ExecuteCallInput)).toBe(HANDOVER_SHA256);
    const otherOrder = Buffer.from(FINAL_ORDER_JSON.replace("header-value-1", "header-value-2")).toString("base64");
    const changes: [string, Partial<ExecuteCallInput>][] = [
      ["taskId", { taskId: "task-2" }],
      ["seq", { seq: 2 }],
      ["reservationId", { reservationId: "res_0123456789abcdeg" }],
      ["finalOrderB64", { finalOrderB64: otherOrder }],
      ["target.host", { target: { ...HANDOVER.target, host: "api.example.org" } }],
      ["target.path", { target: { ...HANDOVER.target, path: "/v1/price" } }],
      ["deadlines.credentialExpiresAt", { deadlines: { ...HANDOVER.deadlines, credentialExpiresAt: HANDOVER.deadlines.credentialExpiresAt + 1 } }],
      ["deadlines.sessionBy", { deadlines: { ...HANDOVER.deadlines, sessionBy: HANDOVER.deadlines.sessionBy + 1 } }],
      ...(Object.keys(GRANT) as (keyof ExecutionGrant)[])
        .filter((key) => key !== "version")
        .map((key): [string, Partial<ExecuteCallInput>] => {
          const other: Record<keyof ExecutionGrant, unknown> = { version: GRANT.version, paymentId: "pay_other", orderId: `${"0".repeat(32)}${"e".repeat(32)}`, intentSha256: "ab".repeat(32), finalOrderSha256: "cd".repeat(32), grantee: PAYER, nonce: "f".repeat(32), expiresAtMs: EXPIRES + 1, payerSignature: GRANTEE_SIGNATURE };
          return [`grant.${key}`, { grant: { ...GRANT, [key]: other[key] } as ExecutionGrant }];
        }),
    ];
    const digests = new Set<string>([HANDOVER_SHA256]);
    for (const [name, change] of changes) {
      const digest = handoverSha256({ ...HANDOVER, ...change });
      expect(digest, name).not.toBe(HANDOVER_SHA256);
      digests.add(digest);
    }
    expect(digests.size).toBe(changes.length + 1);
    expect(changes).toHaveLength(16);
    expect(() => handoverSha256({ ...HANDOVER, seq: 0 })).toThrow(WitnessFormatError);
    expect(() => handoverSha256({ ...HANDOVER, extra: 1 } as unknown as ExecuteCallInput)).toThrow(WitnessFormatError);
  });
});

describe("3.5 worker tools: every row of the answer table", () => {
  const BUNDLE_BYTES = Buffer.from('{"proof":"bundle-bytes"}');
  const BUNDLE = { sha256: sha256Hex(BUNDLE_BYTES), bytes: BUNDLE_BYTES.length, b64: BUNDLE_BYTES.toString("base64") };
  const STATEMENT = { text: STATEMENT_BUNDLE, signer: WORKER, signature: STATEMENT_BUNDLE_SIGNATURE };
  const FAILED_STATEMENT = { text: STATEMENT_FAILED, signer: WORKER, signature: STATEMENT_FAILED_SIGNATURE };
  const OK_BASE = { ok: true, handoverSha256: HANDOVER_SHA256, recordRetainUntilMs: 1796558400000 } as const;
  const READY: ExecutionStateOk = { ...OK_BASE, state: "bundle_ready", bundle: BUNDLE, statement: STATEMENT };
  const FAILED: ExecutionStateOk = { ...OK_BASE, state: "failed", statement: FAILED_STATEMENT, failure: { stage: "attach", reason: "deadline_before_gate" } };

  it("unknown task, wrong secret, task not in this mode: the existing tools' answer is not one of these shapes", () => {
    for (const answer of [{ error: "task_unknown" }, { error: "unauthorized" }, { accepted: false, reason: "task_unknown" }, "task_unknown"]) {
      expect(parseReserveExecutionOutput(answer).ok, JSON.stringify(answer)).toBe(false);
      expect(parseExecutionStateOutput(answer).ok, JSON.stringify(answer)).toBe(false);
    }
  });

  it("reserve_execution: the granted reservation, the same answer on a repeat, and each refusal", () => {
    const granted = { ok: true, reservationId: RESERVATION_ID, expiresAtMs: 1796472020000 };
    // First reservation, and the repeat while live and unconsumed: the same id and the same expiry — one shape.
    expect(parseReserveExecutionOutput(granted)).toEqual({ ok: true, value: granted });
    expect(canonicalJson(granted)).toBe('{"expiresAtMs":1796472020000,"ok":true,"reservationId":"res_0123456789abcdef"}');
    for (const change of [{ reservationId: "short" }, { reservationId: "r".repeat(65) }, { reservationId: 1 }, { expiresAtMs: 0 }, { expiresAtMs: 1.5 }, { expiresAtMs: "1" }, { renewed: true }, { retryAfterMs: 1 }, { reason: "no_capacity" }]) {
      expect(parseReserveExecutionOutput({ ...granted, ...change }).ok, JSON.stringify(change)).toBe(false);
    }
    expect(parseReserveExecutionOutput({ ok: true, reservationId: RESERVATION_ID }).ok).toBe(false);
    // Consumed, expired, executor off, seq not current: a code only.
    for (const reason of ["reservation_consumed", "reservation_expired", "executor_off", "seq_not_current"] as const) {
      expect(parseReserveExecutionOutput({ ok: false, reason }), reason).toEqual({ ok: true, value: { ok: false, reason } });
      expect(parseReserveExecutionOutput({ ok: false, reason, retryAfterMs: 1000 }).ok, reason).toBe(false);
    }
    // Slot taken, storage short, record limit: no_capacity, with retryAfterMs.
    expect(parseReserveExecutionOutput({ ok: false, reason: "no_capacity", retryAfterMs: 15000 })).toEqual({ ok: true, value: { ok: false, reason: "no_capacity", retryAfterMs: 15000 } });
    // The delay is part of the answer (design 3.5): without it the refusal does not parse.
    expect(reasonOf(parseReserveExecutionOutput({ ok: false, reason: "no_capacity" }))).toBe("refusal_retry_after");
    expect(reasonOf(parseReserveExecutionOutput({ ok: false, reason: "no_capacity", retryAfterMs: null }))).toBe("refusal_retry_after");
    expect(reasonOf(parseReserveExecutionOutput({ ok: false, reason: "executor_off", retryAfterMs: 15000 }))).toBe("refusal_retry_after");
    expect(parseReserveExecutionOutput({ ok: false, reason: "no_capacity", retryAfterMs: MAX_WORKER_RETRY_AFTER_MS }).ok).toBe(true);
    for (const bad of [0, MAX_WORKER_RETRY_AFTER_MS + 1, 1.5, -1, "1"]) expect(parseReserveExecutionOutput({ ok: false, reason: "no_capacity", retryAfterMs: bad }).ok, String(bad)).toBe(false);
    expect(MAX_WORKER_RETRY_AFTER_MS).toBe(WORKER_EXECUTOR_BOUNDS_V1.reservationMs + WORKER_EXECUTOR_BOUNDS_V1.executionMaxMs);
    // A code of another tool, an unknown code, an extra key.
    for (const reason of EXECUTION_REFUSAL_CODES.filter((code) => !RESERVE_REFUSAL_CODES.includes(code))) expect(parseReserveExecutionOutput({ ok: false, reason }).ok, reason).toBe(false);
    for (const reason of ["grantee_mismatch", "", "NO_CAPACITY", 1, null, undefined]) expect(parseReserveExecutionOutput({ ok: false, reason }).ok, String(reason)).toBe(false);
    expect(parseReserveExecutionOutput({ ok: false, reason: "executor_off", detail: "paused" }).ok).toBe(false);
    for (const value of HOSTILE) expect(parseReserveExecutionOutput(value).ok).toBe(false);
  });

  it("execute_call and execution_state: each state, with bundle, statement and failure exactly where the table puts them", () => {
    // A retained execution (the replay row, and every state read): its current state.
    for (const state of ["admitted", "attached", "session_done", "proving"] as const) {
      const answer = { ...OK_BASE, state };
      expect(parseExecutionStateOutput(answer), state).toEqual({ ok: true, value: answer });
      // No statement exists before a terminal state; no bundle; no failure.
      expect(reasonOf(parseExecutionStateOutput({ ...answer, statement: STATEMENT })), state).toBe("statement_presence");
      expect(reasonOf(parseExecutionStateOutput({ ...answer, bundle: BUNDLE })), state).toBe("bundle_presence");
      expect(reasonOf(parseExecutionStateOutput({ ...answer, failure: FAILED.failure })), state).toBe("failure_presence");
    }
    expect(parseExecutionStateOutput(READY)).toEqual({ ok: true, value: READY });
    expect(parseExecutionStateOutput(FAILED)).toEqual({ ok: true, value: FAILED });
    // Between bundleRetainUntilMs and recordRetainUntilMs: the state and statement, without the bundle.
    const { bundle: _bundle, ...afterBundleRetention } = READY;
    expect(parseExecutionStateOutput(afterBundleRetention)).toEqual({ ok: true, value: afterBundleRetention });
    // The statement exists exactly for bundle_ready and failed.
    expect(reasonOf(parseExecutionStateOutput({ ...OK_BASE, state: "bundle_ready", bundle: BUNDLE }))).toBe("statement_presence");
    expect(reasonOf(parseExecutionStateOutput({ ...OK_BASE, state: "failed", failure: FAILED.failure }))).toBe("statement_presence");
    // A failure exactly when failed; a bundle never when failed.
    expect(reasonOf(parseExecutionStateOutput({ ...OK_BASE, state: "failed", statement: FAILED_STATEMENT }))).toBe("failure_presence");
    expect(reasonOf(parseExecutionStateOutput({ ...READY, failure: FAILED.failure }))).toBe("failure_presence");
    expect(reasonOf(parseExecutionStateOutput({ ...FAILED, bundle: BUNDLE }))).toBe("bundle_presence");
    for (const stage of WORKER_FAILURE_STAGES) expect(parseExecutionStateOutput({ ...FAILED, failure: { stage, reason: "not_started" } }).ok, stage).toBe(true);
    for (const failure of [{ stage: "admission", reason: "x" }, { stage: "attach" }, { stage: "attach", reason: "" }, { stage: "attach", reason: "a:b" }, { stage: "attach", reason: "a b" }, { stage: "attach", reason: "r".repeat(65) }, { stage: "attach", reason: "x", detail: "y" }, "attach:x"]) {
      expect(parseExecutionStateOutput({ ...FAILED, failure }).ok, JSON.stringify(failure)).toBe(false);
    }
  });

  it("a kept bundle must be canonical base64, of the stated length and digest, at most 256 KiB", () => {
    const withBundle = (bundle: unknown): string => reasonOf(parseExecutionStateOutput({ ...READY, bundle }));
    expect(withBundle({ ...BUNDLE, sha256: "00".repeat(32) })).toBe("bundle_sha256_mismatch");
    expect(withBundle({ ...BUNDLE, bytes: BUNDLE.bytes + 1 })).toBe("bundle_bytes_mismatch");
    expect(withBundle({ ...BUNDLE, bytes: 0 })).toBe("bundle_shape");
    // One spelling per byte string: standard base64 with its padding; not base64url, not unpadded.
    const odd = Buffer.from([0xfb, 0xff, 0xfe, 0x01]);
    expect(odd.toString("base64")).toBe("+//+AQ==");
    expect(withBundle({ sha256: sha256Hex(odd), bytes: 4, b64: "+//+AQ==" })).toBe("ok");
    expect(withBundle({ sha256: sha256Hex(odd), bytes: 4, b64: "-__-AQ==" })).toBe("bundle_base64");
    expect(withBundle({ sha256: sha256Hex(odd), bytes: 4, b64: "+//+AQ" })).toBe("bundle_base64");
    expect(withBundle({ sha256: sha256Hex(odd), bytes: 4, b64: "+//+AR==" })).toBe("bundle_base64");
    expect(withBundle({ ...BUNDLE, b64: ` ${BUNDLE.b64}` })).toBe("bundle_base64");
    expect(withBundle({ ...BUNDLE, b64: "" })).toBe("bundle_bytes_mismatch");
    expect(withBundle({ ...BUNDLE, text: "x" })).toBe("bundle_shape");
    expect(withBundle({ sha256: BUNDLE.sha256, bytes: BUNDLE.bytes })).toBe("bundle_shape");
    expect(withBundle(BUNDLE.b64)).toBe("bundle_shape");
    const max = Buffer.alloc(MAX_BUNDLE_BYTES, 0x62);
    expect(withBundle({ sha256: sha256Hex(max), bytes: max.length, b64: max.toString("base64") })).toBe("ok");
    const over = Buffer.alloc(MAX_BUNDLE_BYTES + 1, 0x62);
    expect(withBundle({ sha256: sha256Hex(over), bytes: over.length, b64: over.toString("base64") })).toBe("bundle_shape");
    expect(withBundle({ sha256: sha256Hex(over), bytes: MAX_BUNDLE_BYTES, b64: over.toString("base64") })).toBe("bundle_base64");
  });

  it("a statement is checked for shape: bounded plain text with the 7.7 first line, an EIP-55 signer, a signature", () => {
    const withStatement = (statement: unknown): string => reasonOf(parseExecutionStateOutput({ ...READY, statement }));
    expect(withStatement({ ...STATEMENT, text: ACCEPTANCE })).toBe("statement_text");
    expect(withStatement({ ...STATEMENT, text: GRANT_TEXT })).toBe("statement_text");
    expect(withStatement({ ...STATEMENT, text: EXECUTION_STATEMENT_TEXT_HEADER })).toBe("statement_text");
    expect(withStatement({ ...STATEMENT, text: `${STATEMENT_BUNDLE}\r` })).toBe("statement_text");
    expect(withStatement({ ...STATEMENT, text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${"x".repeat(MAX_EXECUTION_STATEMENT_CHARS)}` })).toBe("statement_text");
    expect(withStatement({ ...STATEMENT, signer: WORKER.toLowerCase() })).toBe("statement_signer");
    expect(withStatement({ ...STATEMENT, signature: "0x00" })).toBe("statement_signature");
    expect(withStatement({ ...STATEMENT, bundleSha256: BUNDLE.sha256 })).toBe("statement_shape");
    expect(withStatement({ text: STATEMENT_BUNDLE, signer: WORKER })).toBe("statement_shape");
    expect(MAX_EXECUTION_STATEMENT_CHARS).toBe(1024);
    expect(STATEMENT_BUNDLE.length).toBeLessThan(MAX_EXECUTION_STATEMENT_CHARS);
    // A statement that names another bundle still parses: the requester answers "verified; not attributed" from it.
    const other = { ...STATEMENT, text: STATEMENT_BUNDLE.replace(BUNDLE_SHA256, "00".repeat(32)) };
    expect(parseExecutionStateOutput({ ...READY, statement: other }).ok).toBe(true);
  });

  // The requester's reading (design 10, "bundle valid, statement missing / invalid": verified, not attributed).
  describe("parseExecutionStateAnswer: the requester keeps a valid bundle whatever its statement is", () => {
    const READY_BARE = { ...OK_BASE, state: "bundle_ready", bundle: BUNDLE } as const;
    /** Every member that is present and is not a statement by shape, with the contract's own reason for it. */
    const NOT_STATEMENTS: readonly (readonly [string, unknown, string])[] = [
      ["null", null, "statement_shape"],
      ["a string", "statement", "statement_shape"],
      ["a string of broken JSON", '{"text":"SubEtha', "statement_shape"],
      ["a number", 7, "statement_shape"],
      ["false", false, "statement_shape"],
      ["an array", [STATEMENT], "statement_shape"],
      ["an empty object", {}, "statement_shape"],
      ["no signature", { text: STATEMENT_BUNDLE, signer: WORKER }, "statement_shape"],
      ["an extra member", { ...STATEMENT, bundleSha256: BUNDLE.sha256 }, "statement_shape"],
      ["three empty strings", { text: "", signer: "", signature: "" }, "statement_text"],
      ["another signed text", { ...STATEMENT, text: ACCEPTANCE }, "statement_text"],
      ["the header alone", { ...STATEMENT, text: EXECUTION_STATEMENT_TEXT_HEADER }, "statement_text"],
      ["a control character", { ...STATEMENT, text: `${STATEMENT_BUNDLE}\r` }, "statement_text"],
      ["a text one character over the limit", { ...STATEMENT, text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${"x".repeat(MAX_EXECUTION_STATEMENT_CHARS - EXECUTION_STATEMENT_TEXT_HEADER.length)}` }, "statement_text"],
      ["a text of 100,000 characters", { ...STATEMENT, text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${"x".repeat(100_000)}` }, "statement_text"],
      ["a text that is not a string", { ...STATEMENT, text: 1 }, "statement_text"],
      ["a signer that is not EIP-55", { ...STATEMENT, signer: WORKER.toLowerCase() }, "statement_signer"],
      ["a malformed signature", { ...STATEMENT, signature: "0x00" }, "statement_signature"],
    ];

    it("an answer the contract accepts is read the same, with no defect named", () => {
      const accepted: unknown[] = [READY, FAILED, { ...OK_BASE, state: "bundle_ready", statement: STATEMENT }, { ok: false, reason: "execution_not_found" }, { ok: false, reason: "handover_conflict" }];
      for (const state of ["admitted", "attached", "session_done", "proving"] as const) accepted.push({ ...OK_BASE, state });
      expect(accepted).toHaveLength(9);
      for (const answer of accepted) {
        const read = parseExecutionStateAnswer(answer);
        expect(read, JSON.stringify(answer)).toEqual({ ok: true, value: answer });
        expect(Object.hasOwn(read, "statementDefect")).toBe(false);
        expect(read).toEqual(parseExecutionStateOutput(answer));
      }
    });

    it("bundle_ready with a valid bundle and NO statement: the bundle, no statement, `statement_missing`", () => {
      // The contract refuses it; the requester's reading keeps the bundle.
      expect(reasonOf(parseExecutionStateOutput(READY_BARE))).toBe("statement_presence");
      const read = parseExecutionStateAnswer(READY_BARE);
      expect(read).toEqual({ ok: true, value: READY_BARE, statementDefect: "statement_missing" });
      // An absent statement is absent in what is returned: the member does not exist.
      expect(read.ok && Object.hasOwn(read.value, "statement")).toBe(false);
      // `undefined` as the member's value is the same absence (JSON has no such value).
      expect(parseExecutionStateAnswer({ ...READY_BARE, statement: undefined })).toEqual({ ok: true, value: READY_BARE, statementDefect: "statement_missing" });
    });

    it("bundle_ready with a valid bundle and a member that is not a statement: the bundle, no statement, `statement_malformed`", () => {
      expect(NOT_STATEMENTS).toHaveLength(18);
      for (const [name, statement, contractReason] of NOT_STATEMENTS) {
        // The contract's verdict on the same answer is unchanged.
        expect(reasonOf(parseExecutionStateOutput({ ...READY_BARE, statement })), name).toBe(contractReason);
        const read = parseExecutionStateAnswer({ ...READY_BARE, statement });
        expect(read, name).toEqual({ ok: true, value: READY_BARE, statementDefect: "statement_malformed" });
        // Nothing of the member is returned.
        expect(read.ok && Object.hasOwn(read.value, "statement"), name).toBe(false);
      }
    });

    it("a statement that is one by shape is returned as it is, whatever it says: judging it is the requester's next check", () => {
      const other = { ...STATEMENT, text: STATEMENT_BUNDLE.replace(BUNDLE_SHA256, "00".repeat(32)) };
      expect(parseExecutionStateAnswer({ ...READY, statement: other })).toEqual({ ok: true, value: { ...READY, statement: other } });
      expect(parseExecutionStateAnswer({ ...READY, statement: FAILED_STATEMENT })).toEqual({ ok: true, value: { ...READY, statement: FAILED_STATEMENT } });
    });

    it("every bundle rule still refuses the whole answer, with a statement, without one, and with a malformed one", () => {
      const odd = Buffer.from([0xfb, 0xff, 0xfe, 0x01]);
      const over = Buffer.alloc(MAX_BUNDLE_BYTES + 1, 0x62);
      const badBundles: readonly (readonly [unknown, string])[] = [
        [{ ...BUNDLE, sha256: "00".repeat(32) }, "bundle_sha256_mismatch"],
        [{ ...BUNDLE, bytes: BUNDLE.bytes + 1 }, "bundle_bytes_mismatch"],
        [{ ...BUNDLE, bytes: 0 }, "bundle_shape"],
        [{ ...BUNDLE, b64: "" }, "bundle_bytes_mismatch"],
        [{ ...BUNDLE, b64: ` ${BUNDLE.b64}` }, "bundle_base64"],
        [{ sha256: sha256Hex(odd), bytes: 4, b64: "-__-AQ==" }, "bundle_base64"],
        [{ sha256: sha256Hex(odd), bytes: 4, b64: "+//+AQ" }, "bundle_base64"],
        [{ ...BUNDLE, text: "x" }, "bundle_shape"],
        [{ sha256: BUNDLE.sha256, bytes: BUNDLE.bytes }, "bundle_shape"],
        [BUNDLE.b64, "bundle_shape"],
        [null, "bundle_shape"],
        [{ sha256: sha256Hex(over), bytes: over.length, b64: over.toString("base64") }, "bundle_shape"],
        [{ sha256: sha256Hex(over), bytes: MAX_BUNDLE_BYTES, b64: over.toString("base64") }, "bundle_base64"],
      ];
      expect(badBundles).toHaveLength(13);
      for (const [bundle, reason] of badBundles) {
        for (const rest of [{ statement: STATEMENT }, {}, { statement: null }, { statement: { ...STATEMENT, signature: "0x00" } }]) {
          const answer = { ...OK_BASE, state: "bundle_ready", bundle, ...rest };
          expect(parseExecutionStateAnswer(answer), `${reason} ${JSON.stringify(rest).slice(0, 40)}`).toEqual({ ok: false, reason });
        }
      }
      // The largest bundle is still the largest: 256 KiB with no statement is kept, one byte more is not.
      const max = Buffer.alloc(MAX_BUNDLE_BYTES, 0x62);
      expect(parseExecutionStateAnswer({ ...OK_BASE, state: "bundle_ready", bundle: { sha256: sha256Hex(max), bytes: max.length, b64: max.toString("base64") } })).toMatchObject({ ok: true, statementDefect: "statement_missing" });
    });

    it("an answer that carries no bundle is read by the contract's rules, unchanged", () => {
      // bundle_ready after the bundle's retention (or a withheld bundle): the statement is required, and by shape.
      expect(parseExecutionStateAnswer({ ...OK_BASE, state: "bundle_ready" })).toEqual({ ok: false, reason: "statement_presence" });
      for (const [name, statement, contractReason] of NOT_STATEMENTS) expect(parseExecutionStateAnswer({ ...OK_BASE, state: "bundle_ready", statement }), name).toEqual({ ok: false, reason: contractReason });
      // failed: the same.
      expect(parseExecutionStateAnswer({ ...OK_BASE, state: "failed", failure: FAILED.failure })).toEqual({ ok: false, reason: "statement_presence" });
      for (const [name, statement, contractReason] of NOT_STATEMENTS) expect(parseExecutionStateAnswer({ ...FAILED, statement }), name).toEqual({ ok: false, reason: contractReason });
      // A running state has neither a statement nor a bundle.
      for (const state of ["admitted", "attached", "session_done", "proving"] as const) {
        expect(parseExecutionStateAnswer({ ...OK_BASE, state, statement: STATEMENT }), state).toEqual({ ok: false, reason: "statement_presence" });
        expect(parseExecutionStateAnswer({ ...OK_BASE, state, statement: null }), state).toEqual({ ok: false, reason: "statement_presence" });
        expect(parseExecutionStateAnswer({ ...OK_BASE, state, bundle: BUNDLE }), state).toEqual({ ok: false, reason: "bundle_presence" });
      }
      // A bundle never comes with `failed`, with or without a statement.
      expect(parseExecutionStateAnswer({ ...FAILED, bundle: BUNDLE })).toEqual({ ok: false, reason: "bundle_presence" });
      expect(parseExecutionStateAnswer({ ...OK_BASE, state: "failed", failure: FAILED.failure, bundle: BUNDLE })).toEqual({ ok: false, reason: "bundle_presence" });
    });

    it("the envelope's rules still refuse the whole answer although its bundle is valid and its statement is missing", () => {
      const changes: readonly (readonly [Record<string, unknown>, string])[] = [
        [{ extra: 1 }, "state_output_shape"],
        [{ statementDefect: "statement_missing" }, "state_output_shape"],
        [{ handoverSha256: "A".repeat(64) }, "handover_sha256"],
        [{ handoverSha256: undefined }, "state_output_shape"],
        [{ recordRetainUntilMs: 0 }, "record_retain_until"],
        [{ state: "ready" }, "state"],
        [{ ok: 1 }, "state_output_shape"],
        [{ failure: FAILED.failure }, "failure_presence"],
        [{ failure: null }, "failure_presence"],
      ];
      expect(changes).toHaveLength(9);
      for (const [change, reason] of changes) {
        const answer: Record<string, unknown> = { ...READY_BARE, ...change };
        for (const key of Object.keys(change)) if (change[key] === undefined) delete answer[key];
        expect(parseExecutionStateAnswer(answer), JSON.stringify(change)).toEqual({ ok: false, reason });
      }
      // The JSON bounds come first: a statement nested past the bound, or one with a forbidden key, is not a
      // malformed statement of a kept answer — the value as a whole is outside what is read.
      expect(parseExecutionStateAnswer({ ...READY_BARE, statement: nested(9) })).toEqual({ ok: false, reason: "state_output_bounds" });
      expect(parseExecutionStateAnswer({ ...READY_BARE, statement: JSON.parse('{"__proto__":1}') })).toEqual({ ok: false, reason: "state_output_bounds" });
      // A refusal carries nothing; hostile values are refused.
      expect(parseExecutionStateAnswer({ ok: false, reason: "execution_not_found", bundle: BUNDLE }).ok).toBe(false);
      for (const value of HOSTILE) expect(parseExecutionStateAnswer(value).ok).toBe(false);
    });
  });

  it("each refusal of execute_call and execution_state is a code only; execution_not_found; handover_conflict", () => {
    for (const reason of EXECUTION_REFUSAL_CODES) {
      expect(parseExecutionStateOutput({ ok: false, reason }), reason).toEqual({ ok: true, value: { ok: false, reason } });
      expect(parseExecutionStateOutput({ ok: false, reason, retryAfterMs: 1000 }).ok, reason).toBe(false);
      // A refusal never carries a state, a statement or a bundle: nothing was launched.
      expect(parseExecutionStateOutput({ ok: false, reason, statement: STATEMENT }).ok, reason).toBe(false);
      expect(parseExecutionStateOutput({ ok: false, reason, state: "failed" }).ok, reason).toBe(false);
      expect(parseExecutionStateOutput({ ok: false, reason, handoverSha256: HANDOVER_SHA256 }).ok, reason).toBe(false);
    }
    expect(EXECUTION_REFUSAL_CODES).toContain<WorkerRefusalCode>("execution_not_found");
    expect(EXECUTION_REFUSAL_CODES).toContain<WorkerRefusalCode>("handover_conflict");
    for (const reason of ["no_capacity", "reservation_consumed", "grantee_mismatch", "", 1, null]) expect(parseExecutionStateOutput({ ok: false, reason }).ok, String(reason)).toBe(false);
    for (const change of [{ state: "started" }, { state: "expired" }, { state: "" }, { handoverSha256: "A".repeat(64) }, { recordRetainUntilMs: 0 }, { recordRetainUntilMs: "1" }, { bundleRetainUntilMs: 1 }, { responseText: "x" }, { taskSecret: TASK_SECRET }]) {
      expect(parseExecutionStateOutput({ ...OK_BASE, state: "admitted", ...change }).ok, JSON.stringify(change)).toBe(false);
    }
    for (const key of ["state", "handoverSha256", "recordRetainUntilMs"]) {
      const { [key]: _dropped, ...rest } = { ...OK_BASE, state: "admitted" } as Record<string, unknown>;
      expect(parseExecutionStateOutput(rest).ok, key).toBe(false);
    }
    for (const value of HOSTILE) expect(parseExecutionStateOutput(value).ok).toBe(false);
  });

  it("a worker answer with a key twice, at any depth or in any spelling, is refused before it is an object", () => {
    // What JSON.parse would do with it: keep the last one, silently.
    const ambiguous = '{"ok":false,"reason":"executor_off","reason":"execution_not_found"}';
    expect(parseExecutionStateOutput(JSON.parse(ambiguous)).ok).toBe(true);
    const duplicates: [string, string][] = [
      ["the review's case: two reasons", ambiguous],
      ["two ok members", '{"ok":true,"ok":false,"reason":"executor_off"}'],
      ["the same value twice", '{"ok":false,"reason":"executor_off","reason":"executor_off"}'],
      ["an escaped spelling of the key", '{"ok":false,"reason":"executor_off","\\u0072eason":"execution_not_found"}'],
      ["an escaped spelling first", '{"ok":false,"re\\u0061son":"executor_off","reason":"execution_not_found"}'],
      ["a nested duplicate (bundle)", '{"ok":true,"bundle":{"sha256":"a","sha256":"b"}}'],
      ["a nested duplicate (failure)", '{"ok":true,"state":"failed","failure":{"stage":"attach","reason":"x","stage":"prove"}}'],
      ["a duplicate inside a list", '{"a":[1,{"b":1,"b":2}]}'],
      ["a duplicate after a nested object closed", '{"a":{"b":1},"c":2,"a":3}'],
      ["a duplicate after a list closed", '{"a":[1,2],"a":[1,2]}'],
      ["with whitespace around it", '{ "ok" : false ,\n "reason" : "executor_off" ,\n "reason" : "execution_not_found" }'],
      ["an empty key twice", '{"":1,"":2}'],
      ["a __proto__-free key that needs escaping", '{"a\\"b":1,"a\\u0022b":2}'],
    ];
    for (const [name, text] of duplicates) {
      expect(() => JSON.parse(text) as unknown, name).not.toThrow();
      expect(reasonOf(parseWorkerExecutionJson(text)), name).toBe("body_duplicate_key");
      expect(reasonOf(parseWorkerExecutionJson(Buffer.from(text))), name).toBe("body_duplicate_key");
      expect(reasonOf(parseWorkerToolJson(text)), name).toBe("body_duplicate_key");
    }
    // Not duplicates: the same key in different objects, a key that equals a value, key-like text inside a string,
    // braces, commas, quotes and backslashes inside strings; whitespace and any key order are free.
    const fine: string[] = [
      '{"a":{"reason":1},"b":{"reason":2},"reason":3}',
      '[{"reason":1},{"reason":2}]',
      '{"reason":"reason","ok":"ok"}',
      '{"a":"{\\"reason\\":1,\\"reason\\":2}","reason":1}',
      '{"a":"x,\\"reason\\":","reason":"},{\\\\","b":"\\\\\\"","c":"\\\\"}',
      '{"a":["reason","reason"],"b":[],"c":{},"d":[{}],"e":[[],[]]}',
      ' {\n  "reason" : "executor_off",\r\n\t"ok" : false\n} ',
      '"reason"',
      "[]",
      "1",
      "null",
    ];
    for (const text of fine) {
      expect(parseWorkerExecutionJson(text), text).toEqual({ ok: true, value: JSON.parse(text) });
      expect(parseWorkerToolJson(text), text).toEqual({ ok: true, value: JSON.parse(text) });
    }
    // The real answers, as a worker serializes them and pretty-printed, are read and then parse.
    for (const answer of [READY, FAILED, { ok: false, reason: "execution_not_found" }]) {
      for (const text of [JSON.stringify(answer), JSON.stringify(answer, null, 2), canonicalJson(answer)]) {
        const read = parseWorkerExecutionJson(text);
        expect(read.ok && parseExecutionStateOutput(read.value)).toEqual({ ok: true, value: answer });
      }
    }
    const reserved = parseWorkerToolJson('{"ok":false,"reason":"no_capacity","retryAfterMs":15000}');
    expect(reserved.ok && parseReserveExecutionOutput(reserved.value)).toEqual({ ok: true, value: { ok: false, reason: "no_capacity", retryAfterMs: 15000 } });
  });

  it("the response-size limits of this module's two readers: 512 KiB and 256 KiB, each at its maximum and one byte over", () => {
    expect(MAX_WORKER_EXECUTION_RESPONSE_BYTES).toBe(512 * 1024);
    expect(MAX_WORKER_PAYLOAD_BYTES).toBe(256 * 1024);
    const pad = (total: number): string => `{"p":"${"x".repeat(total - 8)}"}`;
    // reserve_execution (the ordinary limit, unchanged in witness.ts): exactly 256 KiB is read, one byte more is not.
    // This is the reader of this module only; the limit of the worker's own response path and of the requester's
    // pinned client is theirs to enforce (WK2, WR3) and is not exercised here.
    expect(Buffer.byteLength(pad(MAX_WORKER_PAYLOAD_BYTES))).toBe(MAX_WORKER_PAYLOAD_BYTES);
    expect(parseWorkerToolJson(pad(MAX_WORKER_PAYLOAD_BYTES)).ok).toBe(true);
    expect(parseWorkerToolJson(Buffer.from(pad(MAX_WORKER_PAYLOAD_BYTES))).ok).toBe(true);
    expect(reasonOf(parseWorkerToolJson(pad(MAX_WORKER_PAYLOAD_BYTES + 1)))).toBe("body_too_long");
    expect(reasonOf(parseWorkerToolJson(Buffer.from(pad(MAX_WORKER_PAYLOAD_BYTES + 1))))).toBe("body_too_long");
    expect(reasonOf(parseWorkerToolJson(`{"p":"${"é".repeat(MAX_WORKER_PAYLOAD_BYTES / 2)}"}`))).toBe("body_too_long");
    expect(parseWorkerExecutionJson(pad(MAX_WORKER_PAYLOAD_BYTES + 1)).ok).toBe(true);
    for (const [body, reason] of [[Uint8Array.from([0x7b, 0xff, 0x7d]), "body_not_utf8"], ["{", "body_not_json"], [JSON.stringify(nested(9)), "body_bounds"], [undefined, "body_missing"], [{ ok: true }, "body_missing"]] as const) {
      expect(reasonOf(parseWorkerToolJson(body)), reason).toBe(reason);
    }
    // The two bundle-returning tools: a JSON answer of exactly 512 KiB is read, one byte more is not.
    expect(Buffer.byteLength(pad(MAX_WORKER_EXECUTION_RESPONSE_BYTES))).toBe(MAX_WORKER_EXECUTION_RESPONSE_BYTES);
    expect(parseWorkerExecutionJson(pad(MAX_WORKER_EXECUTION_RESPONSE_BYTES)).ok).toBe(true);
    expect(parseWorkerExecutionJson(Buffer.from(pad(MAX_WORKER_EXECUTION_RESPONSE_BYTES))).ok).toBe(true);
    expect(reasonOf(parseWorkerExecutionJson(pad(MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1)))).toBe("body_too_long");
    expect(reasonOf(parseWorkerExecutionJson(Buffer.from(pad(MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1))))).toBe("body_too_long");
    // Multi-byte characters count as bytes.
    expect(reasonOf(parseWorkerExecutionJson(`{"p":"${"é".repeat(MAX_WORKER_EXECUTION_RESPONSE_BYTES / 2)}"}`))).toBe("body_too_long");
    expect(reasonOf(parseWorkerExecutionJson(Uint8Array.from([0x7b, 0xff, 0x7d])))).toBe("body_not_utf8");
    expect(reasonOf(parseWorkerExecutionJson("{"))).toBe("body_not_json");
    expect(reasonOf(parseWorkerExecutionJson(JSON.stringify(nested(9))))).toBe("body_bounds");
    expect(reasonOf(parseWorkerExecutionJson(undefined))).toBe("body_missing");
    expect(reasonOf(parseWorkerExecutionJson({ ok: true }))).toBe("body_missing");
    // The largest answer the contract allows — a 256 KiB bundle, a full statement — fits the 512 KiB limit, and does
    // not fit the 256 KiB limit every other tool keeps: that is why these two tools have their own.
    const max = Buffer.alloc(MAX_BUNDLE_BYTES, 0x62);
    const largest = JSON.stringify({ ...READY, bundle: { sha256: sha256Hex(max), bytes: max.length, b64: max.toString("base64") }, statement: { ...STATEMENT, text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${"x".repeat(MAX_EXECUTION_STATEMENT_CHARS - EXECUTION_STATEMENT_TEXT_HEADER.length - 1)}` } });
    expect(Buffer.byteLength(largest)).toBeGreaterThan(MAX_WORKER_PAYLOAD_BYTES);
    expect(Buffer.byteLength(largest)).toBeLessThan(MAX_WORKER_EXECUTION_RESPONSE_BYTES - 64 * 1024);
    const read = parseWorkerExecutionJson(largest);
    expect(read.ok && parseExecutionStateOutput(read.value).ok).toBe(true);
    expect(reasonOf(parseWorkerToolJson(largest))).toBe("body_too_long");
    // A reservation answer and a refusal are far inside the ordinary limit.
    expect(Buffer.byteLength(JSON.stringify({ ok: true, reservationId: "r".repeat(64), expiresAtMs: 2 ** 53 - 1 }))).toBeLessThan(256);
  });
});

describe("3.5 execution statement: text 7.7", () => {
  it("is the frozen text for a bundle and for a failure: nine lines each", () => {
    expect(executionStatementText({ ...STATEMENT_FIELDS, outcome: "bundle", bundleSha256: BUNDLE_SHA256 })).toBe(STATEMENT_BUNDLE);
    expect(executionStatementText({ ...STATEMENT_FIELDS, outcome: "failed", reason: "attach:deadline_before_gate" })).toBe(STATEMENT_FAILED);
    for (const text of [STATEMENT_BUNDLE, STATEMENT_FAILED]) {
      expect(text.split("\n")).toHaveLength(9);
      expect(text.split("\n").map((line) => line.split(": ")[0])).toEqual(["SubEtha Proof of Call - execution statement v1", "acceptance sha256", "task", "seq", "payment", "grant sha256", "outcome", "bundle sha256", "reason"]);
      expect(text.endsWith("\n")).toBe(false);
    }
    expect(sha256Hex(STATEMENT_BUNDLE)).toBe("a36cac5f541ab7eaa2581afedce1e9b01a5fce370ee644a69be035416d06e4ec");
    expect(STATEMENT_FIELDS.acceptanceSha256).toBe(acceptanceSha256V2(ACCEPTANCE));
    for (const stage of WORKER_FAILURE_STAGES) expect(executionStatementText({ ...STATEMENT_FIELDS, outcome: "failed", reason: `${stage}:not_started` }).endsWith(`\nreason: ${stage}:not_started`)).toBe(true);
  });

  it("deterministic EIP-191 vectors: both signed by the worker's key", async () => {
    expect(await recover(STATEMENT_BUNDLE, STATEMENT_BUNDLE_SIGNATURE)).toBe(WORKER);
    expect(await recover(STATEMENT_FAILED, STATEMENT_FAILED_SIGNATURE)).toBe(WORKER);
    expect(await recover(STATEMENT_FAILED, STATEMENT_BUNDLE_SIGNATURE)).not.toBe(WORKER);
  });

  it("one mutation per bound field: each changed alone recovers another signer", async () => {
    const base = { ...STATEMENT_FIELDS, outcome: "bundle" as const, bundleSha256: BUNDLE_SHA256 };
    const changes: [string, Record<string, unknown>][] = [
      ["acceptance digest (another hire or task)", { acceptanceSha256: "ab".repeat(32) }],
      ["task", { taskId: "task-2" }],
      ["seq", { seq: 2 }],
      ["payment id (cross-purchase replay)", { paymentId: "pay_7f3a9c22" }],
      ["grant digest", { grantSha256: "ab".repeat(32) }],
      ["outcome and reason", { outcome: "failed", bundleSha256: undefined, reason: "prove:failed" }],
      ["bundle digest (another bundle)", { bundleSha256: "00".repeat(32) }],
    ];
    const texts = new Set<string>([STATEMENT_BUNDLE]);
    for (const [name, change] of changes) {
      const message = executionStatementText({ ...base, ...change } as Parameters<typeof executionStatementText>[0]);
      texts.add(message);
      expect(await recover(message, STATEMENT_BUNDLE_SIGNATURE), name).not.toBe(WORKER);
    }
    expect(texts.size).toBe(8);
    expect(await recover(executionStatementText({ ...STATEMENT_FIELDS, outcome: "failed", reason: "attach:deadline_before_gatf" }), STATEMENT_FAILED_SIGNATURE)).not.toBe(WORKER);
    const mutated = [...mutations(STATEMENT_BUNDLE), ...mutations(STATEMENT_FAILED)];
    expect(new Set(mutated).size).toBe(26);
    for (const message of mutated) {
      expect(await recover(message, STATEMENT_BUNDLE_SIGNATURE)).not.toBe(WORKER);
      expect(await recover(message, STATEMENT_FAILED_SIGNATURE)).not.toBe(WORKER);
    }
  });

  it("refuses a half-stated outcome and any value that could add or split a line", () => {
    const bundle = { ...STATEMENT_FIELDS, outcome: "bundle" as const, bundleSha256: BUNDLE_SHA256 };
    const bad: Record<string, unknown>[] = [
      { bundleSha256: undefined },
      { reason: "attach:x" },
      { bundleSha256: "-" },
      { bundleSha256: "A".repeat(64) },
      { outcome: "failed" },
      { outcome: "failed", bundleSha256: undefined },
      { outcome: "failed", bundleSha256: undefined, reason: "-" },
      { outcome: "failed", bundleSha256: undefined, reason: "deadline_before_gate" },
      { outcome: "failed", bundleSha256: undefined, reason: "admission:x" },
      { outcome: "failed", bundleSha256: undefined, reason: "attach:" },
      { outcome: "failed", bundleSha256: undefined, reason: "attach:a b" },
      { outcome: "failed", bundleSha256: undefined, reason: "attach:a\nseq: 2" },
      { outcome: "failed", bundleSha256: undefined, reason: "attach:a:b" },
      { outcome: "failed", reason: "attach:x" },
      { outcome: "refused", bundleSha256: undefined, reason: "attach:x" },
      { acceptanceSha256: "A".repeat(64) },
      { taskId: "task 1" },
      { taskId: "task\n1" },
      { seq: 0 },
      { seq: MAX_SEQ + 1 },
      { seq: "1" },
      { paymentId: ".hidden" },
      { grantSha256: "0".repeat(63) },
    ];
    for (const change of bad) expect(() => executionStatementText({ ...bundle, ...change } as Parameters<typeof executionStatementText>[0]), JSON.stringify(change)).toThrow(WitnessFormatError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3.6: task body v2
// ---------------------------------------------------------------------------------------------------------------

describe("3.6 task body v2: the accepted targets", () => {
  it("the canonical JSON and both digests of the two-API body are frozen", () => {
    expect(TASK_BODY_V2_VERSION).toBe("subetha-task-body-v2");
    expect(parseTaskBodyV2(TASK)).toEqual({ ok: true, value: TASK });
    expect(parseTaskBodyV2(JSON.parse(TASK_CANONICAL))).toEqual({ ok: true, value: TASK });
    expect(canonicalJson(TASK)).toBe(TASK_CANONICAL);
    expect(taskBodyV2Sha256(TASK)).toBe(TASK_SHA256);
    expect(sha256Hex(TASK_CANONICAL)).toBe(TASK_SHA256);
    expect(canonicalJson(TASK.apis.map((api) => [api.id, api.target.scheme, api.target.host, api.target.port, api.target.path, api.target.method]))).toBe(TARGET_ROWS);
    expect(sha256Hex(TARGET_ROWS)).toBe(TARGETS_SHA256);
    expect(apiTargetsSha256(TASK.apis)).toBe(TARGETS_SHA256);
  });

  it("targets sha256 is independent of the order of apis; task sha256 is not", () => {
    const reversed: TaskBodyV2 = { ...TASK, apis: [...TASK.apis].reverse() };
    expect(parseTaskBodyV2(reversed).ok).toBe(true);
    expect(apiTargetsSha256(reversed.apis)).toBe(TARGETS_SHA256);
    expect(taskBodyV2Sha256(reversed)).not.toBe(TASK_SHA256);
    // Sorted by id in code-unit order, whatever the input order, and independent of the descriptions.
    const many = ["b", "a10", "a2", "a-1", "a", "z9"].map((id, index) => ({ id, description: `d${index}`, target: { ...PRICES, path: `/p/${id}` } }));
    const digest = apiTargetsSha256(many);
    expect(digest).toBe(sha256Hex(canonicalJson(["a", "a-1", "a10", "a2", "b", "z9"].map((id) => [id, "https", "api.example.com", 443, `/p/${id}`, "GET"]))));
    for (let rotation = 1; rotation < many.length; rotation += 1) expect(apiTargetsSha256([...many.slice(rotation), ...many.slice(0, rotation)])).toBe(digest);
    expect(apiTargetsSha256(many.map((api) => ({ ...api, description: "other" })))).toBe(digest);
    // The same targets under swapped ids are another digest: the id is bound to its target.
    expect(apiTargetsSha256([{ ...TASK.apis[0]!, id: "weather" }, { ...TASK.apis[1]!, id: "prices" }])).not.toBe(TARGETS_SHA256);
  });

  it("a body differing in one target byte has another task sha256 and another targets sha256", () => {
    const variants: AcceptedApiTarget[] = [
      { ...PRICES, path: "/v1/pricez" },
      { ...PRICES, path: "/v1/prices/" },
      { ...PRICES, path: "/V1/prices" },
      { ...PRICES, host: "api.example.con" },
      { ...PRICES, host: "apj.example.com" },
    ];
    const tasks = new Set<string>([TASK_SHA256]);
    const targets = new Set<string>([TARGETS_SHA256]);
    for (const target of variants) {
      const changed: TaskBodyV2 = { ...TASK, apis: [{ ...TASK.apis[0]!, target }, TASK.apis[1]!] };
      tasks.add(taskBodyV2Sha256(changed));
      targets.add(apiTargetsSha256(changed.apis));
    }
    expect(tasks.size).toBe(6);
    expect(targets.size).toBe(6);
    // The instruction and a description are under task sha256 only.
    const reworded: TaskBodyV2 = { ...TASK, instruction: `${TASK.instruction} ` };
    expect(taskBodyV2Sha256(reworded)).not.toBe(TASK_SHA256);
    expect(apiTargetsSha256(reworded.apis)).toBe(TARGETS_SHA256);
  });

  it("strict at every level: each refusal", () => {
    const withApi = (api: unknown): unknown => ({ ...TASK, apis: [api, TASK.apis[1]] });
    const withTarget = (target: unknown): unknown => withApi({ ...TASK.apis[0], target });
    const cases: [string, unknown, string][] = [
      ["an extra key at the top", { ...TASK, mandateSha256: "33".repeat(32) }, "task_body_shape"],
      ["a missing key at the top", { version: TASK.version, taskId: TASK.taskId, instruction: TASK.instruction, apis: TASK.apis }, "task_body_shape"],
      ["another version", { ...TASK, version: "subetha-task-body-v1" }, "task_body_version"],
      ["a version of another type", { ...TASK, version: 2 }, "task_body_version"],
      ["an extra key in an entry", withApi({ ...TASK.apis[0], amount: "1" }), "task_api_shape"],
      ["an entry without its target", withApi({ id: "prices", description: "Spot prices" }), "task_api_shape"],
      ["an entry that is not an object", withApi("prices"), "task_api_shape"],
      ["an extra key in a target", withTarget({ ...PRICES, query: "" }), "task_api_target"],
      ["a target without its scheme (the v1 ApiTarget shape)", withTarget({ method: "GET", host: PRICES.host, port: 443, path: PRICES.path }), "task_api_target"],
      ["a target that is a URL string", withTarget("https://api.example.com/v1/prices"), "task_api_target"],
      ["a wrong constant: scheme", withTarget({ ...PRICES, scheme: "http" }), "task_api_target"],
      ["a wrong constant: scheme case", withTarget({ ...PRICES, scheme: "HTTPS" }), "task_api_target"],
      ["a wrong constant: port", withTarget({ ...PRICES, port: 8443 }), "task_api_target"],
      ["a wrong constant: port as text", withTarget({ ...PRICES, port: "443" }), "task_api_target"],
      ["a wrong constant: method", withTarget({ ...PRICES, method: "POST" }), "task_api_target"],
      ["a wrong constant: method case", withTarget({ ...PRICES, method: "get" }), "task_api_target"],
      ["a host the order grammar refuses: upper case", withTarget({ ...PRICES, host: "API.example.com" }), "task_api_target"],
      ["a host the order grammar refuses: an IP literal", withTarget({ ...PRICES, host: "127.0.0.1" }), "task_api_target"],
      ["a host the order grammar refuses: one label", withTarget({ ...PRICES, host: "localhost" }), "task_api_target"],
      ["a host the order grammar refuses: a port in it", withTarget({ ...PRICES, host: "api.example.com:443" }), "task_api_target"],
      ["a host the order grammar refuses: a trailing dot", withTarget({ ...PRICES, host: "api.example.com." }), "task_api_target"],
      ["a host the order grammar refuses: 254 characters", withTarget({ ...PRICES, host: `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(58)}.com` }), "task_api_target"],
      ["a path the order grammar refuses: no leading slash", withTarget({ ...PRICES, path: "v1/prices" }), "task_api_target"],
      ["a path the order grammar refuses: a query", withTarget({ ...PRICES, path: "/v1/prices?x=1" }), "task_api_target"],
      ["a path the order grammar refuses: a fragment", withTarget({ ...PRICES, path: "/v1/prices#x" }), "task_api_target"],
      ["a path the order grammar refuses: a space", withTarget({ ...PRICES, path: "/v1/pri ces" }), "task_api_target"],
      ["a path the order grammar refuses: 257 characters", withTarget({ ...PRICES, path: `/${"p".repeat(256)}` }), "task_api_target"],
      ["a path the order grammar refuses: empty", withTarget({ ...PRICES, path: "" }), "task_api_target"],
      ["a duplicate id", { ...TASK, apis: [TASK.apis[0], { ...TASK.apis[1], id: "prices" }] }, "task_api_duplicate"],
      ["a duplicate id with the same target", { ...TASK, apis: [TASK.apis[0], TASK.apis[0]] }, "task_api_duplicate"],
      // The v1 rules, by the v1 parser on the projection: the same reasons as v1.
      ["v1 rule: the task id", { ...TASK, taskId: "task 1" }, "task_id"],
      ["v1 rule: an empty instruction", { ...TASK, instruction: "  " }, "instruction"],
      ["v1 rule: an instruction over 2,000 characters", { ...TASK, instruction: "x".repeat(2001) }, "instruction"],
      ["v1 rule: maxCalls", { ...TASK, maxCalls: 0 }, "max_calls"],
      ["v1 rule: maxCalls over the bound", { ...TASK, maxCalls: 17 }, "max_calls"],
      ["v1 rule: an api id", withApi({ ...TASK.apis[0], id: "Prices" }), "task_api_id"],
      ["v1 rule: a description with a control character", withApi({ ...TASK.apis[0], description: "a\u0000b" }), "task_api_description"],
      ["v1 rule: no api", { ...TASK, apis: [] }, "apis_empty_or_too_many"],
      ["v1 rule: seventeen apis", { ...TASK, apis: Array.from({ length: 17 }, (_, index) => ({ id: `a${index}`, description: "d", target: PRICES })) }, "apis_empty_or_too_many"],
      ["apis that is not a list", { ...TASK, apis: { 0: TASK.apis[0] } }, "apis_empty_or_too_many"],
      ["nesting beyond the bound", { ...TASK, apis: [{ ...TASK.apis[0], target: nested(8) }] }, "task_body_bounds"],
    ];
    for (const [name, value, reason] of cases) expect(reasonOf(parseTaskBodyV2(value)), name).toBe(reason);
    expect(parseTaskBodyV2({ ...TASK, apis: Array.from({ length: 16 }, (_, index) => ({ id: `a${index}`, description: "d", target: PRICES })) }).ok).toBe(true);
    expect(parseTaskBodyV2(withTarget({ ...PRICES, path: `/${"p".repeat(255)}` })).ok).toBe(true);
    expect(parseTaskBodyV2(withTarget({ ...PRICES, path: "/" })).ok).toBe(true);
    for (const value of HOSTILE) expect(parseTaskBodyV2(value).ok).toBe(false);
    // The digest builders validate first.
    expect(() => taskBodyV2Sha256({ ...TASK, maxCalls: 0 })).toThrow(WitnessFormatError);
    expect(() => apiTargetsSha256([TASK.apis[0]!, TASK.apis[0]!])).toThrow(WitnessFormatError);
    expect(() => apiTargetsSha256([{ ...TASK.apis[0]!, target: { ...PRICES, port: 80 as unknown as 443 } }])).toThrow(WitnessFormatError);
    expect(() => apiTargetsSha256([])).toThrow(WitnessFormatError);
    expect(() => apiTargetsSha256(undefined as unknown as TaskBodyV2["apis"])).toThrow(WitnessFormatError);
  });

  it("v1 and v2 are never read as each other", () => {
    const v1 = taskBodyV1Of(TASK);
    expect(v1).toEqual({ taskId: "task-1", instruction: TASK.instruction, apis: [{ id: "prices", description: "Spot prices" }, { id: "weather", description: "Daily weather" }], maxCalls: 3 });
    // taskBodyV1Of drops every target, and its result is a valid v1 body.
    expect(JSON.stringify(v1).includes("target")).toBe(false);
    expect(JSON.stringify(v1).includes("example")).toBe(false);
    expect(parseTaskBody(v1)).toEqual({ ok: true, value: v1 });
    // The v2 parser refuses a v1 body, with and without a version added.
    expect(reasonOf(parseTaskBodyV2(v1))).toBe("task_body_shape");
    expect(reasonOf(parseTaskBodyV2({ ...v1, version: TASK_BODY_V2_VERSION }))).toBe("task_api_shape");
    // The committed v1 parser (not edited) refuses a v2 body, and a v1 body whose entries carry targets.
    expect(reasonOf(parseTaskBody(TASK))).toBe("task_body_shape");
    expect(reasonOf(parseTaskBody({ ...v1, apis: TASK.apis }))).toBe("task_api_shape");
    expect(() => taskSha256(TASK as unknown as Parameters<typeof taskSha256>[0])).toThrow(WitnessFormatError);
    expect(() => taskBodyV2Sha256(v1 as unknown as TaskBodyV2)).toThrow(WitnessFormatError);
    expect(taskSha256(v1)).not.toBe(TASK_SHA256);
    expect(() => taskBodyV1Of({ ...TASK, maxCalls: 0 })).toThrow(WitnessFormatError);
    // The existing public ApiTarget (no scheme) is untouched and is a different type from AcceptedApiTarget.
    const old: ApiTarget = { method: "GET", host: "api.example.com", port: 443, path: "/v1/prices" };
    expect(Object.keys(old).sort()).toEqual(["host", "method", "path", "port"]);
    expect(Object.keys(PRICES).sort()).toEqual(["host", "method", "path", "port", "scheme"]);
  });

  it("acceptedTargetOf and targetMatchesOrder: byte equality with the order's target, the constants checked", () => {
    expect(acceptedTargetOf(TASK, "prices")).toEqual(PRICES);
    expect(acceptedTargetOf(TASK, "weather")).toEqual(WEATHER);
    for (const id of ["price", "Prices", "", "__proto__", "constructor", "0"]) expect(acceptedTargetOf(TASK, id), id).toBeUndefined();
    expect(acceptedTargetOf(TASK, 0 as unknown as string)).toBeUndefined();
    expect(() => acceptedTargetOf({ ...TASK, maxCalls: 0 }, "prices")).toThrow(WitnessFormatError);
    expect(targetMatchesOrder(PRICES, { host: "api.example.com", path: "/v1/prices" })).toBe(true);
    // No normalisation, no case folding, no default path, no query rewriting.
    const differing: { host: string; path: string }[] = [
      { host: "API.example.com", path: "/v1/prices" },
      { host: "api.example.com.", path: "/v1/prices" },
      { host: "api.example.com:443", path: "/v1/prices" },
      { host: "api.example.com", path: "/v1/prices/" },
      { host: "api.example.com", path: "/v1//prices" },
      { host: "api.example.com", path: "/v1/./prices" },
      { host: "api.example.com", path: "/v1/%70rices" },
      { host: "api.example.com", path: "/V1/prices" },
      { host: "api.example.com", path: "/v1/prices?" },
      { host: "api.example.com", path: "" },
      { host: "data.example.org", path: "/v1/prices" },
      { host: "api.example.com", path: "/weather/today" },
    ];
    for (const order of differing) expect(targetMatchesOrder(PRICES, order), JSON.stringify(order)).toBe(false);
    expect(targetMatchesOrder({ ...PRICES, path: "/" }, { host: "api.example.com", path: "" })).toBe(false);
    // The three constants are checked even when host and path agree.
    for (const change of [{ scheme: "http" }, { port: 80 }, { port: "443" }, { method: "POST" }]) expect(targetMatchesOrder({ ...PRICES, ...change } as unknown as AcceptedApiTarget, { host: PRICES.host, path: PRICES.path }), JSON.stringify(change)).toBe(false);
    for (const hostile of [null, undefined, "x", [], { host: 1, path: 2 }]) {
      expect(targetMatchesOrder(PRICES, hostile as unknown as { host: string; path: string })).toBe(false);
      expect(targetMatchesOrder(hostile as unknown as AcceptedApiTarget, { host: PRICES.host, path: PRICES.path })).toBe(false);
    }
    // Substitution of both together (design 7.2 step 9): an order and a hand-over target that agree with each other
    // and not with the accepted target do not match it.
    const substituted = { host: "evil.example.com", path: "/v1/prices" };
    expect(substituted).toEqual({ host: substituted.host, path: substituted.path });
    expect(targetMatchesOrder(acceptedTargetOf(TASK, "prices")!, substituted)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3.5, 3.6: acceptance v2, supply and answer v2, responseSha256
// ---------------------------------------------------------------------------------------------------------------

describe("3.5 acceptance v2", () => {
  const INPUT = { hire: HIRE, task: TASK, taskSecret: TASK_SECRET, executor: { mode: "worker-executor", witnessOrigin: ORIGIN } } as const;

  it("is the frozen text: the ten lines of 7.1 in order under the v2 first line, then the three added lines", () => {
    expect(acceptanceTextV2(HIRE, TASK, EXECUTOR)).toBe(ACCEPTANCE);
    const v2 = ACCEPTANCE.split("\n");
    expect(v2).toHaveLength(14);
    const v1 = acceptanceText(HIRE, taskBodyV1Of(TASK)).split("\n");
    expect(v1).toHaveLength(11);
    expect(v1[0]).toBe("SubEtha Proof of Call - task acceptance v1");
    // Same keys in the same order; the same values except the first line and the task digest.
    expect(v2.slice(1, 11).map((line) => line.split(": ")[0])).toEqual(v1.slice(1).map((line) => line.split(": ")[0]));
    expect(v2.slice(1, 11).filter((line, index) => line !== v1[index + 1])).toEqual([`task sha256: ${TASK_SHA256}`]);
    expect(v2.slice(11)).toEqual(["mode: worker-executor", `executor: delivery sha256 ${DELIVERY_SHA256}; witness ${ORIGIN}`, `targets sha256: ${TARGETS_SHA256}`]);
    expect(v2[8]).toBe(`task sha256: ${taskBodyV2Sha256(TASK)}`);
    expect(acceptanceSha256V2(ACCEPTANCE)).toBe(ACCEPTANCE_SHA256);
    // The two digest helpers are bound to their own first line.
    expect(() => acceptanceSha256(ACCEPTANCE)).toThrow(WitnessFormatError);
    expect(() => acceptanceSha256V2(v1.join("\n"))).toThrow(WitnessFormatError);
  });

  it("deterministic EIP-191 vector, and one mutation per added or changed binding", async () => {
    expect(await recover(ACCEPTANCE, ACCEPTANCE_SIGNATURE)).toBe(WORKER);
    const changes: [string, string][] = [
      ["a v1 acceptance of the same hire", acceptanceText(HIRE, taskBodyV1Of(TASK))],
      ["another binary", acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, deliverySha256: "45".repeat(32) })],
      ["another witness origin (cross-origin replay)", acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, witnessOrigin: OTHER_ORIGIN })],
      ["one target byte", acceptanceTextV2(HIRE, { ...TASK, apis: [{ ...TASK.apis[0]!, target: { ...PRICES, path: "/v1/pricez" } }, TASK.apis[1]!] }, EXECUTOR)],
      ["another instruction", acceptanceTextV2(HIRE, { ...TASK, instruction: "Report nothing." }, EXECUTOR)],
      ["another requester", acceptanceTextV2({ ...HIRE, requester: WORKER }, TASK, EXECUTOR)],
      ["another hire nonce", acceptanceTextV2({ ...HIRE, nonce: "f".repeat(32) }, TASK, EXECUTOR)],
    ];
    expect(new Set(changes.map(([, text]) => text)).size).toBe(7);
    for (const [name, message] of changes) expect(await recover(message, ACCEPTANCE_SIGNATURE), name).not.toBe(WORKER);
    for (const message of mutations(ACCEPTANCE)) expect(await recover(message, ACCEPTANCE_SIGNATURE)).not.toBe(WORKER);
  });

  it("the builder validates every input", () => {
    const bad: [string, () => string][] = [
      ["a sponsored requester", () => acceptanceTextV2({ ...HIRE, requester: "sponsored:https://live.example" }, TASK, EXECUTOR)],
      ["another task id", () => acceptanceTextV2({ ...HIRE, taskId: "task-2" }, TASK, EXECUTOR)],
      ["a v1 task body", () => acceptanceTextV2(HIRE, taskBodyV1Of(TASK) as unknown as TaskBodyV2, EXECUTOR)],
      ["a digest in upper case", () => acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, deliverySha256: "AB".repeat(32) })],
      ["an origin with a path", () => acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, witnessOrigin: `${ORIGIN}/` })],
      ["an origin that would add a line", () => acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, witnessOrigin: `${ORIGIN}\ntargets sha256: ${"0".repeat(64)}` })],
      ["an origin with a space", () => acceptanceTextV2(HIRE, TASK, { ...EXECUTOR, witnessOrigin: "https://witness.example; witness https://other.example" })],
      ["no executor", () => acceptanceTextV2(HIRE, TASK, undefined as unknown as typeof EXECUTOR)],
    ];
    for (const [name, build] of bad) expect(build, name).toThrow(WitnessFormatError);
  });

  it("acceptanceExecutorOf reads the commitment of a v2 text, and fails for a v1 text and for any other spelling", () => {
    expect(acceptanceExecutorOf(ACCEPTANCE)).toEqual({ ok: true, value: { mode: "worker-executor", deliverySha256: DELIVERY_SHA256, witnessOrigin: ORIGIN, targetsSha256: TARGETS_SHA256 } });
    expect(reasonOf(acceptanceExecutorOf(acceptanceText(HIRE, taskBodyV1Of(TASK))))).toBe("acceptance_version");
    const rows = ACCEPTANCE.split("\n");
    const withRow = (index: number, row: string): string => rows.map((old, at) => (at === index ? row : old)).join("\n");
    const cases: [string, string, string][] = [
      ["a v1 first line over the v2 lines", withRow(0, ACCEPTANCE_TEXT_HEADER), "acceptance_version"],
      ["a missing last line", rows.slice(0, 13).join("\n"), "acceptance_lines"],
      ["a fifteenth line", `${ACCEPTANCE}\nmode: witness-executor`, "acceptance_lines"],
      ["a trailing newline", `${ACCEPTANCE}\n`, "acceptance_lines"],
      ["CRLF", ACCEPTANCE.replaceAll("\n", "\r\n"), "acceptance_version"],
      ["two lines swapped", [...rows.slice(0, 11), rows[12], rows[11], rows[13]].join("\n"), "acceptance_mode"],
      ["a key renamed", withRow(8, rows[8]!.replace("task sha256", "task sha-256")), "acceptance_lines"],
      ["another mode", withRow(11, "mode: requester-executor"), "acceptance_mode"],
      ["a mode with a trailing space", withRow(11, "mode: worker-executor "), "acceptance_mode"],
      ["an executor line without the witness", withRow(12, `executor: delivery sha256 ${DELIVERY_SHA256}`), "acceptance_executor"],
      ["an executor digest in upper case", withRow(12, rows[12]!.replace(DELIVERY_SHA256, "AB".repeat(32))), "acceptance_executor"],
      ["an executor origin with a path", withRow(12, `${rows[12]}/`), "acceptance_executor"],
      ["two witnesses on the executor line", withRow(12, `${rows[12]}; witness ${OTHER_ORIGIN}`), "acceptance_executor"],
      ["a short targets digest", withRow(13, `targets sha256: ${"0".repeat(63)}`), "acceptance_targets_sha256"],
      ["a targets line with a trailing space", withRow(13, `${rows[13]} `), "acceptance_targets_sha256"],
      ["a task digest that is not one", withRow(8, "task sha256: -"), "acceptance_task_sha256"],
      ["a sponsored requester", withRow(5, "requester: sponsored:https://live.example"), "acceptance_hire"],
      ["a lower-case requester", withRow(5, `requester: ${PAYER.toLowerCase()}`), "acceptance_hire"],
      ["another chain", withRow(1, "ens chain: 1"), "acceptance_hire"],
      ["an expiry with a leading zero", withRow(10, "expires: 01796472600000"), "acceptance_number"],
      ["an expiry with a sign", withRow(10, "expires: +1796472600000"), "acceptance_number"],
      ["an expiry beyond 2^53", withRow(10, "expires: 9007199254740993"), "acceptance_hire"],
      ["a double space after a key", withRow(6, "task:  task-1"), "acceptance_hire"],
      ["over 4,096 characters", `${ACCEPTANCE}${" ".repeat(4096)}`, "acceptance_text"],
    ];
    for (const [name, text, reason] of cases) expect(reasonOf(acceptanceExecutorOf(text)), name).toBe(reason);
    for (const value of HOSTILE) expect(acceptanceExecutorOf(value as string).ok).toBe(false);
    // What the requester compares: the commitment of the text equals what it computes from the body it sent.
    const read = acceptanceExecutorOf(ACCEPTANCE);
    expect(read.ok && read.value.targetsSha256 === apiTargetsSha256(TASK.apis)).toBe(true);
    // An acceptance over other targets, or over another task body, is not the requester's own.
    const otherTargets = acceptanceExecutorOf(acceptanceTextV2(HIRE, { ...TASK, apis: [{ ...TASK.apis[0]!, target: WEATHER }, TASK.apis[1]!] }, EXECUTOR));
    expect(otherTargets.ok && otherTargets.value.targetsSha256).not.toBe(TARGETS_SHA256);
    expect(acceptanceTextV2(HIRE, { ...TASK, maxCalls: 4 }, EXECUTOR)).not.toBe(ACCEPTANCE);
  });

  it("accept_task v2: the input, and neither version's parser reads the other's", () => {
    expect(parseAcceptTaskInputV2(INPUT)).toEqual({ ok: true, value: INPUT });
    expect(parseAcceptTaskInputV2(JSON.parse(JSON.stringify(INPUT)))).toEqual({ ok: true, value: INPUT });
    const v1Input = { hire: HIRE, task: taskBodyV1Of(TASK), taskSecret: TASK_SECRET };
    expect(parseAcceptTaskInput(v1Input).ok).toBe(true);
    expect(reasonOf(parseAcceptTaskInputV2(v1Input))).toBe("accept_shape");
    expect(reasonOf(parseAcceptTaskInputV2({ ...v1Input, executor: INPUT.executor }))).toBe("task_body_shape");
    // An old worker's parser: the executor member is an unknown key, and a v2 task is not a task.
    expect(reasonOf(parseAcceptTaskInput(INPUT))).toBe("accept_shape");
    expect(reasonOf(parseAcceptTaskInput({ hire: HIRE, task: TASK, taskSecret: TASK_SECRET }))).toBe("task_body_shape");
    const cases: [string, unknown, string][] = [
      ["a sponsored requester", { ...INPUT, hire: { ...HIRE, requester: "sponsored:https://live.example" } }, "hire_requester"],
      ["another task id in the hire", { ...INPUT, hire: { ...HIRE, taskId: "task-2" } }, "task_id_mismatch"],
      ["a short secret", { ...INPUT, taskSecret: "99".repeat(31) }, "task_secret"],
      ["another mode", { ...INPUT, executor: { mode: "requester-executor", witnessOrigin: ORIGIN } }, "executor_mode"],
      ["an origin with a path", { ...INPUT, executor: { mode: "worker-executor", witnessOrigin: `${ORIGIN}/` } }, "executor_witness_origin"],
      ["an extra executor key", { ...INPUT, executor: { ...INPUT.executor, deliverySha256: DELIVERY_SHA256 } }, "executor_shape"],
      ["no witness origin", { ...INPUT, executor: { mode: "worker-executor" } }, "executor_shape"],
      ["an extra key", { ...INPUT, delegated: {} }, "accept_shape"],
      ["nesting beyond the bound", { ...INPUT, executor: nested(8) }, "accept_bounds"],
    ];
    for (const [name, value, reason] of cases) expect(reasonOf(parseAcceptTaskInputV2(value)), name).toBe(reason);
    for (const value of HOSTILE) expect(parseAcceptTaskInputV2(value).ok).toBe(false);
  });
});

describe("3.5 supply, answer v2 and responseSha256", () => {
  it("supply_result v2 carries responseSha256 in place of text: exact members per outcome", () => {
    const base = { taskId: "task-1", taskSecret: TASK_SECRET, seq: 1 };
    const verified = { ...base, outcome: "verified", callNumber: 1, responseSha256: "66".repeat(32) };
    expect(parseSupplyResultInputV2(verified)).toEqual({ ok: true, value: verified });
    expect(parseSupplyResultInputV2({ ...base, outcome: "not_verified", callNumber: 2 }).ok).toBe(true);
    expect(parseSupplyResultInputV2({ ...base, outcome: "refused" }).ok).toBe(true);
    expect(parseSupplyResultInputV2({ ...base, outcome: "failed", callNumber: 3 }).ok).toBe(true);
    const cases: [string, unknown, string][] = [
      ["v1's text", { ...verified, text: "x" }, "supply_shape"],
      ["v1's textSha256", { ...verified, textSha256: "66".repeat(32) }, "supply_shape"],
      ["v1's reason", { ...base, outcome: "refused", reason: "policy" }, "supply_shape"],
      ["verified without the digest", { ...base, outcome: "verified", callNumber: 1 }, "response_sha256_presence"],
      ["verified without the call number", { ...base, outcome: "verified", responseSha256: "66".repeat(32) }, "call_number_required"],
      ["not verified with a digest", { ...base, outcome: "not_verified", callNumber: 1, responseSha256: "66".repeat(32) }, "response_sha256_presence"],
      ["not verified without the call number", { ...base, outcome: "not_verified" }, "call_number_required"],
      ["refused with a digest", { ...base, outcome: "refused", responseSha256: "66".repeat(32) }, "response_sha256_presence"],
      ["an unknown outcome", { ...base, outcome: "child_result" }, "outcome"],
      ["a digest in upper case", { ...verified, responseSha256: "AB".repeat(32) }, "response_sha256"],
      ["a call number of zero", { ...verified, callNumber: 0 }, "call_number"],
      ["a seq of zero", { ...verified, seq: 0 }, "seq"],
    ];
    for (const [name, value, reason] of cases) expect(reasonOf(parseSupplyResultInputV2(value)), name).toBe(reason);
    // Neither version's parser reads the other's payload.
    expect(parseSupplyResultInput(verified).ok).toBe(false);
    expect(parseSupplyResultInputV2({ ...base, outcome: "verified", callNumber: 1, text: "ok", textSha256: sha256Hex("ok") }).ok).toBe(false);
    for (const value of HOSTILE) expect(parseSupplyResultInputV2(value).ok).toBe(false);
  });

  it("supplied sha256 v2: over [seq, outcome, callNumber|null, responseSha256|null], in seq order", () => {
    expect(canonicalJson(SUPPLIED_ROWS)).toBe(SUPPLIED_CANONICAL);
    expect(suppliedRowsSha256V2(SUPPLIED_ROWS)).toBe(SUPPLIED_SHA256);
    expect(sha256Hex(SUPPLIED_CANONICAL)).toBe(SUPPLIED_SHA256);
    expect(suppliedRowsSha256V2([])).toBe(sha256Hex("[]"));
    // One bound value changed: another digest.
    const changed = [
      [[1, "verified", 1, "67".repeat(32)], SUPPLIED_ROWS[1], SUPPLIED_ROWS[2]],
      [[1, "verified", 2, "66".repeat(32)], SUPPLIED_ROWS[1], SUPPLIED_ROWS[2]],
      [SUPPLIED_ROWS[0], [2, "failed", 2, null], SUPPLIED_ROWS[2]],
      [SUPPLIED_ROWS[0], SUPPLIED_ROWS[1]],
      [SUPPLIED_ROWS[0], SUPPLIED_ROWS[1], [4, "refused", null, null]],
    ] as const;
    for (const rows of changed) expect(suppliedRowsSha256V2(rows as unknown as Parameters<typeof suppliedRowsSha256V2>[0])).not.toBe(SUPPLIED_SHA256);
    const bad: unknown[] = [
      [SUPPLIED_ROWS[1], SUPPLIED_ROWS[0]],
      [SUPPLIED_ROWS[0], SUPPLIED_ROWS[0]],
      [[1, "verified", 1, null]],
      [[1, "verified", null, "66".repeat(32)]],
      [[1, "not_verified", null, null]],
      [[1, "refused", null, "66".repeat(32)]],
      [[1, "verified", 1, "66".repeat(32), "text"]],
      [[1, "verified", 1]],
      [[0, "refused", null, null]],
      [[1, "done", null, null]],
      [[1, "refused", undefined, null]],
      [{ seq: 1, outcome: "refused" }],
      Array.from({ length: MAX_SEQ + 1 }, (_, index) => [index + 1, "refused", null, null]),
      "rows",
      null,
    ];
    for (const rows of bad) expect(() => suppliedRowsSha256V2(rows as Parameters<typeof suppliedRowsSha256V2>[0]), JSON.stringify(rows)?.slice(0, 60)).toThrow(WitnessFormatError);
    expect(() => suppliedRowsSha256V2(Array.from({ length: MAX_SEQ }, (_, index) => [index + 1, "refused", null, null] as const))).not.toThrow();
  });

  it("the v2 answer is text 7.2 under the v2 first line", () => {
    expect(answerTextV2(ANSWER_DIGESTS)).toBe(ANSWER);
    expect(sha256Hex(ANSWER)).toBe("33e7d68ea548864b1ddf431b009a4f31de2668f0c9e0b048fe9ff9883e15f502");
    const v1 = answerText(ANSWER_DIGESTS).split("\n");
    const v2 = ANSWER.split("\n");
    expect(v1[0]).toBe("SubEtha Proof of Call - task answer v1");
    expect(v2[0]).toBe("SubEtha Proof of Call - task answer v2");
    expect(v2.slice(1)).toEqual(v1.slice(1));
    for (const change of [{ acceptanceSha256: "A".repeat(64) }, { taskId: "task 1" }, { answerSha256: "7".repeat(63) }, { claimsSha256: 1 }, { suppliedSha256: `${"a".repeat(63)}\n` }]) {
      expect(() => answerTextV2({ ...ANSWER_DIGESTS, ...change } as typeof ANSWER_DIGESTS), JSON.stringify(change)).toThrow(WitnessFormatError);
    }
  });

  it("responseSha256 is over the raw body bytes, not the sanitised text", () => {
    // Control characters, invalid UTF-8 and a trailing newline.
    const raw = Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x00, 0x1b, 0x07, 0xff, 0xfe, 0xc3, 0x28, 0x7d, 0x0d, 0x0a]);
    // The digest `shasum -a 256` gives for these fifteen bytes.
    expect(responseSha256(raw)).toBe("a053bade5c8812c6ff09af078b9e6b19fa3e88b92ad81a87976b28b43b04e089");
    expect(responseSha256(Buffer.from(raw))).toBe(responseSha256(raw));
    const sanitised = suppliedTextOf(raw);
    expect(sanitised).not.toBe(Buffer.from(raw).toString("latin1"));
    expect(responseSha256(raw)).not.toBe(sha256Hex(sanitised));
    expect(responseSha256(raw)).not.toBe(sha256Hex(Buffer.from(raw).toString("utf8")));
    // Every byte counts: without the trailing newline, without the carriage return, with one byte changed.
    expect(responseSha256(raw.slice(0, -1))).not.toBe(responseSha256(raw));
    expect(responseSha256(raw.slice(0, -2))).not.toBe(responseSha256(raw));
    expect(responseSha256(raw.map((byte, index) => (index === 8 ? 0xfd : byte)))).not.toBe(responseSha256(raw));
    // Two bodies with the same sanitised text have different digests.
    const a = Uint8Array.from([0x61, 0x00, 0x62]);
    const b = Uint8Array.from([0x61, 0x01, 0x62]);
    expect(suppliedTextOf(a)).toBe(suppliedTextOf(b));
    expect(responseSha256(a)).not.toBe(responseSha256(b));
    expect(responseSha256(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    // A string is refused: the text can never be hashed in place of the bytes.
    for (const value of ["{}", "", null, undefined, [1, 2], { length: 0 }]) expect(() => responseSha256(value as unknown as Uint8Array), String(value)).toThrow(WitnessFormatError);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Design 2 and 11: bounds, thresholds, texts
// ---------------------------------------------------------------------------------------------------------------

describe("bounds and thresholds (design 2, 7.1)", () => {
  it("the published worker bounds are the fixed constants of this version", () => {
    expect(WORKER_EXECUTOR_BOUNDS_V1).toEqual({
      reservationMs: 120000,
      executionMaxMs: 240000,
      runFsBytesMax: 33554432,
      execDirBytesMax: 16777216,
      callDataReserveBytes: 655360,
      bundleRetainAfterDeadlineMs: 600000,
      recordRetainAfterDeadlineMs: 86400000,
      deletionGraceMs: 120000,
      maxExecutionRecords: 256,
      callsAtOnce: 1,
    });
    expect(Object.isFrozen(WORKER_EXECUTOR_BOUNDS_V1)).toBe(true);
    expect(WORKER_EXECUTOR_BOUNDS_V1.runFsBytesMax).toBe(32 * 1024 * 1024);
    expect(WORKER_EXECUTOR_BOUNDS_V1.execDirBytesMax).toBe(16 * 1024 * 1024);
    expect(WORKER_EXECUTOR_BOUNDS_V1.callDataReserveBytes).toBe(640 * 1024);
    // One call's retained data fits the reserve: a maximum bundle and its records.
    expect(WORKER_EXECUTOR_BOUNDS_V1.callDataReserveBytes).toBeGreaterThan(MAX_BUNDLE_BYTES);
  });

  it("the thresholds are the one published set of design 2 revision 6 (WX-2a, condition C), as literals", () => {
    expect(WORKER_EXECUTOR_THRESHOLDS).toEqual({
      tRegisterMs: 32000,
      tHandoverMs: 29000,
      tAdmitMs: 27000,
      rAttMs: 25000,
      rDialMs: 24000,
      tGateMs: 23000,
      minIssuedCredentialLifetimeMs: 35000,
      purchaseTimeoutMs: 30000,
      finalizeTimeoutMs: 10000,
      minReservationRemainingMs: 60000,
      maxPrecheckRoundTripMs: 2000,
      condition: "C: RTT <= 300 ms and >= 1 Mbit/s per direction on R-S, R-W and W-S; WX-2a harness, 2026-12-05",
    });
    expect(Object.keys(WORKER_EXECUTOR_THRESHOLDS)).toHaveLength(12);
    expect(Object.isFrozen(WORKER_EXECUTOR_THRESHOLDS)).toBe(true);
    expect(WORKER_EXECUTOR_THRESHOLDS.condition).not.toBe("provisional");
  });

  it("the ordering of the recursion: each upstream threshold is at least the next check's, down to the inherited floors", () => {
    const t = WORKER_EXECUTOR_THRESHOLDS;
    // From the end backwards, each includes the next check's own requirement:
    // T_register >= T_handover >= T_admit >= R_att >= R_dial >= T_gate >= 10,000.
    const chain: [string, number][] = [
      ["tRegisterMs", t.tRegisterMs],
      ["tHandoverMs", t.tHandoverMs],
      ["tAdmitMs", t.tAdmitMs],
      ["rAttMs", t.rAttMs],
      ["rDialMs", t.rDialMs],
      ["tGateMs", t.tGateMs],
      ["10,000", 10000],
    ];
    for (let index = 0; index + 1 < chain.length; index += 1) expect(chain[index]![1], `${chain[index]![0]} >= ${chain[index + 1]![0]}`).toBeGreaterThanOrEqual(chain[index + 1]![1]);
    // The brief's vector, as written.
    expect(t.tRegisterMs >= t.tHandoverMs && t.tHandoverMs >= t.tAdmitMs && t.tAdmitMs >= t.tGateMs && t.tGateMs >= 10000).toBe(true);
    // The inherited front constants are floors, never lowered by a measurement; where a need exceeds them the
    // difference is carried upstream by W's and R's checks.
    expect(MIN_GATE_MS).toBe(10000);
    expect(MIN_DIAL_MS).toBe(10000);
    expect(MIN_ATTACH_MS).toBe(15000);
    expect(t.tGateMs).toBeGreaterThanOrEqual(MIN_GATE_MS);
    expect(t.rDialMs).toBeGreaterThanOrEqual(MIN_DIAL_MS);
    expect(t.rAttMs).toBeGreaterThanOrEqual(MIN_ATTACH_MS);
    expect(t.tAdmitMs).toBeGreaterThanOrEqual(t.rAttMs);
    // Each measured value is rounded up to a full second.
    for (const [name, value] of chain) expect(value % 1000, name).toBe(0);
    // The credential floor: T_register plus 3,000, and not above the Router's 40,000 minimum at issue.
    expect(t.minIssuedCredentialLifetimeMs).toBe(t.tRegisterMs + 3000);
    expect(t.minIssuedCredentialLifetimeMs).toBeLessThanOrEqual(40000);
    // The reservation arithmetic of design 2: purchase + finalize + M(a) + M(b) = 43,998 fits in what must remain,
    // with a margin, and what must remain is itself less than a reservation's lifetime.
    const needed = t.purchaseTimeoutMs + t.finalizeTimeoutMs + 2154 + 1844;
    expect(needed).toBe(43998);
    expect(t.minReservationRemainingMs - needed).toBe(16002);
    expect(t.minReservationRemainingMs).toBeLessThan(WORKER_EXECUTOR_BOUNDS_V1.reservationMs);
    // The per-kind timeouts are shorter than the shared ones they stand in for (180,000 and 60,000, not changed).
    expect(t.purchaseTimeoutMs).toBeLessThan(180000);
    expect(t.finalizeTimeoutMs).toBeLessThan(60000);
    // A grant (R sets at most now + 60,000) can still pass the first check, and the pre-check is far below it.
    expect(t.tRegisterMs).toBeLessThan(60000);
    expect(t.tRegisterMs).toBeLessThan(MAX_GRANT_AHEAD_MS);
    expect(t.maxPrecheckRoundTripMs).toBeLessThan(t.tGateMs);
  });
});

describe("texts (design 11)", () => {
  const STATES: readonly BodyPrivacyState[] = ["demonstrated", "inconclusive", "contrary"];
  const SENTENCE: Record<BodyPrivacyState, string> = {
    demonstrated: "The execution protocol does not disclose the response body to SubEtha's Verifier or front.",
    inconclusive: "Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.",
    contrary: "SubEtha's Verifier or front can obtain the response body.",
  };
  /** The sentence as a clause after a semicolon (WD-1's lower-case forms). */
  const CLAUSE: Record<BodyPrivacyState, string> = {
    demonstrated: "the execution protocol does not disclose the response body to SubEtha's Verifier or front",
    inconclusive: "whether SubEtha's Verifier or front can obtain the response body has not been demonstrated",
    contrary: "SubEtha's Verifier or front can obtain the response body",
  };
  const mentionsBody = (text: string): boolean => /response body/.test(text);

  it("the state is inconclusive until WX-4 is recorded, and is the default of every text", () => {
    expect(BODY_PRIVACY_STATE).toBe("inconclusive");
    expect(bodyPrivacySentence()).toBe(SENTENCE.inconclusive);
    expect(workerExecutorDisclosures()).toEqual(workerExecutorDisclosures("inconclusive"));
    expect(workerExecutorNonClaims()).toEqual(workerExecutorNonClaims("inconclusive"));
    expect(witnessDisclosureWorkerExecutor()).toBe(witnessDisclosureWorkerExecutor("inconclusive"));
    expect(runLabel(true)).toBe(runLabel(true, undefined, "inconclusive"));
    // No demonstrated wording is produced by default.
    const defaults = [...workerExecutorDisclosures(), ...workerExecutorNonClaims(), witnessDisclosureWorkerExecutor(), runLabel(true), runLabel(false, "Example Operator"), workerInstructionsExecutor()].join("\n");
    expect(defaults.includes("does not disclose")).toBe(false);
    expect(defaults.includes("did not disclose")).toBe(false);
  });

  it("{BODY}: the three sentences, chosen by the state and nothing else", () => {
    for (const state of STATES) expect(bodyPrivacySentence(state)).toBe(SENTENCE[state]);
    for (const bad of ["", "Demonstrated", "unknown", "__proto__", "toString", null, 1]) expect(() => bodyPrivacySentence(bad as BodyPrivacyState), String(bad)).toThrow(WitnessFormatError);
  });

  it("11.1 the lines before signing, 3 to 7, in each state", () => {
    for (const state of STATES) {
      expect(workerExecutorDisclosures(state)).toEqual([
        "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between the worker's TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The Provider sees SubEtha's address.",
        `The worker you hired runs the TLS session and the proof on its own host. SubEtha's executor is not used and this machine does not run the call. SubEtha's Verifier sees the request (request line, Host and the payment header), the status line and the receipt header. ${SENTENCE[state]}`,
        "The worker receives the single-use payment header for this one call and reads the response before this requester does. Whoever operates the worker, and its model provider if it uses one, can see the response. When it accepts the task, the worker is told the Provider host and path of each API the task may use.",
        "The worker can fail to make the call, use the payment header outside the verified session, or keep the proof. Each such call is paid and not verified, costs at most this call's price, and nothing is refunded; over this task that can add up to the whole remaining budget. The session cannot be repeated. The mode was measured for links of at most 300 ms round trip and at least 1 Mbit/s; on a slower link between the worker and SubEtha a call can be paid and not verified, and this requester cannot see that link before paying. Delays on this requester or during registration can also leave a call paid and not verified before the worker receives its credential; that payment is not refunded.",
        "This requester accepts the call only after it has verified the proof and decrypted the response itself. The proof does not identify the worker. Separately, the witness records that it authenticated a request signed by the worker's key under your grant and connected it to the purchase's Verifier, and the worker signs a statement naming the proof it returned.",
      ]);
      expect(Object.isFrozen(workerExecutorDisclosures(state))).toBe(true);
    }
  });

  it("11.2 the non-claims of every verdict in this mode, in each state", () => {
    for (const state of STATES) {
      expect(workerExecutorNonClaims(state)).toEqual([
        "that the worker used the response honestly or completely: only quoted values are checked",
        "that the worker made no other call, with its own or anyone's money, to this or another provider, or used no other source",
        "that the response stayed private from the worker, from whoever operates it, or from its model provider",
        "which person or machine ran the session: the witness's record shows that a request signed by the worker's key was authenticated under the grant and connected to the purchase's Verifier — not that the connection was then used, and not who held the key — and the proof itself does not identify the worker",
        "that the call was made exactly once: one session per purchase is the witness's operational rule",
        `that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; ${CLAUSE[state]}`,
        "anything to a party who does not trust SubEtha as the witness and, in proxy mode, its provider-facing network path: the verification is a statement to a requester who trusts SubEtha, not a portable or trustless proof",
      ]);
      expect(workerExecutorNonClaims(state)[6]).toBe(WITNESS_NON_CLAIMS[2]);
      expect(Object.isFrozen(workerExecutorNonClaims(state))).toBe(true);
    }
    // The clause is the sentence itself, re-cased and without its period: nothing about body privacy is typed twice.
    for (const state of STATES) expect(CLAUSE[state].toLowerCase()).toBe(SENTENCE[state].slice(0, -1).toLowerCase());
  });

  it("11.3 the worker's instructions state the published bounds", () => {
    expect(workerInstructionsExecutor()).toBe(
      "In worker-executor hires this worker runs the paid call itself: it is told the Provider host and path of each API of the task when it accepts, and calls nothing else; for each such call it holds one single-use payment header, for that call only. It never holds a funding key or a Router credential. It runs one call at a time; an unused reservation lapses after 120 s; a finished proof is kept until ten minutes after the task's deadline and its record for one day after it; a call that is interrupted is not run again. This worker does not promise a network quality: the mode was measured for links of at most 300 ms round trip and at least 1 Mbit/s.",
    );
    // The network scope in the sentence is the one the thresholds' condition names.
    expect(WORKER_EXECUTOR_THRESHOLDS.condition.includes("RTT <= 300 ms")).toBe(true);
    expect(WORKER_EXECUTOR_THRESHOLDS.condition.includes(">= 1 Mbit/s")).toBe(true);
    expect(workerExecutorDisclosures()[3]!.includes("at most 300 ms round trip and at least 1 Mbit/s")).toBe(true);
    // The numbers in the sentence are those of the bounds.
    expect(WORKER_EXECUTOR_BOUNDS_V1.callsAtOnce).toBe(1);
    expect(WORKER_EXECUTOR_BOUNDS_V1.reservationMs).toBe(120 * 1000);
    expect(WORKER_EXECUTOR_BOUNDS_V1.bundleRetainAfterDeadlineMs).toBe(10 * 60 * 1000);
    expect(WORKER_EXECUTOR_BOUNDS_V1.recordRetainAfterDeadlineMs).toBe(24 * 60 * 60 * 1000);
    expect(mentionsBody(workerInstructionsExecutor())).toBe(false);
  });

  it("11.3 the witness's description of the mode, in each state", () => {
    for (const state of STATES) {
      expect(witnessDisclosureWorkerExecutor(state)).toBe(
        `In worker-executor mode the hired worker runs the TLS client and the proof on its own host under a grant the requester registered here. For each purchase this witness records which key's request it authenticated under the grant and connected to the Verifier. The request, including the payment header this witness's Router issued, is visible to the witness. ${SENTENCE[state]} Whoever operates the worker sees the response.`,
      );
    }
  });

  it("11.3 run labels: by who operated the worker; the body-privacy sentence only in the demonstrated state", () => {
    const SUBETHA = "SubEtha operated the worker in this run and therefore saw the response as the worker; the run shows the mechanism, not that SubEtha did not see the response.";
    const OTHER = 'The worker in this run was operated by "Example Operator", not by SubEtha.';
    const PAST = "The execution protocol did not disclose the response body to SubEtha's Verifier or front.";
    expect(runLabel(true, undefined, "demonstrated")).toBe(`${SUBETHA} ${PAST}`);
    expect(runLabel(true, undefined, "inconclusive")).toBe(SUBETHA);
    expect(runLabel(true, undefined, "contrary")).toBe(SUBETHA);
    expect(runLabel(false, "Example Operator", "demonstrated")).toBe(`${OTHER} ${PAST}`);
    expect(runLabel(false, "Example Operator", "inconclusive")).toBe(OTHER);
    expect(runLabel(false, "Example Operator", "contrary")).toBe(OTHER);
    expect(PAST).toBe(SENTENCE.demonstrated.replace("does not", "did not"));
    // A label without an operator, with an operator that could add a sentence or a line, or with both claims.
    for (const operator of [undefined, "", " ", " Example", "Example ", "a\nb", "x".repeat(101), "a\u0000b", 1]) expect(() => runLabel(false, operator as string), String(operator)).toThrow(WitnessFormatError);
    expect(() => runLabel(true, "Example Operator")).toThrow(WitnessFormatError);
    expect(() => runLabel("yes" as unknown as boolean)).toThrow(WitnessFormatError);
    expect(() => runLabel(true, undefined, "unknown" as BodyPrivacyState)).toThrow(WitnessFormatError);
    // No label says that SubEtha did not see a response, except as the negated clause of the SubEtha-operated label.
    for (const state of STATES) expect(runLabel(false, "Example Operator", state).includes("SubEtha did not see")).toBe(false);
  });

  it("11.3 run labels: an operator's name is a quoted, escaped name and can never add a sentence to the label", () => {
    const HEAD = "The worker in this run was operated by ";
    const TAIL = ", not by SubEtha.";
    /** The label with every quoted span (escapes honoured) removed: what the label itself asserts. */
    const outsideQuotes = (label: string): string => label.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const names: [string, string][] = [
      // Legitimate names with punctuation are kept as they are.
      ["Example Operator", '"Example Operator"'],
      ["Acme, Inc.", '"Acme, Inc."'],
      ["O'Neil & Sons (Tokyo) Ltd.", `"O'Neil & Sons (Tokyo) Ltd."`],
      ["株式会社サンプル", '"株式会社サンプル"'],
      ["node-01.example.org", '"node-01.example.org"'],
      ["Dr. A. B. Operator; team #2", '"Dr. A. B. Operator; team #2"'],
      // Sentence injection: the review's case, and the forbidden phrases themselves.
      ["X. The proof identifies the worker", '"X. The proof identifies the worker"'],
      ["X, not by SubEtha. The worker could not cheat. Y", '"X, not by SubEtha. The worker could not cheat. Y"'],
      ["nobody. SubEtha did not see the response body", '"nobody. SubEtha did not see the response body"'],
      // Quotation injection: a quote or a backslash in the name cannot close the quotation.
      ['X". The proof identifies the worker. "', '"X\\". The proof identifies the worker. \\""'],
      ['X\\". The proof identifies the worker. \\"', '"X\\\\\\". The proof identifies the worker. \\\\\\""'],
      ['"', '"\\""'],
      ["\\", '"\\\\"'],
      ['X\\', '"X\\\\"'],
      ['""', '"\\"\\""'],
      ["“X”. The worker did not see the response", '"“X”. The worker did not see the response"'],
    ];
    for (const [operator, quoted] of names) {
      for (const state of STATES) {
        const label = runLabel(false, operator, state);
        const own = state === "demonstrated" ? `${HEAD}${quoted}${TAIL} The execution protocol did not disclose the response body to SubEtha's Verifier or front.` : `${HEAD}${quoted}${TAIL}`;
        expect(label, operator).toBe(own);
        // Outside the quotation the label is the same fixed text whatever the name is.
        expect(outsideQuotes(label), operator).toBe(outsideQuotes(runLabel(false, "Example Operator", state)));
        for (const phrase of [...WORKER_EXECUTOR_FORBIDDEN_PHRASES, "subetha did not see"]) expect(outsideQuotes(label).toLowerCase().includes(phrase), `${operator}: ${phrase}`).toBe(false);
      }
    }
    // A name is still one line of plain text, 1 to 100 characters, without surrounding space.
    expect(runLabel(false, "x".repeat(100)).length).toBe(HEAD.length + 102 + TAIL.length);
    for (const operator of ["a\nb", "a\rb", "a b", "a\u0000b", "x".repeat(101), " a", "a ", ""]) expect(() => runLabel(false, operator), JSON.stringify(operator)).toThrow(WitnessFormatError);
  });

  it("WD-3: the one line about a call's two predicates, for every combination", () => {
    // The three pieces of evidence of design 8.3, by name; printed in that order whatever the order given.
    const cases: [readonly AttributionEvidence[], string][] = [
      [["grant"], "verified; worker not attributed (missing: grant)"],
      [["session_record"], "verified; worker not attributed (missing: session record)"],
      [["statement"], "verified; worker not attributed (missing: statement)"],
      [["grant", "session_record"], "verified; worker not attributed (missing: grant, session record)"],
      [["grant", "statement"], "verified; worker not attributed (missing: grant, statement)"],
      [["session_record", "statement"], "verified; worker not attributed (missing: session record, statement)"],
      [["grant", "session_record", "statement"], "verified; worker not attributed (missing: grant, session record, statement)"],
      [["statement", "grant"], "verified; worker not attributed (missing: grant, statement)"],
      [["statement", "session_record", "grant"], "verified; worker not attributed (missing: grant, session record, statement)"],
    ];
    for (const [missing, line] of cases) expect(attributionLine({ verified: true, attributed: false, missing }), missing.join("+")).toBe(line);
    expect(attributionLine({ verified: true, attributed: true })).toBe("verified; worker attributed");
    expect(attributionLine({ verified: true, attributed: true, missing: [] })).toBe("verified; worker attributed");
    // Not verified: nothing about the worker is printed, whatever evidence is missing.
    expect(attributionLine({ verified: false, attributed: false })).toBe("not verified");
    expect(attributionLine({ verified: false, attributed: false, missing: [] })).toBe("not verified");
    for (const [missing] of cases) expect(attributionLine({ verified: false, attributed: false, missing })).toBe("not verified");
    // "attributed" can never be produced without "verified", with or without evidence named.
    for (const missing of [undefined, [], ["grant"], ["grant", "session_record", "statement"]] as const) {
      expect(() => attributionLine({ verified: false, attributed: true, ...(missing === undefined ? {} : { missing }) }), String(missing)).toThrow(WitnessFormatError);
    }
    const everyLine = [...cases.map(([missing]) => attributionLine({ verified: true, attributed: false, missing })), attributionLine({ verified: false, attributed: false })];
    for (const line of everyLine) expect(line.includes("worker attributed")).toBe(false);
    // Inconsistent results are refused, never rendered.
    const bad: unknown[] = [
      { verified: true, attributed: true, missing: ["statement"] },
      { verified: true, attributed: false },
      { verified: true, attributed: false, missing: [] },
      { verified: true, attributed: false, missing: ["grant", "grant"] },
      { verified: true, attributed: false, missing: ["grant", "session_record", "statement", "grant"] },
      { verified: true, attributed: false, missing: ["sessionRecord"] },
      { verified: true, attributed: false, missing: ["session record"] },
      { verified: true, attributed: false, missing: ["statement_signer"] },
      { verified: true, attributed: false, missing: ["grant) and attributed (ignore: x"] },
      { verified: false, attributed: false, missing: ["proof"] },
      { verified: true, attributed: false, missing: "grant" },
      { verified: true, attributed: false, missing: [["grant"]] },
      { verified: "true", attributed: false, missing: ["grant"] },
      { verified: true, attributed: 0, missing: ["grant"] },
      { verified: 1, attributed: 1 },
      { verified: true },
      { attributed: false },
      {},
      null,
      undefined,
      "verified",
    ];
    for (const result of bad) expect(() => attributionLine(result as Parameters<typeof attributionLine>[0]), JSON.stringify(result)).toThrow(WitnessFormatError);
    // The line never says more than the two predicates: no forbidden phrase, nothing about who ran the session.
    for (const line of [...everyLine, "verified; worker attributed"]) {
      for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(line.includes(phrase)).toBe(false);
    }
  });

  it("WD-7: every sentence about body privacy is the state's own, in every text, and only that one", () => {
    for (const state of STATES) {
      const others = STATES.filter((other) => other !== state);
      const texts = [...workerExecutorDisclosures(state), ...workerExecutorNonClaims(state), witnessDisclosureWorkerExecutor(state)];
      const about = texts.filter(mentionsBody);
      expect(about).toHaveLength(3);
      for (const text of about) {
        expect(text.includes(SENTENCE[state]) || text.includes(CLAUSE[state]), `${state}: ${text.slice(0, 40)}`).toBe(true);
        for (const other of others) {
          // The contrary sentence is a substring of the inconclusive one's subject; compare whole sentences and clauses.
          expect(text.endsWith(CLAUSE[other]) || text.includes(` ${SENTENCE[other]}`), `${state} / ${other}`).toBe(false);
        }
      }
      // Outside the demonstrated state nothing states the property.
      if (state !== "demonstrated") {
        for (const text of [...texts, runLabel(true, undefined, state), runLabel(false, "Example Operator", state)]) {
          expect(text.includes("does not disclose"), state).toBe(false);
          expect(text.includes("did not disclose"), state).toBe(false);
        }
      }
    }
  });

  it("the forbidden phrases this mode adds, and none of this module's texts contains one", () => {
    expect([...WORKER_EXECUTOR_FORBIDDEN_PHRASES]).toEqual(["the proof identifies the worker", "the worker could not cheat", "the worker did not see"]);
    expect(Object.isFrozen(WORKER_EXECUTOR_FORBIDDEN_PHRASES)).toBe(true);
    for (const state of STATES) {
      const texts = [...workerExecutorDisclosures(state), ...workerExecutorNonClaims(state), witnessDisclosureWorkerExecutor(state), workerInstructionsExecutor(), runLabel(true, undefined, state), runLabel(false, "Example Operator", state)];
      for (const text of texts) {
        for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(text.toLowerCase().includes(phrase), `${state}: ${phrase}`).toBe(false);
        // No text says more than "the key": who held it is never claimed.
        expect(/the worker (opened|ran|received) the session/i.test(text)).toBe(false);
      }
    }
  });
});

describe("the shapes other tasks consume (tasks 4A)", () => {
  it("are assignable as 4A writes them (checked by the compiler), with the literal types of the constants", () => {
    const version: "subetha-execution-grant-v1" = GRANT_VERSION;
    const viewVersion: "subetha-grant-view-v1" = GRANT_VIEW_VERSION;
    const requestVersion: "subetha-grantee-session-request-v1" = GRANTEE_REQUEST_VERSION;
    const token: "subetha-verifier-grant-stream/1" = GRANT_UPGRADE_TOKEN;
    const header: "x-subetha-grant-session-request" = HEADER_GRANT_SESSION_REQUEST;
    const path: "/v1/verifier-grants" = GRANT_PATH;
    const ahead: 120000 = MAX_GRANT_AHEAD_MS;
    const body: 2048 = MAX_GRANT_BODY_BYTES;
    const response: 524288 = MAX_WORKER_EXECUTION_RESPONSE_BYTES;
    const taskVersion: "subetha-task-body-v2" = TASK_BODY_V2_VERSION;
    const tools: { reserve: "reserve_execution"; execute: "execute_call"; state: "execution_state" } = WORKER_EXECUTOR_TOOLS;
    const bounds: { reservationMs: 120000; executionMaxMs: 240000; runFsBytesMax: 33554432; execDirBytesMax: 16777216; callDataReserveBytes: 655360; bundleRetainAfterDeadlineMs: 600000; recordRetainAfterDeadlineMs: 86400000; deletionGraceMs: 120000; maxExecutionRecords: 256; callsAtOnce: 1 } = WORKER_EXECUTOR_BOUNDS_V1;
    // WK1's `ExecutorBounds` (a constructor argument there, no import): the published bounds satisfy it structurally.
    const storeBounds: { reservationMs: number; executionMaxMs: number; runFsBytesMax: number; execDirBytesMax: number; callDataReserveBytes: number; bundleRetainAfterDeadlineMs: number; recordRetainAfterDeadlineMs: number; deletionGraceMs: number; maxExecutionRecords: number } = WORKER_EXECUTOR_BOUNDS_V1;
    const thresholds: {
      tRegisterMs: 32000;
      tHandoverMs: 29000;
      tAdmitMs: 27000;
      tGateMs: 23000;
      minIssuedCredentialLifetimeMs: 35000;
      purchaseTimeoutMs: 30000;
      finalizeTimeoutMs: 10000;
      minReservationRemainingMs: 60000;
      maxPrecheckRoundTripMs: 2000;
      condition: "C: RTT <= 300 ms and >= 1 Mbit/s per direction on R-S, R-W and W-S; WX-2a harness, 2026-12-05";
    } = WORKER_EXECUTOR_THRESHOLDS;
    const orderOf: (input: ExecuteCallInput) => Parsed<{ readonly bytes: Buffer; readonly sha256: string; readonly order: FinalOrder }> = handoverOrderOf;
    const state: BodyPrivacyState = BODY_PRIVACY_STATE;
    const statuses: GrantStatus[] = ["registered", "lapsed", "claimed"];
    const paths: ClaimPath[] = ["grantee", "payer", "witness-executor"];
    const route: GrantRequestRoute = classifyGrantRequest("POST", GRANT_PATH, [], 0);
    const routed: { route: "register" } | { route: "view"; paymentId: string } | { route: "attach"; paymentId: string } | { route: "refuse"; status: number; code: GrantError | "not_found" } = route;
    const reserveInput: ReserveExecutionInput = { taskId: "task-1", taskSecret: TASK_SECRET, seq: 1 };
    const stateInput: ExecutionStateInput = reserveInput;
    const refusal: WorkerRefusal = { ok: false, reason: "no_capacity", retryAfterMs: 1 };
    const reserveOutput: ReserveExecutionOutput = refusal;
    const stateOutput: ExecutionStateOutput = { ok: false, reason: "execution_not_found" };
    const executionState: WorkerExecutionState = "session_done";
    const stage: WorkerFailureStage = "restart";
    const accept: AcceptTaskInputV2 = { hire: HIRE, task: TASK, taskSecret: TASK_SECRET, executor: { mode: "worker-executor", witnessOrigin: ORIGIN } };
    const commitment: ExecutorCommitment = { mode: "worker-executor", deliverySha256: DELIVERY_SHA256, witnessOrigin: ORIGIN, targetsSha256: TARGETS_SHA256 };
    const supply: SupplyResultInputV2 = { taskId: "task-1", taskSecret: TASK_SECRET, seq: 1, outcome: "verified", callNumber: 1, responseSha256: "66".repeat(32) };
    // WR1's port: the hand-over without the two members the port adds itself.
    const { taskId: _taskId, taskSecret: _taskSecret, ...portInput } = HANDOVER;
    const forPort: Omit<ExecuteCallInput, "taskId" | "taskSecret"> = portInput;
    expect([version, viewVersion, requestVersion, token, header, path, taskVersion]).toHaveLength(7);
    expect([ahead, body, response]).toEqual([120000, 2048, 524288]);
    expect(tools.reserve).toBe("reserve_execution");
    expect(bounds).toBe(storeBounds);
    expect(thresholds.tRegisterMs).toBe(32000);
    expect(orderOf(HANDOVER).ok).toBe(true);
    expect(state).toBe("inconclusive");
    expect(statuses).toHaveLength(3);
    expect(paths).toHaveLength(3);
    expect(routed).toEqual({ route: "refuse", status: 400, code: "grant_invalid" });
    expect(parseExecutionStateInput(stateInput).ok).toBe(true);
    expect(parseReserveExecutionOutput(reserveOutput).ok).toBe(true);
    expect(parseExecutionStateOutput(stateOutput).ok).toBe(true);
    expect(WORKER_EXECUTION_STATES).toContain(executionState);
    expect(WORKER_FAILURE_STAGES).toContain(stage);
    expect(parseAcceptTaskInputV2(accept).ok).toBe(true);
    expect(acceptanceExecutorOf(ACCEPTANCE)).toEqual({ ok: true, value: commitment });
    expect(parseSupplyResultInputV2(supply).ok).toBe(true);
    expect(Object.keys(forPort).sort()).toEqual(["deadlines", "finalOrderB64", "grant", "reservationId", "seq", "target"]);
  });
});

describe("never throws on hostile JSON", () => {
  it("every parser and decoder of this module answers, for any string or JSON value", () => {
    const parsers: ((value: unknown) => unknown)[] = [
      parseExecutionGrant,
      parseGrantBody,
      parseGrantView,
      (value) => decodeGranteeRequest(value, PAYMENT_ID),
      (value) => decodeGranteeRequest(GRANTEE_ENCODED, value as string),
      (value) => parseGrantError(409, value),
      (value) => parseGrantError(value as number, { error: "mode_off" }),
      parseReserveExecutionInput,
      parseExecutionStateInput,
      parseExecuteCallInput,
      parseReserveExecutionOutput,
      parseExecutionStateOutput,
      parseExecutionStateAnswer,
      parseWorkerExecutionJson,
      parseWorkerToolJson,
      parseTaskBodyV2,
      parseAcceptTaskInputV2,
      parseSupplyResultInputV2,
      (value) => acceptanceExecutorOf(value as string),
      (value) => classifyGrantRequest(value as string, value as string, value as string[], value as number, value as string[]),
      (value) => classifyGrantRequest("GET", "/v1/verifier-grants/p/session", value as string[], 0),
      (value) => classifyGrantRequest("POST", GRANT_PATH, ["content-length", value as string, "content-type", value as string], 0),
      (value) => parseGrantSwitchingProtocols(101, value as Record<string, string>, value as string[], W_NONCE),
      (value) => parseGrantSwitchingProtocols(101, {}, ["connection", value as string], W_NONCE),
      (value) => grantExpiryFresh(value as number, value as number),
      (value) => grantViewIsOwn(VIEWS.registered, { origin: value as string, paymentId: value as string }),
      (value) => targetMatchesOrder(value as AcceptedApiTarget, value as { host: string; path: string }),
    ];
    const values: unknown[] = [...HOSTILE, GRANT, GRANTEE_REQUEST, HANDOVER, TASK, VIEWS.granteeClosed, "A".repeat(5000), JSON.parse(`{"a":${"[".repeat(40)}${"]".repeat(40)}}`), { version: GRANT_VERSION }, { ok: true, state: "bundle_ready" }, { ok: true, state: "failed", failure: null }, { path: "grantee" }];
    for (const parse of parsers) {
      for (const value of values) expect(() => parse(value), String(parse).slice(0, 60)).not.toThrow();
    }
  });
});

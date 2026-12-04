import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ACCEPTANCE_TEXT_HEADER,
  acceptanceSha256,
  acceptanceSignable,
  acceptanceText,
  ANSWER_TEXT_HEADER,
  answerSha256,
  answerText,
  answerTextFor,
  bundleFromView,
  callOutcomeOf,
  canonicalFinalOrder,
  canonicalJson,
  claimsSha256,
  EXECUTION_TEXT_HEADER,
  executionRequestText,
  executionRequestTextOf,
  executionSignatureFresh,
  finalOrderBytes,
  finalOrderSha256,
  GATEWAY_ERRORS,
  isAgentEndpoint,
  isChecksumAddress,
  isEnsName,
  isRequesterId,
  isSignatureHex,
  isWitnessOrigin,
  keccak256,
  mandateSha256,
  parseAcceptTaskInput,
  parseAcceptTaskOutput,
  parseExecutionRequest,
  parseExecutionSlot,
  parseExecutionSlotRequest,
  parseExecutionView,
  parseFinalOrder,
  parseHireBinding,
  parseJsonBody,
  parseNextAction,
  parseProofCheck,
  parseSupplyResultInput,
  parseTaskBody,
  parseWorkerResult,
  routerBundleBound,
  sha256Hex,
  suppliedEntryOf,
  suppliedSha256,
  suppliedTextOf,
  taskSha256,
  toChecksumAddress,
  witnessRequestId,
  type FinalOrder,
  type HireBinding,
  type TaskBody,
} from "../packages/protocol/src/index.js";

const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
/** U+2028 LINE SEPARATOR, built from its code so the source stays ASCII. */
const LS = String.fromCharCode(0x2028);

// -------------------------------------------------------------------------------------------------------------
// Frozen fixtures. Changing any expected value below is a protocol change (design section 7, T1 part 2).
// -------------------------------------------------------------------------------------------------------------

const MANDATE_BYTES = Buffer.from('{"version":"subetha-mandate-v1","taskId":"task-1"}', "utf8");
const TASK: TaskBody = {
  taskId: "task-1",
  instruction: "Report the ETH price.",
  apis: [
    { id: "eth-price", description: "ETH spot price" },
    { id: "gas", description: "Gas oracle" },
  ],
  maxCalls: 2,
};
const REQUESTER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const HIRE: HireBinding = {
  protocol: "subetha-hire-v1",
  ensChainId: 11155111,
  ensName: "worker.subetha-test.eth",
  ensBlock: "7123456",
  endpoint: "https://worker.example.com/mcp",
  requester: REQUESTER,
  taskId: "task-1",
  mandateSha256: "69ca2fa0532389c763ddbc2a23fa59b633fa954eaa21b15f292aaaba7154b4f8",
  nonce: "00112233445566778899aabbccddeeff",
  expiresAtMs: 1767225600000,
};
const CLAIMS = [{ text: "ETH was 3000 USD", callNumber: 1, quote: "3000" }];
const ANSWER = "ETH was 3,000 USD.";
const SUPPLIED = [
  { seq: 1, outcome: "verified" as const, callNumber: 1, textSha256: sha('{"price":3000}') },
  { seq: 2, outcome: "refused" as const, textSha256: sha("refused: api_not_allowed") },
];
const ORDER_ID = `${"0".repeat(32)}${"ab".repeat(16)}`;
const ORDER: FinalOrder = {
  order_id: ORDER_ID,
  payer_pk: { x: "11".repeat(32), y: "22".repeat(32) },
  curve: "grumpkin",
  target: { host: "api.example.com", port: 443, path: "/v1/price" },
  request: {
    framing: "phase5-get-public-v1",
    method: "GET",
    content_type: "",
    body_len: 0,
    body_commitment_hex: "",
    executor_header: "",
    max_executor_value_len: 0,
    payment_header: { name: "PAYMENT-SIGNATURE", value: "eyJ4NDAyIjoidGVzdCJ9" },
  },
};
const WITNESS = "https://witness.subethalabs.com";
const PAYMENT_ID = "6f1c1f1e-1a2b-4c3d-8e9f-0123456789ab";
const IDEMPOTENCY = "0123456789abcdef0123456789abcdef";
const SIG = `0x${"11".repeat(32)}${"22".repeat(32)}1b`;

const V = {
  mandateSha256: "69ca2fa0532389c763ddbc2a23fa59b633fa954eaa21b15f292aaaba7154b4f8",
  taskCanonical: '{"apis":[{"description":"ETH spot price","id":"eth-price"},{"description":"Gas oracle","id":"gas"}],"instruction":"Report the ETH price.","maxCalls":2,"taskId":"task-1"}',
  taskSha256: "58daa1bfdf7e18b7693e0f3ef468f3afd5ac98fbeb9de0baacd977a0445c7bdd",
  acceptance: [
    "SubEtha Proof of Call - task acceptance v1",
    "ens chain: 11155111",
    "ens name: worker.subetha-test.eth",
    "ens block: 7123456",
    "endpoint: https://worker.example.com/mcp",
    "requester: 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    "task: task-1",
    "mandate sha256: 69ca2fa0532389c763ddbc2a23fa59b633fa954eaa21b15f292aaaba7154b4f8",
    "task sha256: 58daa1bfdf7e18b7693e0f3ef468f3afd5ac98fbeb9de0baacd977a0445c7bdd",
    "nonce: 00112233445566778899aabbccddeeff",
    "expires: 1767225600000",
  ].join("\n"),
  acceptanceSha256: "07e94ddb6393eb714260e272c6feece7e24f2eaf5ce86c1da63626cd3dd61273",
  claimsCanonical: '[{"callNumber":1,"quote":"3000","text":"ETH was 3000 USD"}]',
  claimsSha256: "36c50976aeb2353a41fce1c7242c3c85839900c09b216dee5326a8bb2a8b09ed",
  suppliedSha256: "56553c6b7f8bc1c7e022867e1c148e45f68cb4dd6c07eb75c1b8ddb6fd56a761",
  answerSha256: "d7a928544b464cfa7d0d093f41b54ec2244a88c5e045862363d1b5e3578e66ac",
  answer: [
    "SubEtha Proof of Call - task answer v1",
    "acceptance sha256: 07e94ddb6393eb714260e272c6feece7e24f2eaf5ce86c1da63626cd3dd61273",
    "task: task-1",
    "answer sha256: d7a928544b464cfa7d0d093f41b54ec2244a88c5e045862363d1b5e3578e66ac",
    "claims sha256: 36c50976aeb2353a41fce1c7242c3c85839900c09b216dee5326a8bb2a8b09ed",
    "supplied sha256: 56553c6b7f8bc1c7e022867e1c148e45f68cb4dd6c07eb75c1b8ddb6fd56a761",
  ].join("\n"),
  finalOrderBytes:
    '{"order_id":"00000000000000000000000000000000abababababababababababababababab","payer_pk":{"x":"1111111111111111111111111111111111111111111111111111111111111111","y":"2222222222222222222222222222222222222222222222222222222222222222"},"curve":"grumpkin","target":{"host":"api.example.com","port":443,"path":"/v1/price"},"request":{"framing":"phase5-get-public-v1","method":"GET","content_type":"","body_len":0,"body_commitment_hex":"","executor_header":"","max_executor_value_len":0,"payment_header":{"name":"PAYMENT-SIGNATURE","value":"eyJ4NDAyIjoidGVzdCJ9"}}}',
  finalOrderSha256: "692183e645bc65b7038c90e43c45f98962f86ac470d601fd9e22b9f464ad778c",
  intentSha256: "282bcbc3f0a34a8a4ac6f00c276fcf66cf3757a3332e83d92208e5079af46922",
  execution: [
    "SubEtha witness - execute v1",
    "witness: https://witness.subethalabs.com",
    "payment: 6f1c1f1e-1a2b-4c3d-8e9f-0123456789ab",
    "order: 00000000000000000000000000000000abababababababababababababababab",
    "intent sha256: 282bcbc3f0a34a8a4ac6f00c276fcf66cf3757a3332e83d92208e5079af46922",
    "final order sha256: 692183e645bc65b7038c90e43c45f98962f86ac470d601fd9e22b9f464ad778c",
    "idempotency: 0123456789abcdef0123456789abcdef",
    "expires: 1767225900000",
  ].join("\n"),
  executionSha256: "add35b45664b10adcbd427acf06fffa54cb59cf0aa04a743e06da461ef8e3155",
};

const EXEC_FIELDS = {
  witnessOrigin: WITNESS,
  paymentId: PAYMENT_ID,
  orderId: ORDER_ID,
  intentSha256: V.intentSha256,
  finalOrderSha256: V.finalOrderSha256,
  idempotencyKey: IDEMPOTENCY,
  expiresAtMs: 1767225900000,
};

describe("frozen test vectors", () => {
  it("mandate digest is over the stored bytes", () => {
    expect(mandateSha256(MANDATE_BYTES)).toBe(V.mandateSha256);
    expect(V.mandateSha256).toBe(sha(MANDATE_BYTES));
  });

  it("task digest is over the canonical JSON of TaskBody", () => {
    expect(canonicalJson(TASK)).toBe(V.taskCanonical);
    expect(taskSha256(TASK)).toBe(V.taskSha256);
    expect(sha(V.taskCanonical)).toBe(V.taskSha256);
    // Key order of the input does not matter; array order does.
    const reordered = { maxCalls: 2, apis: TASK.apis.map((api) => ({ description: api.description, id: api.id })), taskId: "task-1", instruction: TASK.instruction };
    expect(taskSha256(reordered)).toBe(V.taskSha256);
    expect(taskSha256({ ...TASK, apis: [...TASK.apis].reverse() })).not.toBe(V.taskSha256);
  });

  it("acceptance text (7.1)", () => {
    expect(acceptanceText(HIRE, TASK)).toBe(V.acceptance);
    expect(acceptanceSha256(V.acceptance)).toBe(V.acceptanceSha256);
    expect(sha(V.acceptance)).toBe(V.acceptanceSha256);
  });

  it("answer text and its digests (7.2)", () => {
    expect(canonicalJson(CLAIMS)).toBe(V.claimsCanonical);
    expect(claimsSha256(CLAIMS)).toBe(V.claimsSha256);
    expect(suppliedSha256(SUPPLIED)).toBe(V.suppliedSha256);
    expect(sha(`[[1,"verified",1,"${SUPPLIED[0]!.textSha256}"],[2,"refused",null,"${SUPPLIED[1]!.textSha256}"]]`)).toBe(V.suppliedSha256);
    expect(answerSha256(ANSWER)).toBe(V.answerSha256);
    expect(answerTextFor(V.acceptance, { taskId: "task-1", answer: ANSWER, claims: CLAIMS }, SUPPLIED)).toBe(V.answer);
    expect(answerText({ acceptanceSha256: V.acceptanceSha256, taskId: "task-1", answerSha256: V.answerSha256, claimsSha256: V.claimsSha256, suppliedSha256: V.suppliedSha256 })).toBe(V.answer);
  });

  it("canonical final-order bytes (4.4)", () => {
    const bytes = finalOrderBytes(ORDER);
    expect(bytes.toString("utf8")).toBe(V.finalOrderBytes);
    expect(bytes.length).toBe(560);
    expect(finalOrderSha256(bytes)).toBe(V.finalOrderSha256);
    expect(sha(V.finalOrderBytes)).toBe(V.finalOrderSha256);
  });

  it("execution request text (7.3)", () => {
    expect(executionRequestText(EXEC_FIELDS)).toBe(V.execution);
    expect(sha(V.execution)).toBe(V.executionSha256);
    expect(sha("intent")).toBe(V.intentSha256);
  });

  it("keccak-256 and EIP-55", () => {
    expect(keccak256(new Uint8Array()).toString("hex")).toBe("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    expect(keccak256(Buffer.from("abc")).toString("hex")).toBe("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
    // More than one 136-byte block.
    expect(keccak256(Buffer.alloc(200, 0xa3)).toString("hex")).toBe("3a57666b048777f2c953dc4456f45a2588e1cb6f2da760122d530ac2ce607d4a");
    for (const address of ["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb"]) {
      expect(toChecksumAddress(address.toLowerCase())).toBe(address);
      expect(isChecksumAddress(address)).toBe(true);
      expect(isChecksumAddress(address.toLowerCase())).toBe(false);
    }
    // An address whose EIP-55 form is all lowercase is accepted as is.
    expect(toChecksumAddress("0xde709f2102306220921060314715629080e2fb77")).toBe("0xde709f2102306220921060314715629080e2fb77");
    expect(isChecksumAddress("0xde709f2102306220921060314715629080e2fb77")).toBe(true);
    expect(isChecksumAddress("0xDE709F2102306220921060314715629080E2FB77")).toBe(false);
  });
});

describe("canonical JSON pitfalls (section 7)", () => {
  it("sorts keys by UTF-16 code units, not by locale or code point", () => {
    // U+FF21 (fullwidth A) sorts before U+1F600 (surrogate pair D83D) by code point, after it by UTF-16 code units.
    expect(canonicalJson({ b: 1, a: 2, B: 3, "\u{1F600}": 4, "Ａ": 5 })).toBe('{"B":3,"a":2,"b":1,"\u{1F600}":4,"Ａ":5}');
  });
  it("escapes as JSON.stringify and keeps non-ASCII raw", () => {
    expect(canonicalJson({ s: 'q"\\\n\u0001é' })).toBe('{"s":"q\\"\\\\\\n\\u0001é"}');
  });
  it("refuses floats, unsafe integers, -0, NaN, undefined, functions, non-plain objects, sparse arrays, lone surrogates", () => {
    for (const bad of [1.5, 2 ** 53, -0, Number.NaN, Infinity, undefined, () => 1, new Date(0), new Map(), BigInt(1), Symbol("x")]) {
      expect(() => canonicalJson({ v: bad })).toThrow();
    }
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalJson([1, , 2])).toThrow();
    expect(() => canonicalJson({ v: "\uD800" })).toThrow();
    expect(() => canonicalJson({ ["\uDC00"]: 1 })).toThrow();
  });
  it("has no whitespace and keeps array order", () => {
    expect(canonicalJson([3, [2, 1], { z: null, y: true }])).toBe('[3,[2,1],{"y":true,"z":null}]');
  });
});

describe("signing texts: domain separation and replay binding", () => {
  it("headers differ and none is a prefix of another", () => {
    const headers = [ACCEPTANCE_TEXT_HEADER, ANSWER_TEXT_HEADER, EXECUTION_TEXT_HEADER];
    for (const a of headers) for (const b of headers) if (a !== b) expect(b.startsWith(a)).toBe(false);
    expect(V.acceptance.split("\n")[0]).toBe(ACCEPTANCE_TEXT_HEADER);
    expect(V.answer.split("\n")[0]).toBe(ANSWER_TEXT_HEADER);
    expect(V.execution.split("\n")[0]).toBe(EXECUTION_TEXT_HEADER);
  });

  it("no value can add or break a line (newline, CR, spaces, unicode separators refused)", () => {
    for (const ensName of ["worker.eth\nnonce: 00", "worker.eth\r", "wo rker.eth", `worker.eth${LS}x`]) {
      expect(() => acceptanceText({ ...HIRE, ensName }, TASK)).toThrow();
    }
    expect(() => acceptanceText({ ...HIRE, endpoint: "https://worker.example.com/mcp\nnonce: 1" }, TASK)).toThrow();
    expect(() => executionRequestText({ ...EXEC_FIELDS, paymentId: "p\nexpires: 9" })).toThrow();
    expect(() => executionRequestText({ ...EXEC_FIELDS, witnessOrigin: "https://witness.subethalabs.com\n" })).toThrow();
    expect(() => answerText({ acceptanceSha256: V.acceptanceSha256, taskId: "task-1\nx", answerSha256: V.answerSha256, claimsSha256: V.claimsSha256, suppliedSha256: V.suppliedSha256 })).toThrow();
  });

  it("every 7.3 field changes the text (witness, payment, order, digests, idempotency, expiry)", () => {
    const changes: Partial<typeof EXEC_FIELDS>[] = [
      { witnessOrigin: "https://other-witness.example.com" },
      { paymentId: "6f1c1f1e-1a2b-4c3d-8e9f-0123456789ac" },
      { orderId: `${"0".repeat(32)}${"cd".repeat(16)}` },
      { intentSha256: "0".repeat(64) },
      { finalOrderSha256: "1".repeat(64) },
      { idempotencyKey: "f".repeat(32) },
      { expiresAtMs: 1767225900001 },
    ];
    const texts = new Set(changes.map((change) => executionRequestText({ ...EXEC_FIELDS, ...change })));
    texts.add(V.execution);
    expect(texts.size).toBe(changes.length + 1);
  });

  it("every 7.1 line and the task body change the acceptance text", () => {
    const changes: Partial<HireBinding>[] = [
      { ensName: "other.subetha-test.eth" },
      { ensBlock: "7123457" },
      { endpoint: "https://other.example.com/mcp" },
      { requester: "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359" },
      { mandateSha256: "a".repeat(64) },
      { nonce: "f".repeat(32) },
      { expiresAtMs: 1767225600001 },
    ];
    const texts = new Set([V.acceptance, ...changes.map((change) => acceptanceText({ ...HIRE, ...change }, TASK))]);
    texts.add(acceptanceText(HIRE, { ...TASK, instruction: "Report the BTC price." }));
    texts.add(acceptanceText({ ...HIRE, taskId: "task-2" }, { ...TASK, taskId: "task-2" }));
    expect(texts.size).toBe(changes.length + 3);
  });

  it("every 7.2 input changes the answer text; a stored supplied text change is detected", () => {
    const base = { taskId: "task-1", answer: ANSWER, claims: CLAIMS };
    const variants = [
      answerTextFor(V.acceptance, { ...base, answer: "ETH was 3,001 USD." }, SUPPLIED),
      answerTextFor(V.acceptance, { ...base, claims: [{ ...CLAIMS[0]!, quote: "300" }] }, SUPPLIED),
      answerTextFor(V.acceptance, base, [SUPPLIED[0]!, { ...SUPPLIED[1]!, textSha256: sha("refused: api_not_allowed ") }]),
      answerTextFor(V.acceptance, base, [SUPPLIED[0]!]),
      answerTextFor(acceptanceText({ ...HIRE, nonce: "f".repeat(32) }, TASK), base, SUPPLIED),
    ];
    expect(new Set([V.answer, ...variants]).size).toBe(variants.length + 1);
  });

  it("the answer's task must be the acceptance's task", () => {
    expect(() => answerTextFor(V.acceptance, { taskId: "task-2", answer: ANSWER, claims: CLAIMS }, SUPPLIED)).toThrow();
    expect(() => answerTextFor("not an acceptance\ntask: task-1", { taskId: "task-1", answer: ANSWER, claims: CLAIMS }, SUPPLIED)).toThrow();
  });

  it("the gateway rebuilds the same 7.3 text from the parsed request and its own origin", () => {
    const request = parseExecutionRequest({ version: "subetha-exec-request-v1", ...EXEC_FIELDS, witnessOrigin: undefined, payerSignature: SIG });
    expect(request.ok).toBe(false); // the request has no witnessOrigin field
    const { witnessOrigin: _origin, ...fields } = EXEC_FIELDS;
    const parsed = parseExecutionRequest({ version: "subetha-exec-request-v1", ...fields, payerSignature: SIG });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(executionRequestTextOf(parsed.value, WITNESS)).toBe(V.execution);
    expect(executionRequestTextOf(parsed.value, "https://other-witness.example.com")).not.toBe(V.execution);
  });

  it("execution signature freshness: future, at most 5 minutes ahead", () => {
    const now = 1_767_225_600_000;
    expect(executionSignatureFresh(now + 1, now)).toBe(true);
    expect(executionSignatureFresh(now + 300_000, now)).toBe(true);
    expect(executionSignatureFresh(now + 300_001, now)).toBe(false);
    expect(executionSignatureFresh(now, now)).toBe(false);
    expect(executionSignatureFresh(1.5, now)).toBe(false);
  });

  it("supplied entries must be strictly increasing by seq", () => {
    expect(() => suppliedSha256([SUPPLIED[1]!, SUPPLIED[0]!])).toThrow();
    expect(() => suppliedSha256([SUPPLIED[0]!, SUPPLIED[0]!])).toThrow();
    expect(() => suppliedSha256([{ ...SUPPLIED[0]!, extra: 1 } as never])).toThrow();
    expect(suppliedSha256([])).toBe(sha("[]"));
  });
});

describe("acceptance sign conditions (7.1)", () => {
  const own = { endpoint: HIRE.endpoint, ensNames: [HIRE.ensName] };
  const now = HIRE.expiresAtMs - 600_000;
  const input = { hire: HIRE, task: TASK, taskSecret: "ab".repeat(32) };

  it("signs only its own endpoint and names, the same task id, expiry within 15 minutes", () => {
    const ok = acceptanceSignable(input, own, now);
    expect(ok.ok && ok.value.text).toBe(V.acceptance);
    expect(acceptanceSignable(input, { ...own, endpoint: "https://worker.example.com/other" }, now)).toEqual({ ok: false, reason: "endpoint_not_mine" });
    expect(acceptanceSignable(input, { ...own, ensNames: ["other.subetha-test.eth"] }, now)).toEqual({ ok: false, reason: "ens_name_not_mine" });
    expect(acceptanceSignable(input, own, HIRE.expiresAtMs)).toEqual({ ok: false, reason: "acceptance_expiry" });
    expect(acceptanceSignable(input, own, HIRE.expiresAtMs - 900_001)).toEqual({ ok: false, reason: "acceptance_expiry" });
    expect(acceptanceSignable({ ...input, task: { ...TASK, taskId: "task-2" } }, own, now)).toEqual({ ok: false, reason: "task_id_mismatch" });
  });
});

describe("strict parsers fail closed", () => {
  it("hire binding", () => {
    expect(parseHireBinding(HIRE).ok).toBe(true);
    const bad: Partial<Record<keyof HireBinding | "extra", unknown>>[] = [
      { extra: 1 },
      { protocol: "subetha-hire-v2" },
      { ensChainId: 1 },
      { ensName: "Worker.eth" },
      { ensName: "worker.xyz" },
      { ensName: "wörker.eth" },
      { ensName: "ab--c.eth" },
      { ensBlock: "07" },
      { ensBlock: 7 },
      { endpoint: "http://worker.example.com/mcp" },
      { endpoint: "https://user:pw@worker.example.com/mcp" },
      { endpoint: "https://worker.example.com:8443/mcp" },
      { endpoint: `https://worker.example.com/${"a".repeat(300)}` },
      { requester: REQUESTER.toLowerCase() },
      { requester: "sponsored:http://live.example.com" },
      { taskId: "" },
      { mandateSha256: "A".repeat(64) },
      { nonce: "0".repeat(31) },
      { expiresAtMs: 1.5 },
    ];
    for (const change of bad) expect(parseHireBinding({ ...HIRE, ...change }).ok, JSON.stringify(change)).toBe(false);
    expect(parseHireBinding({ ...HIRE, requester: "sponsored:https://live.subethalabs.com" }).ok).toBe(true);
  });

  it("task body: no host, path or amount; plain text; bounded", () => {
    expect(parseTaskBody(TASK).ok).toBe(true);
    expect(parseTaskBody({ ...TASK, apis: [{ id: "x", description: "d", host: "api.example.com" }] }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, instruction: "a\u001bb" }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, instruction: "x".repeat(2001) }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, instruction: "   " }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, apis: [TASK.apis[0], TASK.apis[0]] }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, maxCalls: 0 }).ok).toBe(false);
    expect(parseTaskBody({ ...TASK, maxCalls: 17 }).ok).toBe(false);
    expect(parseTaskBody(Object.assign(Object.create({ inherited: 1 }) as object, TASK)).ok).toBe(false);
  });

  it("accept_task input and output", () => {
    expect(parseAcceptTaskInput({ hire: HIRE, task: TASK, taskSecret: "ab".repeat(32) }).ok).toBe(true);
    expect(parseAcceptTaskInput({ hire: HIRE, task: TASK, taskSecret: "ab".repeat(31) }).ok).toBe(false);
    expect(parseAcceptTaskInput({ hire: HIRE, task: { ...TASK, taskId: "task-2" }, taskSecret: "ab".repeat(32) }).ok).toBe(false);
    expect(parseAcceptTaskOutput({ accepted: true, signer: REQUESTER, signature: SIG }).ok).toBe(true);
    expect(parseAcceptTaskOutput({ accepted: true, signer: REQUESTER.toLowerCase(), signature: SIG }).ok).toBe(false);
    expect(parseAcceptTaskOutput({ accepted: true, signer: REQUESTER, signature: SIG, reason: "x" }).ok).toBe(false);
    expect(parseAcceptTaskOutput({ accepted: false, reason: "task_conflict" }).ok).toBe(true);
    expect(parseAcceptTaskOutput({ accepted: "yes" }).ok).toBe(false);
  });

  it("signatures: lowercase hex, 65 bytes, v 27/28, low s", () => {
    expect(isSignatureHex(SIG)).toBe(true);
    expect(isSignatureHex(SIG.toUpperCase().replace("0X", "0x"))).toBe(false);
    expect(isSignatureHex(`${SIG.slice(0, -2)}00`)).toBe(false);
    expect(isSignatureHex(`0x${"11".repeat(32)}${"ff".repeat(32)}1b`)).toBe(false);
    expect(isSignatureHex(`0x${"00".repeat(32)}${"22".repeat(32)}1c`)).toBe(false);
    expect(isSignatureHex(SIG.slice(0, -2))).toBe(false);
  });

  it("next_action", () => {
    expect(parseNextAction({ kind: "call", seq: 1, apiId: "eth-price" }).ok).toBe(true);
    expect(parseNextAction({ kind: "call", seq: 0, apiId: "eth-price" }).ok).toBe(false);
    expect(parseNextAction({ kind: "call", seq: 1, apiId: "https://x" }).ok).toBe(false);
    expect(parseNextAction({ kind: "call", seq: 1, apiId: "eth-price", host: "x" }).ok).toBe(false);
    expect(parseNextAction({ kind: "waiting", retryAfterMs: 500 }).ok).toBe(true);
    expect(parseNextAction({ kind: "waiting", retryAfterMs: 600_000 }).ok).toBe(false);
    expect(parseNextAction({ kind: "done" }).ok).toBe(true);
    expect(parseNextAction({ kind: "done", answer: "x" }).ok).toBe(false);
    expect(parseNextAction({ kind: "pay" }).ok).toBe(false);
  });

  it("supply_result: outcome rules and the text digest", () => {
    const text = '{"price":3000}';
    const base = { taskId: "task-1", taskSecret: "ab".repeat(32), seq: 1 };
    const verified = { ...base, outcome: "verified", callNumber: 1, text, textSha256: sha(text) };
    const parsed = parseSupplyResultInput(verified);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(suppliedEntryOf(parsed.value)).toEqual(SUPPLIED[0]);
      expect(callOutcomeOf(parsed.value, "eth-price")).toEqual({ ok: true, callNumber: 1, apiId: "eth-price", responseText: text });
    }
    expect(parseSupplyResultInput({ ...verified, textSha256: sha(`${text} `) })).toEqual({ ok: false, reason: "text_sha256_mismatch" });
    expect(parseSupplyResultInput({ ...verified, textSha256: undefined }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...verified, callNumber: undefined }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...verified, reason: "x" }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...verified, text: "a\u0007b", textSha256: sha("a\u0007b") }).ok).toBe(false);
    const refused = parseSupplyResultInput({ ...base, outcome: "refused", reason: "api_not_allowed", text: "refused: api_not_allowed", textSha256: sha("refused: api_not_allowed") });
    expect(refused.ok).toBe(true);
    if (refused.ok) expect(callOutcomeOf(refused.value, "x")).toEqual({ ok: false, reason: "api_not_allowed" });
    expect(parseSupplyResultInput({ ...base, outcome: "refused" }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...base, outcome: "not_verified", reason: "no_bundle" }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...base, outcome: "not_verified", reason: "no_bundle", callNumber: 2 }).ok).toBe(true);
    expect(parseSupplyResultInput({ ...base, outcome: "paid", reason: "x" }).ok).toBe(false);
    expect(parseSupplyResultInput({ ...base, taskSecret: "x", outcome: "failed", reason: "x" }).ok).toBe(false);
  });

  it("supplied text rule is surrogate-safe at the 2,000-unit cut and always parses", () => {
    const boundary = suppliedTextOf(Buffer.from(`${"a".repeat(1999)}\u{1F600}tail`, "utf8"));
    expect(boundary).toBe("a".repeat(1999));
    expect(suppliedTextOf(Buffer.from(`ok\u{1F600}\n\u0007${LS}\u0085`, "utf8"))).toBe("ok\u{1F600}\n   ");
    expect(suppliedTextOf(Buffer.from([0x61, 0xff, 0x62]))).toBe("a b");
    expect(suppliedTextOf(Buffer.from("x".repeat(5000))).length).toBe(2000);
    for (const text of [boundary, suppliedTextOf(Buffer.from(`${"b".repeat(1998)}\u{1F600}`, "utf8"))]) {
      const parsed = parseSupplyResultInput({ taskId: "task-1", taskSecret: "ab".repeat(32), seq: 1, outcome: "verified", callNumber: 1, text, textSha256: sha(text) });
      expect(parsed.ok).toBe(true);
    }
  });

  it("worker result", () => {
    const result = { taskId: "task-1", answer: ANSWER, claims: CLAIMS, signer: REQUESTER, signature: SIG };
    expect(parseWorkerResult(result).ok).toBe(true);
    expect(parseWorkerResult({ ...result, status: "verified" }).ok).toBe(false);
    expect(parseWorkerResult({ ...result, claims: Array.from({ length: 13 }, () => CLAIMS[0]) }).ok).toBe(false);
    expect(parseWorkerResult({ ...result, claims: [{ ...CLAIMS[0], quote: "a\nb" }] }).ok).toBe(false);
    expect(parseWorkerResult({ ...result, answer: "‮" }).ok).toBe(true); // bidi marks are printable; only controls are refused
    expect(parseWorkerResult({ ...result, answer: "\u0085" }).ok).toBe(false);
  });

  it("execution slot request and slot", () => {
    const requestId = witnessRequestId("task-1", 1, new Uint8Array(16).fill(0xab));
    expect(requestId).toBe(`dlg-task-1-1-${"ab".repeat(16)}`);
    expect(parseExecutionSlotRequest({ version: "subetha-exec-slot-v1", profileId: "zk-get", requestId }).ok).toBe(true);
    expect(parseExecutionSlotRequest({ version: "subetha-exec-slot-v1", profileId: "zk-get", requestId: "dlg-task-1-1-abababab" }).ok).toBe(false);
    expect(parseExecutionSlotRequest({ version: "subetha-exec-slot-v1", profileId: "zk-get", requestId, port: 1 }).ok).toBe(false);
    expect(() => witnessRequestId("task-1", 1, new Uint8Array(4))).toThrow();
    expect(parseExecutionSlot({ slotId: "s".repeat(16), expiresAtMs: 1 }).ok).toBe(true);
    expect(parseExecutionSlot({ slotId: "short", expiresAtMs: 1 }).ok).toBe(false);
  });

  it("execution request: exact keys (no Verifier, port, host or deadline field), fixed reason", () => {
    const { witnessOrigin: _origin, ...fields } = EXEC_FIELDS;
    const request = { version: "subetha-exec-request-v1", ...fields, payerSignature: SIG };
    expect(parseExecutionRequest(request).ok).toBe(true);
    expect(parseExecutionRequest({ ...request, slotId: "s".repeat(20) }).ok).toBe(true);
    for (const extra of [{ verifierAddress: "127.0.0.1:1" }, { port: 443 }, { host: "x" }, { sessionBy: 1 }, { tlsMode: "proxy" }]) {
      const parsed = parseExecutionRequest({ ...request, ...extra });
      expect(parsed.ok).toBe(false);
      expect(parsed.ok ? "" : parsed.reason).toBe("bad_request");
    }
    for (const change of [{ orderId: "ab".repeat(32) }, { intentSha256: "A".repeat(64) }, { idempotencyKey: "0".repeat(64) }, { expiresAtMs: 0 }, { payerSignature: "0x00" }, { version: "v0" }, { paymentId: "a/b" }]) {
      expect(parseExecutionRequest({ ...request, ...change }).ok, JSON.stringify(change)).toBe(false);
    }
    expect(GATEWAY_ERRORS.payer_mismatch).toBe(403);
    expect(GATEWAY_ERRORS.final_order_unavailable).toBe(503);
    expect(GATEWAY_ERRORS.execution_not_found).toBe(404);
  });

  it("proof check: exactly two forms, no cross-mode", () => {
    expect(parseProofCheck({ by: "requester", verifiedBundleBeforeDecrypt: true }).ok).toBe(true);
    expect(parseProofCheck({ by: "requester", verifiedBundleBeforeDecrypt: false }).ok).toBe(false);
    expect(parseProofCheck({ by: "requester", verifiedBundleBeforeDecrypt: true, paymentId: PAYMENT_ID }).ok).toBe(false);
    expect(parseProofCheck({ by: "router", paymentId: PAYMENT_ID, attestedBundleSha256: "a".repeat(64) }).ok).toBe(true);
    expect(parseProofCheck({ by: "router", paymentId: PAYMENT_ID, attestedBundleSha256: "a".repeat(64), verifiedBundleBeforeDecrypt: true }).ok).toBe(false);
    expect(parseProofCheck({ by: "router", paymentId: PAYMENT_ID }).ok).toBe(false);
    expect(parseProofCheck({ by: "worker" }).ok).toBe(false);
  });

  it("identifiers", () => {
    expect(isEnsName("a.b.eth")).toBe(true);
    expect(isEnsName("eth")).toBe(false);
    expect(isEnsName("-a.eth")).toBe(false);
    expect(isWitnessOrigin(WITNESS)).toBe(true);
    expect(isWitnessOrigin(`${WITNESS}/`)).toBe(false);
    expect(isWitnessOrigin("https://WITNESS.subethalabs.com")).toBe(false);
    expect(isWitnessOrigin("http://witness.subethalabs.com")).toBe(false);
    expect(isWitnessOrigin("http://127.0.0.1:8787")).toBe(true);
    expect(isWitnessOrigin("https://witness.subethalabs.com:443")).toBe(false);
    expect(isAgentEndpoint("https://worker.example.com:443/mcp")).toBe(true);
    expect(isAgentEndpoint("https://worker.example.com/mcp#x")).toBe(false);
    expect(isRequesterId("sponsored:https://live.subethalabs.com/")).toBe(false);
  });

  it("bounded JSON bodies", () => {
    expect(parseJsonBody(Buffer.from('{"a":1}'), 64).ok).toBe(true);
    expect(parseJsonBody(Buffer.from('{"a":1}'), 3)).toEqual({ ok: false, reason: "body_too_large" });
    expect(parseJsonBody(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), 64).ok).toBe(false);
    expect(parseJsonBody(Buffer.from([0x22, 0xff, 0x22]), 64).ok).toBe(false);
    expect(parseJsonBody(Buffer.from("{"), 64).ok).toBe(false);
  });
});

describe("final order (4.4)", () => {
  const canonical = Buffer.from(V.finalOrderBytes, "utf8");

  it("S side: only the exact canonical bytes are accepted", () => {
    const ok = canonicalFinalOrder(canonical, "exact");
    expect(ok.ok && ok.value.sha256).toBe(V.finalOrderSha256);
    expect(ok.ok && ok.value.bytes.equals(canonical)).toBe(true);
    expect(canonicalFinalOrder(Buffer.from(`${V.finalOrderBytes}\n`), "exact")).toEqual({ ok: false, reason: "final_order_not_canonical" });
    expect(canonicalFinalOrder(Buffer.from(JSON.stringify(ORDER, null, 2)), "exact")).toEqual({ ok: false, reason: "final_order_not_canonical" });
  });

  it("R side: the lab's pretty output gives the same canonical bytes", () => {
    for (const pretty of [JSON.stringify(ORDER, null, 2), `${JSON.stringify(ORDER, null, 2)}\n`, JSON.stringify(ORDER, null, "\t")]) {
      const parsed = canonicalFinalOrder(Buffer.from(pretty), "lab");
      expect(parsed.ok && parsed.value.bytes.toString("utf8")).toBe(V.finalOrderBytes);
      expect(parsed.ok && parsed.value.sha256).toBe(V.finalOrderSha256);
      expect(JSON.stringify(JSON.parse(pretty))).toBe(V.finalOrderBytes);
    }
  });

  it("refuses another key order, duplicate keys, other number forms, trailing data", () => {
    const reordered = { curve: ORDER.curve, order_id: ORDER.order_id, payer_pk: ORDER.payer_pk, target: ORDER.target, request: ORDER.request };
    expect(canonicalFinalOrder(Buffer.from(JSON.stringify(reordered)), "lab")).toEqual({ ok: false, reason: "final_order_not_canonical" });
    // Same parsed object, different input bytes.
    expect(finalOrderBytes(reordered as FinalOrder).toString("utf8")).toBe(V.finalOrderBytes);
    const duplicate = V.finalOrderBytes.replace('"curve":"grumpkin"', '"curve":"bn254","curve":"grumpkin"');
    expect(JSON.parse(duplicate).curve).toBe("grumpkin");
    expect(canonicalFinalOrder(Buffer.from(duplicate), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.from(V.finalOrderBytes.replace('"port":443', '"port":443.0')), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.from(V.finalOrderBytes.replace('"port":443', '"port":4.43e2')), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.from(V.finalOrderBytes.replace("/v1/price", "\\/v1\\/price")), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.from(`${V.finalOrderBytes} {}`), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.from(`﻿${V.finalOrderBytes}`), "lab").ok).toBe(false);
    expect(canonicalFinalOrder(Buffer.alloc(0), "lab").ok).toBe(false);
  });

  it("strict structure: GET framing only, task-bound order id, header names, no extra keys", () => {
    expect(parseFinalOrder(ORDER).ok).toBe(true);
    const bad: unknown[] = [
      { ...ORDER, extra: 1 },
      { ...ORDER, order_id: "ab".repeat(32) },
      { ...ORDER, curve: "bn254" },
      { ...ORDER, payer_pk: { x: "11".repeat(32) } },
      { ...ORDER, target: { ...ORDER.target, port: 8443 } },
      { ...ORDER, target: { ...ORDER.target, host: "127.0.0.1" } },
      { ...ORDER, request: { ...ORDER.request, method: "POST" } },
      { ...ORDER, request: { ...ORDER.request, framing: "phase5-post-json-canonical-v1" } },
      { ...ORDER, request: { ...ORDER.request, body_len: 1 } },
      { ...ORDER, request: { ...ORDER.request, payment_header: { name: "X-Other", value: "v" } } },
      { ...ORDER, request: { ...ORDER.request, payment_header: { name: "PAYMENT-SIGNATURE", value: "a\nb" } } },
      { ...ORDER, request: { ...ORDER.request, payment_header: { name: "PAYMENT-SIGNATURE", value: " lead" } } },
      { ...ORDER, request: { ...ORDER.request, payment_header: { name: "PAYMENT-SIGNATURE", value: "" } } },
      { ...ORDER, request: { ...ORDER.request, payment_header: undefined } },
    ];
    for (const order of bad) expect(parseFinalOrder(JSON.parse(JSON.stringify(order))).ok, JSON.stringify(order).slice(0, 80)).toBe(false);
    expect(parseFinalOrder({ ...ORDER, request: { ...ORDER.request, payment_header: { name: "Authorization", value: "Payment abc" } } }).ok).toBe(true);
  });

  it("every accepted order round-trips, including a maximal header of escaped characters", () => {
    for (const value of ['"'.repeat(16 * 1024), "\\".repeat(16 * 1024), "a".repeat(16 * 1024)]) {
      const order = { ...ORDER, request: { ...ORDER.request, payment_header: { name: "PAYMENT-SIGNATURE" as const, value } } };
      const bytes = finalOrderBytes(order);
      const exact = canonicalFinalOrder(bytes, "exact");
      expect(exact.ok && exact.value.bytes.equals(bytes)).toBe(true);
      const lab = canonicalFinalOrder(Buffer.from(JSON.stringify(order, null, 2)), "lab");
      expect(lab.ok && lab.value.bytes.equals(bytes)).toBe(true);
    }
    expect(finalOrderBytes.bind(null, { ...ORDER, request: { ...ORDER.request, payment_header: { name: "PAYMENT-SIGNATURE", value: "a".repeat(16 * 1024 + 1) } } })).toThrow();
  });
});

describe("execution view and bundle binding", () => {
  const bundleBytes = Buffer.from('{"proof":"00","ciphertext":"ff"}', "utf8");
  const bundleSha = sha(bundleBytes);
  const witness = { origin: WITNESS, routerRecipient: REQUESTER, executorVersion: "delivery-2e51fbb" };
  const ready = {
    version: "subetha-exec-view-v1",
    paymentId: PAYMENT_ID,
    state: "bundle_ready",
    idempotencyKey: IDEMPOTENCY,
    finalOrderSha256: V.finalOrderSha256,
    createdAtMs: 1000,
    startedAtMs: 1001,
    endedAtMs: 1002,
    bundle: { kept: true, sha256: bundleSha, bytes: bundleBytes.length, b64: bundleBytes.toString("base64") },
    witness,
  };
  const expected = { paymentId: PAYMENT_ID, idempotencyKey: IDEMPOTENCY, finalOrderSha256: V.finalOrderSha256, witnessOrigin: WITNESS };

  it("accepts a consistent ready view and returns the exact bytes", () => {
    const view = parseExecutionView(ready);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    const bundle = bundleFromView(view.value, expected);
    expect(bundle.ok && bundle.value.bytes.equals(bundleBytes)).toBe(true);
    expect(bundle.ok && bundle.value.sha256).toBe(bundleSha);
    expect(bundleFromView(view.value, { ...expected, idempotencyKey: "f".repeat(32) }).ok).toBe(false);
    expect(bundleFromView(view.value, { ...expected, paymentId: "other" }).ok).toBe(false);
    expect(bundleFromView(view.value, { ...expected, finalOrderSha256: "0".repeat(64) }).ok).toBe(false);
    expect(bundleFromView(view.value, { ...expected, witnessOrigin: "https://other.example.com" }).ok).toBe(false);
  });

  it("refuses inconsistent views", () => {
    const b = ready.bundle;
    const bad: Record<string, unknown>[] = [
      { ...ready, extra: 1 },
      { ...ready, state: "proving" },
      { ...ready, bundle: undefined },
      { ...ready, bundle: { ...b, sha256: "0".repeat(64) } },
      { ...ready, bundle: { ...b, bytes: b.bytes + 1 } },
      { ...ready, bundle: { ...b, b64: `${b.b64}\n` } },
      { ...ready, bundle: { ...b, b64: b.b64.replace(/=+$/, "") } },
      { ...ready, bundle: { ...b, b64: Buffer.from(bundleBytes).toString("base64url") } },
      { ...ready, bundle: { ...b, evictedAtMs: 5 } },
      { ...ready, failure: { stage: "prove", reason: "x" } },
      { ...ready, state: "failed", bundle: undefined },
      { ...ready, state: "expired", bundle: undefined, failure: { stage: "session", reason: "x" } },
      { ...ready, state: "failed", bundle: undefined, failure: { stage: "deadline", reason: "x" } },
      { ...ready, endedAtMs: 999 },
      { ...ready, witness: { ...witness, routerRecipient: REQUESTER.toLowerCase() } },
      { ...ready, witness: { ...witness, origin: `${WITNESS}/` } },
      { ...ready, state: "running" },
    ];
    for (const view of bad) expect(parseExecutionView(JSON.parse(JSON.stringify(view))).ok, JSON.stringify(view).slice(0, 120)).toBe(false);
    expect(parseExecutionView({ ...ready, state: "failed", bundle: undefined, failure: { stage: "interrupted", reason: "restart" } }).ok).toBe(true);
    expect(parseExecutionView({ ...ready, state: "expired", bundle: undefined, failure: { stage: "deadline", reason: "session_by_passed" } }).ok).toBe(true);
    expect(parseExecutionView({ ...ready, state: "admitted", bundle: undefined, startedAtMs: undefined, endedAtMs: undefined }).ok).toBe(true);
  });

  it("an evicted bundle is a tombstone, not a bundle", () => {
    const tomb = { ...ready, bundle: { kept: false, sha256: bundleSha, bytes: bundleBytes.length, evictedAtMs: 5000 } };
    const view = parseExecutionView(tomb);
    expect(view.ok).toBe(true);
    if (view.ok) expect(bundleFromView(view.value, expected)).toEqual({ ok: false, reason: "bundle_evicted" });
  });

  it("Router binding (6.3): status, attest result and digest together, both modes", () => {
    const good = { paymentId: PAYMENT_ID, status: "delivered_private", attest: { bundleSha256: bundleSha, result: "delivered_private" } };
    const exp = { paymentId: PAYMENT_ID, bundleBytes, gatewaySha256: bundleSha };
    expect(routerBundleBound(good, exp)).toEqual({ ok: true, value: { attestedBundleSha256: bundleSha } });
    const unbound = { ok: false, reason: "router_bundle_unbound" };
    expect(routerBundleBound({ ...good, status: "attesting" }, exp)).toEqual(unbound);
    expect(routerBundleBound({ ...good, attest: { ...good.attest, result: "unknown" } }, exp)).toEqual(unbound);
    expect(routerBundleBound({ ...good, paymentId: "other" }, exp)).toEqual(unbound);
    expect(routerBundleBound({ ...good, attest: undefined }, exp)).toEqual(unbound);
    // A representation-only change (whitespace) changes the digest, so it is unbound.
    expect(routerBundleBound(good, { ...exp, bundleBytes: Buffer.from(`${bundleBytes.toString()} `) })).toEqual(unbound);
    expect(routerBundleBound(good, { ...exp, gatewaySha256: "0".repeat(64) })).toEqual(unbound);
    expect(sha256Hex(bundleBytes)).toBe(bundleSha);
  });
});

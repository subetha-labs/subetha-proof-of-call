/**
 * Lane R2 of variant D (specs/delegated-d.md DH-11): the child section of the task verdict, quote matching that cites
 * `(childTaskId, callNumber)`, the report's child section and the read-only audit of the child graph. The requester's
 * files are built directly from the frozen formats (packages/protocol/src/delegated.ts); no network.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import {
  acceptanceText,
  AGENT_ANSWER_VERSION,
  answerSha256,
  answerText,
  answerTextFor,
  CHILD_RESULT_VERSION,
  childMandateOf,
  childMandateSha256,
  childResultSha256,
  claimsSha256,
  delegatedClaimsSha256,
  delegatedSuppliedSha256,
  hireActionSha256,
  parseMandate,
  sha256Hex,
  suppliedSha256,
  suppliedTextOf,
  TREE_EVENT_VERSION,
  type Budget,
  type ChildResult,
  type HireAction,
  type HireBinding,
  type TaskBody,
  type TreeNode,
} from "../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { auditDelegated } from "../../agents/requester/src/audit-children.js";
import { hireRefusedText } from "../../agents/requester/src/child-runner.js";
import { decideDelegatedTaskVerdict, isDelegatedVerdict, parseDelegatedAgentAnswer, readTreeJournal } from "../../agents/requester/src/child-verdict.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { loadMandate } from "../../agents/requester/src/plan-call.js";
import { renderTaskReport } from "../../agents/requester/src/task-report.js";
import { decideTaskVerdict, recordedCalls } from "../../agents/requester/src/task-verdict.js";
import { CANARY, fakeLab } from "../fakes.js";
import { mandateDoc } from "../helpers.js";

const ROOT = "task-1";
const API = "eth-price";
const HOST = "api.example.com";
const PATH = "/v1/price";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const CHILD_NAME = "worker-01.subetha-agents.eth";
const TOP_NAME = "research.subetha-agents.eth";
const TOTAL = "11000";
const sha = (value: string | Buffer): string => sha256Hex(value);
const at = "2026-12-05T00:00:00.000Z";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function jsonl(file: string, lines: readonly unknown[]): void {
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
}

function binding(taskId: string, ensName: string, requester: string): HireBinding {
  return { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName, ensBlock: "7123456", endpoint: "https://worker.example.com/mcp", requester, taskId, mandateSha256: "aa".repeat(32), nonce: "00112233445566778899aabbccddeeff", expiresAtMs: 1767225600000 };
}
function taskBody(taskId: string, instruction: string): TaskBody {
  return { taskId, instruction, apis: [{ id: API, description: "Reference ETH price in USDC" }], maxCalls: 2 };
}

/** One verified call's evidence in `home/calls/<n>`, as plan-call and verify leave it (local transport). */
function writeCall(home: string, taskId: string, callNumber: number, ids: { orderId: string; paymentId: string; quoteId: string }): { intentSha256: string; bundleSha256: string } {
  const dir = privateDir(path.join(home, "calls", String(callNumber)));
  const intent = JSON.stringify({ intent: `${taskId}-${callNumber}` });
  const intentSha256 = sha(intent);
  const bundle = JSON.stringify({ public: { order_id: ids.orderId }, proof: "aa" });
  const bundleSha256 = sha(bundle);
  writeFileSync(path.join(dir, "intent.json"), intent);
  writeFileSync(path.join(dir, "bundle.json"), bundle);
  writePrivateJson(path.join(dir, "call.json"), {
    version: "subetha-call-v1",
    taskId,
    callNumber,
    orderId: ids.orderId,
    random16Hex: "ab".repeat(16),
    requestId: `req-${callNumber}`,
    api: { method: "GET", host: HOST, port: 443, path: PATH },
    intentSha256,
    quoteId: ids.quoteId,
    paymentId: ids.paymentId,
    tls: { mode: "proxy", trust: "mozilla" },
    amounts: { total: TOTAL, upstream: "10000", routerFee: "1000", asset: USDC, network: "eip155:84532" },
  });
  writePrivateJson(path.join(dir, "status.json"), {
    paymentId: ids.paymentId,
    status: "delivered_private",
    source: { txRef: `0x${"11".repeat(32)}` },
    destination: { txRef: `0x${"22".repeat(32)}` },
    private: {
      intentSha256,
      tls: { mode: "proxy" },
      verifier: { target: { host: HOST, port: 443, path: PATH }, serverName: HOST, requestLine: `GET ${PATH} HTTP/1.1`, statusLine: "HTTP/1.1 200 OK" },
      proof: { delivery: true },
      outbound: { receiptSha256: "ab".repeat(32) },
      attest: { bundleSha256, result: "delivered_private" },
    },
  });
  writePrivateJson(path.join(dir, "release.json"), { intent_sha256: intentSha256 });
  writePrivateJson(path.join(dir, "order_final.json"), { order_id: ids.orderId });
  writePrivateJson(path.join(dir, "record.json"), { record: 1 });
  writePrivateJson(path.join(privateDir(path.join(dir, "keys")), "secret.json"), { sk: "test" });
  writeFileSync(path.join(dir, "response.bin"), CANARY.response);
  writePrivateJson(path.join(dir, "verdict.json"), {
    taskId,
    callNumber,
    orderId: ids.orderId,
    paymentId: ids.paymentId,
    verified: true,
    unverifiedReason: null,
    proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true },
    local: { responseSha256: sha(CANARY.response) },
    router: { inboundTxRef: `0x${"11".repeat(32)}`, outboundTxRef: `0x${"22".repeat(32)}` },
  });
  return { intentSha256, bundleSha256 };
}

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly childId: string;
  readonly childHome: string;
  readonly action: HireAction;
  readonly refusedAction: HireAction;
}

/**
 * A finished delegated root task: W1 (`research...`) hired W2 (`worker-01...`) at seq 1, W2 made one verified call,
 * W1's second hire (seq 2) was refused, and W1's answer cites the child call. `saveVerdict: false` leaves no verdict.
 */
async function delegatedHome(options: { readonly unresolved?: boolean } = {}): Promise<Fixture> {
  const root = mkdtempSync(path.join(os.tmpdir(), "poc-delegated-r2-"));
  dirs.push(root);
  const home = privateDir(path.join(root, "requester"));
  const requester = privateKeyToAccount(generatePrivateKey()).address;
  const w1 = privateKeyToAccount(generatePrivateKey());
  const w2 = privateKeyToAccount(generatePrivateKey());

  const rootMandate = parseMandate(mandateDoc({ taskId: ROOT }));
  if (!rootMandate.ok) throw new Error(rootMandate.reason);
  writePrivateJson(path.join(home, "mandate.json"), rootMandate.value);
  jsonl(path.join(home, "ledger.jsonl"), [{ type: "mandate_created", taskId: ROOT, at }]);

  const rootBudget: Budget = { total: "30000", perCall: "12000", maxCalls: 3, expiresAtMs: 601_000 };
  const rootNode: TreeNode = { taskId: ROOT, parentTaskId: null, depth: 0, maxDepth: 1, maxChildren: 2, apiIds: [API], budget: rootBudget };
  const childBudget: Budget = { total: "20000", perCall: "12000", maxCalls: 2, expiresAtMs: 500_000 };
  const action: HireAction = { kind: "hire", seq: 1, ensName: CHILD_NAME, instruction: "Find the ETH price in USDC.", apiIds: [API], budget: childBudget, maxDepth: 0 };
  const refusedAction: HireAction = { ...action, seq: 2, ensName: "worker-09.subetha-agents.eth" };
  const childMandate = childMandateOf(action, { rootTaskId: ROOT, taskId: ROOT, depth: 0 });
  const childId = childMandate.childTaskId;
  const childNode: TreeNode = { taskId: childId, parentTaskId: ROOT, depth: 1, maxDepth: 1, maxChildren: 0, apiIds: [API], budget: childBudget };
  const childHome = privateDir(path.join(privateDir(path.join(home, "children")), childId));
  writePrivateJson(path.join(childHome, "child-mandate.json"), childMandate);
  const childHomeMandate = parseMandate(mandateDoc({ taskId: childId, totalMax: "20000", perCallMaxTotal: "12000", maxCalls: 2, expiresAtMs: 500_000 }));
  if (!childHomeMandate.ok) throw new Error(childHomeMandate.reason);
  writePrivateJson(path.join(childHome, "mandate.json"), childHomeMandate.value);

  // W2's one call, R's records of it.
  const ids = { orderId: `${"0".repeat(32)}${"cd".repeat(16)}`, paymentId: "pay-child-1", quoteId: "quote-child-1" };
  const evidence = options.unresolved === true ? undefined : writeCall(childHome, childId, 1, ids);
  jsonl(
    path.join(childHome, "ledger.jsonl"),
    evidence === undefined
      ? [{ type: "mandate_created", taskId: childId, at }]
      : [
          { type: "mandate_created", taskId: childId, at },
          { type: "call_reserved", callNumber: 1, orderId: ids.orderId, intentSha256: evidence.intentSha256, quoteId: ids.quoteId, paymentId: ids.paymentId, total: TOTAL, upstream: "10000", routerFee: "1000", at },
          { type: "call_verdict", callNumber: 1, orderId: ids.orderId, verified: true, at },
        ],
  );

  // W2's hire record and signatures (R's own record of the child hire).
  const childAcceptance = acceptanceText(binding(childId, CHILD_NAME, requester), taskBody(childId, action.instruction));
  const childText = suppliedTextOf(Buffer.from(CANARY.response));
  const childSupplied = evidence === undefined ? [] : [{ seq: 1, outcome: "verified" as const, callNumber: 1, text: childText, textSha256: sha(childText) }];
  const childAnswer = "ETH is 3120.55 USDC.";
  const childClaims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
  const childEntries = childSupplied.map(({ text: _t, ...entry }) => entry);
  const childSignature = await w2.signMessage({ message: answerTextFor(childAcceptance, { taskId: childId, answer: childAnswer, claims: childClaims }, childEntries) });
  if (options.unresolved !== true) {
    writePrivateJson(path.join(childHome, "hire-input.json"), { version: "subetha-hire-input-v1", hire: binding(childId, CHILD_NAME, requester), task: taskBody(childId, action.instruction), taskSecret: "ab".repeat(32), apis: [], requests: 1, ended: "done" });
    writePrivateJson(path.join(childHome, "hire.json"), {
      version: "subetha-hire-v1",
      taskId: childId,
      worker: { kind: "ens", ensName: CHILD_NAME, chainId: 11155111, address: w2.address, blockNumber: "7123456", blockHash: `0x${"33".repeat(32)}`, agentContext: "", endpoints: { mcp: "https://worker.example.com/mcp" }, pinnedAddress: "127.0.0.1" },
      acceptance: { text: childAcceptance, signature: await w2.signMessage({ message: childAcceptance }), valid: true },
      seqs: [],
      supplied: childSupplied,
      result: { answerSha256: answerSha256(childAnswer), claimsSha256: claimsSha256(childClaims), signature: childSignature, valid: true },
    });
  }
  const childResult: ChildResult =
    evidence === undefined
      ? { version: CHILD_RESULT_VERSION, rootTaskId: ROOT, parentTaskId: ROOT, parentSeq: 1, actionSha256: childMandate.actionSha256, childTaskId: childId, childMandateSha256: childMandateSha256(childMandate), worker: { ensName: CHILD_NAME, address: null, block: null }, status: "no_answer", acceptanceSha256: null, acceptanceValid: false, answer: null, claims: [], answerSignature: null, answerSignatureValid: false, suppliedSha256: suppliedSha256([]), calls: [], reason: "child_unresolved" }
      : {
          version: CHILD_RESULT_VERSION,
          rootTaskId: ROOT,
          parentTaskId: ROOT,
          parentSeq: 1,
          actionSha256: childMandate.actionSha256,
          childTaskId: childId,
          childMandateSha256: childMandateSha256(childMandate),
          worker: { ensName: CHILD_NAME, address: w2.address, block: "7123456" },
          status: "answered",
          acceptanceSha256: sha(childAcceptance),
          acceptanceValid: true,
          answer: childAnswer,
          claims: childClaims,
          answerSignature: childSignature,
          answerSignatureValid: true,
          suppliedSha256: suppliedSha256(childEntries),
          calls: [{ callNumber: 1, outcome: "verified", proofBy: "requester", paymentId: ids.paymentId, bundleSha256: evidence.bundleSha256, textSha256: sha(childText) }],
          reason: null,
        };
  writePrivateJson(path.join(childHome, "child-result.json"), childResult);
  const resultSha = childResultSha256(childResult);

  // The journal.
  const v = TREE_EVENT_VERSION;
  jsonl(path.join(home, "tree.jsonl"), [
    { type: "tree_root", v, node: rootNode, at },
    { type: "child_bound", v, parentTaskId: ROOT, seq: 1, actionSha256: hireActionSha256(action), childMandateSha256: childMandateSha256(childMandate), node: childNode, at },
    { type: "child_refused", v, parentTaskId: ROOT, seq: 2, actionSha256: hireActionSha256(refusedAction), reason: "hire_worker_not_allowed", at },
    ...(evidence === undefined ? [] : [{ type: "tree_reserved", v, path: [ROOT, childId], seq: 1, callNumber: 1, apiId: API, orderId: ids.orderId, intentSha256: evidence.intentSha256, quoteId: ids.quoteId, paymentId: ids.paymentId, total: TOTAL, at }]),
    { type: "child_ended", v, childTaskId: childId, status: childResult.status, childResultSha256: resultSha, at },
  ]);

  // R's records of W1's hire seqs.
  // Exactly the fixed text R's writer supplies (the audit rebuilds the whole refusal payload from the journal).
  const refusalText = hireRefusedText("hire_worker_not_allowed");
  const childPayload = { taskId: ROOT, taskSecret: "cd".repeat(32), seq: 1, outcome: "child_result", child: childResult, childSha256: resultSha };
  const refusalPayload = { taskId: ROOT, taskSecret: "cd".repeat(32), seq: 2, outcome: "refused", text: refusalText, textSha256: sha(refusalText), reason: "hire_worker_not_allowed" };
  writePrivateJson(path.join(home, "hire-seqs.json"), {
    version: "subetha-hire-seqs-v1",
    taskId: ROOT,
    seqs: [
      {
        seq: 1,
        action,
        history: [
          { state: "received", actionSha256: hireActionSha256(action), at },
          { state: "bound", childTaskId: childId, childMandateSha256: childMandateSha256(childMandate), at },
          { state: "child_started", resolved: evidence !== undefined, at },
          { state: "child_ended", childResultSha256: resultSha, at },
          { state: "supplying", payload: childPayload, at },
          { state: "supplied", outcome: "child_result", textSha256: resultSha, at },
        ],
      },
      {
        seq: 2,
        action: refusedAction,
        history: [
          { state: "received", actionSha256: hireActionSha256(refusedAction), at },
          { state: "refused", reason: "hire_worker_not_allowed", at },
          { state: "supplying", payload: refusalPayload, at },
          { state: "supplied", outcome: "refused", textSha256: sha(refusalText), at },
        ],
      },
    ],
  });

  // W1's hire record, its delegated answer and signature.
  const rootAcceptance = acceptanceText(binding(ROOT, TOP_NAME, requester), taskBody(ROOT, "What is the ETH price?"));
  const rootAnswer = "ETH is 3120.55 USDC, according to the sub-worker's verified call.";
  const rootClaims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId: childId }];
  const entries = [
    { seq: 1, outcome: "child_result" as const, textSha256: resultSha },
    { seq: 2, outcome: "refused" as const, textSha256: sha(refusalText) },
  ];
  const rootSigned = answerText({ acceptanceSha256: sha(rootAcceptance), taskId: ROOT, answerSha256: answerSha256(rootAnswer), claimsSha256: delegatedClaimsSha256(rootClaims), suppliedSha256: delegatedSuppliedSha256(entries) });
  writePrivateJson(path.join(home, "hire-input.json"), { version: "subetha-hire-input-v1", hire: binding(ROOT, TOP_NAME, requester), task: taskBody(ROOT, "What is the ETH price?"), taskSecret: "cd".repeat(32), apis: [], requests: 2, ended: "done" });
  writePrivateJson(path.join(home, "hire.json"), {
    version: "subetha-hire-v1",
    taskId: ROOT,
    worker: { kind: "ens", ensName: TOP_NAME, chainId: 11155111, address: w1.address, blockNumber: "7123456", blockHash: `0x${"44".repeat(32)}`, agentContext: "", endpoints: { mcp: "https://worker.example.com/mcp" }, pinnedAddress: "127.0.0.1" },
    acceptance: { text: rootAcceptance, signature: await w1.signMessage({ message: rootAcceptance }), valid: true },
    seqs: [],
    supplied: [],
    result: { answerSha256: answerSha256(rootAnswer), claimsSha256: delegatedClaimsSha256(rootClaims), signature: await w1.signMessage({ message: rootSigned }), valid: true },
  });
  writePrivateJson(path.join(home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: ROOT, answer: rootAnswer, claims: rootClaims });
  saveVerdict(home);
  return { root, home, childId, childHome, action, refusedAction };
}

function verdictOf(home: string) {
  const mandate = loadMandate(home)!;
  const ledger = readLedger(path.join(home, "ledger.jsonl"));
  const answer = parseDelegatedAgentAnswer(JSON.parse(readFileSync(path.join(home, "worker-answer.json"), "utf8")));
  if (!answer.ok) throw new Error(answer.reason);
  return decideDelegatedTaskVerdict({ mandate, ledger, calls: recordedCalls(home, ledger), answer: answer.value, rootHome: home });
}
function saveVerdict(home: string): void {
  writePrivateJson(path.join(home, "task-verdict.json"), verdictOf(home));
}
function editJson(file: string, edit: (value: Record<string, unknown>) => Record<string, unknown>): void {
  writePrivateJson(file, edit(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>));
}
async function audit(home: string) {
  const result = await auditDelegated({ lab: fakeLab() }, { home });
  if (!result.ok) throw new Error(result.reason);
  return result.report;
}
const allDisagreements = (report: Awaited<ReturnType<typeof audit>>): string[] => [
  ...report.tree.disagreements,
  ...report.hireSeqs.disagreements,
  ...report.root.disagreements,
  ...report.root.calls.flatMap((call) => call.disagreements),
  ...report.children.flatMap((child) => [...child.disagreements, ...child.calls.flatMap((call) => call.disagreements)]),
];

describe("task verdict: child section and quotes citing a child call", () => {
  it("lists the child with its snapshot, attribution, calls and budget, and backs W1's claim from R's child call", async () => {
    const fixture = await delegatedHome();
    const verdict = verdictOf(fixture.home);
    expect(isDelegatedVerdict(verdict)).toBe(true);
    const section = verdict.delegated;
    expect(section.problems).toEqual([]);
    expect(section.children).toHaveLength(1);
    const child = section.children[0]!;
    expect(child.childTaskId).toBe(fixture.childId);
    expect(child.ensName).toBe(CHILD_NAME);
    expect(child.snapshot).toMatchObject({ block: "7123456", blockHash: `0x${"33".repeat(32)}` });
    expect(child.status).toBe("answered");
    expect(child.attribution).toEqual({ acceptanceValid: true, answerSignatureValid: true });
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0]).toMatchObject({ callNumber: 1, verified: true, paymentId: "pay-child-1", total: TOTAL, inboundTxRef: `0x${"11".repeat(32)}`, outboundTxRef: `0x${"22".repeat(32)}` });
    expect(child.claims[0]).toMatchObject({ quote: "3120.55", status: "backed" });
    expect(child.budget).toEqual({ caps: fixture.action.budget, used: { consumed: TOTAL, calls: 1 } });
    expect(child.problems).toEqual([]);
    expect(section.tree?.nodes.find((node) => node.taskId === ROOT)?.used).toEqual({ consumed: TOTAL, calls: 1, children: 1 });
    expect(section.refusedHires).toEqual([{ parentTaskId: ROOT, seq: 2, reason: "hire_worker_not_allowed" }]);
    // W1's claim cites (childTaskId, 1): checked against R's decrypted child response, like an own call.
    expect(verdict.claims).toHaveLength(1);
    expect(verdict.claims[0]).toMatchObject({ status: "backed", childTaskId: fixture.childId, where: ["data.priceUsdcPerWeth"] });
    expect(verdict.summary).toMatchObject({ paidCalls: 0, claims: 1, backedClaims: 1, quotes: "all_matched" });
    expect(verdict.unbackedNumbers).toEqual([]);
  });

  it("a claim citing an unknown child call, an unknown child, or the root's own call number is not backed", async () => {
    const fixture = await delegatedHome();
    const mandate = loadMandate(fixture.home)!;
    const ledger = readLedger(path.join(fixture.home, "ledger.jsonl"));
    const claims = [
      { text: "ETH is 3120.55 USDC", callNumber: 2, quote: "3120.55", childTaskId: fixture.childId },
      { text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId: `c-${"0".repeat(32)}` },
      { text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" },
    ];
    const verdict = decideDelegatedTaskVerdict({ mandate, ledger, calls: [], answer: { version: AGENT_ANSWER_VERSION, taskId: ROOT, answer: "ETH is 3120.55 USDC.", claims }, rootHome: fixture.home });
    expect(verdict.claims.map((claim) => claim.status)).toEqual(["call_unknown", "call_unknown", "call_unknown"]);
    // Without the child map (the default path) a child citation is unknown, and no child section is added.
    const plain = decideTaskVerdict({ mandate, ledger, calls: [], answer: { version: AGENT_ANSWER_VERSION, taskId: ROOT, answer: "x", claims: [claims[0]!] } });
    expect(plain.claims[0]!.status).toBe("call_unknown");
    expect("delegated" in plain).toBe(false);
  });

  it("an unresolved child has no identity, no calls and the child_unresolved reason", async () => {
    const fixture = await delegatedHome({ unresolved: true });
    const child = verdictOf(fixture.home).delegated.children[0]!;
    expect(child).toMatchObject({ snapshot: null, status: "no_answer", reason: "child_unresolved", calls: [], attribution: { acceptanceValid: false, answerSignatureValid: false } });
    expect(child.problems).toEqual([]);
  });

  it("reports a damaged journal or a child result that differs from the journal instead of guessing", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.childHome, "child-result.json"), (value) => ({ ...value, answer: "ETH is 1 USDC." }));
    expect(verdictOf(fixture.home).delegated.children[0]!.problems).toContain("child_result_differs_from_journal");
    appendFileSync(path.join(fixture.home, "tree.jsonl"), "{not json\n");
    const broken = verdictOf(fixture.home).delegated;
    expect(broken.tree).toBeNull();
    expect(broken.problems).toEqual(["tree_journal_line_6"]);
    expect(readTreeJournal(fixture.home).ok).toBe(false);
  });

  it("parses a delegated answer strictly", () => {
    const base = { version: AGENT_ANSWER_VERSION, taskId: ROOT, answer: "x" };
    expect(parseDelegatedAgentAnswer({ ...base, claims: [{ text: "a 123", callNumber: 1, quote: "123", childTaskId: `c-${"a".repeat(32)}` }] }).ok).toBe(true);
    expect(parseDelegatedAgentAnswer({ ...base, claims: [{ text: "a 123", callNumber: 1, quote: "123", childTaskId: "../x" }] }).ok).toBe(false);
    expect(parseDelegatedAgentAnswer({ ...base, claims: [{ text: "a 123", callNumber: 1, quote: "123", extra: 1 }] }).ok).toBe(false);
  });
});

describe("task report: child section", () => {
  it("shows each sub-worker, its signatures as attribution only, its calls and the budget tree, escaped", async () => {
    const fixture = await delegatedHome();
    const verdict = verdictOf(fixture.home);
    const child = verdict.delegated.children[0]!;
    const hostile = { ...verdict, delegated: { ...verdict.delegated, children: [{ ...child, answer: { present: true, text: '<script>alert(1)</script>' } }] } };
    const html = renderTaskReport({ mandate: loadMandate(fixture.home)!, verdict: hostile, instruction: "What is the ETH price?", trace: [] });
    expect(html).toContain("Sub-workers the requester hired");
    expect(html).toContain(CHILD_NAME);
    expect(html).toContain("ACCEPTANCE SIGNATURE VALID · ATTRIBUTION ONLY");
    expect(html).toContain("ANSWER SIGNATURE VALID · ATTRIBUTION ONLY");
    expect(html).toContain(`in the response of call 1 of sub-worker <code>${CHILD_NAME}</code>`);
    expect(html).toContain("hire_worker_not_allowed");
    expect(html).toContain("Budget tree");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("leaves a verdict without a child section unchanged", async () => {
    const fixture = await delegatedHome();
    const mandate = loadMandate(fixture.home)!;
    const plain = decideTaskVerdict({ mandate, ledger: [], calls: [] });
    const html = renderTaskReport({ mandate, verdict: plain, instruction: "x", trace: [] });
    expect(html).not.toContain("Sub-worker");
    expect(html).not.toContain("sub-worker");
  });
});

describe("audit of the child graph", () => {
  it("finds no disagreement in consistent records and re-verifies every signature and call", async () => {
    const fixture = await delegatedHome();
    const report = await audit(fixture.home);
    expect(allDisagreements(report)).toEqual([]);
    expect(report.disagreements).toBe(0);
    expect(report.tree).toMatchObject({ ok: true, nodes: 2, reservations: 1, interrupted: [] });
    expect(report.children[0]).toMatchObject({ childTaskId: fixture.childId, status: "answered", acceptanceValid: true, answerSignatureValid: true });
    expect(report.children[0]!.calls[0]).toMatchObject({ callNumber: 1, derivedVerified: true });
    expect(report.root.answerSignatureValid).toBe(true);
    expect(report.root.quotesRecomputed).toBe("all_matched");
    expect(JSON.parse(readFileSync(path.join(fixture.home, "audit-delegated.json"), "utf8"))).toMatchObject({ disagreements: 0 });
  });

  it("an unresolved child audits clean and has nothing to verify", async () => {
    const fixture = await delegatedHome({ unresolved: true });
    const report = await audit(fixture.home);
    expect(allDisagreements(report)).toEqual([]);
    expect(report.children[0]).toMatchObject({ acceptanceValid: null, answerSignatureValid: null, calls: [] });
  });

  it("reports a child result that was changed after the journal recorded its digest", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.childHome, "child-result.json"), (value) => ({ ...value, answer: "ETH is 9999.99 USDC." }));
    const codes = allDisagreements(await audit(fixture.home));
    expect(codes).toContain("child_result_differs_from_journal");
    expect(codes).toContain("child_answer_validity_differs");
    expect(codes).toContain("hire_seq_child_supply_differs:1");
  });

  it("reports a child's saved response that differs from a fresh decryption", async () => {
    const fixture = await delegatedHome();
    writeFileSync(path.join(fixture.childHome, "calls", "1", "response.bin"), '{"data":{"priceUsdcPerWeth":"1.00"}}');
    const codes = allDisagreements(await audit(fixture.home));
    expect(codes).toContain("saved_response_differs");
  });

  it("reconciles the journal with every node's ledger (DB-7)", async () => {
    const fixture = await delegatedHome();
    const ledgerFile = path.join(fixture.childHome, "ledger.jsonl");
    const original = readFileSync(ledgerFile, "utf8");
    writeFileSync(ledgerFile, original.replace('"paymentId":"pay-child-1"', '"paymentId":"pay-other"'));
    expect(allDisagreements(await audit(fixture.home))).toContain(`tree_ledger_reservation_differs:${fixture.childId}:1`);

    // A journal reservation with no ledger line: an interrupted call (nothing signed), reported but not a disagreement.
    writeFileSync(ledgerFile, original.split("\n").filter((line) => !line.includes('"call_')).join("\n"));
    const interrupted = await audit(fixture.home);
    expect(interrupted.tree.interrupted).toEqual([`${fixture.childId}#1`]);
    expect(interrupted.tree.disagreements).toEqual([]);

    // A ledger reservation with no journal line cannot happen in delegated mode.
    writeFileSync(ledgerFile, original);
    const treeFile = path.join(fixture.home, "tree.jsonl");
    writeFileSync(treeFile, readFileSync(treeFile, "utf8").split("\n").filter((line) => !line.includes('"tree_reserved"')).join("\n"));
    expect(allDisagreements(await audit(fixture.home))).toContain(`ledger_reservation_without_tree_line:${fixture.childId}:1`);
  });

  it("reports hire-seq records that disagree with the journal", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "hire-seqs.json"), (value) => {
      const seqs = value["seqs"] as { history: Record<string, unknown>[] }[];
      seqs[0]!.history[1] = { ...seqs[0]!.history[1], childMandateSha256: "00".repeat(32) };
      seqs[1]!.history[1] = { ...seqs[1]!.history[1], reason: "hire_children" };
      return value;
    });
    const codes = allDisagreements(await audit(fixture.home));
    expect(codes).toContain("hire_seq_mandate_digest_differs:1");
    expect(codes).toContain("hire_seq_refusal_differs_from_journal:2");
  });

  it("reports a journal the writer could not have produced", async () => {
    const fixture = await delegatedHome();
    const treeFile = path.join(fixture.home, "tree.jsonl");
    // The child's budget made wider than the root's.
    writeFileSync(treeFile, readFileSync(treeFile, "utf8").replace('"total":"20000"', '"total":"90000"'));
    const report = await audit(fixture.home);
    expect(report.tree.ok).toBe(false);
    expect(report.tree.disagreements[0]).toMatch(/^tree_journal:tree_journal_inconsistent:/);
    expect(report.disagreements).toBeGreaterThan(0);
  });

  it("reports a saved verdict whose child-cited claim differs from the recomputed one", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "task-verdict.json"), (value) => {
      const claims = value["claims"] as Record<string, unknown>[];
      claims[0] = { ...claims[0], status: "quote_not_in_response", where: [] };
      return value;
    });
    const codes = allDisagreements(await audit(fixture.home));
    expect(codes).toEqual(["claim_differs:1"]);
  });

  it("reports W1's signature when its claims were changed after signing", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "worker-answer.json"), (value) => ({ ...value, claims: [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }] }));
    const report = await audit(fixture.home);
    expect(report.root.answerSignatureValid).toBe(false);
    expect(report.root.disagreements).toContain("answer_validity_differs");
    expect(report.root.disagreements).toContain("claims_digest_differs");
  });

  it("hashes the persisted child supply payload itself, not only the child file", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "hire-seqs.json"), (value) => {
      const seqs = value["seqs"] as { history: Record<string, unknown>[] }[];
      const supplying = seqs[0]!.history[4]!;
      const payload = supplying["payload"] as Record<string, unknown>;
      seqs[0]!.history[4] = { ...supplying, payload: { ...payload, child: { ...(payload["child"] as Record<string, unknown>), answer: "ETH is 1 USDC." } } };
      return value;
    });
    const report = await audit(fixture.home);
    expect(report.hireSeqs.disagreements).toContain("hire_seq_supply_payload_invalid:1");
    expect(report.root.answerSignatureValid).toBe(false);
    expect(report.root.disagreements).toContain("answer_validity_differs");
  });

  it("reports malformed hire records instead of rejecting the audit", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.childHome, "hire.json"), (value) => ({ ...value, supplied: [null], acceptance: null }));
    editJson(path.join(fixture.home, "hire.json"), (value) => ({ ...value, supplied: [null] }));
    const report = await audit(fixture.home);
    expect(report.children[0]!.disagreements).toContain("child_hire_record_malformed");
    expect(report.children[0]!.calls[0]!.derivedVerified).toBe(true);
    expect(report.root.disagreements).toContain("hire_record_malformed");
  });

  it("compares every field of the saved child section and both directions of membership", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "task-verdict.json"), (value) => {
      const delegated = value["delegated"] as { children: Record<string, unknown>[] };
      const child = delegated.children[0]!;
      delegated.children[0] = { ...child, snapshot: { address: "0x0000000000000000000000000000000000000001", block: "1" } };
      delegated.children.push({ ...child, childTaskId: `c-${"f".repeat(32)}` });
      return value;
    });
    const codes = (await audit(fixture.home)).root.disagreements;
    expect(codes).toContain(`child_section_differs:${fixture.childId}`);
    expect(codes).toContain("child_section_unknown_child");
  });

  it("reports a refused hire whose recorded action was replaced, and a malformed history", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "hire-seqs.json"), (value) => {
      const seqs = value["seqs"] as { action: HireAction; history: Record<string, unknown>[] }[];
      const other: HireAction = { ...fixture.refusedAction, instruction: "Something else entirely." };
      seqs[1]!.action = other;
      seqs[1]!.history[0] = { state: "received", actionSha256: hireActionSha256(other), at };
      seqs[0]!.history.push({ state: "bogus", at });
      return value;
    });
    const codes = (await audit(fixture.home)).hireSeqs.disagreements;
    expect(codes).toContain("hire_seq_action_differs_from_journal:2");
    expect(codes).toContain("hire_seq_history_invalid:1");
  });

  it("requires a one-to-one match between journal and ledger reservations", async () => {
    const fixture = await delegatedHome();
    const ledgerFile = path.join(fixture.childHome, "ledger.jsonl");
    const reserved = readFileSync(ledgerFile, "utf8").split("\n").find((line) => line.includes('"call_reserved"'))!;
    appendFileSync(ledgerFile, `${reserved}\n`);
    const codes = (await audit(fixture.home)).children[0]!.disagreements;
    expect(codes).toContain(`ledger_duplicate_call_number:${fixture.childId}:1`);
    expect(codes).toContain(`ledger_duplicate_order_id:${fixture.childId}:1`);
  });

  it("reports a duplicated child row in the saved section", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.home, "task-verdict.json"), (value) => {
      const delegated = value["delegated"] as { children: Record<string, unknown>[] };
      delegated.children.push({ ...delegated.children[0]!, attribution: { acceptanceValid: false, answerSignatureValid: false } });
      return value;
    });
    const codes = (await audit(fixture.home)).root.disagreements;
    expect(codes).toContain("child_section_duplicate_child");
    expect(codes).toContain("child_section_count_differs");
  });

  it("validates each history state's fields and its transitions", async () => {
    const cases: ((history: Record<string, unknown>[]) => void)[] = [
      (history) => history.splice(2, 1), // child_started removed
      (history) => (history[2] = { ...history[2], resolved: "yes" }),
      (history) => history.splice(2, 0, { ...history[1] }), // a second bound
      (history) => (history[3] = { ...history[3], extra: 1 }),
    ];
    for (const change of cases) {
      const fixture = await delegatedHome();
      editJson(path.join(fixture.home, "hire-seqs.json"), (value) => {
        change((value["seqs"] as { history: Record<string, unknown>[] }[])[0]!.history);
        return value;
      });
      expect((await audit(fixture.home)).hireSeqs.disagreements).toContain("hire_seq_history_invalid:1");
    }
  });

  it("reconciles the child hire record's result digests and validity", async () => {
    const fixture = await delegatedHome();
    editJson(path.join(fixture.childHome, "hire.json"), (value) => ({ ...value, result: { ...(value["result"] as Record<string, unknown>), claimsSha256: "00".repeat(32), valid: false } }));
    const codes = (await audit(fixture.home)).children[0]!.disagreements;
    expect(codes).toContain("child_answer_digest_differs_from_hire_record");
    expect(codes).toContain("child_answer_validity_differs_from_hire_record");
  });

  it("re-verifies a running child's acceptance from R's hire record", async () => {
    const fixture = await delegatedHome();
    const treeFile = path.join(fixture.home, "tree.jsonl");
    writeFileSync(treeFile, readFileSync(treeFile, "utf8").split("\n").filter((line) => !line.includes('"child_ended"')).join("\n"));
    rmSync(path.join(fixture.childHome, "child-result.json"));
    editJson(path.join(fixture.childHome, "hire.json"), (value) => ({ ...value, acceptance: { ...(value["acceptance"] as Record<string, unknown>), signature: `0x${"11".repeat(65)}` } }));
    const child = (await audit(fixture.home)).children[0]!;
    expect(child.status).toBe("running");
    expect(child.acceptanceValid).toBe(false);
    expect(child.disagreements).toContain("child_acceptance_validity_differs_from_hire_record");
    expect(child.calls[0]!.derivedVerified).toBe(true);
  });

  it("reports a missing child home and a missing hire-seqs record", async () => {
    const fixture = await delegatedHome();
    rmSync(path.join(fixture.home, "hire-seqs.json"));
    rmSync(fixture.childHome, { recursive: true, force: true });
    mkdirSync(path.join(fixture.home, "children"), { recursive: true });
    const codes = allDisagreements(await audit(fixture.home));
    expect(codes).toContain("child_home_missing");
    expect(codes).toContain("hire_seqs_missing");
  });
});

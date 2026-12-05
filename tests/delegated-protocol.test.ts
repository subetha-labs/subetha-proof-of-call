import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  checkHire,
  checkTreeReservation,
  childMandateOf,
  childMandateSha256,
  childResultSha256,
  childTaskIdOf,
  claimsSha256,
  delegatedClaimsSha256,
  delegatedSuppliedEntryOf,
  delegatedSuppliedSha256,
  deriveOrderId,
  hireActionSha256,
  parseBudget,
  parseChildMandate,
  parseChildResult,
  parseDelegatedAcceptInput,
  parseDelegatedNextAction,
  parseDelegatedSupplyInput,
  parseDelegatedTerms,
  parseDelegatedWorkerResult,
  parseEnsDelegationRecord,
  parseHireAction,
  parseTreeEvent,
  reservationOf,
  suppliedSha256,
  termsSha256,
  treePathOf,
  treeStateOf,
  TREE_EVENT_VERSION,
  type ChildResult,
  type DelegatedTerms,
  type HireAction,
  type TreeEvent,
  type TreeNode,
} from "../packages/protocol/src/index.js";

const NOW = 1_780_000_000_000;
const H = (c: string): string => c.repeat(64);
const ORDER = (n: number): string => `${"0".repeat(32)}${n.toString(16).padStart(32, "0")}`;

const action: HireAction = {
  kind: "hire",
  seq: 2,
  ensName: "worker-01.subetha-agents.eth",
  instruction: "Find the current ETH price and cite the call.",
  apiIds: ["coin-price"],
  budget: { total: "30000", perCall: "15000", maxCalls: 2, expiresAtMs: NOW + 600_000 },
  maxDepth: 0,
};

const rootNode: TreeNode = {
  taskId: "task-root-1",
  parentTaskId: null,
  depth: 0,
  maxDepth: 1,
  maxChildren: 2,
  apiIds: ["coin-price", "weather"],
  budget: { total: "100000", perCall: "20000", maxCalls: 6, expiresAtMs: NOW + 3_600_000 },
};

const terms: DelegatedTerms = {
  version: "subetha-delegated-terms-v1",
  rootTaskId: "task-root-1",
  depth: 0,
  maxDepth: 1,
  maxChildren: 2,
  budget: rootNode.budget,
  childNames: ["worker-01.subetha-agents.eth", "worker-02.subetha-agents.eth"],
};

const ALLOWED = terms.childNames;

function childResult(overrides: Partial<ChildResult> = {}): ChildResult {
  const mandate = childMandateOf(action, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 });
  return {
    version: "subetha-child-result-v1",
    rootTaskId: "task-root-1",
    parentTaskId: "task-root-1",
    parentSeq: 2,
    actionSha256: hireActionSha256(action),
    childTaskId: mandate.childTaskId,
    childMandateSha256: childMandateSha256(mandate),
    worker: { ensName: "worker-01.subetha-agents.eth", address: "0x0000000000000000000000000000000000000001", block: "9000000" },
    status: "answered",
    acceptanceSha256: H("a"),
    acceptanceValid: true,
    answer: "ETH is 3000 USD according to call 1.",
    claims: [{ text: "ETH is 3000 USD", callNumber: 1, quote: "3000" }],
    answerSignature: `0x${"11".repeat(32)}${"22".repeat(32)}1b`,
    answerSignatureValid: true,
    suppliedSha256: H("b"),
    calls: [{ callNumber: 1, outcome: "verified", proofBy: "requester", paymentId: "pay-1", bundleSha256: H("c"), textSha256: H("d") }],
    reason: null,
    ...overrides,
  };
}

function rootEvents(): TreeEvent[] {
  return [{ type: "tree_root", v: TREE_EVENT_VERSION, node: rootNode }];
}
function boundEvents(): TreeEvent[] {
  const mandate = childMandateOf(action, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 });
  const node: TreeNode = { taskId: mandate.childTaskId, parentTaskId: "task-root-1", depth: 1, maxDepth: 1, maxChildren: 0, apiIds: mandate.apiIds, budget: mandate.budget };
  return [...rootEvents(), { type: "child_bound", v: TREE_EVENT_VERSION, parentTaskId: "task-root-1", seq: 2, actionSha256: mandate.actionSha256, childMandateSha256: childMandateSha256(mandate), node }];
}
function reserved(path: string[], n: number, total: string, apiId = "coin-price"): Extract<TreeEvent, { type: "tree_reserved" }> {
  return { type: "tree_reserved", v: TREE_EVENT_VERSION, path, seq: n, callNumber: n, apiId, orderId: ORDER(n), intentSha256: H("e"), quoteId: `q-${n}`, paymentId: `p-${n}`, total };
}

describe("frozen vectors (changing any of these is a protocol change)", () => {
  it("digests", () => {
    const mandate = childMandateOf(action, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 });
    expect(hireActionSha256(action)).toBe("8aa288294282747b55ab244407ccc06e7a1a58477c7ef40b261883322d78a603");
    expect(mandate.childTaskId).toBe("c-7d7e01299938d21960fe18a64dbfaf7b");
    expect(childMandateSha256(mandate)).toBe("331c149a5af4f455f9111aac9181bc6313f430e9d1bfd597679c277f72b98317");
    expect(termsSha256(terms)).toBe("6e8b188c9a753874398cc6d0a83a5577509d53547281cc14f0218f7dd4333c3c");
    expect(childResultSha256(childResult())).toBe("76901a80d7e5c1b48e2cca1c4bb83671a72856b1fd717ac4c2b4e1e1a5af2341");
    expect(delegatedSuppliedSha256([{ seq: 1, outcome: "verified", callNumber: 1, textSha256: H("d") }, { seq: 2, outcome: "child_result", textSha256: H("f") }])).toBe("a341f0596436cc321703b79c26d1973c2e42297da4c64a98dfd1cefb55b0ebf4");
    expect(delegatedClaimsSha256([{ text: "ETH is 3000 USD", callNumber: 1, quote: "3000", childTaskId: mandate.childTaskId }])).toBe("05f9adc46f6bdc780a32adf9499c858e24c2eb3ccd749499aa74105cfb953c3d");
  });

  it("the action digest is sha256 of this exact canonical text (independent check)", () => {
    const text =
      '{"apiIds":["coin-price"],"budget":{"expiresAtMs":1780000600000,"maxCalls":2,"perCall":"15000","total":"30000"},' +
      '"ensName":"worker-01.subetha-agents.eth","instruction":"Find the current ETH price and cite the call.","kind":"hire","maxDepth":0,"seq":2}';
    expect(createHash("sha256").update(text, "utf8").digest("hex")).toBe(hireActionSha256(action));
  });

  it("the child task id follows its documented preimage (independent check)", () => {
    const lp = (b: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
    const preimage = Buffer.concat([lp(Buffer.from("subetha-child-task-v1")), lp(Buffer.from("task-root-1")), lp(Buffer.from("task-root-1")), lp(Buffer.from("2")), lp(Buffer.from(hireActionSha256(action), "hex"))]);
    expect(`c-${createHash("sha256").update(preimage).digest("hex").slice(0, 32)}`).toBe(childTaskIdOf("task-root-1", "task-root-1", 2, hireActionSha256(action)));
  });

  it("child task id is a valid task id and binds orders with today's deriveOrderId", () => {
    const id = childTaskIdOf("task-root-1", "task-root-1", 2, hireActionSha256(action));
    expect(id).toMatch(/^c-[0-9a-f]{32}$/);
    expect(deriveOrderId(id, 1, new Uint8Array(16))).toMatch(/^0{32}[0-9a-f]{32}$/);
    expect(childTaskIdOf("task-root-1", "task-root-1", 3, hireActionSha256(action))).not.toBe(id);
  });

  it("without child rows the delegated digests equal the witness digests", () => {
    const rows = [{ seq: 1, outcome: "verified" as const, callNumber: 1, textSha256: H("d") }, { seq: 2, outcome: "refused" as const }];
    expect(delegatedSuppliedSha256(rows)).toBe(suppliedSha256(rows));
    const claims = [{ text: "ETH is 3000 USD", callNumber: 1, quote: "3000" }];
    expect(delegatedClaimsSha256(claims)).toBe(claimsSha256(claims));
  });
});

describe("parsers", () => {
  it("budget", () => {
    expect(parseBudget(action.budget).ok).toBe(true);
    expect(parseBudget({ ...action.budget, perCall: "30001" })).toEqual({ ok: false, reason: "budget_per_call" });
    expect(parseBudget({ ...action.budget, total: "0" }).ok).toBe(false);
    expect(parseBudget({ ...action.budget, total: "01" }).ok).toBe(false);
    expect(parseBudget({ ...action.budget, maxCalls: 17 }).ok).toBe(false);
    expect(parseBudget({ ...action.budget, extra: 1 }).ok).toBe(false);
  });

  it("hire action and next_action", () => {
    expect(parseHireAction(action)).toEqual({ ok: true, value: action });
    expect(parseDelegatedNextAction(action)).toEqual({ ok: true, value: action });
    expect(parseDelegatedNextAction({ kind: "call", seq: 1, apiId: "coin-price" }).ok).toBe(true);
    expect(parseDelegatedNextAction({ kind: "done" }).ok).toBe(true);
    expect(parseDelegatedNextAction({ kind: "waiting", retryAfterMs: 1000 }).ok).toBe(true);
    expect(parseDelegatedNextAction({ kind: "call", seq: 1, apiId: "coin-price", keyed: {} }).ok).toBe(false);
    expect(parseHireAction({ ...action, apiIds: ["coin-price", "coin-price"] }).ok).toBe(false);
    expect(parseHireAction({ ...action, apiIds: [] }).ok).toBe(false);
    expect(parseHireAction({ ...action, ensName: "Worker.eth" }).ok).toBe(false);
    expect(parseHireAction({ ...action, maxDepth: 2 }).ok).toBe(false);
    expect(parseHireAction({ ...action, instruction: "  " }).ok).toBe(false);
    expect(parseHireAction({ ...action, instruction: "a\u0000b" }).ok).toBe(false);
    expect(parseHireAction({ ...action, url: "https://x" }).ok).toBe(false);
    expect(() => hireActionSha256({ ...action, seq: 0 })).toThrow();
  });

  it("terms and delegated accept input", () => {
    expect(parseDelegatedTerms(terms).ok).toBe(true);
    expect(parseDelegatedTerms({ ...terms, depth: 1 }).ok).toBe(false); // parent missing, and depth == maxDepth with children
    expect(parseDelegatedTerms({ ...terms, maxChildren: 0 }).ok).toBe(false);
    expect(parseDelegatedTerms({ ...terms, maxDepth: 2 }).ok).toBe(false);
    const child: DelegatedTerms = { ...terms, depth: 1, maxChildren: 0, childNames: [], parent: { taskId: "task-root-1", seq: 2, actionSha256: H("a") } };
    expect(parseDelegatedTerms(child).ok).toBe(true);
    expect(parseDelegatedTerms({ ...child, childNames: ["worker-02.subetha-agents.eth"] }).ok).toBe(false);

    const hire = {
      protocol: "subetha-hire-v1",
      ensChainId: 11155111,
      ensName: "research.subetha-agents.eth",
      ensBlock: "9000000",
      endpoint: "https://worker.example.com/mcp",
      requester: "0x0000000000000000000000000000000000000001",
      taskId: "task-root-1",
      mandateSha256: H("1"),
      nonce: "0".repeat(32),
      expiresAtMs: NOW + 60_000,
    };
    const task = { taskId: "task-root-1", instruction: "Research ETH.", apis: [{ id: "coin-price", description: "price" }], maxCalls: 6 };
    const input = { hire, task, taskSecret: H("2"), delegated: terms };
    expect(parseDelegatedAcceptInput(input).ok).toBe(true);
    expect(parseDelegatedAcceptInput({ ...input, delegated: { ...terms, rootTaskId: "other" } })).toEqual({ ok: false, reason: "terms_root" });
    expect(parseDelegatedAcceptInput({ ...input, task: { ...task, maxCalls: 5 } })).toEqual({ ok: false, reason: "terms_budget" });
    expect(parseDelegatedAcceptInput({ hire, task, taskSecret: H("2") }).ok).toBe(false);
  });

  it("child mandate", () => {
    const mandate = childMandateOf(action, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 });
    expect(parseChildMandate(mandate)).toEqual({ ok: true, value: mandate });
    expect(mandate.depth).toBe(1);
    expect(mandate.maxDepth).toBe(1);
    expect(parseChildMandate({ ...mandate, childTaskId: "c-" + "0".repeat(32) })).toEqual({ ok: false, reason: "child_task_id" });
    expect(parseChildMandate({ ...mandate, parentSeq: 3 })).toEqual({ ok: false, reason: "child_task_id" });
    expect(parseChildMandate({ ...mandate, instruction: "changed" })).toEqual({ ok: false, reason: "child_mandate_action" });
    expect(parseChildMandate({ ...mandate, budget: { ...mandate.budget, total: "30001" } })).toEqual({ ok: false, reason: "child_mandate_action" });
    expect(parseChildMandate({ ...mandate, ensName: "worker-02.subetha-agents.eth" })).toEqual({ ok: false, reason: "child_mandate_action" });
    expect(() => childMandateOf({ ...action, maxDepth: 1 }, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 })).toThrow();
  });

  it("child result", () => {
    expect(parseChildResult(childResult()).ok).toBe(true);
    const none = childResult({ status: "no_answer", answer: null, claims: [], answerSignature: null, answerSignatureValid: false, reason: "supply_timeout", calls: [] });
    expect(parseChildResult(none).ok).toBe(true);
    expect(parseChildResult({ ...none, reason: null })).toEqual({ ok: false, reason: "reason_required" });
    // ENS resolution failed after child_bound: no identity is invented.
    const unresolved = { ...none, worker: { ensName: "worker-01.subetha-agents.eth", address: null, block: null }, acceptanceSha256: null, acceptanceValid: false, reason: "child_unresolved" };
    expect(parseChildResult(unresolved).ok).toBe(true);
    expect(childResultSha256(unresolved)).toBe("db9536e54ca66b182ecdc7eab887f5a0b61e2df8cc9df561d0f4c46ee9761dd7");
    expect(parseChildResult({ ...unresolved, acceptanceSha256: H("a") })).toEqual({ ok: false, reason: "child_result_unresolved" });
    expect(parseChildResult({ ...unresolved, reason: "supply_timeout" })).toEqual({ ok: false, reason: "child_result_unresolved" });
    expect(parseChildResult({ ...unresolved, worker: { ...unresolved.worker, block: "1" } })).toEqual({ ok: false, reason: "child_result_worker" });
    expect(parseChildResult(childResult({ worker: { ensName: "worker-01.subetha-agents.eth", address: null, block: null } }))).toEqual({ ok: false, reason: "child_result_unresolved" });
    expect(parseChildResult(childResult({ answer: null })).ok).toBe(false);
    expect(parseChildResult(childResult({ calls: [{ callNumber: 1, outcome: "verified", proofBy: null, paymentId: "p", bundleSha256: H("c"), textSha256: H("d") }] })).ok).toBe(false);
    expect(parseChildResult(childResult({ calls: [{ callNumber: 1, outcome: "not_verified", proofBy: "router", paymentId: null, bundleSha256: null, textSha256: null }] })).ok).toBe(false);
    expect(parseChildResult(childResult({ childTaskId: "c-" + "1".repeat(32) })).ok).toBe(false);
    expect(parseChildResult(childResult({ acceptanceSha256: null })).ok).toBe(false);
    expect(parseChildResult({ ...childResult(), claims: [{ text: "x", callNumber: 1, quote: "y", childTaskId: "c-" + "1".repeat(32) }] }).ok).toBe(false);
  });

  it("supply input for a hire seq", () => {
    const child = childResult();
    const input = { taskId: "task-root-1", taskSecret: H("2"), seq: 2, outcome: "child_result", child, childSha256: childResultSha256(child) };
    const parsed = parseDelegatedSupplyInput(input);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(delegatedSuppliedEntryOf(parsed.value)).toEqual({ seq: 2, outcome: "child_result", textSha256: childResultSha256(child) });
    expect(parseDelegatedSupplyInput({ ...input, childSha256: H("0") })).toEqual({ ok: false, reason: "child_sha256_mismatch" });
    expect(parseDelegatedSupplyInput({ ...input, seq: 3 })).toEqual({ ok: false, reason: "child_result_mismatch" });
    expect(parseDelegatedSupplyInput({ taskId: "task-root-1", taskSecret: H("2"), seq: 2, outcome: "refused", reason: "hire_children" }).ok).toBe(true);
    expect(() => delegatedSuppliedSha256([{ seq: 2, outcome: "child_result", callNumber: 1, textSha256: H("f") }])).toThrow();
    expect(() => delegatedSuppliedSha256([{ seq: 2, outcome: "child_result" }])).toThrow();
  });

  it("delegated worker result accepts child-citing claims; ENS record", () => {
    const id = childTaskIdOf("task-root-1", "task-root-1", 2, hireActionSha256(action));
    const result = { taskId: "task-root-1", answer: "a", claims: [{ text: "t", callNumber: 1, quote: "q", childTaskId: id }], signer: "0x0000000000000000000000000000000000000001", signature: `0x${"11".repeat(32)}${"22".repeat(32)}1b` };
    expect(parseDelegatedWorkerResult(result).ok).toBe(true);
    expect(parseDelegatedWorkerResult({ ...result, claims: [{ text: "t", callNumber: 1, quote: "q", childTaskId: "task-root-1" }] }).ok).toBe(false);
    expect(parseEnsDelegationRecord('{"version":1,"maxDepth":1}')).toEqual({ ok: true, value: { version: 1, maxDepth: 1 } });
    expect(parseEnsDelegationRecord('{"version":1,"maxDepth":2}').ok).toBe(false);
    expect(parseEnsDelegationRecord("x").ok).toBe(false);
  });

  it("tree events round trip and refuse foreign shapes", () => {
    for (const event of [...boundEvents(), reserved(["task-root-1"], 1, "100")]) expect(parseTreeEvent(JSON.parse(JSON.stringify(event)))).toEqual({ ok: true, value: event });
    expect(parseTreeEvent({ ...reserved(["task-root-1"], 1, "100"), total: "1.5" }).ok).toBe(false);
    expect(parseTreeEvent({ ...reserved(["a", "b", "c"], 1, "100") }).ok).toBe(false);
    expect(parseTreeEvent({ ...reserved(["task-root-1"], 1, "100"), v: "x" }).ok).toBe(false);
  });

  it("tree_reserved accepts the real Router's quote id shape (0x + 64 hex) and still refuses longer or foreign ids", () => {
    // The shape of the quote id of the real nested hire of 2026-12-05 (Router behind the public witness).
    const routerQuoteId = "0x14c1d1d56aa9a1e0ba07b4c5175b7564e9c538e38a9207c0f60a1a730643a113";
    const real = { ...reserved(["task-root-1"], 1, "2000"), quoteId: routerQuoteId, paymentId: "ae6b7a08-f420-468b-8b21-0dc7b88e6281" };
    expect(parseTreeEvent(JSON.parse(JSON.stringify(real)))).toEqual({ ok: true, value: real });
    const upper = { ...real, quoteId: `0x${"AbCdEf0123456789".repeat(4)}` };
    expect(parseTreeEvent(upper)).toEqual({ ok: true, value: upper });
    expect(parseTreeEvent({ ...real, quoteId: `${routerQuoteId}0` }).ok).toBe(false);
    expect(parseTreeEvent({ ...real, quoteId: routerQuoteId.slice(0, 65) }).ok).toBe(false);
    expect(parseTreeEvent({ ...real, quoteId: `0x${"g".repeat(64)}` }).ok).toBe(false);
    expect(parseTreeEvent({ ...real, quoteId: "q/1" }).ok).toBe(false);
    expect(parseTreeEvent({ ...real, quoteId: "" }).ok).toBe(false);
  });
});

describe("budget tree accounting", () => {
  const childId = (): string => childTaskIdOf("task-root-1", "task-root-1", 2, hireActionSha256(action));
  const C = (n: number, total: string): { seq: number; callNumber: number; apiId: string; total: string; orderId: string } => ({ seq: n, callNumber: n, apiId: "coin-price", total, orderId: ORDER(n) });

  const refuse = (reason: string, journal = true): unknown => ({ kind: "refuse", reason, journal });

  it("a hire is checked against every ancestor's remaining budget", () => {
    const state = treeStateOf(rootEvents());
    expect(checkHire(state, "task-root-1", action, ALLOWED, NOW)).toEqual({ kind: "bind", actionSha256: hireActionSha256(action) });
    expect(checkHire(state, "task-root-1", { ...action, ensName: "other.subetha-agents.eth" }, ALLOWED, NOW)).toEqual(refuse("hire_worker_not_allowed"));
    expect(checkHire(state, "task-root-1", { ...action, apiIds: ["dns"] }, ALLOWED, NOW)).toEqual(refuse("hire_api_not_subset"));
    expect(checkHire(state, "task-root-1", { ...action, budget: { ...action.budget, total: "100001", perCall: "15000" } }, ALLOWED, NOW)).toEqual(refuse("hire_budget_exceeds_parent"));
    expect(checkHire(state, "task-root-1", { ...action, budget: { ...action.budget, perCall: "20001", total: "30000" } }, ALLOWED, NOW)).toEqual(refuse("hire_budget_exceeds_parent"));
    expect(checkHire(state, "task-root-1", { ...action, budget: { ...action.budget, maxCalls: 7 } }, ALLOWED, NOW)).toEqual(refuse("hire_budget_exceeds_parent"));
    expect(checkHire(state, "task-root-1", { ...action, budget: { ...action.budget, expiresAtMs: rootNode.budget.expiresAtMs + 1 } }, ALLOWED, NOW)).toEqual(refuse("hire_expiry_after_parent"));
    expect(checkHire(state, "task-root-1", { ...action, maxDepth: 1 }, ALLOWED, NOW)).toEqual(refuse("hire_depth"));
    expect(checkHire(state, "task-root-1", { ...action, seq: 0 }, ALLOWED, NOW)).toEqual(refuse("hire_action_invalid", false));

    const spent = treeStateOf([...rootEvents(), reserved(["task-root-1"], 1, "20000"), reserved(["task-root-1"], 3, "20000"), reserved(["task-root-1"], 4, "20000"), reserved(["task-root-1"], 5, "20000")]);
    expect(checkHire(spent, "task-root-1", action, ALLOWED, NOW)).toEqual(refuse("hire_budget_exceeds_parent"));
  });

  it("hire replay: bound resumes, a persisted refusal replays its reason, a different action conflicts without a journal line", () => {
    const state = treeStateOf(boundEvents());
    expect(checkHire(state, "task-root-1", action, ALLOWED, NOW)).toEqual({ kind: "resume", actionSha256: hireActionSha256(action), childTaskId: childId() });
    expect(checkHire(state, "task-root-1", { ...action, instruction: "something else" }, ALLOWED, NOW)).toEqual(refuse("hire_seq_conflict", false));
    expect(checkHire(state, childId(), { ...action, seq: 1 }, ALLOWED, NOW)).toEqual(refuse("hire_not_allowed"));
    const second = { ...action, seq: 3, budget: { ...action.budget, total: "10000", perCall: "10000", maxCalls: 1 } };
    expect(checkHire(state, "task-root-1", second, ALLOWED, NOW).kind).toBe("bind");
    const refusedLine: TreeEvent = { type: "child_refused", v: TREE_EVENT_VERSION, parentTaskId: "task-root-1", seq: 2, actionSha256: hireActionSha256(action), reason: "hire_worker_not_allowed" };
    const refused = treeStateOf([...rootEvents(), refusedLine, refusedLine]); // crash between refusal append and supply: identical line is idempotent
    expect(checkHire(refused, "task-root-1", action, ALLOWED, NOW)).toEqual(refuse("hire_worker_not_allowed", false));
    expect(checkHire(refused, "task-root-1", { ...action, instruction: "x" }, ALLOWED, NOW)).toEqual(refuse("hire_seq_conflict", false));
    expect(() => treeStateOf([...rootEvents(), refusedLine, { ...refusedLine, reason: "hire_children" }])).toThrow();
    expect(() => treeStateOf([...rootEvents(), refusedLine, boundEvents()[1]!])).toThrow();
    expect(() => treeStateOf([...boundEvents(), refusedLine])).toThrow();
  });

  it("children per task are bounded", () => {
    const second: HireAction = { ...action, seq: 3, budget: { ...action.budget, total: "10000", perCall: "10000", maxCalls: 1 } };
    const m = childMandateOf(second, { rootTaskId: "task-root-1", taskId: "task-root-1", depth: 0 });
    const node: TreeNode = { taskId: m.childTaskId, parentTaskId: "task-root-1", depth: 1, maxDepth: 1, maxChildren: 0, apiIds: m.apiIds, budget: m.budget };
    const two = treeStateOf([...boundEvents(), { type: "child_bound", v: TREE_EVENT_VERSION, parentTaskId: "task-root-1", seq: 3, actionSha256: m.actionSha256, childMandateSha256: childMandateSha256(m), node }]);
    expect(checkHire(two, "task-root-1", { ...second, seq: 4 }, ALLOWED, NOW)).toEqual(refuse("hire_children"));
  });

  it("a child's call is charged against the child AND the root; parent and siblings share the root", () => {
    let events = boundEvents();
    const child = childId();
    expect(treePathOf(treeStateOf(events), child)).toEqual(["task-root-1", child]);
    // Parent spends 60000 of the root's 100000.
    events = [...events, reserved(["task-root-1"], 1, "20000"), reserved(["task-root-1"], 3, "20000"), reserved(["task-root-1"], 4, "20000")];
    let state = treeStateOf(events);
    expect(checkTreeReservation(state, child, C(10, "15000"), NOW)).toEqual({ ok: true, value: { path: ["task-root-1", child] } });
    events = [...events, reserved(["task-root-1", child], 10, "15000")];
    state = treeStateOf(events);
    expect(state.usage.get("task-root-1")).toEqual({ consumed: 75000n, calls: 4, children: 1 });
    expect(state.usage.get(child)).toEqual({ consumed: 15000n, calls: 1, children: 0 });
    // Child total 30000: a second 15000 fits the child; the root has 25000 left.
    expect(checkTreeReservation(state, child, C(11, "15000"), NOW).ok).toBe(true);
    // Root near exhaustion: the parent spends 20000 more, leaving 5000; the child's call no longer fits the root.
    state = treeStateOf([...events, reserved(["task-root-1"], 5, "20000")]);
    expect(checkTreeReservation(state, child, C(11, "15000"), NOW)).toEqual({ ok: false, reason: "tree_total" });
    expect(checkTreeReservation(state, "task-root-1", C(12, "5001"), NOW)).toEqual({ ok: false, reason: "tree_total" });
    expect(checkTreeReservation(state, "task-root-1", C(12, "5000"), NOW).ok).toBe(true);
    // Root calls: 5 of 6 used; after one more, nothing in the tree can reserve.
    const full = treeStateOf([...events, reserved(["task-root-1"], 5, "20000"), reserved(["task-root-1"], 6, "100")]);
    expect(checkTreeReservation(full, child, C(13, "100"), NOW)).toEqual({ ok: false, reason: "tree_max_calls" });
  });

  it("per-call, API, expiry, max calls, order reuse and seq reuse are checked", () => {
    const state = treeStateOf(boundEvents());
    const child = childId();
    expect(checkTreeReservation(state, child, C(1, "15001"), NOW)).toEqual({ ok: false, reason: "tree_per_call" });
    expect(checkTreeReservation(state, child, { ...C(1, "100"), apiId: "weather" }, NOW)).toEqual({ ok: false, reason: "tree_api" });
    expect(checkTreeReservation(state, child, C(1, "100"), action.budget.expiresAtMs)).toEqual({ ok: false, reason: "tree_expired" });
    expect(checkTreeReservation(state, "nobody", C(1, "100"), NOW)).toEqual({ ok: false, reason: "tree_path" });
    const two = treeStateOf([...boundEvents(), reserved(["task-root-1", child], 1, "100"), reserved(["task-root-1", child], 2, "100")]);
    expect(checkTreeReservation(two, child, C(3, "100"), NOW)).toEqual({ ok: false, reason: "tree_max_calls" });
    expect(checkTreeReservation(two, "task-root-1", { ...C(5, "100"), orderId: ORDER(1) }, NOW)).toEqual({ ok: false, reason: "order_id_reused" });
    // Resume: a journaled (node, seq) is never reserved again; reservationOf finds it before planning.
    expect(checkTreeReservation(two, child, { ...C(1, "100"), orderId: ORDER(9) }, NOW)).toEqual({ ok: false, reason: "tree_seq_reserved" });
    expect(checkTreeReservation(two, child, { ...C(7, "100"), callNumber: 2 }, NOW)).toEqual({ ok: false, reason: "tree_seq_reserved" });
    expect(reservationOf(two, child, 1)?.paymentId).toBe("p-1");
    expect(reservationOf(two, child, 3)).toBeUndefined();
  });

  it("an inconsistent journal throws instead of guessing", () => {
    const child = childId();
    const bound = boundEvents()[1] as Extract<TreeEvent, { type: "child_bound" }>;
    expect(() => treeStateOf([reserved(["task-root-1"], 1, "1")])).toThrow();
    expect(() => treeStateOf([...rootEvents(), ...rootEvents()])).toThrow();
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1", "c-" + "1".repeat(32)], 1, "1")])).toThrow();
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1"], 1, "1"), { ...reserved(["task-root-1"], 1, "1"), orderId: ORDER(99) }])).toThrow();
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1"], 1, "1"), { ...reserved(["task-root-1"], 2, "1"), orderId: ORDER(1) }])).toThrow();
    expect(() => treeStateOf([...boundEvents(), bound])).toThrow();
    expect(() => treeStateOf([...rootEvents(), { ...bound, node: { ...bound.node, taskId: "c-" + "9".repeat(32) } }])).toThrow(); // id not derived
    expect(() => treeStateOf([...rootEvents(), { ...bound, node: { ...bound.node, apiIds: ["dns"] } }])).toThrow(); // wider than parent
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1"], 1, "20001")])).toThrow(); // over per-call
    expect(() => treeStateOf([...boundEvents(), reserved(["task-root-1", child], 1, "15001")])).toThrow();
    const endLine: TreeEvent = { type: "child_ended", v: TREE_EVENT_VERSION, childTaskId: child, status: "answered", childResultSha256: H("9") };
    expect(treeStateOf([...boundEvents(), endLine]).ended.has(child)).toBe(true);
    expect(() => treeStateOf([...boundEvents(), endLine, endLine])).toThrow();
    expect(() => treeStateOf([...rootEvents(), endLine])).toThrow();
    // An ended child spends nothing more, live or in replay.
    expect(checkTreeReservation(treeStateOf([...boundEvents(), endLine]), child, C(1, "100"), NOW)).toEqual({ ok: false, reason: "tree_child_ended" });
    expect(() => treeStateOf([...boundEvents(), endLine, reserved(["task-root-1", child], 1, "100")])).toThrow();
    // A child bound beyond the parent's REMAINING capacity cannot be replayed.
    const spent = [reserved(["task-root-1"], 1, "20000"), reserved(["task-root-1"], 3, "20000"), reserved(["task-root-1"], 4, "20000"), reserved(["task-root-1"], 5, "20000")];
    expect(() => treeStateOf([...rootEvents(), ...spent, bound])).toThrow(); // 20000 left < child total 30000
    expect(() => treeStateOf([...rootEvents(), ...spent.slice(0, 3), bound])).not.toThrow(); // 40000 left
  });

  it("hire seqs and call seqs never share a number, in either direction", () => {
    const child = childId();
    // seq 2 is the bound hire: a call cannot reserve seq 2 of the root.
    expect(checkTreeReservation(treeStateOf(boundEvents()), "task-root-1", C(2, "100"), NOW)).toEqual({ ok: false, reason: "tree_seq_reserved" });
    expect(() => treeStateOf([...boundEvents(), reserved(["task-root-1"], 2, "100")])).toThrow();
    // seq 2 is a reserved call: a hire at seq 2 conflicts, and its journal line would be invalid.
    const withCall = treeStateOf([...rootEvents(), reserved(["task-root-1"], 2, "100")]);
    expect(checkHire(withCall, "task-root-1", action, ALLOWED, NOW)).toEqual(refuse("hire_seq_conflict", false));
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1"], 2, "100"), boundEvents()[1]!])).toThrow();
    const refusedLine: TreeEvent = { type: "child_refused", v: TREE_EVENT_VERSION, parentTaskId: "task-root-1", seq: 2, actionSha256: hireActionSha256(action), reason: "hire_children" };
    expect(() => treeStateOf([...rootEvents(), reserved(["task-root-1"], 2, "100"), refusedLine])).toThrow();
    // A refused hire seq is not reusable for a call either.
    const refusedState = treeStateOf([...rootEvents(), refusedLine]);
    expect(checkTreeReservation(refusedState, "task-root-1", C(2, "100"), NOW)).toEqual({ ok: false, reason: "tree_seq_reserved" });
    expect(() => treeStateOf([...rootEvents(), refusedLine, reserved(["task-root-1"], 2, "100")])).toThrow();
    // Exhausted remaining call count refuses a hire even with total to spare.
    const calls = treeStateOf([...rootEvents(), ...[1, 3, 4, 5, 6].map((n) => reserved(["task-root-1"], n, "1"))]);
    expect(checkHire(calls, "task-root-1", action, ALLOWED, NOW)).toEqual(refuse("hire_budget_exceeds_parent"));
    // The child's own seqs are a separate namespace.
    expect(checkTreeReservation(treeStateOf(boundEvents()), child, C(2, "100"), NOW).ok).toBe(true);
  });

  it("DB-7 tree-only reservation (crash before call_reserved): found before planning, stays charged, never reserved again", () => {
    const child = childId();
    const state = treeStateOf([...boundEvents(), reserved(["task-root-1", child], 1, "15000")]);
    const hit = reservationOf(state, child, 1);
    expect(hit).toEqual({ path: ["task-root-1", child], seq: 1, callNumber: 1, orderId: ORDER(1), intentSha256: H("e"), paymentId: "p-1", quoteId: "q-1", total: "15000" });
    expect(state.usage.get(child)).toEqual({ consumed: 15000n, calls: 1, children: 0 });
    expect(state.usage.get("task-root-1")!.consumed).toBe(15000n);
    expect(checkTreeReservation(state, child, { ...C(1, "15000"), orderId: ORDER(50), callNumber: 2 }, NOW)).toEqual({ ok: false, reason: "tree_seq_reserved" });
  });
});

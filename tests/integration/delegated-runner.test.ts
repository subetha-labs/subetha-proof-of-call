/**
 * Lane R1, variant D (specs/delegated-d.md section 4, acceptance tests 1, 2, 3, 5a, 5, 6): the nested runner on
 * doubles. W1 hires W2 through R; R resolves W2 by its configured name, runs W2's call with its own key under the
 * child task id, charges every ancestor before signing, and supplies W2's result to W1.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditDelegated } from "../../agents/requester/src/audit-children.js";
import { childHomeOf, readHireSeqs, readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import { hireWorker } from "../../agents/requester/src/hire.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { childResultSha256, childTaskIdOf, hireActionSha256, parseChildResult, type ChildSupplyInput, type SupplyResultInput } from "../../packages/protocol/src/index.js";
import { API, CHILD_NAME, CHILD_NAME_2, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot, type DelegatedWorld } from "./delegated-helpers.js";

let d: DelegatedWorld;
let root: DelegatingWorker;
let child: DelegatingWorker;
let ports: DoublePorts;

beforeEach(async () => {
  d = await newDelegatedWorld();
  root = new DelegatingWorker(ROOT_NAME);
  child = new DelegatingWorker(CHILD_NAME);
  ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
});
afterEach(async () => {
  await d.world.cleanup();
});

const childIdOf = (seq: number, action = hireActionOf({ seq })): string => childTaskIdOf("task-1", "task-1", seq, hireActionSha256(action));
const types = (): string[] => readTreeEvents(treeFile(d.world.home)).map((event) => event.type);

describe("nested hire: the whole loop on doubles", () => {
  it("W1 hires W2; W2's call is bought once with R's key under the child id, charged to [root, child]; W1 gets the child result and signs over it", async () => {
    const action = hireActionOf({ seq: 1 });
    const childTaskId = childIdOf(1, action);
    root.script = [{ hire: action }, "done"];
    root.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId }];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];

    const { result, tree } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    // W1's delegated signature over its transcript including the child-result digest is valid.
    expect(result.ok && result.record.result).toMatchObject({ valid: true });
    // Accept carried the delegated terms (DH-2) to both workers.
    expect(root.accepted?.delegated).toMatchObject({ rootTaskId: "task-1", depth: 0, maxDepth: 1, maxChildren: 2, childNames: [CHILD_NAME] });
    expect(child.accepted?.delegated).toMatchObject({ rootTaskId: "task-1", depth: 1, maxChildren: 0, childNames: [], parent: { taskId: "task-1", seq: 1, actionSha256: hireActionSha256(action) } });
    expect(child.accepted?.task.taskId).toBe(childTaskId);

    // One purchase, signed by R, under the child task id (the child's order id binds it).
    expect(d.world.router.counts.purchase).toBe(1);
    expect(ports.resolved).toEqual([CHILD_NAME]);
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    const reserved = tree.events.find((event) => event.type === "tree_reserved");
    expect(reserved).toMatchObject({ path: ["task-1", childTaskId], seq: 1, callNumber: 1, apiId: "eth-price", total: "11000" });
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 11000n, calls: 1, children: 1 });
    expect(tree.state.usage.get(childTaskId)).toEqual({ consumed: 11000n, calls: 1, children: 0 });

    // The child's home has today's layout plus its canonical mandate and result.
    const home = childHomeOf(d.world.home, childTaskId);
    for (const name of ["mandate.json", "child-mandate.json", "child-result.json", "hire.json", "ledger.jsonl", "calls/1/verdict.json"]) expect(existsSync(path.join(home, name))).toBe(true);
    const childLedger = readLedger(path.join(home, "ledger.jsonl"));
    expect(childLedger.filter((line) => line.type === "call_verdict")).toMatchObject([{ callNumber: 1, verified: true }]);
    // The root's own ledger holds no call: the child's call is the child's.
    expect(readLedger(path.join(d.world.home, "ledger.jsonl")).filter((line) => line.type === "call_reserved")).toHaveLength(0);

    // W1 received the child result once, for its hire seq, with its digest.
    expect(root.supplied).toHaveLength(1);
    const supply = root.supplied[0] as ChildSupplyInput;
    expect(supply.outcome).toBe("child_result");
    expect(supply.childSha256).toBe(childResultSha256(supply.child));
    expect(supply.child).toMatchObject({ childTaskId, status: "answered", acceptanceValid: true, answerSignatureValid: true, worker: { ensName: CHILD_NAME, address: child.address, block: "7000000" }, reason: null });
    expect(supply.child.calls).toMatchObject([{ callNumber: 1, outcome: "verified", proofBy: "requester" }]);
    expect(parseChildResult(JSON.parse(readFileSync(path.join(home, "child-result.json"), "utf8"))).ok).toBe(true);
    // W2 received its verified response as text, as in the default flow.
    expect(child.supplied[0]).toMatchObject({ seq: 1, outcome: "verified", callNumber: 1 });
    // hire-seqs history (spec 3.4).
    expect(readHireSeqs(d.world.home, "task-1").seqs[0]!.history.map((state) => state.state)).toEqual(["received", "bound", "child_started", "child_ended", "supplying", "supplied"]);
    // R kept the whole answer (with the child claim): the delegated verdict and audit read worker-answer.json.
    expect(JSON.parse(readFileSync(path.join(d.world.home, "delegated-answer.json"), "utf8")).claims).toEqual(root.claims);
    expect(JSON.parse(readFileSync(path.join(d.world.home, "worker-answer.json"), "utf8")).claims).toEqual(root.claims);
    // The delegated task verdict: W1's claim citing the child call is checked against R's record of that call.
    const verdict = JSON.parse(readFileSync(path.join(d.world.home, "task-verdict.json"), "utf8"));
    expect(verdict.delegated).toMatchObject({ version: "subetha-task-verdict-delegated-v1", rootTaskId: "task-1", problems: [] });
    expect(verdict.delegated.children).toMatchObject([{ childTaskId, status: "answered", problems: [] }]);
    expect(verdict.claims).toMatchObject([{ callNumber: 1, childTaskId }]);
  });

  it("option off: accept_task carries no `delegated` member, a hire action is not understood, no journal exists", async () => {
    root.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    root.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
    const result = await hireWorker(
      { router: d.world.router, lab: d.world.lab, transport: d.transportFor(d.world.home), worker: root, now: d.world.now, sleep: d.world.sleep },
      { home: d.world.home, handoffDir: d.world.handoff, trust: "lab-fixture-ca", worker: root.snapshot(), requester: d.world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
    );
    expect(result.ok && result.ended).toBe("done");
    expect(Object.keys(root.acceptInputs[0]!).sort()).toEqual(["hire", "task", "taskSecret"]);
    expect(existsSync(treeFile(d.world.home))).toBe(false);
    expect(result.ok && result.record.result?.valid).toBe(true);
  });

  it("option off: a worker that emits a hire action ends worker_gone (the default parser has no hire)", async () => {
    root.script = [{ hire: hireActionOf({ seq: 1 }) }, "done"];
    const result = await hireWorker(
      { router: d.world.router, lab: d.world.lab, transport: d.transportFor(d.world.home), worker: root, now: d.world.now, sleep: d.world.sleep },
      { home: d.world.home, handoffDir: d.world.handoff, trust: "lab-fixture-ca", worker: root.snapshot(), requester: d.world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
    );
    expect(result.ok && result.ended).toBe("worker_gone");
    expect(d.world.router.counts.quote).toBe(0);
  });
});

describe("acceptance test 1: refused hires (nothing resolved, nothing signed, refusal supplied)", () => {
  const cases: [string, Parameters<typeof hireActionOf>[0], string, Record<string, unknown>?][] = [
    ["API outside the parent's set", { seq: 1, apiIds: ["btc-price"] }, "hire_api_not_subset"],
    ["per-call cap above the parent's", { seq: 1, budget: { total: "13000", perCall: "13000", maxCalls: 1, expiresAtMs: 5_000_000 } }, "hire_budget_exceeds_parent"],
    ["total above the parent's remaining total", { seq: 1, budget: { total: "40000", perCall: "12000", maxCalls: 2, expiresAtMs: 5_000_000 } }, "hire_budget_exceeds_parent"],
    ["calls above the parent's remaining calls", { seq: 1, budget: { total: "22000", perCall: "12000", maxCalls: 4, expiresAtMs: 5_000_000 } }, "hire_budget_exceeds_parent"],
    ["expiry after the parent's", { seq: 1, budget: { total: "22000", perCall: "12000", maxCalls: 2, expiresAtMs: 20_000_000 } }, "hire_expiry_after_parent"],
    ["a child that could itself hire (maxDepth 1)", { seq: 1, maxDepth: 1 }, "hire_depth"],
    ["a name that is not configured", { seq: 1, ensName: "evil.subetha-agents.eth" }, "hire_worker_not_allowed"],
  ];
  for (const [title, fields, reason] of cases) {
    it(`${title} → ${reason}`, async () => {
      root.script = [{ hire: hireActionOf(fields) }, "done"];
      const { result, tree } = await runRoot(d, root, ports);
      expect(result.ok && result.ended).toBe("done");
      expect(root.supplied).toMatchObject([{ seq: 1, outcome: "refused", reason }]);
      expect(ports.resolved).toEqual([]);
      expect({ quote: d.world.router.counts.quote, sign: d.world.router.counts.sign }).toEqual({ quote: 0, sign: 0 });
      expect(types()).toEqual(["tree_root", "child_refused"]);
      expect(tree.state.usage.get("task-1")).toEqual({ consumed: 0n, calls: 0, children: 0 });
      // W1's signature over a transcript with a refused hire row is still valid.
      expect(result.ok && result.record.result?.valid).toBe(true);
    });
  }

  it("too many children → hire_children (the second of maxChildren 1)", async () => {
    const first = hireActionOf({ seq: 1, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 5_000_000 } });
    const second = hireActionOf({ seq: 2, ensName: CHILD_NAME_2, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 5_000_000 } });
    root.script = [{ hire: first }, { hire: second }, "done"];
    child.script = ["done"];
    const { result } = await runRoot(d, root, ports, { maxChildren: 1, childNames: [CHILD_NAME, CHILD_NAME_2] });
    expect(result.ok && result.ended).toBe("done");
    expect(root.supplied.map((item) => item.outcome)).toEqual(["child_result", "refused"]);
    expect(root.supplied[1]).toMatchObject({ reason: "hire_children" });
    expect(ports.resolved).toEqual([CHILD_NAME]);
  });

  it("a child cannot hire: its hire action is refused hire_not_allowed and journaled under the child", async () => {
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, "done"];
    child.script = [{ hire: hireActionOf({ seq: 1, ensName: CHILD_NAME_2, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 5_000_000 } }) }, "done"];
    const { result, tree } = await runRoot(d, root, ports, { childNames: [CHILD_NAME, CHILD_NAME_2] });
    expect(result.ok && result.ended).toBe("done");
    expect(child.supplied).toMatchObject([{ seq: 1, outcome: "refused", reason: "hire_not_allowed" }]);
    expect(tree.events.filter((event) => event.type === "child_refused")).toMatchObject([{ parentTaskId: childIdOf(1, action), reason: "hire_not_allowed" }]);
    expect(ports.resolved).toEqual([CHILD_NAME]);
    // The audit rebuilds the child's transcript with its refused hire row: the child's signature checks out.
    const audited = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    expect(audited.report.children).toMatchObject([{ childTaskId: childIdOf(1, action), answerSignatureValid: true, disagreements: [] }]);
    expect(audited.report.disagreements).toBe(0);
  });
});

describe("integration review: the delegated audit catches tampered root evidence", () => {
  const edit = (file: string, change: (value: Record<string, unknown>) => Record<string, unknown>): void => writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)));

  it("W1's acceptance signature replaced while `valid: true` is kept: acceptance_validity_differs", async () => {
    const action = hireActionOf({ seq: 1 });
    const childTaskId = childIdOf(1, action);
    root.script = [{ hire: action }, "done"];
    root.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId }];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
    const { result } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    const clean = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(clean.ok && clean.report.disagreements).toBe(0);
    expect(clean.ok && clean.report.root.acceptanceValid).toBe(true);
    const other = await child.acceptTask(root.accepted!);
    edit(path.join(d.world.home, "hire.json"), (value) => ({ ...value, acceptance: { ...(value["acceptance"] as Record<string, unknown>), signature: (other as { signature: string }).signature } }));
    const tampered = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(tampered.ok && tampered.report.root.disagreements).toContain("acceptance_validity_differs");
  });

  it("root acceptance removed after the child ran but before its result reached W1: acceptance_missing and progress_without_valid_acceptance", async () => {
    root.script = [{ hire: hireActionOf({ seq: 1 }) }, "done"];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
    root.throwAt = { tool: "supply_result", error: new Error("connection reset") };
    const { result } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("worker_gone");
    expect(root.supplied).toHaveLength(0);
    edit(path.join(d.world.home, "hire.json"), (value) => {
      const { acceptance: _gone, ...rest } = value;
      return rest;
    });
    const tampered = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(tampered.ok && tampered.report.root.disagreements).toEqual(expect.arrayContaining(["acceptance_missing", "progress_without_valid_acceptance"]));
  });

  it("a refusal payload whose reason differs from the journal (text and digests kept): hire_seq_refusal_payload_differs", async () => {
    root.script = [{ hire: hireActionOf({ seq: 1, ensName: "evil.subetha-agents.eth" }) }, "done"];
    const { result } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    const clean = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(clean.ok && clean.report.disagreements).toBe(0);
    edit(path.join(d.world.home, "hire-seqs.json"), (value) => ({
      ...value,
      seqs: (value["seqs"] as { history: Record<string, unknown>[] }[]).map((entry) => ({ ...entry, history: entry.history.map((state) => (state["state"] === "supplying" ? { ...state, payload: { ...(state["payload"] as Record<string, unknown>), reason: "hire_children" } } : state)) })),
    }));
    const tampered = await auditDelegated({ lab: d.world.lab }, { home: d.world.home });
    expect(tampered.ok && tampered.report.hireSeqs.disagreements).toContain("hire_seq_refusal_payload_differs:1");
  });
});

describe("acceptance test 2: no node exceeds any ancestor (counters per node)", () => {
  it("the root's own call after its child spent the shared budget is refused by the tree although its own mandate allows it", async () => {
    const action = hireActionOf({ seq: 1, budget: { total: "22000", perCall: "12000", maxCalls: 2, expiresAtMs: 5_000_000 } });
    const childTaskId = childIdOf(1, action);
    root.script = [{ hire: action }, { seq: 2, apiId: "eth-price" }, "done"];
    child.script = [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "eth-price" }, "done"];
    const { result, tree } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    expect(child.supplied.map((item) => item.outcome)).toEqual(["verified", "verified"]);
    // Root: 22000 consumed by its child; 22000 + 11000 > 30000 → refused before anything is signed.
    expect(root.supplied[1]).toMatchObject({ seq: 2, outcome: "refused", reason: "tree_total" });
    expect(d.world.router.counts.purchase).toBe(2);
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 22000n, calls: 2, children: 1 });
    expect(tree.state.usage.get(childTaskId)).toEqual({ consumed: 22000n, calls: 2, children: 0 });
    // The root's per-home ledger alone would have allowed it: the refusal is the tree's.
    const rootLedger = readLedger(path.join(d.world.home, "ledger.jsonl"));
    expect(rootLedger.filter((line) => line.type === "call_reserved")).toHaveLength(0);
    expect(rootLedger.filter((line) => line.type === "call_refused")).toMatchObject([{ reason: "tree_total" }]);
  });

  it("a sibling cannot be bound for more than the parent has left; a call of the root then still fits", async () => {
    const first = hireActionOf({ seq: 1, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 5_000_000 } });
    const second = hireActionOf({ seq: 2, ensName: CHILD_NAME_2, budget: { total: "19001", perCall: "12000", maxCalls: 2, expiresAtMs: 5_000_000 } });
    const child2 = new DelegatingWorker(CHILD_NAME_2);
    ports.workers.set(CHILD_NAME_2, child2);
    root.script = [{ hire: first }, { hire: second }, { seq: 3, apiId: "eth-price" }, "done"];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const { result, tree } = await runRoot(d, root, ports, { childNames: [CHILD_NAME, CHILD_NAME_2] });
    expect(result.ok && result.ended).toBe("done");
    expect(root.supplied.map((item) => [item.seq, item.outcome])).toEqual([
      [1, "child_result"],
      [2, "refused"],
      [3, "verified"],
    ]);
    expect(root.supplied[1]).toMatchObject({ reason: "hire_budget_exceeds_parent" });
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 22000n, calls: 2, children: 1 });
    expect(ports.resolved).toEqual([CHILD_NAME]);
  });

  it("a child's own cap holds even where the root has room (per-home checkQuote and the tree both run)", async () => {
    const action = hireActionOf({ seq: 1, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 5_000_000 } });
    root.script = [{ hire: action }, "done"];
    child.script = [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "eth-price" }, "done"];
    const { tree } = await runRoot(d, root, ports);
    expect(child.supplied.map((item) => item.outcome)).toEqual(["verified", "refused"]);
    expect(d.world.router.counts.purchase).toBe(1);
    expect(tree.state.usage.get(childIdOf(1, action))).toEqual({ consumed: 11000n, calls: 1, children: 0 });
  });
});

describe("acceptance test 3: hire seq replay and conflict", () => {
  it("the same hire action again after its supply resumes the bound child (no second child, no journal line)", async () => {
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, { raw: action }, "done"];
    child.script = ["done"];
    const { result } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    expect(types()).toEqual(["tree_root", "child_bound", "child_ended"]);
    expect(ports.runs).toHaveLength(1);
    expect(root.supplied).toHaveLength(1);
  });

  it("a different action at a used seq is a conflict: nothing journaled, the persisted decision stands", async () => {
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, { raw: hireActionOf({ seq: 1, instruction: "Something else." }) }, "done"];
    child.script = ["done"];
    const { result, tree } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("seq_conflict");
    expect(types()).toEqual(["tree_root", "child_bound", "child_ended"]);
    expect(tree.state.hireSeqs.get("task-1\n1")).toMatchObject({ state: "bound", actionSha256: hireActionSha256(action) });
  });

  it("a call at a hire seq, or a hire at a call seq, is a conflict (one seq namespace)", async () => {
    root.script = [{ hire: hireActionOf({ seq: 1 }) }, { raw: { kind: "call", seq: 1, apiId: "eth-price" } }];
    child.script = ["done"];
    const first = await runRoot(d, root, ports);
    expect(first.result.ok && first.result.ended).toBe("seq_conflict");
    expect(d.world.router.counts.quote).toBe(0);
  });

  it("a refused hire repeated is answered with the persisted reason (no second line)", async () => {
    const action = hireActionOf({ seq: 1, ensName: "evil.subetha-agents.eth" });
    root.script = [{ hire: action }, { raw: action }, "done"];
    const { result } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    expect(types()).toEqual(["tree_root", "child_refused"]);
    expect(root.supplied).toMatchObject([{ seq: 1, outcome: "refused", reason: "hire_worker_not_allowed" }]);
  });
});

describe("acceptance test 5a: a bound child whose name does not resolve", () => {
  it("ends child_unresolved with no identity; supplied to W1; nothing signed", async () => {
    ports.unresolvable.add(CHILD_NAME);
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, "done"];
    const { result, tree } = await runRoot(d, root, ports);
    expect(result.ok && result.ended).toBe("done");
    const supply = root.supplied[0] as ChildSupplyInput;
    expect(supply.child).toMatchObject({ status: "no_answer", reason: "child_unresolved", worker: { ensName: CHILD_NAME, address: null, block: null }, calls: [], acceptanceSha256: null });
    expect(d.world.router.counts.sign).toBe(0);
    expect(types()).toEqual(["tree_root", "child_bound", "child_ended"]);
    expect(tree.events.at(-1)).toMatchObject({ type: "child_ended", status: "no_answer" });
    expect(readHireSeqs(d.world.home, "task-1").seqs[0]!.history.map((state) => state.state)).toEqual(["received", "bound", "child_started", "child_ended", "supplying", "supplied"]);
  });
});

describe("acceptance test 5: no deadlock while W1 waits for its child", () => {
  it("the child runs inline (never queued behind W1); a slow child does not time out W1's side", async () => {
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, "done"];
    child.waitingActions = 4; // 4 × 20 s of the fake clock, more than W1's 30 s idle timeout on R's side
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const started = Date.now();
    const { result } = await runRoot(d, root, ports, { idleTimeoutMs: 30_000 });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(result.ok && result.ended).toBe("done");
    expect((root.supplied[0] as ChildSupplyInput).child.status).toBe("answered");
    // W1 was not asked for anything while its child ran: next_action, then the supply, then the rest.
    expect(root.calls.slice(0, 3)).toEqual(["accept_task", "next_action", "supply_result"]);
  });

  it("a requester stop while the child runs stops both at a safe point; a resume finishes without re-hiring", async () => {
    const action = hireActionOf({ seq: 1 });
    root.script = [{ hire: action }, "done"];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    let stop = false;
    const accept = child.acceptTask.bind(child);
    child.acceptTask = async (input) => {
      stop = true;
      return accept(input);
    };
    const first = await runRoot(d, root, ports, { shouldStop: () => stop });
    expect(first.result).toEqual({ ok: false, reason: "requester_stopping" });
    expect(d.world.router.counts.quote).toBe(0);
    stop = false;
    const second = await runRoot(d, root, ports);
    expect(second.result.ok && second.result.ended).toBe("done");
    expect(ports.resolved).toEqual([CHILD_NAME]);
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(d.world.router.counts.purchase).toBe(1);
    expect(child.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
  });
});

// Keep the supply type referenced (W's default supply form stays the same).
export type _Supply = SupplyResultInput;

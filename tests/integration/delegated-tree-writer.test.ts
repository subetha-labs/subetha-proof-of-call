/**
 * The budget-tree writer never appends a line its own strict reader refuses (found by the real nested hire of
 * 2026-12-05: the real Router's quote id, `0x` + 64 hex, was longer than the reader allowed, so the journal became
 * unreadable after the call was paid). A real-shaped reservation round-trips; an unreadable one is refused before
 * anything is written, so the caller never signs for it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BudgetTree, readTreeEvents, TreeCorruptError, treeFile } from "../../agents/requester/src/budget-tree.js";
import { TREE_EVENT_VERSION, type TreeNode } from "../../packages/protocol/src/index.js";

const NOW = 1_796_400_000_000;
const ROOT: TreeNode = {
  taskId: "task-8ebe6420ec01",
  parentTaskId: null,
  depth: 0,
  maxDepth: 1,
  maxChildren: 1,
  apiIds: ["hello"],
  budget: { total: "6000", perCall: "3000", maxCalls: 2, expiresAtMs: NOW + 30 * 60_000 },
};
const ORDER = (n: number): string => `${"0".repeat(32)}${n.toString(16).padStart(32, "0")}`;
const call = (n: number, quoteId: string) => ({
  seq: n,
  callNumber: n,
  apiId: "hello",
  total: "2000",
  orderId: ORDER(n),
  intentSha256: "e".repeat(64),
  quoteId,
  paymentId: "ae6b7a08-f420-468b-8b21-0dc7b88e6281",
});

describe("budget tree writer (delegated-d live finding)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tree-writer-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("journals a reservation with the real Router's quote id and reads it back", () => {
    const tree = BudgetTree.open(home, () => NOW);
    tree.ensureRoot(ROOT);
    const quoteId = "0x14c1d1d56aa9a1e0ba07b4c5175b7564e9c538e38a9207c0f60a1a730643a113";
    expect(tree.reserve(ROOT.taskId, call(1, quoteId), NOW)).toEqual({ ok: true, path: [ROOT.taskId] });
    const events = readTreeEvents(treeFile(home));
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "tree_reserved", v: TREE_EVENT_VERSION, quoteId });
    expect(BudgetTree.open(home, () => NOW).state.nodes.get(ROOT.taskId)).toBeDefined();
  });

  it("refuses to write a line the reader would refuse: nothing appended, state unchanged", () => {
    const tree = BudgetTree.open(home, () => NOW);
    tree.ensureRoot(ROOT);
    const before = readFileSync(treeFile(home), "utf8");
    let thrown: unknown;
    try {
      tree.reserve(ROOT.taskId, call(1, `0x${"a".repeat(65)}`), NOW);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TreeCorruptError);
    expect((thrown as TreeCorruptError).code).toBe("tree_event_unwritable");
    expect(readFileSync(treeFile(home), "utf8")).toBe(before);
    // The refused reservation left no trace: the same (node, seq) can still be reserved with a readable line.
    expect(tree.reserve(ROOT.taskId, call(1, "q-1"), NOW).ok).toBe(true);
    expect(readTreeEvents(treeFile(home))).toHaveLength(2);
  });
});

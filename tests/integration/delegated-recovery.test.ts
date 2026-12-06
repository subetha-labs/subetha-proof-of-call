/**
 * Lane R1, variant D, acceptance test 4 (DB-7, DS-2): a crash at every step of a nested hire, then a restart that
 * opens the journal and the records from disk: no second purchase, no second reservation, no second child (same
 * child task id).
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";

import { childHomeOf, readHireSeqs, readTreeEvents, TreeCorruptError, treeFile, type BudgetTree } from "../../agents/requester/src/budget-tree.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { childTaskIdOf, hireActionSha256, type ChildSupplyInput } from "../../packages/protocol/src/index.js";
import { CHILD_NAME, Crash, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot, type DelegatedWorld } from "./delegated-helpers.js";

let d: DelegatedWorld;
let root: DelegatingWorker;
let child: DelegatingWorker;
let ports: DoublePorts;
const action = hireActionOf({ seq: 1 });
const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));

beforeEach(async () => {
  d = await newDelegatedWorld();
  root = new DelegatingWorker(ROOT_NAME);
  child = new DelegatingWorker(CHILD_NAME);
  ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
  root.script = [{ hire: action }, "done"];
  root.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId }];
  child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
  child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
});
/** Real separate processes that hold a lock through the real lock module; killed after each test (and by their own deadline). */
const lockOwners: LockOwner[] = [];
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
  await d.world.cleanup();
});

const events = () => readTreeEvents(treeFile(d.world.home));
const types = (): string[] => events().map((event) => event.type);

/** Makes one method of the journal write its line and then crash (once). */
function crashAfter(method: "bind" | "refuse" | "reserve" | "ended", where = method): (tree: BudgetTree) => void {
  return (tree) => {
    const original = (tree[method] as (...args: unknown[]) => unknown).bind(tree);
    (tree as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      const out = original(...args);
      if (method === "reserve" && !(out as { ok: boolean }).ok) return out;
      throw new Crash(where);
    };
  };
}

async function crashedRun(patch: (tree: BudgetTree) => void): Promise<void> {
  await expect(runRoot(d, root, ports, { patchTree: patch })).rejects.toBeInstanceOf(Crash);
}

async function restart() {
  return runRoot(d, root, ports);
}

describe("acceptance test 4: crash and restart", () => {
  it("after child_bound (before resolution): the restart resolves once and runs the same child", async () => {
    await crashedRun(crashAfter("bind"));
    expect(types()).toEqual(["tree_root", "child_bound"]);
    expect(ports.resolved).toEqual([]);
    // The crash came between the journal line and the record: the record says `received`.
    expect(readHireSeqs(d.world.home, "task-1").seqs[0]!.history.map((state) => state.state)).toEqual(["received"]);
    const { result, tree } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(ports.resolved).toEqual([CHILD_NAME]);
    expect(child.accepted?.task.taskId).toBe(childTaskId);
    expect(d.world.router.counts.purchase).toBe(1);
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 11000n, calls: 1, children: 1 });
  });

  it("after child_refused (before its supply): the restart supplies the original refusal once, no second line", async () => {
    const refused = hireActionOf({ seq: 1, apiIds: ["btc-price"] });
    root.script = [{ hire: refused }, "done"];
    root.claims = [];
    await crashedRun(crashAfter("refuse"));
    expect(root.supplied).toEqual([]);
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(types()).toEqual(["tree_root", "child_refused"]);
    expect(root.supplied).toMatchObject([{ seq: 1, outcome: "refused", reason: "hire_api_not_subset" }]);
    expect(ports.resolved).toEqual([]);
  });

  it("after tree_reserved, before call_reserved (DB-7 b): failed/reservation_interrupted, still charged, never planned or signed again", async () => {
    await crashedRun(crashAfter("reserve"));
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved"]);
    const counts = { ...d.world.router.counts };
    expect(counts.sign).toBe(0);
    const home = childHomeOf(d.world.home, childTaskId);
    expect(readLedger(path.join(home, "ledger.jsonl")).some((line) => line.type === "call_reserved")).toBe(false);

    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const { result, tree } = await restart();
    expect(result.ok && result.ended).toBe("done");
    // No planning, quoting or signing after the restart.
    expect(d.world.router.counts).toEqual(counts);
    expect(d.world.lab.calls.filter((args) => args[0] === "payer-keygen")).toHaveLength(1);
    // The seq ended `failed` with the fixed reason, supplied to W2 as such.
    expect(child.supplied).toMatchObject([{ seq: 1, outcome: "failed", reason: "reservation_interrupted" }]);
    // Charges unchanged: one reservation in the journal, charged to both nodes.
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 11000n, calls: 1, children: 1 });
    expect(tree.state.usage.get(childTaskId)).toEqual({ consumed: 11000n, calls: 1, children: 0 });
    // The child's own ledger is completed with the journaled reservation, not signed.
    const ledger = readLedger(path.join(home, "ledger.jsonl"));
    expect(ledger.filter((line) => line.type === "call_reserved")).toHaveLength(1);
    expect(ledger.filter((line) => line.type === "call_purchase")).toMatchObject([{ outcome: "not_signed", reason: "reservation_interrupted" }]);
    expect(ledger.some((line) => line.type === "call_signed")).toBe(false);
    // The child result tells W1 the call was not verified.
    expect((root.supplied[0] as ChildSupplyInput).child.calls).toMatchObject([{ callNumber: 1, outcome: "not_verified" }]);
  });

  it("after call_reserved and the purchase (the call in flight): resumed, verified, bought once", async () => {
    // Crash from the planner's log line written after the execution started (paid, reserved, signed).
    let armed = true;
    const runRootWithLog = async () => {
      const original = ports.run.bind(ports);
      ports.run = async (run) => {
        const { hireWorker } = await import("../../agents/requester/src/hire.js");
        const { world } = d;
        return hireWorker(
          {
            router: world.router,
            lab: world.lab,
            transport: d.transportFor(run.home),
            worker: child,
            now: world.now,
            sleep: world.sleep,
            ...(run.onAccepted === undefined ? {} : { onAccepted: run.onAccepted }),
            log: (line) => {
              if (armed && line.includes("execution started")) {
                armed = false;
                throw new Crash("after purchase");
              }
            },
          },
          { home: run.home, handoffDir: run.handoffDir, trust: "lab-fixture-ca", worker: run.worker, requester: world.payer, instruction: run.instruction, apis: run.apis, idleTimeoutMs: 120_000, delegation: run.delegation },
        );
      };
      try {
        return await runRoot(d, root, ports);
      } finally {
        ports.run = original;
      }
    };
    await expect(runRootWithLog()).rejects.toBeInstanceOf(Crash);
    expect(d.world.router.counts.purchase).toBe(1);
    const { result, tree } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(d.world.router.counts.purchase).toBe(1);
    expect(d.world.router.counts.sign).toBe(1);
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(child.supplied).toMatchObject([{ seq: 1, outcome: "verified", callNumber: 1 }]);
    expect(tree.state.usage.get(childTaskId)).toEqual({ consumed: 11000n, calls: 1, children: 0 });
    expect(child.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
  });

  it("DB-7 (a): a call_reserved that differs from its tree line in any identity field (intentSha256 alone) stops R", async () => {
    let armed = true;
    const original = ports.run.bind(ports);
    ports.run = async (run) => {
      const { hireWorker } = await import("../../agents/requester/src/hire.js");
      const { world } = d;
      return hireWorker(
        { router: world.router, lab: world.lab, transport: d.transportFor(run.home), worker: child, now: world.now, sleep: world.sleep, log: (line) => {
          if (armed && line.includes("execution started")) {
            armed = false;
            throw new Crash("after purchase");
          }
        } },
        { home: run.home, handoffDir: run.handoffDir, trust: "lab-fixture-ca", worker: run.worker, requester: world.payer, instruction: run.instruction, apis: run.apis, idleTimeoutMs: 120_000, delegation: run.delegation },
      );
    };
    await expect(runRoot(d, root, ports)).rejects.toBeInstanceOf(Crash);
    ports.run = original;
    const ledgerFile = path.join(childHomeOf(d.world.home, childTaskId), "ledger.jsonl");
    const lines = readFileSync(ledgerFile, "utf8").split("\n");
    const index = lines.findIndex((line) => line.includes('"call_reserved"'));
    const reserved = JSON.parse(lines[index]!) as Record<string, unknown>;
    lines[index] = JSON.stringify({ ...reserved, intentSha256: "0".repeat(64) });
    writeFileSync(ledgerFile, lines.join("\n"));
    const purchases = d.world.router.counts.purchase;
    await expect(restart()).rejects.toBeInstanceOf(TreeCorruptError);
    expect(d.world.router.counts.purchase).toBe(purchases);
  });

  it("after child_ended (before the record): the restart supplies the persisted result; the child is not run again", async () => {
    await crashedRun(crashAfter("ended"));
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    const runs = ports.runs.length;
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(ports.runs).toHaveLength(runs);
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(root.supplied).toHaveLength(1);
    expect(result.ok && result.record.result?.valid).toBe(true);
    expect(d.world.router.counts.purchase).toBe(1);
  });

  it("after the child supply (W1 gone before its next request): the restart neither re-hires nor re-buys", async () => {
    root.throwAt = undefined;
    const next = root.nextAction.bind(root);
    let calls = 0;
    root.nextAction = async () => {
      calls += 1;
      // The second next_action comes after the child result was supplied.
      if (calls === 2) throw new Crash("after supply");
      return next();
    };
    const first = await runRoot(d, root, ports);
    // R's side sees a vanished worker (its own process did not crash): the hire ends worker_gone, resumable.
    expect(first.result.ok && first.result.ended).toBe("worker_gone");
    expect(root.supplied).toHaveLength(1);
    root.nextAction = next;
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(ports.resolved).toEqual([CHILD_NAME]);
    expect(ports.runs).toHaveLength(1);
    expect(d.world.router.counts.purchase).toBe(1);
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(root.supplied).toHaveLength(1);
  });

  it("DB-7 (b) repair interrupted after its call_reserved line: the next restart completes it as failed/reservation_interrupted", async () => {
    await crashedRun(crashAfter("reserve"));
    const home = childHomeOf(d.world.home, childTaskId);
    // The state a crash inside the repair leaves: the marker and the reconstructed reservation, nothing more.
    const call = JSON.parse(readFileSync(path.join(home, "calls", "1", "call.json"), "utf8")) as Record<string, any>;
    writeFileSync(path.join(home, "calls", "1", "reservation-interrupted.json"), JSON.stringify({ version: "subetha-reservation-interrupted-v1", seq: 1, callNumber: 1, orderId: call["orderId"] }));
    const ledgerFile = path.join(home, "ledger.jsonl");
    writeFileSync(ledgerFile, `${readFileSync(ledgerFile, "utf8")}${JSON.stringify({ type: "call_reserved", callNumber: 1, orderId: call["orderId"], intentSha256: call["intentSha256"], quoteId: call["quoteId"], paymentId: call["paymentId"], total: call["amounts"]["total"], upstream: call["amounts"]["upstream"], routerFee: call["amounts"]["routerFee"], at: "2026-12-05T00:00:00.000Z" })}\n`);
    const counts = { ...d.world.router.counts };
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(d.world.router.counts).toEqual(counts);
    expect(child.supplied).toMatchObject([{ seq: 1, outcome: "failed", reason: "reservation_interrupted" }]);
    const ledger = readLedger(ledgerFile);
    expect(ledger.filter((line) => line.type === "call_reserved")).toHaveLength(1);
    expect(ledger.filter((line) => line.type === "call_purchase")).toMatchObject([{ outcome: "not_signed", reason: "reservation_interrupted" }]);
  });

  it("a hire-seq record that R could not have written (supplied without its payload's digest) stops R", async () => {
    root.script = [{ hire: hireActionOf({ seq: 1, apiIds: ["btc-price"] }) }, { raw: { kind: "waiting", retryAfterMs: 1000 } }];
    root.waitingActions = 0;
    const first = await runRoot(d, root, ports, { idleTimeoutMs: 1 });
    expect(first.result.ok).toBe(true);
    const file = path.join(d.world.home, "hire-seqs.json");
    const records = JSON.parse(readFileSync(file, "utf8")) as { seqs: { history: Record<string, unknown>[] }[] };
    const last = records.seqs[0]!.history.at(-1)!;
    expect(last["state"]).toBe("supplied");
    last["textSha256"] = "0".repeat(64);
    writeFileSync(file, JSON.stringify(records));
    await expect(restart()).rejects.toBeInstanceOf(TreeCorruptError);
  });

  it("a lock FILE of an older build in the child's home stops R for the tree, as before; the child is not ended and the file is left as it is", async () => {
    await crashedRun(crashAfter("bind"));
    const home = childHomeOf(d.world.home, childTaskId);
    mkdirSync(home, { recursive: true });
    const lock = path.join(home, "hire.lock");
    rmSync(lock, { recursive: true, force: true });
    writeFileSync(lock, "");
    const before = statSync(lock);
    await expect(restart()).rejects.toMatchObject({ code: "child_hire_lock_held" });
    await expect(restart()).rejects.toBeInstanceOf(TreeCorruptError);
    expect(types()).toEqual(["tree_root", "child_bound"]);
    const after = statSync(lock);
    expect({ file: after.isFile(), ino: after.ino, mtimeMs: after.mtimeMs, size: after.size }).toEqual({ file: true, ino: before.ino, mtimeMs: before.mtimeMs, size: 0 });
  });

  it("a hire lock held in the child's home by a LIVE process stops R for the tree, as before; the child is not ended and the owner's entry stays", async () => {
    await crashedRun(crashAfter("bind"));
    const home = childHomeOf(d.world.home, childTaskId);
    mkdirSync(home, { recursive: true });
    const lock = path.join(home, "hire.lock");
    const owner = startLockOwner();
    lockOwners.push(owner);
    await owner.ready();
    expect((await owner.acquire(lock)).status).toBe("held");
    const entry = readdirSync(lock);
    await expect(restart()).rejects.toMatchObject({ code: "child_hire_lock_held" });
    expect(types()).toEqual(["tree_root", "child_bound"]);
    expect(readdirSync(lock)).toEqual(entry);
  });

  it("a hire lock left in the child's home by a process that was KILLED is taken over: R resumes the same child, with one purchase", async () => {
    await crashedRun(crashAfter("bind"));
    const home = childHomeOf(d.world.home, childTaskId);
    mkdirSync(home, { recursive: true });
    const lock = path.join(home, "hire.lock");
    const owner = startLockOwner();
    lockOwners.push(owner);
    await owner.ready();
    expect((await owner.acquire(lock)).status).toBe("held");
    await owner.kill();
    expect(readdirSync(lock)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${owner.pid}\\.`))]);
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect(types()).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(events()[1]).toMatchObject({ node: { taskId: childTaskId } });
    expect(d.world.router.counts.purchase).toBe(1);
    expect(child.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("a child's answer that cites a sub-child is not authenticated (a child may not hire)", async () => {
    child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId: `c-${"0".repeat(32)}` }];
    const { result } = await restart();
    expect(result.ok && result.ended).toBe("done");
    expect((root.supplied[0] as ChildSupplyInput).child).toMatchObject({ status: "answered", answerSignatureValid: false, reason: "claim_child_unknown" });
  });

  it("a finished child's per-home reservation without its tree line stops the root's restart before anything is sent", async () => {
    root.throwAt = undefined;
    const next = root.nextAction.bind(root);
    let calls = 0;
    root.nextAction = async () => {
      calls += 1;
      if (calls === 2) throw new Error("gone");
      return next();
    };
    await runRoot(d, root, ports);
    root.nextAction = next;
    const file = treeFile(d.world.home);
    writeFileSync(file, readFileSync(file, "utf8").split("\n").filter((line) => !line.includes('"tree_reserved"')).join("\n"));
    const before = root.calls.length;
    await expect(restart()).rejects.toBeInstanceOf(TreeCorruptError);
    expect(root.calls.length).toBe(before);
  });

  it("a journal line that is not exactly an event stops R before anything is sent", async () => {
    writeFileSync(treeFile(d.world.home), `${JSON.stringify({ type: "tree_root", v: "subetha-tree-v1", node: { taskId: "task-1" }, at: "x" })}\n`);
    await expect(restart()).rejects.toBeInstanceOf(TreeCorruptError);
    expect(root.calls).toEqual([]);
  });
});

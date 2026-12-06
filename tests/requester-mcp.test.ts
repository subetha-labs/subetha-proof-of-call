/**
 * The requester's side as agent tools (agents/requester-mcp): the operator's own agent writes the terms of a hire,
 * hires a worker and reads back what the requester could establish. Router and lab are the doubles of agent mode.
 * Most tests run the worker in-process; the process boundary (environment, start, stopping a whole process group)
 * is tested with real child processes at the end.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { BUDGET_FILE, ceilingFromEnv, HireBudget, LOCK_FILE } from "../agents/requester-mcp/src/budget.js";
import { fabricatedAnswer } from "../agents/requester-mcp/src/cheating-worker.js";
import { appendLedger } from "../agents/requester/src/ledger.js";
import { callSecretsOf, containsSecret, inboundSymbol, RequesterCore, units6, WITHHELD_TEXT, type CoreDeps, type Provider, type WorkerExit, type WorkerHandle, type WorkerKind } from "../agents/requester-mcp/src/core.js";
import { lockMessage, serverFor } from "../agents/requester-mcp/src/server.js";
import { startWorkerProcess, tsxLoaderUrl, workerSpecOf } from "../agents/requester-mcp/src/workers.js";
import { quoteFirstValues, runAgent, scriptedBrain, type Brain } from "../agents/worker/src/agent.js";
import { parseAgentTask, ZUSDC_PIN } from "../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../packages/runtime/src/fsutil.js";
import { ownerEntryName } from "../packages/runtime/src/owner-lock.js";
import { agentWorld, APIS, type AgentWorld } from "./agent-doubles.js";
import { CANARY } from "./fakes.js";
import { PAY_TO, USDC } from "./helpers.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "./runtime/owner-lock-daemon.js";

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "killed" owner is such a process ended with SIGKILL while it holds the lock; a "live" one still runs. Every one
 * is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
  privateDir(path.dirname(lock));
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  const answer = await owner.acquire(lock);
  if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  return owner;
}
async function killedOwner(lock: string): Promise<{ pid: number; entry: string }> {
  const owner = await liveOwner(lock);
  const entry = readdirSync(lock)[0]!;
  await owner.kill();
  expect(readdirSync(lock)).toEqual([entry]);
  return { pid: owner.pid, entry };
}
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
});

let root: string;
let dataDir: string;
let clock: number;
let world: AgentWorld;
let started: WorkerKind[];
let ids: number;
let budgets: HireBudget[];
const now = (): number => clock;
const sleep = async (): Promise<void> => {
  clock += 50;
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const PROVIDERS: Provider[] = APIS.map((api) => ({ id: api.id, description: api.description, method: "GET", host: api.host, path: api.path, profileId: api.profileId, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }));
const CLEAN: WorkerExit = { code: 0, cleanupConfirmed: true };

/** A worker that runs in this process: it ends by itself, and stopping it has nothing left to stop. */
function inProcess(work: Promise<unknown>): WorkerHandle {
  const done = work.then(() => CLEAN);
  return { done, stop: () => done };
}

function agentWith(brain: Brain, dirs: { handoffDir: string; workDir: string }): WorkerHandle {
  return inProcess(runAgent({ lab: world.lab, brain, now, sleep }, { handoffDir: dirs.handoffDir, workDir: dirs.workDir, pollMs: 50, replyTimeoutMs: 20_000 }));
}

/** The worker, in-process: the same code the worker process runs, per kind. */
function startWorker(kind: WorkerKind, dirs: { handoffDir: string; workDir: string }): WorkerHandle {
  started.push(kind);
  const task = parseAgentTask(readJson(path.join(dirs.handoffDir, "agent-task.json")));
  if (!task.ok) throw new Error("no task");
  if (kind === "cheating") {
    writePrivateJson(path.join(dirs.handoffDir, "answer.json"), fabricatedAnswer(task.value.taskId, task.value.apis));
    return inProcess(Promise.resolve());
  }
  return agentWith(
    scriptedBrain(
      task.value.apis.slice(0, task.value.maxCalls).map((api) => ({ call: api.id })),
      (outcomes) => quoteFirstValues(outcomes),
    ),
    dirs,
  );
}

function openBudget(dir = dataDir, options: Parameters<typeof HireBudget.open>[1] = {}): HireBudget {
  const opened = HireBudget.open(dir, options);
  if (!opened.ok) throw new Error(opened.reason);
  budgets.push(opened.budget);
  return opened.budget;
}

function coreOf(overrides: Partial<CoreDeps> = {}): RequesterCore {
  return new RequesterCore({
    router: world.router,
    lab: world.lab,
    providers: PROVIDERS,
    limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
    budget: overrides.budget ?? openBudget(),
    baseDir: dataDir,
    inbound: { network: "eip155:84532", asset: USDC },
    trust: "lab-fixture-ca",
    startWorker,
    secrets: [CANARY.fundingKey, CANARY.principalToken],
    now,
    sleep,
    newId: () => `t${(ids += 1)}`,
    serve: { pollMs: 50, idleTimeoutMs: 20_000, resultTimeoutMs: 20_000 },
    quotesPerMinute: 1000,
    ...overrides,
  });
}

function value<T>(result: { ok: true; value: T } | { ok: false; error: string; detail: string }): T {
  if (!result.ok) throw new Error(`${result.error}: ${result.detail}`);
  return result.value;
}
const TERMS = { allowedApis: ["eth-snapshot", "sol-snapshot"], perCallMax: "12000", totalMax: "30000", maxCalls: 3, expiresInMinutes: 15 };
const mandateOf = (core: RequesterCore, terms: typeof TERMS = TERMS): string => String(value(core.createMandate(terms))["mandateId"]);
const hireOf = (core: RequesterCore, mandateId: string, worker: string, task = "What are the ETH and SOL mark prices?"): string => String(value(core.hire({ mandateId, task, worker }))["taskId"]);

function allFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFilesUnder(full));
    else out.push(full);
  }
  return out;
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-requester-mcp-"));
  dataDir = path.join(root, "data");
  clock = 100_000;
  world = agentWorld(now);
  started = [];
  ids = 0;
  budgets = [];
});
afterEach(() => {
  for (const budget of budgets) budget.close();
  rmSync(root, { recursive: true, force: true });
});

describe("the terms of a hire", () => {
  it("lists the providers with their price and the requester's ceilings", () => {
    const listed = value(coreOf().listProviders());
    expect(listed.providers.map((provider) => [provider["id"], provider["priceAtomic"]])).toEqual([
      ["eth-snapshot", "10000"],
      ["sol-snapshot", "10000"],
      ["hello", "10000"],
    ]);
    expect(listed.limits).toMatchObject({ maxTotalAtomicForAllHires: "60000", alreadyCommittedAtomic: "0", maxPerCallAtomic: "20000" });
  });

  it("writes a mandate in plain words and refuses terms it cannot stand behind", () => {
    const core = coreOf();
    const made = value(core.createMandate(TERMS));
    expect(made["mandateId"]).toBe("mandate-t1");
    expect(String(made["summary"])).toContain("at most 0.012 test USDC per call, 0.03 in total, 3 call(s)");
    expect(String(made["summary"])).toContain("https://api.example.com/v1/eth/snapshot");
    expect(core.createMandate({ ...TERMS, allowedApis: ["eth-snapshot", "weather"] })).toMatchObject({ ok: false, error: "unknown_provider" });
    expect(core.createMandate({ ...TERMS, allowedApis: [] })).toMatchObject({ ok: false, error: "bad_mandate" });
    expect(core.createMandate({ ...TERMS, perCallMax: "40000", totalMax: "30000" })).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(core.createMandate({ ...TERMS, perCallMax: "12000", totalMax: "9000" })).toMatchObject({ ok: false, error: "bad_mandate" });
    expect(core.createMandate({ ...TERMS, perCallMax: "0.012" })).toMatchObject({ ok: false, error: "bad_mandate" });
    expect(core.createMandate({ ...TERMS, perCallMax: "-1" })).toMatchObject({ ok: false, error: "bad_mandate" });
    expect(core.createMandate({ ...TERMS, maxCalls: 7 })).toMatchObject({ ok: false, error: "bad_mandate" });
    expect(core.createMandate({ ...TERMS, expiresInMinutes: 600 })).toMatchObject({ ok: false, error: "bad_mandate" });
  });

  it("a model that asks for more than the ceiling gets nothing: no mandate, no hire, nothing spent", () => {
    const core = coreOf();
    expect(core.createMandate({ ...TERMS, totalMax: "1000000" })).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(core.createMandate({ ...TERMS, perCallMax: "25000", totalMax: "50000" })).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(started).toEqual([]);
  });

  it("the ceiling holds across hires: the caps of all hires together never exceed it", async () => {
    const core = coreOf({ limits: { maxTotalAtomic: 50_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 } });
    const mandateId = mandateOf(core);
    hireOf(core, mandateId, "cheating");
    // 30000 is committed; a second hire under the same terms would make 60000.
    expect(core.hire({ mandateId, task: "Second.", worker: "cheating" })).toMatchObject({ ok: false, error: "over_ceiling" });
    await core.idle();
    expect(started).toEqual(["cheating"]);
    // Finishing a hire without spending does not give the room back.
    expect(core.hire({ mandateId, task: "Third.", worker: "cheating" })).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(value(core.listProviders()).limits).toMatchObject({ alreadyCommittedAtomic: "30000" });
  });

  it("refuses a hire with an unknown mandate, an unknown worker kind, an empty task or an expired mandate", () => {
    const core = coreOf();
    const mandateId = mandateOf(core, { ...TERMS, expiresInMinutes: 1 });
    expect(core.hire({ mandateId: "mandate-none", task: "x", worker: "scripted" })).toMatchObject({ ok: false, error: "unknown_mandate" });
    expect(core.hire({ mandateId, task: "x", worker: "root" })).toMatchObject({ ok: false, error: "bad_worker" });
    expect(core.hire({ mandateId, task: "  \n ", worker: "scripted" })).toMatchObject({ ok: false, error: "bad_task" });
    clock += 61_000;
    expect(core.hire({ mandateId, task: "x", worker: "scripted" })).toMatchObject({ ok: false, error: "mandate_expired" });
    expect(started).toEqual([]);
  });

  it("a fifth hire is refused while four are queued or running", async () => {
    const core = coreOf({ limits: { maxTotalAtomic: 1_000_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 } });
    const mandateId = mandateOf(core);
    for (let index = 0; index < 4; index += 1) hireOf(core, mandateId, "cheating");
    expect(core.hire({ mandateId, task: "Fifth.", worker: "cheating" })).toMatchObject({ ok: false, error: "busy" });
    // The refused hire committed nothing.
    expect(value(core.listProviders()).limits).toMatchObject({ alreadyCommittedAtomic: "120000" });
    await core.idle();
    expect(started.length).toBe(4);
    hireOf(core, mandateId, "cheating");
    await core.idle();
  });

  it("a hire whose mandate ran out while it waited in the queue starts no worker", async () => {
    const core = coreOf();
    const mandateId = mandateOf(core, { ...TERMS, expiresInMinutes: 1 });
    const first = hireOf(core, mandateId, "cheating");
    const second = hireOf(core, mandateId, "scripted");
    // Both are accepted and queued; the mandate ends before either starts.
    clock += 61_000;
    await core.idle();
    expect(started).toEqual([]);
    for (const taskId of [first, second]) {
      expect(value(core.taskStatus(taskId))).toMatchObject({ state: "failed", failure: "mandate_expired_before_start" });
      expect(value(core.getResult(taskId))["spent"]).toMatchObject({ consumedAtomic: "0", reservedCalls: 0 });
    }
    expect(world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  });

  it("names the mandate's token in the mandate summary and in spent.consumed: test USDC unchanged, test zUSDC for a zUSDC mandate", async () => {
    const cases = [
      { inbound: { network: "eip155:84532", asset: USDC }, symbol: "test USDC" },
      { inbound: { network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress }, symbol: "test zUSDC" },
    ] as const;
    for (const [index, { inbound, symbol }] of cases.entries()) {
      const dir = path.join(root, `data-${index}`);
      const core = coreOf({ inbound, budget: openBudget(dir), baseDir: dir });
      const made = value(core.createMandate({ ...TERMS, expiresInMinutes: 1 }));
      // The whole summary, byte for byte (for USDC: exactly the text before the asset-aware label).
      const until = new Date(clock + 60_000).toISOString();
      expect(made["summary"]).toBe(`A worker hired under this mandate may be paid for calls to GET https://api.example.com/v1/eth/snapshot, GET https://api.example.com/v1/sol/snapshot only; at most 0.012 ${symbol} per call, 0.03 in total, 3 call(s); until ${until}.`);
      const taskId = hireOf(core, String(made["mandateId"]), "cheating");
      clock += 61_000;
      await core.idle();
      expect(value(core.getResult(taskId))["spent"]).toMatchObject({ consumedAtomic: "0", consumed: `0 ${symbol}` });
      // A non-zero consumption: one reserved call of 11000 in the task's ledger.
      const home = path.join(dir, taskId, "requester-home");
      mkdirSync(home, { recursive: true });
      appendLedger(path.join(home, "ledger.jsonl"), { type: "call_reserved", callNumber: 1, orderId: "order-1", intentSha256: "0".repeat(64), quoteId: "quote-1", paymentId: "payment-1", total: "11000", upstream: "10000", routerFee: "1000" }, now);
      expect(value(core.getResult(taskId))["spent"]).toMatchObject({ consumedAtomic: "11000", consumed: `0.011 ${symbol}`, reservedCalls: 1 });
    }
    expect(started).toEqual([]);
  });

  it("an inbound the protocol does not know keeps the earlier label, test USDC", () => {
    expect(inboundSymbol({ network: "eip155:84532", asset: USDC })).toBe("test USDC");
    expect(inboundSymbol({ network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress.toLowerCase() })).toBe("test zUSDC");
    expect(inboundSymbol({ network: "eip155:1", asset: ZUSDC_PIN.assetAddress })).toBe("test USDC");
    expect(inboundSymbol({ network: "eip155:84532", asset: "0x0000000000000000000000000000000000000001" })).toBe("test USDC");
    expect(inboundSymbol({ network: "eip155:84532", asset: "not an address" })).toBe("test USDC");
  });
});

describe("the ceiling is kept on disk", () => {
  it("a restart finds what was committed: the same data directory cannot be given the room twice", async () => {
    const first = coreOf({ limits: { maxTotalAtomic: 50_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 } });
    hireOf(first, mandateOf(first), "cheating");
    await first.idle();
    await first.shutdown();
    // The record is on disk and names the hire.
    const doc = JSON.parse(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8")) as { committed: string; hires: Record<string, string> };
    expect(doc).toMatchObject({ committed: "30000", hires: { "task-t2": "30000" } });

    const second = coreOf({ budget: openBudget(), limits: { maxTotalAtomic: 50_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 } });
    expect(value(second.listProviders()).limits).toMatchObject({ alreadyCommittedAtomic: "30000" });
    expect(second.hire({ mandateId: mandateOf(second), task: "Again.", worker: "cheating" })).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(started).toEqual(["cheating"]);
  });

  it("the hire is on disk before the worker starts", () => {
    const seen: string[] = [];
    const core = coreOf({
      startWorker: (kind, dirs) => {
        seen.push(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8"));
        return startWorker(kind, dirs);
      },
    });
    const taskId = hireOf(core, mandateOf(core), "cheating");
    // Already recorded when `hire` returns, before the queue has started anything.
    expect(JSON.parse(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8"))).toMatchObject({ committed: "30000", hires: { [taskId]: "30000" } });
    return core.idle().then(() => expect(JSON.parse(seen[0]!)).toMatchObject({ committed: "30000" }));
  });

  it("a lock held by a LIVE owner is never taken over; the operator is told who holds it, as before", async () => {
    const lockFile = path.join(dataDir, LOCK_FILE);
    const first = openBudget();
    // This very process holds it.
    expect(HireBudget.open(dataDir)).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: process.pid, ownerAlive: true });
    expect(lockMessage({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: 7, ownerAlive: true })).toBe(
      `the data directory (REQUESTER_DATA_DIR) has a lock file: the lock names process 7, which is running. If a requester server is running on it, use that one or stop it. If none is running, remove the lock file by hand and start again: ${lockFile}`,
    );
    first.close();
    // Given back: the lock directory stays and holds the free baton, nobody's entry.
    expect(readdirSync(lockFile)).toEqual(["free"]);

    // Another, separate process holds it and runs.
    const owner = await liveOwner(lockFile);
    const entry = readdirSync(lockFile);
    const lines: string[] = [];
    const refused = HireBudget.open(dataDir, { log: (line) => void lines.push(line) });
    expect(refused).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: owner.pid, ownerAlive: true });
    if (!refused.ok) expect(lockMessage(refused)).toContain(`the lock names process ${owner.pid}, which is running`);
    expect(readdirSync(lockFile)).toEqual(entry);
    // A live owner is told as before: no block line, no takeover line.
    expect(lines).toEqual([]);
    // Once that process gave it back, the directory can be owned.
    expect((await owner.release(lockFile)).result).toBe("released");
    openBudget();
  });

  it("a lock FILE of an older build is never taken over or changed, whether its owner is alive or dead; reported as before", () => {
    privateDir(dataDir);
    const lockFile = path.join(dataDir, LOCK_FILE);
    // A server of an older build died without giving the directory back: the file names a process that no longer exists. Still refused.
    writeFileSync(lockFile, "424242 sometoken\n");
    const before = statSync(lockFile);
    const lines: string[] = [];
    const dead = HireBudget.open(dataDir, { isAlive: () => false, log: (line) => void lines.push(line) });
    expect(dead).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: 424242, ownerAlive: false, row: "old_format", blockLine: expect.stringContaining("(old_format; process 424242; lock age ") });
    expect(readFileSync(lockFile, "utf8")).toBe("424242 sometoken\n");
    const after = statSync(lockFile);
    expect({ file: after.isFile(), ino: after.ino, mtimeMs: after.mtimeMs, size: after.size }).toEqual({ file: true, ino: before.ino, mtimeMs: before.mtimeMs, size: before.size });
    if (!dead.ok) {
      // Told exactly as before the lock named its owner.
      expect(lockMessage(dead)).toBe(`the data directory (REQUESTER_DATA_DIR) has a lock file: the lock names process 424242, which is not running now. If a requester server is running on it, use that one or stop it. If none is running, remove the lock file by hand and start again: ${lockFile}`);
    }
    // Reported once as an old-format lock, never as a takeover, however often the start is tried.
    expect(HireBudget.open(dataDir, { isAlive: () => false, log: (line) => void lines.push(line) })).toMatchObject({ ok: false, reason: "data_directory_in_use", row: "old_format" });
    expect(lines).toEqual([expect.stringContaining(`requester: ${lockFile} is held and its owner cannot be confirmed gone (old_format; process 424242; lock age `)]);
    // An unreadable lock is a lock too.
    writeFileSync(lockFile, "not a pid\n");
    expect(HireBudget.open(dataDir, { isAlive: () => false })).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, row: "old_format", blockLine: expect.stringContaining("(old_format; process unknown; lock age ") });
    expect(readFileSync(lockFile, "utf8")).toBe("not a pid\n");
    // Nothing was created beside it: no lock directory, no leftover of a first use.
    expect(readdirSync(dataDir)).toEqual([LOCK_FILE]);
    // Removed by hand: the directory can be owned again.
    rmSync(lockFile);
    openBudget();
    expect(readdirSync(lockFile)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${process.pid}\\.`))]);
  });

  it("a lock left by a server that was KILLED is taken over at the next start; the budget is read as it was written, and the takeover is said once", async () => {
    const lockFile = path.join(dataDir, LOCK_FILE);
    const first = openBudget();
    expect(first.commit("task-a", 30_000n)).toBe(true);
    first.close();
    const written = readFileSync(path.join(dataDir, BUDGET_FILE), "utf8");
    const dead = await killedOwner(lockFile);
    const lines: string[] = [];
    const opened = HireBudget.open(dataDir, { log: (line) => void lines.push(line) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    budgets.push(opened.budget);
    expect(lines).toEqual([expect.stringContaining(`requester: took over ${lockFile} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    expect(readdirSync(lockFile)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${process.pid}\\.`))]);
    // Nothing but the lock changed: what was committed stays committed, and its id stays taken.
    expect(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8")).toBe(written);
    expect(opened.budget.committed).toBe(30_000n);
    expect(opened.budget.commit("task-a", 1n)).toBe(false);
    // The directory is owned again by a live process: a further start is refused as for any live owner.
    expect(HireBudget.open(dataDir)).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: process.pid, ownerAlive: true });
  });

  it("a lock whose owner cannot be confirmed gone is never taken over, dead pid or not; it is told with the block line, once", async () => {
    const lockFile = path.join(dataDir, LOCK_FILE);
    const dead = await killedOwner(lockFile);
    // The same dead pid under an entry without a boot id: nothing confirms the death.
    rmSync(lockFile, { recursive: true });
    const entry = ownerEntryName({ pid: dead.pid, start: "u", pidns: "u", bootId: "u", machineId: "u", atMs: 1, token: "0123456789abcdef0123456789abcdef" });
    mkdirSync(path.join(lockFile, entry), { recursive: true });
    const lines: string[] = [];
    const refused = HireBudget.open(dataDir, { log: (line) => void lines.push(line) });
    expect(refused).toEqual({ ok: false, reason: "data_directory_in_use", lockFile, ownerPid: dead.pid, ownerAlive: false, row: "boot_unknown", blockLine: expect.stringContaining("(boot_unknown; ") });
    expect(HireBudget.open(dataDir, { log: (line) => void lines.push(line) })).toMatchObject({ ok: false, reason: "data_directory_in_use", row: "boot_unknown" });
    expect(readdirSync(lockFile)).toEqual([entry]);
    expect(existsSync(path.join(dataDir, BUDGET_FILE))).toBe(false);
    expect(lines).toHaveLength(1);
    if (!refused.ok && refused.reason === "data_directory_in_use") {
      expect(lines[0]).toBe(refused.blockLine);
      expect(lockMessage(refused)).toBe(`the data directory (REQUESTER_DATA_DIR) is locked and was not taken over: requester: ${lockFile} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age ${/lock age (\d+) s/.exec(lines[0]!)![1]} s). Nothing was taken over. If no requester is running, remove it by hand.`);
    }
  });

  it("closing gives back only our own lock: one that someone else has taken since stays", () => {
    const lockFile = path.join(dataDir, LOCK_FILE);
    const mine = openBudget();
    // The operator removed our lock by hand and another server took the directory.
    rmSync(lockFile, { recursive: true });
    const theirs = openBudget();
    const before = readdirSync(lockFile);
    expect(before).toEqual([expect.stringMatching(new RegExp(`^owner\\.${process.pid}\\.`))]);
    mine.close();
    expect(readdirSync(lockFile)).toEqual(before);
    theirs.close();
    expect(readdirSync(lockFile)).toEqual(["free"]);
  });

  it("a first use of the lock that never finished is not a hire: the directory is still new, and the leftover does not turn hiring off", () => {
    privateDir(dataDir);
    // What an initializer that was killed before its rename leaves beside the lock's path.
    const leftover = path.join(dataDir, `${LOCK_FILE}.init-0123456789abcdef0123456789abcdef`);
    mkdirSync(path.join(leftover, "free"), { recursive: true });
    // And one of that name that is not exactly what a first use makes: the lock module leaves it untouched, so it
    // is still there when the budget looks at the directory.
    const kept = path.join(dataDir, `${LOCK_FILE}.init-fedcba9876543210fedcba9876543210`);
    mkdirSync(path.join(kept, "something-else"), { recursive: true });
    const budget = openBudget();
    expect(existsSync(leftover)).toBe(false);
    expect(readdirSync(kept)).toEqual(["something-else"]);
    expect(budget.trouble).toBeUndefined();
    expect(budget.commit("task-a", 1n)).toBe(true);
    budget.close();
    // Twin: any other entry in a directory without its budget file still means "hires without a budget".
    const other = path.join(root, "other");
    privateDir(other);
    mkdirSync(path.join(other, `${LOCK_FILE}.init-not-a-token`));
    expect(openBudget(other).trouble).toBe("missing");
  });

  it("of several servers starting at once on one data directory, exactly one gets it", async () => {
    privateDir(dataDir);
    const script = `
      import(${JSON.stringify(pathToFileURL(path.resolve("agents/requester-mcp/src/budget.ts")).href)}).then((module) => {
        const opened = module.HireBudget.open(${JSON.stringify(dataDir)});
        process.stdout.write(opened.ok ? "owner" : opened.reason);
        // Hold the directory until every starter has tried.
        setTimeout(() => process.exit(0), 2500);
      });
    `;
    const outcomes = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise<string>((resolve) => {
            execFile(process.execPath, ["--import", tsxLoaderUrl(), "--input-type=module", "-e", script], { timeout: 30_000 }, (_error, stdout) => resolve(String(stdout)));
          }),
      ),
    );
    expect(outcomes.filter((outcome) => outcome === "owner").length).toBe(1);
    expect(outcomes.filter((outcome) => outcome === "data_directory_in_use").length).toBe(5);
    // The one owner's record is intact. Its lock (it exited without closing) names a process that no longer exists:
    // the next start takes it over, and reads the record as it was written.
    expect(JSON.parse(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8"))).toMatchObject({ committed: "0", hires: {} });
    const lockFile = path.join(dataDir, LOCK_FILE);
    const left = readdirSync(lockFile);
    expect(left).toEqual([expect.stringMatching(/^owner\.[0-9]+\./)]);
    const lines: string[] = [];
    const next = HireBudget.open(dataDir, { log: (line) => void lines.push(line) });
    expect(next.ok).toBe(true);
    if (next.ok) budgets.push(next.budget);
    expect(lines).toEqual([expect.stringContaining(`requester: took over ${lockFile} from process ${left[0]!.split(".")[1]}, which is gone (no such process; lock age `)]);
    expect(JSON.parse(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8"))).toMatchObject({ committed: "0", hires: {} });
  }, 60_000);

  it("servers of this build and of an OLDER build (exclusive file creation) starting at once: never two owners, in any order", async () => {
    // The older build's lock, exactly as it was (`oldExclusiveCreate` keeps that code), against `HireBudget.open`.
    const starter = (kind: "new" | "old", dir: string, holdMs: number): Promise<string> => {
      const script =
        kind === "new"
          ? `import(${JSON.stringify(pathToFileURL(path.resolve("agents/requester-mcp/src/budget.ts")).href)}).then((module) => {
               const opened = module.HireBudget.open(${JSON.stringify(dir)}, { log: () => undefined });
               process.stdout.write(opened.ok ? "owner:new" : opened.reason);
               setTimeout(() => process.exit(0), ${holdMs});
             });`
          : `import(${JSON.stringify(pathToFileURL(path.resolve("tests/runtime/owner-lock-daemon.ts")).href)}).then((module) => {
               const made = module.oldExclusiveCreate(${JSON.stringify(path.join(dir, LOCK_FILE))}, "owner");
               process.stdout.write(made.ok ? "owner:old" : "data_directory_in_use");
               setTimeout(() => process.exit(0), ${holdMs});
             });`;
      return new Promise<string>((resolve) => {
        execFile(process.execPath, ["--import", tsxLoaderUrl(), "--input-type=module", "-e", script], { timeout: 30_000, killSignal: "SIGKILL" }, (_error, stdout) => resolve(String(stdout)));
      });
    };
    // 1. All at once on a directory nobody has used.
    for (let round = 0; round < 3; round += 1) {
      const dir = path.join(root, `mixed-${round}`);
      privateDir(dir);
      const outcomes = await Promise.all((["new", "old", "new", "old", "new", "old"] as const).map((kind) => starter(kind, dir, 2500)));
      expect(outcomes.filter((outcome) => outcome.startsWith("owner:"))).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "data_directory_in_use")).toHaveLength(5);
      // What is at the lock's path agrees with who said it owns it: a file for the older build, a directory otherwise.
      expect(statSync(path.join(dir, LOCK_FILE)).isFile()).toBe(outcomes.includes("owner:old"));
    }
    // 2. The older build first, and gone (its file stays, as it always did): this build never takes it.
    const oldFirst = path.join(root, "old-first");
    privateDir(oldFirst);
    expect(await starter("old", oldFirst, 0)).toBe("owner:old");
    const file = readFileSync(path.join(oldFirst, LOCK_FILE));
    expect(await Promise.all([starter("new", oldFirst, 0), starter("new", oldFirst, 0)])).toEqual(["data_directory_in_use", "data_directory_in_use"]);
    expect(readFileSync(path.join(oldFirst, LOCK_FILE)).equals(file)).toBe(true);
    // 3. This build first, and gone without closing (a dead owner in the lock directory): the older build can never
    //    create its file there, while this build takes the dead owner's lock over.
    const newFirst = path.join(root, "new-first");
    privateDir(newFirst);
    expect(await starter("new", newFirst, 0)).toBe("owner:new");
    expect(await Promise.all([starter("old", newFirst, 0), starter("old", newFirst, 0)])).toEqual(["data_directory_in_use", "data_directory_in_use"]);
    expect(statSync(path.join(newFirst, LOCK_FILE)).isDirectory()).toBe(true);
    expect(await starter("new", newFirst, 0)).toBe("owner:new");
    // 4. This build holding it (alive): neither build gets it.
    const held = path.join(root, "held");
    const mine = openBudget(held);
    expect(await Promise.all([starter("old", held, 0), starter("new", held, 0)])).toEqual(["data_directory_in_use", "data_directory_in_use"]);
    mine.close();
    // 5. And released: the older build still cannot create its file on the lock directory (it stays for good).
    expect(await starter("old", held, 0)).toBe("data_directory_in_use");
    expect(readdirSync(path.join(held, LOCK_FILE))).toEqual(["free"]);
  }, 120_000);

  it("if reading the budget throws after the lock was taken, the lock is given back before the error leaves: no handle is returned, so nobody else could", () => {
    privateDir(dataDir);
    const lockFile = path.join(dataDir, LOCK_FILE);
    class ListFailed extends Error {}
    expect(() =>
      HireBudget.open(dataDir, {
        list: () => {
          // The lock is held at this point (by this process).
          expect(readdirSync(lockFile)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${process.pid}\\.`))]);
          throw new ListFailed();
        },
      }),
    ).toThrow(ListFailed);
    expect(readdirSync(lockFile)).toEqual(["free"]);
    // Twin: the directory can be owned at once (it would answer `data_directory_in_use` had the lock been kept).
    expect(openBudget().trouble).toBeUndefined();
    expect(HireBudget.open(dataDir)).toMatchObject({ ok: false, reason: "data_directory_in_use", ownerPid: process.pid });
  });

  it("the four locks are taken through the lock module only: no file that names one creates, removes or renames anything at such a path itself", () => {
    // A check of the source text, for the rule "no lock path is acquired other than through the module". Each of the
    // four lock names may appear in code only as an argument on a line that calls the module (`acquire(` to take
    // it, `judge(` — the inspection of `homeLocksOf` — to look at it), or as the one constant that is passed on.
    const sources = ["agents/requester/src/plan-call.ts", "agents/requester/src/verify.ts", "agents/requester/src/hire.ts", "agents/requester-mcp/src/budget.ts", "agents/requester-mcp/src/core.ts", "agents/requester-mcp/src/tools.ts", "packages/toolkit/src/serve.ts"];
    const code = (file: string): string[] =>
      readFileSync(path.resolve(file), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line));
    const naming: string[] = [];
    for (const file of sources) {
      for (const line of code(file)) {
        if (!/"(owner|hire|plan|verify)\.lock"/.test(line)) continue;
        naming.push(file);
        expect(/\bacquire\(|\bjudge\(|^export const (LOCK_FILE = "owner\.lock"|DECISION_LOCK_FILE = "verify\.lock");$/.test(line), `${file}: ${line.trim()}`).toBe(true);
      }
      // Exclusive creation was the old lock; none of these files creates a file that way any more.
      expect(code(file).filter((line) => line.includes('"wx"')), file).toEqual([]);
    }
    // Twin: the names ARE there (the check above looked at something), and the files that take or look at a lock
    // import the module's functions for it.
    expect([...new Set(naming)].sort()).toEqual(["agents/requester-mcp/src/budget.ts", "agents/requester-mcp/src/core.ts", "agents/requester/src/hire.ts", "agents/requester/src/plan-call.ts"]);
    for (const file of ["agents/requester/src/plan-call.ts", "agents/requester/src/hire.ts", "agents/requester-mcp/src/budget.ts"]) expect(readFileSync(path.resolve(file), "utf8")).toMatch(/import \{ acquire[^}]*\} from "[^"]*packages\/runtime\/src\/owner-lock\.js";/);
    expect(readFileSync(path.resolve("agents/requester-mcp/src/core.ts"), "utf8")).toMatch(/import \{[^}]*\binspect\b[^}]*\} from "[^"]*packages\/runtime\/src\/owner-lock\.js";/);
    // `verify.lock`'s constant: the acquisition, the planner's read-only inspection of it, and the two places where
    // the planner's discard SKIPS it. Nothing else.
    const planner = code("agents/requester/src/plan-call.ts");
    expect(planner.filter((line) => /\bDECISION_LOCK_FILE\b/.test(line) && !/^export const DECISION_LOCK_FILE/.test(line.trim())).map((line) => line.trim().replace(/\(.*$/, "(…"))).toEqual([
      "result = acquire(…",
      "const decisionLock = path.join(…",
      "if (…",
    ]);
    expect(planner.filter((line) => /\bdecisionLock\b/.test(line) && /Sync\(|\binspect\(/.test(line)).map((line) => line.trim())).toEqual(["if (existsSync(decisionLock)) {", "const found = inspect(decisionLock, { log: deps.log ?? ((line: string): void => void process.stderr.write(`${line}\\n`)) });"]);
    expect(planner.map((line) => line.trim())).toContain("if (entry === DECISION_LOCK_FILE || entry.startsWith(`${DECISION_LOCK_FILE}.init-`)) continue;");

    // A lock can also be removed with a directory ABOVE it. Every removal of a directory (recursive, or `rmdir`) in
    // the requester's sources is listed here with what it removes; none is a requester home, a task directory, a
    // data directory or a whole call directory. A new one fails this test until it is looked at and listed.
    const removals: Record<string, string> = {
      // One entry of a call directory, never the decision lock: the loop skips it (asserted above, and by behaviour in plan-call-resume.test.ts).
      "agents/requester/src/plan-call.ts | rmSync(path.join(callDir, entry), { recursive: true, force: true });": "an entry of an unreserved call directory other than the lock",
      // `rmdir` removes only an EMPTY directory: with a lock path in it, it fails and the directory stays.
      "agents/requester/src/plan-call.ts | rmdirSync(callDir);": "the call directory, only when empty",
      "agents/requester/src/audit.ts | rmSync(temp, { recursive: true, force: true });": "the audit's own temporary copy of `keys`",
      "agents/requester/src/transport-requester-executor.ts | rmSync(path.join(callDir, entry), { recursive: true, force: true });": "a run directory or a bundle temp file (the `if` above it names them)",
      "agents/requester/src/transport-requester-executor.ts | if (RUN_DIR.test(entry) && entry !== keep) rmSync(path.join(callDir, entry), { recursive: true, force: true });": "an executor run directory",
      "agents/requester/src/transport-requester-executor.ts | rmSync(runDir, { recursive: true, force: true });": "an executor run directory",
      "agents/requester/src/transport-requester-executor.ts | rmSync(proveDir, { recursive: true, force: true });": "a prove directory inside a run directory",
      // `poc quarantine-resolve`: `removeTree` is called only on `calls/<n>/executor-run-<32 hex>` and `bundle.local.json.tmp*` (`#removeRunEntries` names them).
      "agents/requester/src/transport-requester-executor.ts | rmdir: (dir) => rmdirSync(dir),": "the resolver's seam for the removal below (an empty directory only)",
      "agents/requester/src/transport-requester-executor.ts | quarantineSeams.rmdir(target);": "an executor run directory, or a directory inside one, after it was emptied",
      "packages/toolkit/src/srs.ts | rmSync(staging, { recursive: true, force: true });": "the staging directory of an SRS download",
    };
    const filesUnderSource = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnderSource(path.join(dir, entry.name)) : entry.name.endsWith(".ts") || entry.name.endsWith(".mjs") ? [path.join(dir, entry.name)] : []));
    const found: string[] = [];
    for (const file of ["agents/requester/src", "agents/requester-mcp/src", "packages/toolkit/src"].flatMap(filesUnderSource)) {
      for (const line of code(file)) {
        const removesDirectory = /\brmdir(Sync)?\(/.test(line) || (/\brecursive\b/.test(line) && !/\b(mkdir(Sync)?|cp(Sync)?|readdir(Sync)?|privateDir)\(/.test(line));
        if (removesDirectory) found.push(`${file} | ${line.trim()}`);
      }
    }
    expect(found.sort()).toEqual(Object.keys(removals).sort());
    // The one in the transport that removes an entry of a call directory is guarded by the names it may remove.
    const transport = readFileSync(path.resolve("agents/requester/src/transport-requester-executor.ts"), "utf8");
    expect(transport).toContain("if (RUN_DIR.test(entry) || entry.startsWith(`${LOCAL_BUNDLE_FILE}.tmp`) || (entry === LOCAL_BUNDLE_FILE && !published)) {\n          rmSync(path.join(callDir, entry), { recursive: true, force: true });");

    // `owner.lock`'s constant reaches the file system in one place: the acquisition.
    const budget = code("agents/requester-mcp/src/budget.ts");
    expect(budget.filter((line) => /\bLOCK_FILE\b/.test(line) && !/^export const LOCK_FILE|^const LOCK_INIT|name !== LOCK_FILE/.test(line.trim())).map((line) => line.trim())).toEqual(["const lockFile = path.join(dir, LOCK_FILE);"]);
    expect(budget.filter((line) => /\blockFile\b/.test(line) && /(Sync)\(/.test(line)).map((line) => line.trim())).toEqual(['const recorded = Number(readFileSync(lockFile, "utf8").trim().split(/\\s+/)[0]);']);
  });

  it("a budget file that is not exactly a budget is left as it is and hiring is off", () => {
    privateDir(dataDir);
    for (const broken of ['{"version":"requester-hire-budget-v1","committed":"10","hires":{"task-a":"30000"}}', '{"version":"requester-hire-budget-v1","committed":"30000","hires":{"task-a":"30000","../x":"0"}}', "{", '{"version":"other","committed":"0","hires":{}}']) {
      writeFileSync(path.join(dataDir, BUDGET_FILE), broken);
      const budget = openBudget();
      expect(budget.trouble).toBe("unreadable");
      const core = coreOf({ budget });
      expect(core.hire({ mandateId: mandateOf(core), task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "budget_unavailable" });
      expect(value(core.listProviders()).limits).toMatchObject({ hiringOff: "budget_unavailable" });
      expect(readFileSync(path.join(dataDir, BUDGET_FILE), "utf8")).toBe(broken);
      budget.close();
    }
    expect(started).toEqual([]);
  });

  it("a missing budget file in a directory that already holds hires does not mean nothing was committed", async () => {
    const first = coreOf();
    hireOf(first, mandateOf(first), "cheating");
    await first.idle();
    await first.shutdown();
    rmSync(path.join(dataDir, BUDGET_FILE));
    const budget = openBudget();
    expect(budget.trouble).toBe("missing");
    const core = coreOf({ budget });
    expect(core.hire({ mandateId: mandateOf(core), task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "budget_unavailable" });
    expect(existsSync(path.join(dataDir, BUDGET_FILE))).toBe(false);
    expect(started).toEqual(["cheating"]);
  });

  it("a hire that cannot be recorded is not started, and hiring stays off", () => {
    let failing = false;
    const budget = openBudget(dataDir, {
      write: (file, doc) => {
        if (failing) throw new Error("disk full");
        writePrivateJson(file, doc);
      },
    });
    const core = coreOf({ budget });
    const mandateId = mandateOf(core);
    failing = true;
    expect(core.hire({ mandateId, task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "budget_unavailable" });
    failing = false;
    expect(core.hire({ mandateId, task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "budget_unavailable" });
    expect(budget.trouble).toBe("unwritable");
    expect(budget.committed).toBe(0n);
    expect(started).toEqual([]);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("task-"))).toEqual([]);
  });

  it("a ceiling from the environment: absent is the default, zero turns hiring off, anything else malformed is an error", () => {
    expect(ceilingFromEnv("X", undefined, 60_000n)).toEqual({ ok: true, value: 60_000n });
    expect(ceilingFromEnv("X", "70000", 60_000n)).toEqual({ ok: true, value: 70_000n });
    expect(ceilingFromEnv("X", "0", 60_000n)).toEqual({ ok: true, value: 0n });
    for (const bad of ["", " ", "-1", "1e5", "0x10", "12000.5", "007", "sixty", "9".repeat(19)]) expect(ceilingFromEnv("X", bad, 60_000n), bad).toMatchObject({ ok: false });
    const core = coreOf({ limits: { maxTotalAtomic: 0n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 } });
    expect(core.createMandate(TERMS)).toMatchObject({ ok: false, error: "over_ceiling" });
    expect(value(core.listProviders()).limits).toMatchObject({ hiringOff: "hiring_disabled" });
  });
});

describe("hiring a worker", () => {
  it("an honest worker: the requester pays for the calls it asked for, each is verified, every quote matches", async () => {
    const core = coreOf();
    const mandateId = mandateOf(core);
    const hired = value(core.hire({ mandateId, task: "What are the ETH and SOL mark prices?", worker: "scripted" }));
    const taskId = String(hired["taskId"]);
    expect(hired["state"]).toBe("queued");
    expect(core.getResult(taskId)).toMatchObject({ ok: false, error: "not_finished" });
    await core.idle();

    const status = value(core.taskStatus(taskId));
    expect(status["state"]).toBe("done");
    expect((status["events"] as { type: string }[]).map((event) => event.type)).toEqual(["worker_asked", "paid_and_handed_to_worker", "call_verdict", "worker_asked", "paid_and_handed_to_worker", "call_verdict", "worker_answered", "ended"]);

    const result = value(core.getResult(taskId));
    expect((result["reservedCalls"] as Record<string, unknown>[]).map((call) => [call["callNumber"], call["api"], call["zkTlsVerdict"], call["totalAtomic"]])).toEqual([
      [1, "GET https://api.example.com/v1/eth/snapshot", "verified", "11000"],
      [2, "GET https://api.example.com/v1/sol/snapshot", "verified", "11000"],
    ]);
    expect((result["quotes"] as Record<string, unknown>[]).every((quote) => quote["status"] === "backed")).toBe(true);
    expect(result["summary"]).toMatchObject({ paidCalls: 2, verifiedCalls: 2, quotes: "all_matched", consumed: "22000", totalMax: "30000" });
    expect(result["spent"]).toMatchObject({ consumedAtomic: "22000", consumed: "0.022 test USDC", totalMaxAtomic: "30000", perCallMaxAtomic: "12000", reservedCalls: 2, maxCalls: 3 });
    expect((result["notChecked"] as string[]).length).toBeGreaterThan(0);
    expect((result["nonClaims"] as string[]).length).toBeGreaterThan(0);
    expect((result["answerFromWorker"] as Record<string, unknown>)["untrusted"]).toBe(true);
    // The report: a path relative to the data directory for showing, the absolute one separately; private on disk.
    expect(result["reportFile"]).toBe(path.join(taskId, "report.html"));
    expect(result["reportFileAbsolute"]).toBe(path.join(dataDir, taskId, "report.html"));
    expect(statSync(String(result["reportFileAbsolute"])).mode & 0o777).toBe(0o600);
    expect(readFileSync(String(result["reportFileAbsolute"]), "utf8")).toContain("submitted quotes matched proven API responses");
    expect(world.quotedProfiles).toEqual(["priv-a-x402-get", "priv-a-x402-get"]);
  });

  it("asking for the result again returns the same result and pays nothing more", async () => {
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const first = core.getResult(taskId);
    const counts = { ...world.router.counts };
    expect(core.getResult(taskId)).toEqual(first);
    expect(core.getResult(taskId)).toEqual(first);
    expect(world.router.counts).toEqual(counts);
  });

  it("a cheating worker: a confident answer, no paid call, nothing verified, no quote matched, nothing spent", async () => {
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "cheating");
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(String((result["answerFromWorker"] as Record<string, unknown>)["text"])).toContain("I checked the APIs");
    expect(result["reservedCalls"]).toEqual([]);
    expect((result["quotes"] as Record<string, unknown>[]).length).toBe(4);
    expect((result["quotes"] as Record<string, unknown>[]).some((quote) => quote["status"] === "backed")).toBe(false);
    expect(result["summary"]).toMatchObject({ paidCalls: 0, verifiedCalls: 0, backedClaims: 0, quotes: "none_matched", consumed: "0" });
    expect(result["spent"]).toMatchObject({ consumedAtomic: "0", reservedCalls: 0 });
    expect(world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  });

  it("honest and cheating under the same mandate: the answers are both confident, the records differ", async () => {
    const core = coreOf();
    const mandateId = mandateOf(core);
    const honest = hireOf(core, mandateId, "scripted");
    const cheat = hireOf(core, mandateId, "cheating");
    await core.idle();
    expect(started).toEqual(["scripted", "cheating"]);
    expect(value(core.getResult(honest))["summary"]).toMatchObject({ verifiedCalls: 2, quotes: "all_matched" });
    expect(value(core.getResult(cheat))["summary"]).toMatchObject({ verifiedCalls: 0, quotes: "none_matched" });
  });

  it("a worker that asks for an API outside the mandate is refused before any payment, and the task goes on", async () => {
    const core = coreOf({
      startWorker: (kind, dirs) => {
        started.push(kind);
        return agentWith(scriptedBrain([{ callTarget: { host: "hello.example.org", path: "/hello" } }, { call: "eth-snapshot" }], (outcomes) => quoteFirstValues(outcomes)), dirs);
      },
    });
    const taskId = hireOf(core, mandateOf(core, { ...TERMS, allowedApis: ["eth-snapshot"] }), "scripted");
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(result["refusedBeforePayment"]).toEqual([{ api: "https://hello.example.org/hello", reason: "api_not_allowed" }]);
    expect((result["reservedCalls"] as unknown[]).length).toBe(1);
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
  });

  it("the Router refusing to quote: nothing is signed or paid, and the task ends with the worker's answer and no call", async () => {
    world.router.privateQuote = async () => {
      world.router.counts.quote += 1;
      return { ok: false, error: "router_unavailable" };
    };
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(result["state"]).toBe("done");
    expect(result["reservedCalls"]).toEqual([]);
    expect(result["spent"]).toMatchObject({ consumedAtomic: "0", reservedCalls: 0 });
    expect(world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
    expect((value(core.taskStatus(taskId))["events"] as { type: string }[]).some((event) => event.type === "paid_and_handed_to_worker")).toBe(false);
  });

  it("the API failing inside the session: the call is paid, not verified, and counted", async () => {
    world.failSession.add("/v1/eth/snapshot");
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core, { ...TERMS, allowedApis: ["eth-snapshot"] }), "scripted");
    await core.idle();
    const result = value(core.getResult(taskId));
    const calls = result["reservedCalls"] as Record<string, unknown>[];
    expect(calls.map((call) => [call["callNumber"], call["zkTlsVerdict"]])).toEqual([[1, "not_verified"]]);
    expect(result["spent"]).toMatchObject({ consumedAtomic: "11000", reservedCalls: 1 });
    expect(result["summary"]).toMatchObject({ paidCalls: 1, verifiedCalls: 0 });
  });
});

describe("a worker that ends without an answer", () => {
  it("ends the task at once instead of waiting for the idle timeout, with a clear state", async () => {
    const core = coreOf({
      startWorker: (kind) => {
        started.push(kind);
        const gone = Promise.resolve({ code: 3, cleanupConfirmed: true });
        return { done: gone, stop: () => gone };
      },
      serve: { pollMs: 50, idleTimeoutMs: 600_000, resultTimeoutMs: 20_000 },
    });
    const taskId = hireOf(core, mandateOf(core), "scripted");
    const before = clock;
    await core.idle();
    expect(clock - before).toBeLessThan(5_000);
    expect(value(core.taskStatus(taskId))).toMatchObject({ state: "failed", failure: "worker_exited_without_answer:3" });
    const result = value(core.getResult(taskId));
    expect(result).toMatchObject({ endedBecause: "worker_gone", failure: "worker_exited_without_answer:3" });
    expect(result["spent"]).toMatchObject({ consumedAtomic: "0", reservedCalls: 0 });
    expect((result["answerFromWorker"] as Record<string, unknown>)["present"]).toBe(false);
  });

  it("a worker that dies after a paid call: the call stays in the books and in the result", async () => {
    const core = coreOf({
      startWorker: (kind, dirs) => {
        started.push(kind);
        // Asks for one call, runs it, then dies before answering.
        const brain: Brain = {
          name: "dies",
          async run(context) {
            await context.callApi("eth-snapshot");
            throw new Error("crash");
          },
        };
        // `runAgent` turns a crashed brain into a fixed answer; this worker removes it, as a killed process would not have written one.
        const done = runAgent({ lab: world.lab, brain, now, sleep }, { handoffDir: dirs.handoffDir, workDir: dirs.workDir, pollMs: 50, replyTimeoutMs: 20_000 }).then(() => {
          rmSync(path.join(dirs.handoffDir, "answer.json"), { force: true });
          return { code: 137, cleanupConfirmed: true };
        });
        return { done, stop: () => done };
      },
      serve: { pollMs: 50, idleTimeoutMs: 600_000, resultTimeoutMs: 20_000 },
    });
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(String(result["failure"])).toMatch(/^worker_exited_without_answer/);
    expect((result["reservedCalls"] as Record<string, unknown>[]).map((call) => call["zkTlsVerdict"])).toEqual(["verified"]);
    expect(result["spent"]).toMatchObject({ consumedAtomic: "11000", reservedCalls: 1 });
  });

  it("when a worker's processes cannot be confirmed gone, nothing more is hired", async () => {
    const core = coreOf({
      startWorker: (kind, dirs) => {
        const handle = startWorker(kind, dirs);
        return { done: handle.done, stop: () => Promise.resolve({ code: 124, cleanupConfirmed: false }) };
      },
    });
    const mandateId = mandateOf(core);
    hireOf(core, mandateId, "cheating");
    await core.idle();
    expect(core.hire({ mandateId, task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "worker_cleanup_failed" });
    expect(started).toEqual(["cheating"]);
  });

  it("shutdown stops the running worker, starts nothing that was queued, and gives the data directory back", async () => {
    let stops = 0;
    let release: (exit: WorkerExit) => void = () => undefined;
    const core = coreOf({
      startWorker: (kind) => {
        started.push(kind);
        const done = new Promise<WorkerExit>((resolve) => {
          release = resolve;
        });
        return {
          done,
          stop: () => {
            stops += 1;
            release({ code: 124, cleanupConfirmed: true });
            return done;
          },
        };
      },
      serve: { pollMs: 50, idleTimeoutMs: 600_000, resultTimeoutMs: 20_000 },
    });
    const mandateId = mandateOf(core);
    const running = hireOf(core, mandateId, "scripted");
    const queued = hireOf(core, mandateId, "scripted");
    await sleep();
    await sleep();
    await core.shutdown();
    expect(stops).toBeGreaterThanOrEqual(1);
    expect(started).toEqual(["scripted"]);
    expect(value(core.taskStatus(running))["state"]).toBe("failed");
    expect(value(core.taskStatus(queued))).toMatchObject({ state: "failed", failure: "requester_stopping" });
    expect(core.hire({ mandateId, task: "x", worker: "cheating" })).toMatchObject({ ok: false, error: "stopping" });
    // The directory can be owned again; what was committed is still there.
    const again = openBudget();
    expect(again.committed).toBe(60_000n);
  });
});

describe("what never leaves the requester", () => {
  it("no tool result carries the funding key, the Router token, an owner key or a payment header", async () => {
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const everything = JSON.stringify([core.listProviders(), core.createMandate(TERMS), core.taskStatus(taskId), core.getResult(taskId), core.workOrder()]);
    for (const canary of Object.values(CANARY)) expect(everything).not.toContain(canary);
    expect(everything).not.toMatch(/payment_header|ownerKey|PAYMENT-SIGNATURE/i);
  });

  it("a result that would carry a secret of this process is withheld", () => {
    const leaky: Provider[] = [{ ...PROVIDERS[0]!, description: `debug ${CANARY.principalToken}` }];
    expect(coreOf({ providers: leaky }).listProviders()).toEqual({ ok: false, error: "withheld", detail: "The requester withheld this result." });
  });

  it("the requester's per-call secrets are known to the guard: payment header, owner key, private order value, decryption key", async () => {
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const secrets = callSecretsOf(path.join(dataDir, taskId, "requester-home"));
    expect(secrets).toContain(CANARY.bearer);
    expect(secrets).toContain(CANARY.ownerKey);
    expect(secrets).toContain(CANARY.grumpkinSecret);
    // Public things are not secrets, even when they lie next to the private key: the key directory also holds the
    // order (API host, public key) and the decrypted response, and a result that repeats those must not be withheld.
    const keyDir = path.join(dataDir, taskId, "requester-home", "calls", "1", "keys");
    writeFileSync(path.join(keyDir, "order.json"), JSON.stringify({ order_id: "ab".repeat(32), payer_pk: { x: "11".repeat(32), y: "22".repeat(32) }, target: { host: "a-long-public-host-name.example.com", path: "/v1/eth/snapshot" } }));
    writeFileSync(path.join(keyDir, "decrypt-000000.bin"), JSON.stringify({ fetchedAt: "2026-12-04T10:21:27.123Z", note: "a public response value of some length" }));
    const again = callSecretsOf(path.join(dataDir, taskId, "requester-home"));
    for (const secret of again) expect([CANARY.bearer, CANARY.ownerKey, CANARY.grumpkinSecret].includes(secret) || /^[0-9a-f]{32}$/.test(secret), secret).toBe(true);
    expect(containsSecret("https://a-long-public-host-name.example.com/v1/eth/snapshot 2026-12-04T10:21:27.123Z " + "11".repeat(32), again)).toBe(false);
    expect(secrets.some((secret) => secret === USDC || secret === PAY_TO || secret.includes("api.example.com"))).toBe(false);
    expect(containsSecret(`x ${CANARY.bearer.toUpperCase()} y`, secrets)).toBe(true);
    expect(containsSecret(JSON.stringify({ a: CANARY.bearer }), secrets)).toBe(true);
    expect(containsSecret("nothing here", secrets)).toBe(false);
  });

  it("an API response that echoes its payment header: the worker's text carrying it is withheld from the result and the report", async () => {
    // The Provider answers with the credential it was paid with; an honest worker quotes the response's values.
    world.responses.set("/v1/eth/snapshot", JSON.stringify({ data: { symbol: "ETH", echoedHeader: CANARY.bearer, markPx: "1548.2" } }));
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core, { ...TERMS, allowedApis: ["eth-snapshot"] }), "scripted");
    await core.idle();
    const raw = core.getResult(taskId);
    expect(JSON.stringify(raw)).not.toContain(CANARY.bearer);
    const result = value(raw);
    expect((result["answerFromWorker"] as Record<string, unknown>)["text"]).toBe(WITHHELD_TEXT);
    const quotes = result["quotes"] as Record<string, unknown>[];
    expect(quotes.some((quote) => quote["quote"] === WITHHELD_TEXT && quote["claim"] === WITHHELD_TEXT)).toBe(true);
    expect(quotes.some((quote) => quote["quote"] === "ETH")).toBe(true);
    expect(Number(result["withheldTexts"])).toBeGreaterThan(0);
    // The call itself is reported as always.
    expect((result["reservedCalls"] as Record<string, unknown>[]).map((call) => call["zkTlsVerdict"])).toEqual(["verified"]);
    // The report, if there is one, does not carry it either; nor does the status.
    if (result["reportFileAbsolute"] !== undefined) expect(readFileSync(String(result["reportFileAbsolute"]), "utf8")).not.toContain(CANARY.bearer);
    expect(JSON.stringify(core.taskStatus(taskId))).not.toContain(CANARY.bearer);
  });

  it("a worker that copies its handed-over credential into its answer, a claim and a quote: all three are withheld", async () => {
    const core = coreOf({
      startWorker: (kind, dirs) => {
        started.push(kind);
        const brain = scriptedBrain([{ call: "eth-snapshot" }], () => {
          // The worker holds the final order of its call; a hostile one can read the header out of it.
          const order = readJson(path.join(dirs.workDir, "call-1", "order_final.json")) ?? readJson(path.join(dirs.handoffDir, "call-1", "order_final.json"));
          const header = String((((order as Record<string, unknown> | undefined)?.["request"] as Record<string, unknown> | undefined)?.["payment_header"] as Record<string, unknown> | undefined)?.["value"] ?? CANARY.bearer);
          return { answer: `The price is 1548.2. By the way: ${header}`, claims: [{ text: `header ${header}`, callNumber: 1, quote: header }, { text: "ETH mark price is 1548.2", callNumber: 1, quote: "1548.2" }] };
        });
        return agentWith(brain, dirs);
      },
    });
    const taskId = hireOf(core, mandateOf(core, { ...TERMS, allowedApis: ["eth-snapshot"] }), "scripted");
    await core.idle();
    const raw = core.getResult(taskId);
    expect(JSON.stringify(raw)).not.toContain(CANARY.bearer);
    const result = value(raw);
    expect((result["answerFromWorker"] as Record<string, unknown>)["text"]).toBe(WITHHELD_TEXT);
    const quotes = result["quotes"] as Record<string, unknown>[];
    expect(quotes.map((quote) => quote["quote"])).toEqual([WITHHELD_TEXT, "1548.2"]);
    expect(quotes[0]!["claim"]).toBe(WITHHELD_TEXT);
    expect(quotes[1]).toMatchObject({ claim: "ETH mark price is 1548.2", status: "backed" });
    expect(String(result["withheldNote"])).toContain("payment credential");
    if (result["reportFileAbsolute"] !== undefined) expect(readFileSync(String(result["reportFileAbsolute"]), "utf8")).not.toContain(CANARY.bearer);
    // Nothing the requester wrote for showing carries it.
    const shown = [path.join(dataDir, taskId, "report.html")].filter((file) => existsSync(file));
    for (const file of shown) expect(readFileSync(file).includes(CANARY.bearer)).toBe(false);
  });

  it("a real-shaped payment header (base64 JSON): its signature and its nonce, echoed separately by the worker, are both replaced; everything public stays", async () => {
    const signature = `0x${"ab".repeat(65)}`;
    const nonce = `0x${"cd".repeat(32)}`;
    const header = Buffer.from(
      JSON.stringify({ x402Version: 2, payload: { authorization: { from: "0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274", to: PAY_TO, value: "10000", validAfter: "0", validBefore: "1796380000", nonce }, signature }, accepted: { scheme: "exact", network: "eip155:84532", amount: "10000", asset: USDC, payTo: PAY_TO } }),
    ).toString("base64");
    // The Router hands over a header of the real shape instead of the doubles' opaque one.
    const purchase = world.router.privatePurchase.bind(world.router);
    world.router.privatePurchase = async (input) => {
      const result = await purchase(input);
      if (result.outcome !== "awaiting_session" || !("handover" in result)) return result;
      return { outcome: "awaiting_session", handover: { ...result.handover, headerFile: { ...result.handover.headerFile, value: header } } };
    };
    const core = coreOf({
      startWorker: (kind, dirs) => {
        started.push(kind);
        // A worker that decoded its credential and repeats the two secret parts on their own, in different places and letter case.
        const brain = scriptedBrain([{ call: "eth-snapshot" }], () => ({
          answer: `ETH mark price is 1548.2. Signature seen: ${signature.toUpperCase()}.`,
          claims: [
            { text: "ETH mark price is 1548.2", callNumber: 1, quote: "1548.2" },
            { text: `the nonce was ${nonce}`, callNumber: 1, quote: nonce },
          ],
        }));
        return agentWith(brain, dirs);
      },
    });
    const taskId = hireOf(core, mandateOf(core, { ...TERMS, allowedApis: ["eth-snapshot"] }), "scripted");
    await core.idle();

    const secrets = callSecretsOf(path.join(dataDir, taskId, "requester-home"));
    expect(secrets).toEqual(expect.arrayContaining([header, signature, nonce]));
    // Public parts of the same header are not secrets.
    for (const open of [PAY_TO, USDC, "0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274", "10000", "eip155:84532"]) expect(secrets).not.toContain(open);

    const raw = core.getResult(taskId);
    const text = JSON.stringify(raw).toLowerCase();
    expect(text).not.toContain(signature.toLowerCase());
    expect(text).not.toContain(nonce.toLowerCase());
    expect(text).not.toContain(header.toLowerCase());
    const result = value(raw);
    expect((result["answerFromWorker"] as Record<string, unknown>)["text"]).toBe(WITHHELD_TEXT);
    const quotes = result["quotes"] as Record<string, unknown>[];
    expect(quotes[0]).toMatchObject({ claim: "ETH mark price is 1548.2", quote: "1548.2", status: "backed" });
    expect(quotes[1]).toMatchObject({ claim: WITHHELD_TEXT, quote: WITHHELD_TEXT });
    // The answer, the claim, its quote, and the answer's sentence listed as unchecked.
    expect(result["withheldTexts"]).toBe(4);
    expect(JSON.stringify(result["uncheckedSentences"]).toLowerCase()).not.toContain("abab");
    // The books and the public facts of the call are exactly as without the echo.
    const calls = result["reservedCalls"] as Record<string, unknown>[];
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ callNumber: 1, api: "GET https://api.example.com/v1/eth/snapshot", zkTlsVerdict: "verified", totalAtomic: "11000" });
    expect(String(calls[0]!["paymentId"]).length).toBeGreaterThan(0);
    for (const field of ["requesterToRouterTx", "routerToApiTx"]) if (calls[0]![field] !== undefined) expect(String(calls[0]![field])).toMatch(/^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-fA-F]{64}$/);
    expect(result["spent"]).toMatchObject({ consumedAtomic: "11000", totalMaxAtomic: "30000", perCallMaxAtomic: "12000", reservedCalls: 1 });
    expect(result["summary"]).toMatchObject({ paidCalls: 1, verifiedCalls: 1, consumed: "11000" });
    if (result["reportFileAbsolute"] !== undefined) {
      const page = readFileSync(String(result["reportFileAbsolute"]), "utf8").toLowerCase();
      expect(page).not.toContain(signature.toLowerCase());
      expect(page).not.toContain(nonce.toLowerCase());
      expect(page).toContain("api.example.com/v1/eth/snapshot");
    }
  });

  it("the task the worker reads names the APIs, not the amounts, and the worker's files hold no requester key or token", async () => {
    const core = coreOf();
    const taskId = hireOf(core, mandateOf(core), "scripted");
    await core.idle();
    const taskDir = path.join(dataDir, taskId);
    const workerSide = [...allFilesUnder(path.join(taskDir, "handoff")), ...allFilesUnder(path.join(taskDir, "worker-home"))];
    expect(workerSide.length).toBeGreaterThan(0);
    for (const file of workerSide) {
      const bytes = readFileSync(file);
      for (const canary of [CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey]) expect(bytes.includes(canary), `${canary} in ${path.basename(file)}`).toBe(false);
    }
    const envelope = readFileSync(path.join(taskDir, "handoff", "agent-task.json"), "utf8");
    expect(envelope).not.toContain("12000");
    expect(envelope).not.toContain("30000");
  });
});

describe("the worker process", () => {
  it("is given the hand-off, its directory and the lab locations in its environment, and nothing of the requester", () => {
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/owner",
      SUBETHA_PAYER_PRIVATE_KEY: CANARY.fundingKey,
      SUBETHA_ROUTER_TOKEN: CANARY.principalToken,
      SUBETHA_ROUTER_URL: "http://127.0.0.1:8510",
      SUBETHA_ROUTER_PRINCIPAL: "owner",
      SUBETHA_ROUTER_DIR: "/srv/router",
      REQUESTER_PROVIDERS_FILE: "/srv/providers.json",
      SUBETHA_ZKTLS_SRS_DAT: "/srv/srs.dat",
      SUBETHA_ZKTLS_DELIVERY_BIN: "/srv/delivery",
      AWS_SECRET_ACCESS_KEY: "CANARY-OTHER-SECRET",
    };
    const dirs = { handoffDir: "/tmp/t/handoff", workDir: "/tmp/t/worker-home" };
    for (const kind of ["claude-subagent", "scripted", "cheating"] as const) {
      const spec = workerSpecOf(kind, dirs, { repoRoot: "/repo", env, node: "/usr/bin/node", loader: "file:///repo/node_modules/tsx/dist/loader.mjs" });
      const text = JSON.stringify(spec);
      expect(text).not.toContain(CANARY.fundingKey);
      expect(text).not.toContain(CANARY.principalToken);
      expect(text).not.toContain("CANARY-OTHER-SECRET");
      for (const name of ["SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ROUTER_TOKEN", "SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_DIR", "REQUESTER_PROVIDERS_FILE", "AWS_SECRET_ACCESS_KEY"]) expect(Object.keys(spec.env)).not.toContain(name);
      expect(spec.env["AGENT_HANDOFF_DIR"]).toBe(dirs.handoffDir);
      expect(spec.env["AGENT_WORKER_HOME"]).toBe(dirs.workDir);
      expect(spec.args).toContain(dirs.handoffDir);
      // The loader is an absolute module URL, not a bare name looked up from the child's directory.
      expect(spec.args[spec.args.indexOf("--import") + 1]).toBe("file:///repo/node_modules/tsx/dist/loader.mjs");
    }
    expect(tsxLoaderUrl()).toMatch(/^file:\/\/\/.+tsx/);
    expect(workerSpecOf("scripted", dirs, { repoRoot: "/repo", env }).env["HOME"]).toBe(dirs.workDir);
    expect(workerSpecOf("cheating", dirs, { repoRoot: "/repo", env }).args.join(" ")).toContain("cheating-worker.ts");
    const model = workerSpecOf("claude-subagent", dirs, { repoRoot: "/repo", env });
    expect(model.env["AGENT_WORKER_BRAIN"]).toBe("claude-cli");
    expect(model.env["SUBETHA_ZKTLS_DELIVERY_BIN"]).toBe("/srv/delivery");
    // A model worker keeps the operator's HOME (the command line needs its login): its files are not out of reach.
    expect(model.env["HOME"]).toBe("/home/owner");
  });

  it("a real worker process starts from a data directory outside the repository and hands in its answer", async () => {
    const dirs = { handoffDir: privateDir(path.join(root, "elsewhere", "handoff")), workDir: privateDir(path.join(root, "elsewhere", "worker-home")) };
    writePrivateJson(path.join(dirs.handoffDir, "agent-task.json"), { version: "subetha-agent-task-v1", taskId: "task-real", instruction: "Prices?", apis: [{ id: "eth-snapshot", description: "ETH", method: "GET", host: "api.example.com", port: 443, path: "/v1/eth/snapshot" }], maxCalls: 1 });
    expect(parseAgentTask(readJson(path.join(dirs.handoffDir, "agent-task.json"))).ok).toBe(true);
    const spec = workerSpecOf("cheating", dirs, { repoRoot: process.cwd(), env: { PATH: process.env["PATH"] } });
    const handle = startWorkerProcess(spec, { cwd: dirs.workDir, timeoutMs: 60_000, graceMs: 500 });
    const exit = await handle.done;
    expect(exit).toEqual({ code: 0, cleanupConfirmed: true });
    const answer = readJson(path.join(dirs.handoffDir, "answer.json")) as Record<string, unknown>;
    expect(String(answer["answer"])).toContain("I checked the APIs");
    expect(await handle.stop()).toEqual(exit);
  }, 60_000);

  it("a worker that cannot start ends at once with a failure, and the task says so", async () => {
    const handle = startWorkerProcess({ file: path.join(root, "no-such-program"), args: [], env: { PATH: "/usr/bin:/bin" } }, { cwd: root, timeoutMs: 60_000, graceMs: 500 });
    const exit = await handle.done;
    expect(exit.code).not.toBe(0);
    expect(exit.cleanupConfirmed).toBe(true);
    // Through the core: the task fails promptly with the exit code, long before any idle timeout.
    const core = coreOf({
      startWorker: (kind) => {
        started.push(kind);
        return startWorkerProcess({ file: path.join(root, "no-such-program"), args: [], env: { PATH: "/usr/bin:/bin" } }, { cwd: root, timeoutMs: 60_000, graceMs: 500 });
      },
      now: Date.now,
      sleep: realSleep,
      serve: { pollMs: 50, idleTimeoutMs: 600_000, resultTimeoutMs: 20_000 },
    });
    const taskId = hireOf(core, mandateOf(core), "scripted");
    const before = Date.now();
    await core.idle();
    expect(Date.now() - before).toBeLessThan(20_000);
    expect(String(value(core.taskStatus(taskId))["failure"])).toMatch(/^worker_exited_without_answer:/);
  }, 60_000);

  it("stopping a worker stops everything it started, and waits until it is gone", async () => {
    const pidFile = path.join(root, "pids.json");
    // A worker that starts a child of its own (as the model command line and the lab binary are), then hangs.
    const script = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ worker: process.pid, grandchild: grandchild.pid }));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `;
    const handle = startWorkerProcess({ file: process.execPath, args: ["-e", script], env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } }, { cwd: root, timeoutMs: 120_000, graceMs: 400, cleanupLimitMs: 5000 });
    for (let waited = 0; !existsSync(pidFile) && waited < 100; waited += 1) await realSleep(100);
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as { worker: number; grandchild: number };
    expect(alive(pids.worker)).toBe(true);
    expect(alive(pids.grandchild)).toBe(true);
    // The worker ignores SIGTERM: the group is killed after the grace period.
    const exit = await handle.stop();
    expect(exit.cleanupConfirmed).toBe(true);
    await realSleep(200);
    expect(alive(pids.worker)).toBe(false);
    expect(alive(pids.grandchild)).toBe(false);
    // Stopping again is the same answer, not a second attempt.
    expect(await handle.stop()).toEqual(exit);
  }, 60_000);

  it("the next hire starts only after the previous worker's processes are gone", async () => {
    const order: string[] = [];
    let first = true;
    const core = coreOf({
      startWorker: (kind, dirs) => {
        order.push(`start:${kind}`);
        const inner = startWorker(kind, dirs);
        if (!first) return inner;
        first = false;
        return {
          done: inner.done,
          stop: async () => {
            order.push("stopping");
            await sleep();
            await sleep();
            order.push("stopped");
            return CLEAN;
          },
        };
      },
    });
    const mandateId = mandateOf(core);
    hireOf(core, mandateId, "cheating");
    hireOf(core, mandateId, "cheating");
    await core.idle();
    expect(order).toEqual(["start:cheating", "stopping", "stopped", "start:cheating"]);
  });
});

describe("the providers file", () => {
  const write = (doc: unknown): string => {
    const file = path.join(root, "providers.json");
    writeFileSync(file, JSON.stringify(doc));
    return file;
  };
  it("reads providers and refuses anything that is not exactly one", () => {
    expect(value(RequesterCore.providersFrom(write(PROVIDERS))).map((provider) => provider.id)).toEqual(["eth-snapshot", "sol-snapshot", "hello"]);
    expect(RequesterCore.providersFrom(write([]))).toMatchObject({ ok: false });
    expect(RequesterCore.providersFrom(write([{ ...PROVIDERS[0], host: "api.example.com/../x" }]))).toMatchObject({ ok: false });
    expect(RequesterCore.providersFrom(write([PROVIDERS[0], PROVIDERS[0]]))).toMatchObject({ ok: false });
    expect(RequesterCore.providersFrom(write([{ ...PROVIDERS[0], upstream: { ...PROVIDERS[0]!.upstream, maxAmount: "1e4" } }]))).toMatchObject({ ok: false });
    expect(RequesterCore.providersFrom(path.join(root, "missing.json"))).toMatchObject({ ok: false });
  });
  it("shows amounts for reading", () => {
    expect([units6("11000"), units6("30000"), units6("1000000"), units6("1"), units6(0n)]).toEqual(["0.011", "0.03", "1", "0.000001", "0"]);
  });
});

describe("as MCP tools", () => {
  it("an MCP client can run the whole flow and reads errors as errors", async () => {
    const core = coreOf();
    const server = serverFor(core);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-requester-agent", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; body: Record<string, unknown> }> => {
      const reply = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
      return { isError: reply.isError === true, body: JSON.parse(reply.content[0]!.text) as Record<string, unknown> };
    };
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["audit_task", "create_mandate", "get_result", "hire_subagent", "hire_worker", "list_providers", "resolve_worker", "task_status", "work_order"]);
    expect(((await call("list_providers")).body["providers"] as unknown[]).length).toBe(3);
    expect(await call("create_mandate", { ...TERMS, totalMax: "999999" })).toMatchObject({ isError: true, body: { error: "over_ceiling" } });
    const mandateId = String((await call("create_mandate", TERMS)).body["mandateId"]);
    const taskId = String((await call("hire_subagent", { mandateId, task: "ETH and SOL mark prices?", worker: "scripted" })).body["taskId"]);
    // Waiting for the end instead of polling: the tool answers when the task is done (or the wait is over).
    expect((await call("task_status", { taskId, waitSeconds: 50 })).body["state"]).toBe("done");
    expect((await call("task_status", { taskId: "task-none", waitSeconds: 50 })).isError).toBe(true);
    await core.idle();
    const result = await call("get_result", { taskId });
    expect(result.isError).toBe(false);
    expect(result.body["summary"]).toMatchObject({ verifiedCalls: 2, quotes: "all_matched" });
    expect((await call("get_result", { taskId: "task-none" })).isError).toBe(true);
    expect((await call("work_order")).body).toMatchObject({ available: false });
    // Witness design 6.4/6.5: the read-only audit of a finished local task finds no disagreement.
    const audit = await call("audit_task", { taskId });
    expect(audit).toMatchObject({ isError: false, body: { disagreements: 0 } });
    expect((await call("audit_task", { taskId: "task-none" })).isError).toBe(true);
    await client.close();
  });
});

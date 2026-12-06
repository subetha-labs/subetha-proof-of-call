/**
 * Lane R1, variant D: `poc serve` (DS-1..DS-6) with the nested runner, on doubles. The daemon owns the data
 * directory, takes hires over its local socket (directly, or through `poc mcp` as its front end), keeps running them
 * after the client is gone, stops gracefully, and resumes unfinished hires at its next start without re-buying or
 * re-hiring (acceptance test 4 through a restart of the service).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HireBudget, LOCK_FILE } from "../../agents/requester-mcp/src/budget.js";
import { homeLocksOf, RequesterCore, type Provider } from "../../agents/requester-mcp/src/core.js";
import { toolkitServerFor } from "../../agents/requester-mcp/src/tools.js";
import { readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import type { EnsHireSeam } from "../../agents/requester/src/hire-ens.js";
import { hireWorker } from "../../agents/requester/src/hire.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { canonicalFinalOrder, childTaskIdOf, hireActionSha256, type ChildSupplyInput } from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { connectDaemon, DaemonCore, socketPathOf, socketPathProblem, type DaemonClient } from "../../packages/toolkit/src/serve-client.js";
import { ownerEntryName } from "../../packages/runtime/src/owner-lock.js";
import { LOG_FILE, MAX_LOG_BYTES, ServeLog, serveLockMessage, startServe, type ServeHandle } from "../../packages/toolkit/src/serve.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";
import { startGatewayDouble, type GatewayDouble } from "../requester-remote/gateway-double.js";
import { newWorld, TARGET, type World } from "../requester-remote/world.js";
import { CHILD_NAME, DelegatingWorker, hireActionOf, ROOT_NAME } from "./delegated-helpers.js";

const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: TARGET.host, path: TARGET.path, profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };

let world: World;
let gateway: GatewayDouble;
let dataDir: string;
let baseDir: string;
let workers: Map<string, DelegatingWorker>;
let resolutions: string[];
let handle: ServeHandle | undefined;
let client: DaemonClient | undefined;

/** Every requester home of every task, children included (the witness would read the facts from the Router). */
function homes(): string[] {
  const out: string[] = [];
  if (!existsSync(baseDir)) return out;
  for (const task of readdirSync(baseDir)) {
    const home = path.join(baseDir, task, "requester-home");
    if (!existsSync(home)) continue;
    out.push(home);
    const children = path.join(home, "children");
    if (existsSync(children)) for (const child of readdirSync(children)) out.push(path.join(children, child));
  }
  return out;
}

function factsFrom(paymentId: string) {
  for (const home of homes()) {
    const calls = path.join(home, "calls");
    if (!existsSync(calls)) continue;
    for (const entry of readdirSync(calls)) {
      const call = readJson(path.join(calls, entry, "call.json")) as Record<string, unknown> | undefined;
      if (call?.["paymentId"] !== paymentId) continue;
      const orderFile = path.join(calls, entry, "order_final.json");
      if (!existsSync(orderFile)) return undefined;
      const canonical = canonicalFinalOrder(readFileSync(orderFile), "lab");
      if (!canonical.ok) return undefined;
      return { ownerKey: CANARY.ownerKey, orderId: String(call["orderId"]), intentSha256: String(call["intentSha256"]), payer: world.payer, finalOrderSha256: canonical.value.sha256 };
    }
  }
  return undefined;
}

const sleep = async (ms: number): Promise<void> => {
  world.clock += Math.max(ms, 1);
  await new Promise((done) => setTimeout(done, 2));
};

const transportFor = (home: string): WitnessTransport =>
  new WitnessTransport({ home, witnessOrigin: gateway.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: async (text) => signPersonalWithKey(world.fundingKey, text), now: world.now, sleep: world.sleep, pollMs: 1_000 });

/** The ENS seam over in-process worker doubles (what `ensHireSeam` does over the pinned MCP transport). */
function seam(): EnsHireSeam {
  return {
    resolve: async (name) => {
      resolutions.push(name);
      const worker = workers.get(name);
      return worker === undefined ? { ok: false, reason: "ens_no_address" } : { ok: true, worker: worker.snapshot() };
    },
    run: (run) =>
      hireWorker(
        // As `poc serve` wires it (`prepareRequester`): the hire's lines go to the service log.
        { router: world.router, lab: world.lab, transport: transportFor(run.home), worker: workers.get(run.worker.ensName)!, now: world.now, sleep, log: (line: string) => new ServeLog(dataDir, () => ["witness-token"]).write(line), ...(run.shouldStop === undefined ? {} : { shouldStop: run.shouldStop }), ...(run.beforeCall === undefined ? {} : { beforeCall: run.beforeCall }), ...(run.onAccepted === undefined ? {} : { onAccepted: run.onAccepted }) },
        { home: run.home, handoffDir: run.handoffDir, trust: run.trust, worker: run.worker, requester: world.payer, instruction: run.instruction, apis: run.apis, idleTimeoutMs: 120_000, ...(run.delegation === undefined ? {} : { delegation: run.delegation }) },
      ),
  };
}

function newCore(options: { childNames?: string[] } = {}): RequesterCore {
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) throw new Error(`budget: ${opened.reason}`);
  return new RequesterCore({
    router: world.router,
    lab: world.lab,
    providers: [PROVIDER],
    limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
    budget: opened.budget,
    baseDir,
    inbound: { network: "eip155:84532", asset: USDC },
    trust: "lab-fixture-ca",
    startWorker: () => {
      throw new Error("no local workers");
    },
    transportFor,
    hireEns: seam(),
    secrets: ["witness-token"],
    now: world.now,
    sleep,
    quotesPerMinute: 100,
    childNames: options.childNames ?? [CHILD_NAME],
  });
}

async function serve(core: RequesterCore): Promise<{ core: RequesterCore; client: DaemonClient }> {
  handle = await startServe({ dataDir, core, log: new ServeLog(dataDir, () => ["witness-token"]) });
  client = await connectDaemon(dataDir);
  if (client === undefined) throw new Error("no daemon");
  return { core, client };
}

/** The service log's lines, without their time stamps. */
function serveLogLines(): string[] {
  const file = path.join(dataDir, LOG_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => line.slice(line.indexOf(" ") + 1));
}

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "killed" owner is such a process ended with SIGKILL while it holds the lock; a "live" one still runs. Every one
 * is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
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

async function ask(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client!.request(op, args);
  if (!result.ok) return { error: result.error, detail: result.detail };
  return result.value as Record<string, unknown>;
}

beforeEach(async () => {
  world = newWorld();
  // Short path: the socket path must fit the platform's limit.
  dataDir = mkdtempSync(path.join(os.tmpdir(), "pocsrv-"));
  baseDir = path.join(dataDir, "tasks");
  gateway = await startGatewayDouble({ facts: factsFrom, now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  workers = new Map([
    [ROOT_NAME, new DelegatingWorker(ROOT_NAME)],
    [CHILD_NAME, new DelegatingWorker(CHILD_NAME)],
  ]);
  resolutions = [];
  handle = undefined;
  client = undefined;
});
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
  client?.close();
  await handle?.stop();
  await gateway.close();
  await world.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

const MANDATE = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "30000", maxCalls: 3, expiresInMinutes: 60 };

function scriptNested(): void {
  const root = workers.get(ROOT_NAME)!;
  const child = workers.get(CHILD_NAME)!;
  const action = hireActionOf({ seq: 1, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 3_000_000 } });
  root.script = [{ hire: action }, "done"];
  child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
  child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
}

describe("poc serve: a nested hire submitted over the local socket", () => {
  it("runs to completion after the submitting client is gone; status and result come from the service", async () => {
    const { core } = await serve(newCore());
    expect(statSync(socketPathOf(dataDir)).mode & 0o777).toBe(0o600);
    scriptNested();
    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    expect(hired["taskId"]).toMatch(/^task-/);
    expect(hired["delegated"]).toMatchObject({ maxChildren: 1, childNames: [CHILD_NAME] });
    const taskId = String(hired["taskId"]);
    // The commander's session closes: its client goes away; the service keeps working.
    client!.close();
    await core.idle();
    client = await connectDaemon(dataDir);
    const status = await ask("task_status", { taskId });
    expect(status["state"]).toBe("done");
    const hire = status["hire"] as Record<string, unknown>;
    expect(hire["delegation"]).toMatchObject({ maxChildren: 1, hires: [{ seq: 1, ensName: CHILD_NAME, state: "supplied", child: { paidCalls: 1, verifiedCalls: 1, status: "answered", answerSignatureValid: true } }] });
    const result = await ask("get_result", { taskId });
    expect(result["state"]).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
    const root = workers.get(ROOT_NAME)!;
    expect((root.supplied[0] as ChildSupplyInput).child.status).toBe("answered");
  });

  it("poc mcp is the service's front end: the MCP tools answer from the service (hire_worker with delegated)", async () => {
    const { core } = await serve(newCore());
    scriptNested();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await toolkitServerFor(new DaemonCore(client!), TOOLKIT_VERSION).connect(serverSide);
    const mcp = new Client({ name: "commander", version: "0" });
    await mcp.connect(clientSide);
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => JSON.parse(((await mcp.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text) as Record<string, unknown>;
    const mandate = await call("create_mandate", MANDATE);
    const hired = await call("hire_worker", { mandateId: mandate["mandateId"], task: "Report the ETH price, using a sub-worker.", worker: { kind: "ens", name: ROOT_NAME }, delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    expect(hired["taskId"]).toMatch(/^task-/);
    // The session ends before the hire does.
    await mcp.close();
    await core.idle();
    expect(world.router.counts.purchase).toBe(1);
    expect(workers.get(ROOT_NAME)!.accepted?.delegated).toMatchObject({ depth: 0, maxChildren: 1, childNames: [CHILD_NAME] });
  });

  it("without the delegated option the hire is today's: no `delegated` member, no journal", async () => {
    const { core } = await serve(newCore());
    const root = workers.get(ROOT_NAME)!;
    root.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH price." });
    await core.idle();
    expect(Object.keys(root.acceptInputs[0]!).sort()).toEqual(["hire", "task", "taskSecret"]);
    expect(existsSync(treeFile(path.join(baseDir, String(hired["taskId"]), "requester-home")))).toBe(false);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("a delegated hire is refused (nothing committed) without configured names, or for a name not configured", async () => {
    await serve(newCore({ childNames: [] }));
    const refused = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "x", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    expect(refused["error"]).toBe("delegation_not_configured");
    expect(resolutions).toEqual([]);
  });
});

describe("poc serve: stop and restart (DS-1, DS-2, acceptance test 4)", () => {
  it("a stop while the child runs stops at a safe point; the next start resumes the same child and buys once", async () => {
    const { core } = await serve(newCore());
    scriptNested();
    const child = workers.get(CHILD_NAME)!;
    const accept = child.acceptTask.bind(child);
    let stopping: Promise<void> | undefined;
    child.acceptTask = async (input) => {
      const out = await accept(input);
      // The operator stops the service right after the child accepted (before its call is planned).
      stopping = handle!.stop();
      return out;
    };
    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    const taskId = String(hired["taskId"]);
    await core.idle();
    await stopping;
    handle = undefined;
    client?.close();
    client = undefined;
    expect(world.router.counts.quote).toBe(0);
    // The data directory is free again (its lock directory holds the free baton, nobody's entry) and the socket is gone.
    expect(readdirSync(path.join(baseDir, LOCK_FILE))).toEqual(["free"]);
    expect(existsSync(socketPathOf(dataDir))).toBe(false);

    child.acceptTask = accept;
    const restarted = newCore();
    await serve(restarted);
    expect(handle!.resumed).toEqual([taskId]);
    await restarted.idle();
    const status = await ask("task_status", { taskId });
    expect(status["state"]).toBe("done");
    const home = path.join(baseDir, taskId, "requester-home");
    const action = hireActionOf({ seq: 1, budget: { total: "11000", perCall: "11000", maxCalls: 1, expiresAtMs: 3_000_000 } });
    const childTaskId = childTaskIdOf(taskId, taskId, 1, hireActionSha256(action));
    expect(readTreeEvents(treeFile(home)).map((event) => event.type)).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(readTreeEvents(treeFile(home))[1]).toMatchObject({ node: { taskId: childTaskId } });
    expect(world.router.counts.purchase).toBe(1);
    // Resolved once each: the restart used the child's recorded snapshot.
    expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
    expect(child.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
  });

  /**
   * A delegated hire that the service was stopped in the middle of (right after the child accepted, before its call
   * is planned), and the service gone: an unfinished task whose records a next start resumes from.
   */
  async function stoppedHire(): Promise<{ taskId: string; home: string }> {
    const { core } = await serve(newCore());
    scriptNested();
    const child = workers.get(CHILD_NAME)!;
    const accept = child.acceptTask.bind(child);
    let stopping: Promise<void> | undefined;
    child.acceptTask = async (input) => {
      const out = await accept(input);
      stopping = handle!.stop();
      return out;
    };
    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    const taskId = String(hired["taskId"]);
    await core.idle();
    await stopping;
    handle = undefined;
    client?.close();
    client = undefined;
    child.acceptTask = accept;
    return { taskId, home: path.join(baseDir, taskId, "requester-home") };
  }
  async function stopService(): Promise<void> {
    await handle!.stop();
    handle = undefined;
    client?.close();
    client = undefined;
  }
  /** A regular file at a lock's path, as a build from before the locks named their owner left it; what is there is put aside first. */
  function oldLockFile(lock: string): { ino: number; mtimeMs: number; size: number } {
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, "");
    const made = statSync(lock);
    return { ino: made.ino, mtimeMs: made.mtimeMs, size: made.size };
  }
  const fileState = (lock: string): { file: boolean; ino: number; mtimeMs: number; size: number } => {
    const now = statSync(lock);
    return { file: now.isFile(), ino: now.ino, mtimeMs: now.mtimeMs, size: now.size };
  };

  it("at restart, a task whose home holds a lock FILE of an older build is reported and not resumed; after the mandate expired an unfinished task is still reconciled", async () => {
    const { taskId, home } = await stoppedHire();
    const lock = path.join(home, "hire.lock");
    const made = oldLockFile(lock);
    const second = newCore();
    await serve(second);
    expect(handle!.resumed).toEqual([]);
    expect(second.staleLocks()).toEqual([{ taskId, locks: [lock] }]);
    expect(fileState(lock)).toEqual({ file: true, ...made });
    await stopService();
    // The operator removed the lock; meanwhile the mandate expired. The task is reconciled anyway: the bound child
    // is finished without any new spending (its call is refused for expiry before anything is signed).
    rmSync(lock);
    world.clock = 5_000_000;
    const third = newCore();
    await serve(third);
    expect(handle!.resumed).toEqual([taskId]);
    await third.idle();
    expect(world.router.counts.sign).toBe(0);
    expect((workers.get(ROOT_NAME)!.supplied[0] as ChildSupplyInput | undefined)?.outcome).toBe("child_result");
  });

  // L-13 (specs/requester-crash-recovery.md): old-format files in the product. `owner.lock` is the test after the
  // next one (with an old file there the service does not start at all); the reason each lock's own operation gives
  // for an old file, unchanged, is asserted where that operation is tested: `hire_in_progress` in
  // tests/requester-remote/hire.test.ts, `another_call_is_being_planned` and `verification_in_progress` in
  // tests/flow.test.ts and tests/requester-remote/plan-call-resume.test.ts, `data_directory_in_use` in
  // tests/requester-mcp.test.ts — each with the file byte for byte unchanged.
  for (const [name, place] of [
    ["hire.lock", (home: string) => path.join(home, "hire.lock")],
    ["plan.lock", (home: string) => path.join(home, "plan.lock")],
    ["verify.lock", (home: string) => path.join(home, "calls", "1", "verify.lock")],
  ] as const) {
    it(`L-13: ${name} as a lock FILE of an older build: the task is stale_lock at the start of the service, the file is byte for byte unchanged and is reported as an old-format lock, never as eligible`, async () => {
      const { taskId, home } = await stoppedHire();
      const lock = place(home);
      const made = oldLockFile(lock);
      const second = newCore();
      await serve(second);
      expect(handle!.resumed).toEqual([]);
      expect(second.staleLocks()).toEqual([{ taskId, locks: [lock] }]);
      expect(second.lockReport()).toEqual([{ taskId, eligible: [], blocking: [{ lock, status: "blocked", row: "old_format", line: expect.stringContaining(`requester: ${lock} is held and its owner cannot be confirmed gone (old_format; process unknown; lock age `) }] }]);
      const status = await ask("task_status", { taskId });
      expect(status).toMatchObject({ state: "failed", failure: "stale_lock", staleLocks: [lock] });
      expect(String(status["staleLockNote"])).toContain("remove them by hand");
      const log = serveLogLines();
      expect(log.filter((line) => line.includes("(old_format;"))).toHaveLength(1);
      expect(log.filter((line) => line.includes("eligible for takeover"))).toEqual([]);
      expect(log.filter((line) => line.includes("took over"))).toEqual([]);
      expect(log.filter((line) => line.includes(`task ${taskId} NOT resumed: lock file(s) left by a process that is gone (remove by hand after checking, then restart): ${lock}`))).toHaveLength(1);
      expect(fileState(lock)).toEqual({ file: true, ...made });
      expect(readFileSync(lock).length).toBe(0);
      // Twin: removed by hand, the next start resumes the task.
      await stopService();
      rmSync(lock);
      await serve(newCore());
      expect(handle!.resumed).toEqual([taskId]);
    });
  }

  it("a second owner is refused while the service runs; the message names the pid and the age; the lock stays", async () => {
    await serve(newCore());
    const lockFile = path.join(baseDir, LOCK_FILE);
    const entry = readdirSync(lockFile);
    const second = HireBudget.open(baseDir);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    const message = serveLockMessage(second);
    expect(message).toContain(`process ${process.pid}`);
    expect(message).toMatch(/\d+ s old/);
    expect(message).toContain("which is running");
    expect(readdirSync(lockFile)).toEqual(entry);
  });

  it("L-13: a stale owner.lock FILE of an older build (its process gone) is reported as such, as before, and never removed or changed", async () => {
    const lockFile = path.join(baseDir, LOCK_FILE);
    rmSync(baseDir, { recursive: true, force: true });
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    writeFileSync(lockFile, "999999 token\n");
    const before = fileState(lockFile);
    const refused = HireBudget.open(baseDir, { isAlive: () => false, log: () => undefined });
    expect(refused).toMatchObject({ ok: false, reason: "data_directory_in_use", ownerPid: 999999, ownerAlive: false, row: "old_format" });
    if (refused.ok) return;
    expect(serveLockMessage(refused)).toMatch(new RegExp(`^the data directory is locked \\(\\d+ s old\\): it names process 999999, which is NOT running now \\(a stale lock\\)\\. If a poc serve or poc mcp is running on it, use or stop that one\\. If none is running, remove the lock file by hand and start again: `));
    expect(serveLockMessage(refused)).toContain(lockFile);
    expect(fileState(lockFile)).toEqual(before);
    expect(readFileSync(lockFile, "utf8")).toBe("999999 token\n");
  });

  it("the data directory's lock: left by a server that was KILLED it is taken over at the next start (said once); with an owner that cannot be confirmed gone the start is refused with the block line", async () => {
    const lockFile = path.join(baseDir, LOCK_FILE);
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const dead = await killedOwner(lockFile);
    // As `poc serve` opens it: the lock module's lines go to the service log.
    const log = new ServeLog(dataDir, () => []);
    const opened = HireBudget.open(baseDir, { log: (line) => log.write(line) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(serveLogLines().filter((line) => line.includes("took over"))).toEqual([expect.stringContaining(`requester: took over ${lockFile} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    opened.budget.close();

    // The same dead pid under an entry without a boot id: nothing confirms the death. Refused, nothing renamed.
    rmSync(lockFile, { recursive: true });
    const entry = ownerEntryName({ pid: dead.pid, start: "u", pidns: "u", bootId: "u", machineId: "u", atMs: 1, token: "0123456789abcdef0123456789abcdef" });
    mkdirSync(path.join(lockFile, entry), { recursive: true });
    const refused = HireBudget.open(baseDir, { log: (line) => log.write(line) });
    expect(refused).toMatchObject({ ok: false, reason: "data_directory_in_use", ownerPid: dead.pid, ownerAlive: false, row: "boot_unknown" });
    if (refused.ok || refused.reason !== "data_directory_in_use") return;
    expect(serveLockMessage(refused)).toBe(`the data directory is locked and was not taken over: ${refused.blockLine}`);
    expect(refused.blockLine).toContain(`requester: ${lockFile} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age `);
    expect(serveLockMessage(refused)).not.toContain("a stale lock");
    expect(readdirSync(lockFile)).toEqual([entry]);
    expect(serveLogLines().filter((line) => line.includes("cannot be confirmed gone"))).toHaveLength(1);
    expect(serveLogLines().filter((line) => line.includes("took over"))).toHaveLength(1);
  });

  // L-14 (specs/requester-crash-recovery.md): reporting.
  it("L-14: a home lock left by a requester that was KILLED is `eligible` at the start (a forecast: nothing taken over by looking), the task is resumed, and the takeover is logged later, once, by the hire that acquires it", async () => {
    const { taskId, home } = await stoppedHire();
    const lock = path.join(home, "hire.lock");
    const dead = await killedOwner(lock);
    // The inspection the service makes at start, alone and twice: a forecast. Looking renames nothing — the dead
    // owner's entry is still the one in the lock directory.
    const forecast = { eligible: [{ lock, status: "eligible", pid: dead.pid, line: `eligible for takeover: ${lock} (process ${dead.pid} is gone)` }], blocking: [] };
    expect(homeLocksOf(home)).toEqual(forecast);
    expect(homeLocksOf(home)).toEqual(forecast);
    expect(readdirSync(lock)).toEqual([dead.entry]);

    // The service itself: its report at start, and what its log holds once the resumed hire has run.
    const second = newCore();
    await serve(second);
    expect(handle!.resumed).toEqual([taskId]);
    expect(second.staleLocks()).toEqual([]);
    expect(second.lockReport()).toEqual([{ taskId, ...forecast }]);
    await second.idle();
    const log = serveLogLines();
    const eligible = log.filter((line) => line.includes("eligible for takeover"));
    expect(eligible).toEqual([`eligible for takeover: ${lock} (process ${dead.pid} is gone)`]);
    // The forecast never says "took over"; the takeover line is another line, later, exactly once.
    expect(eligible[0]).not.toContain("took over");
    const takeovers = log.filter((line) => line.includes("took over"));
    expect(takeovers).toEqual([expect.stringContaining(`requester: took over ${lock} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    expect(log.indexOf(eligible[0]!)).toBeLessThan(log.indexOf(takeovers[0]!));
    expect(log.some((line) => line.includes("NOT resumed") || line.includes("cannot be confirmed gone"))).toBe(false);
    expect(readdirSync(lock)).toEqual(["free"]);
    // Resumed from its records behind the takeover: the same child, one purchase.
    expect((await ask("task_status", { taskId }))["state"]).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    expect(workers.get(CHILD_NAME)!.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
  });

  it("L-14: a home lock whose owner cannot be confirmed gone is blocked at the start — one block line, the task stale_lock — and is not reported again when it is asked for later", async () => {
    const { taskId, home } = await stoppedHire();
    const lock = path.join(home, "hire.lock");
    const dead = await killedOwner(lock);
    // The same dead pid under an entry without a boot id: nothing confirms the death.
    rmSync(lock, { recursive: true });
    const entry = ownerEntryName({ pid: dead.pid, start: "u", pidns: "u", bootId: "u", machineId: "u", atMs: 1, token: "0123456789abcdef0123456789abcdef" });
    mkdirSync(path.join(lock, entry), { recursive: true });
    const second = newCore();
    await serve(second);
    expect(handle!.resumed).toEqual([]);
    expect(second.staleLocks()).toEqual([{ taskId, locks: [lock] }]);
    expect((await ask("task_status", { taskId }))["failure"]).toBe("stale_lock");
    const block = `requester: ${lock} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age `;
    expect(serveLogLines().filter((line) => line.includes(block))).toHaveLength(1);
    expect(serveLogLines().filter((line) => line.includes("eligible for takeover") || line.includes("took over"))).toEqual([]);
    expect(serveLogLines().filter((line) => line.includes(`task ${taskId} NOT resumed`))).toHaveLength(1);
    // Asked for again in this process (a hire run directly on that home, three times): refused as before, and the
    // block is not reported a second time.
    const later: string[] = [];
    for (let asked = 0; asked < 3; asked += 1) {
      const ran = await hireWorker(
        { router: world.router, lab: world.lab, transport: transportFor(home), worker: workers.get(ROOT_NAME)!, now: world.now, sleep, log: (line) => void later.push(line) },
        { home, handoffDir: path.join(baseDir, taskId, "handoff"), trust: "lab-fixture-ca", worker: workers.get(ROOT_NAME)!.snapshot(), requester: world.payer, instruction: "x", apis: [], idleTimeoutMs: 1 },
      );
      expect(ran).toEqual({ ok: false, reason: "hire_in_progress" });
    }
    expect(later.filter((line) => line.includes("cannot be confirmed gone"))).toEqual([]);
    expect(readdirSync(lock)).toEqual([entry]);
  });

  it("a home lock held by a LIVE process at the start keeps the task from being resumed, as before; nothing is taken over and the owner's entry stays", async () => {
    const { taskId, home } = await stoppedHire();
    const lock = path.join(home, "plan.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    const second = newCore();
    await serve(second);
    expect(handle!.resumed).toEqual([]);
    expect(second.staleLocks()).toEqual([{ taskId, locks: [lock] }]);
    expect(second.lockReport()).toEqual([{ taskId, eligible: [], blocking: [{ lock, status: "busy", pid: owner.pid }] }]);
    expect(readdirSync(lock)).toEqual(entry);
    expect(serveLogLines().filter((line) => line.includes("eligible for takeover") || line.includes("took over"))).toEqual([]);
    expect(serveLogLines().filter((line) => line.includes(`task ${taskId} NOT resumed`))).toHaveLength(1);
    // Twin: once that process released it, the next start resumes the task.
    await stopService();
    expect((await owner.release(lock)).result).toBe("released");
    await serve(newCore());
    expect(handle!.resumed).toEqual([taskId]);
  });

  it("the locks of one task are inspected within 5 s: an inspection is started only while a whole one fits, and what is left counts as blocked", async () => {
    const home = path.join(dataDir, "bounded-home");
    for (const call of ["1", "2", "3"]) mkdirSync(path.join(home, "calls", call, "verify.lock", "free"), { recursive: true });
    mkdirSync(path.join(home, "hire.lock", "free"), { recursive: true });
    // Each inspection "takes" 1.5 s of the injected monotonic clock and finds a dead owner.
    let mono = 0;
    const asked: string[] = [];
    const slow = ((lock: string) => {
      asked.push(lock);
      mono += 1_500;
      return { status: "eligible", lockPath: lock, entry: "owner.x", pid: 4242, rule: "no such process", table: "T8", ageSeconds: 1, message: `eligible for takeover: ${lock} (process 4242 is gone)` };
    }) as typeof import("../../packages/runtime/src/owner-lock.js").inspect;
    const found = homeLocksOf(home, { inspect: slow, monotonicMs: () => mono });
    const verify = (call: string): string => path.join(home, "calls", call, "verify.lock");
    // Started at 0, 1.5 and 3.0 s; at 4.5 s a whole inspection (1 s) no longer fits into 5 s.
    expect(asked).toEqual([path.join(home, "hire.lock"), verify("1"), verify("2")]);
    expect(found.eligible.map((entry) => entry.lock)).toEqual(asked);
    expect(found.blocking).toEqual([{ lock: verify("3"), status: "blocked", row: "budget_exhausted", line: expect.stringContaining(`requester: ${verify("3")} is held and its owner cannot be confirmed gone (budget_exhausted; process unknown; lock age unknown)`) }]);
    // Twin: with time in hand the real inspection looks at all four, and all four are free.
    expect(homeLocksOf(home)).toEqual({ eligible: [], blocking: [] });
  });

  it("W1 unreachable after the child result was supplied: the hire ends worker_gone without a result, and a restart resumes it to done without a second purchase or child", async () => {
    const { core } = await serve(newCore());
    scriptNested();
    const root = workers.get(ROOT_NAME)!;
    root.throwAt = { tool: "get_result", error: new Error("connection reset") };
    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    const taskId = String(hired["taskId"]);
    await core.idle();
    const first = await ask("task_status", { taskId });
    expect(first["state"]).toBe("failed");
    expect(world.router.counts.purchase).toBe(1);
    expect(root.supplied).toHaveLength(1);
    await handle!.stop();
    handle = undefined;
    client?.close();
    client = undefined;

    const restarted = newCore();
    await serve(restarted);
    expect(handle!.resumed).toEqual([taskId]);
    await restarted.idle();
    const status = await ask("task_status", { taskId });
    expect(status["state"]).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
    expect(workers.get(CHILD_NAME)!.calls.filter((tool) => tool === "accept_task")).toHaveLength(1);
    expect(root.supplied).toHaveLength(1);
    expect(readTreeEvents(treeFile(path.join(baseDir, taskId, "requester-home"))).map((event) => event.type)).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
  });
});

describe("poc serve: a data directory path too long for a local socket", () => {
  it("explains a socket that could not be opened by the path's length, and never refuses a path beforehand", () => {
    expect(socketPathProblem(socketPathOf("/Users/someone/.subetha-proof-of-call"))).toBeUndefined();
    const long = socketPathOf(`/private/tmp/${"x".repeat(100)}/data`);
    const problem = socketPathProblem(long);
    expect(problem).toContain("probably too long for the service's local socket");
    expect(problem).toContain(`${Buffer.byteLength(long)} bytes`);
    expect(problem).toContain("--data-dir");
    // Shorter than every system's limit: the length is not offered as the reason. Bytes are counted, not characters.
    const at = (bytes: number): string => `/${"a".repeat(bytes - 1)}`;
    expect(socketPathProblem(at(103))).toBeUndefined();
    expect(socketPathProblem(at(104))).toBeDefined();
    expect(socketPathProblem(`/${"é".repeat(52)}`)).toBeDefined();
  });
});

describe("poc serve: bounded log without secrets (DS-4)", () => {
  it("withholds a line carrying a known secret and rotates at the size cap", () => {
    const log = new ServeLog(dataDir, () => ["a-task-secret-value-0123456789"]);
    log.write("hire accepted");
    log.write("leaked a-task-secret-value-0123456789 here");
    const text = readFileSync(log.file, "utf8");
    expect(text).toContain("hire accepted");
    expect(text).not.toContain("a-task-secret-value-0123456789");
    expect(text).toContain("[withheld");
    for (let index = 0; index < 1200; index += 1) log.write("x".repeat(1000));
    expect(statSync(log.file).size).toBeLessThanOrEqual(MAX_LOG_BYTES);
    expect(existsSync(`${log.file}.1`)).toBe(true);
  });
});

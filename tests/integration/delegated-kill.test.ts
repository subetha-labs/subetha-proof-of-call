/**
 * Variant D, acceptance test 4 with a REAL process kill (specs/delegated-d.md; the open SHOULD of
 * `reviews/delegated-d-integrate-review3.md`): `poc serve` runs as its own OS process (`kill-daemon.ts`: the real
 * `startServe`, `RequesterCore` and pinned-MCP `ensHireSeam`) against two REAL worker services (`WORKER_BRAIN=sub-hire`)
 * on a loopback TLS server in this process. The Router double, the shared clock, ENS resolution and the witness
 * gateway double live in THIS process, so what the Router saw survives the kill.
 *
 * For each named point (packages/runtime/src/test-pause.ts) the daemon is started with that point selected; it blocks
 * there; the test sends SIGKILL. Then the service is simply started again (specs/requester-crash-recovery.md, DS-5
 * as amended): NO lock is removed by the test. The restart takes the dead process's data-directory lock over, lists
 * its per-home locks as eligible for a takeover, resumes the task, and the resumed work takes each lock over when it
 * acquires it (each reported once). Asserted:
 * the hire ends `done`; no payment id is purchased twice and nothing is purchased beyond what the point allows; one
 * child, hired once (one `child_bound`, one child home, one `accept_task` at W2, one resolution of its name); the
 * journal and every node's ledger agree line for line; the delegated audit has no disagreement.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generatePrivateKey } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LOCK_FILE } from "../../agents/requester-mcp/src/budget.js";
import { homeLocksOf } from "../../agents/requester-mcp/src/core.js";
import { auditDelegated } from "../../agents/requester/src/audit-children.js";
import { readHireSeqs, readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import { readHire } from "../../agents/requester/src/hire.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { brainFactory } from "../../agents/worker-service/src/brain.js";
import { workerConfigFromEnv } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { canonicalFinalOrder, parseChildResult, type TreeEvent } from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { TEST_PAUSE_POINTS, testPauseSelected, type TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { connectDaemon, type DaemonClient } from "../../packages/toolkit/src/serve-client.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { startGatewayDouble, type GatewayDouble } from "../requester-remote/gateway-double.js";
import { newWorld, type World } from "../requester-remote/world.js";
import { CHILD_NAME, ROOT_NAME } from "./delegated-helpers.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DAEMON = path.join(REPO, "tests/integration/kill-daemon.ts");
const MANDATE = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "30000", maxCalls: 3, expiresInMinutes: 60 };
const tls = makeTestCert();

interface HostedWorker {
  readonly name: string;
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
  /** Task ids of every accept_task this worker answered. */
  readonly accepts: string[];
}

let world: World;
let gateway: GatewayDouble;
let dataDir: string;
let baseDir: string;
let pauseDir: string;
let caFile: string;
let workerServer: HttpsServer;
let rpcServer: HttpServer;
let workerPort = 0;
let rpcOrigin = "";
const hosted = new Map<string, HostedWorker>();
const scratch: string[] = [];
const resolutions: string[] = [];
/** The payment id of every purchase the Router double was sent (it survives the daemon). */
const purchased: string[] = [];
const signed: unknown[] = [];
const daemons: ChildProcess[] = [];
const clients: DaemonClient[] = [];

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

function hostWorker(prefix: string, name: string): HostedWorker {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-d-kill-worker-"));
  scratch.push(dir);
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const loaded = workerConfigFromEnv({ WORKER_DATA_DIR: dir, WORKER_SIGNER_KEY_FILE: path.join(dir, "key"), WORKER_ENDPOINT: endpoint, WORKER_ENS_NAMES: name, WORKER_BRAIN: "sub-hire" });
  if (!loaded.ok) throw new Error(loaded.reason);
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const service = new WorkerService({ store, signer, own: { endpoint, ensNames: loaded.config.ensNames }, brainFor: brainFactory(loaded.config), brainName: loaded.config.brain, limits: loaded.config.limits, now: world.now });
  const accepts: string[] = [];
  const accept = service.acceptTask.bind(service);
  service.acceptTask = (raw: unknown) => {
    const task = typeof raw === "object" && raw !== null ? (raw as { task?: { taskId?: unknown } }).task : undefined;
    accepts.push(String(task?.taskId));
    return accept(raw);
  };
  const entry: HostedWorker = { name, signer, endpoint, service, store, accepts };
  hosted.set(prefix, entry);
  return entry;
}

const snapshotOf = (worker: HostedWorker): EnsSnapshot => ({ ensName: worker.name, chainId: 11155111, address: worker.signer.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "test worker", endpoints: { mcp: worker.endpoint } });

/** The daemon's view of this process: the Router double, the clock and ENS, over loopback HTTP. */
async function rpcAnswer(op: string, args: Record<string, unknown> | null): Promise<unknown> {
  const router = world.router as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
  switch (op) {
    case "clock":
      return null;
    case "payer":
      return world.payer;
    case "sleep":
      world.clock += Math.max(Number(args?.["ms"] ?? 0), 1);
      await new Promise((done) => setTimeout(done, 5));
      return null;
    case "resolve": {
      const name = String(args?.["name"]);
      resolutions.push(name);
      const worker = [...hosted.values()].find((candidate) => candidate.name === name);
      return worker === undefined ? { ok: false, reason: "ens_name_not_found", ensName: name } : { ok: true, snapshot: snapshotOf(worker) };
    }
    case "router/status":
      return router["status"]!(String(args?.["paymentId"]), String(args?.["ownerKey"]));
    case "router/privatePurchase":
      purchased.push(String((args?.["quote"] as Record<string, unknown> | undefined)?.["paymentId"]));
      return router["privatePurchase"]!(args);
    case "router/signInbound":
      signed.push(args);
      return router["signInbound"]!(args);
    case "router/privateQuote":
    case "router/privateAttest":
    case "router/privateRecord":
      return router[op.slice("router/".length)]!(args);
    default:
      throw new Error(`unknown rpc ${op}`);
  }
}

interface Daemon {
  readonly child: ChildProcess;
  readonly ready: Promise<{ pid: number; resumed: string[]; staleLocks: { taskId: string; locks: string[] }[] }>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly stderr: () => string;
}

function startDaemon(pauseAt?: TestPausePoint): Daemon {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: "test", KILL_DATA_DIR: dataDir, KILL_RPC: rpcOrigin, KILL_GATEWAY: gateway.origin, KILL_WORKER_PORT: String(workerPort), KILL_CA_FILE: caFile, KILL_FUNDING_KEY: world.fundingKey };
  delete env["POC_TEST_PAUSE_AT"];
  delete env["POC_TEST_PAUSE_DIR"];
  if (pauseAt !== undefined) {
    env["POC_TEST_PAUSE_AT"] = pauseAt;
    env["POC_TEST_PAUSE_DIR"] = pauseDir;
  }
  const child = spawn(process.execPath, ["--import", "tsx", DAEMON], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  daemons.push(child);
  let out = "";
  let err = "";
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, signal) => done({ code, signal })));
  const ready = new Promise<{ pid: number; resumed: string[]; staleLocks: { taskId: string; locks: string[] }[] }>((done, fail) => {
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      const line = out.split("\n").find((candidate) => candidate.startsWith("ready "));
      if (line !== undefined) done(JSON.parse(line.slice("ready ".length)));
    });
    void exited.then((end) => fail(new Error(`daemon exited before ready (${String(end.code)}/${String(end.signal)}): ${err}`)));
  });
  ready.catch(() => undefined);
  return { child, ready, exited, stderr: () => err };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 45_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function request(client: DaemonClient, op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client.request(op, args);
  if (!result.ok) return { error: result.error, detail: result.detail };
  return result.value as Record<string, unknown>;
}

/** Polls task_status in real time (no virtual wait) until the task ended. */
async function ended(client: DaemonClient, taskId: string): Promise<Record<string, unknown>> {
  const until = Date.now() + 60_000;
  for (;;) {
    const status = await request(client, "task_status", { taskId });
    if (status["state"] === "done" || status["state"] === "failed") return status;
    if (Date.now() > until) throw new Error(`task did not end: ${JSON.stringify(status)}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function kill(daemon: Daemon): Promise<void> {
  daemon.child.kill("SIGKILL");
  const end = await daemon.exited;
  expect(end.signal).toBe("SIGKILL");
}

type Reserved = Extract<TreeEvent, { type: "tree_reserved" }>;

/**
 * Journal vs ledgers: every `tree_reserved` has its node's `call_reserved` with the same identity, and vice versa;
 * a call listed in `unsigned` was never signed (no `call_signed` line).
 */
function booksAgree(home: string, events: readonly TreeEvent[], unsigned: readonly { node: string; callNumber: number }[]): void {
  const homeOf = (taskId: string): string => (events[0]!.type === "tree_root" && events[0]!.node.taskId === taskId ? home : path.join(home, "children", taskId));
  const reserved = events.filter((event): event is Reserved => event.type === "tree_reserved");
  for (const line of reserved) {
    const node = line.path[line.path.length - 1]!;
    const ledger = readLedger(path.join(homeOf(node), "ledger.jsonl"));
    const match = ledger.filter((entry) => entry.type === "call_reserved" && entry.callNumber === line.callNumber);
    expect(match).toHaveLength(1);
    expect(match[0]).toMatchObject({ orderId: line.orderId, quoteId: line.quoteId, paymentId: line.paymentId, intentSha256: line.intentSha256, total: line.total });
    if (unsigned.some((entry) => entry.node === node && entry.callNumber === line.callNumber)) {
      expect(ledger.filter((entry) => entry.type === "call_signed" && entry.callNumber === line.callNumber)).toHaveLength(0);
    }
  }
  for (const nodeHome of homes().filter((candidate) => candidate === home || candidate.startsWith(`${home}${path.sep}`))) {
    const taskId = nodeHome === home ? (events[0] as Extract<TreeEvent, { type: "tree_root" }>).node.taskId : path.basename(nodeHome);
    for (const entry of readLedger(path.join(nodeHome, "ledger.jsonl"))) {
      if (entry.type !== "call_reserved") continue;
      expect(reserved.filter((line) => line.path[line.path.length - 1] === taskId && line.callNumber === entry.callNumber)).toHaveLength(1);
    }
  }
}

/** The records at the moment of the kill are exactly what the point names (the kill landed where it should). */
function stateAtKill(point: TestPausePoint, home: string, taskId: string, events: readonly TreeEvent[]): void {
  const last = events[events.length - 1]!;
  const bound = events.find((event) => event.type === "child_bound");
  const childHome = bound !== undefined && bound.type === "child_bound" ? path.join(home, "children", bound.node.taskId) : undefined;
  const childLedger = childHome === undefined ? [] : readLedger(path.join(childHome, "ledger.jsonl"));
  const lastLine = childLedger[childLedger.length - 1];
  const seqState = (): string | undefined => {
    const entry = readHireSeqs(home, taskId).seqs.find((candidate) => candidate.seq === 1);
    return entry?.history[entry.history.length - 1]?.state;
  };
  switch (point) {
    case "after_child_bound":
      expect(last.type).toBe("child_bound");
      expect(seqState()).toBe("received");
      break;
    case "after_tree_reserved":
      expect(last.type).toBe("tree_reserved");
      expect(childLedger.some((line) => line.type === "call_reserved")).toBe(false);
      break;
    case "after_call_reserved":
      expect(lastLine?.type).toBe("call_reserved");
      expect(purchased).toEqual([]);
      expect(signed).toEqual([]);
      break;
    case "after_call_signed":
      expect(lastLine?.type).toBe("call_signed");
      expect(purchased).toEqual([]);
      break;
    case "after_purchase_returned":
      expect(lastLine?.type).toBe("call_signed");
      expect(purchased).toHaveLength(1);
      expect(existsSync(path.join(childHome!, "calls", "1", "payment_header.json"))).toBe(false);
      break;
    case "after_purchase":
      expect(lastLine).toMatchObject({ type: "call_purchase", outcome: "awaiting_session" });
      expect(purchased).toHaveLength(1);
      expect(existsSync(path.join(childHome!, "calls", "1", "payment_header.json"))).toBe(true);
      break;
    case "after_child_ended":
      expect(last.type).toBe("child_ended");
      expect(seqState()).toBe("child_started");
      break;
    case "before_child_supply":
      expect(last.type).toBe("child_ended");
      expect(seqState()).toBe("supplying");
      break;
  }
}

beforeEach(async () => {
  world = newWorld();
  dataDir = mkdtempSync(path.join(os.tmpdir(), "pockill-"));
  baseDir = path.join(dataDir, "tasks");
  pauseDir = mkdtempSync(path.join(os.tmpdir(), "pockill-pause-"));
  scratch.push(pauseDir);
  caFile = path.join(pauseDir, "ca.pem");
  writeFileSync(caFile, tls.cert);
  gateway = await startGatewayDouble({ facts: factsFrom, now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  resolutions.length = 0;
  purchased.length = 0;
  signed.length = 0;
  workerServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const prefix = (req.url ?? "").split("/")[1] ?? "";
    const target = hosted.get(prefix);
    if (target === undefined) {
      res.statusCode = 404;
      res.end();
      return;
    }
    req.url = (req.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, workerPort, [`${TEST_HOSTNAME}:${workerPort}`]) })(req, res);
  });
  await new Promise<void>((done) => workerServer.listen(0, "127.0.0.1", done));
  workerPort = (workerServer.address() as AddressInfo).port;
  rpcServer = createHttpServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      void (async () => {
        let answer: Record<string, unknown>;
        try {
          answer = { value: await rpcAnswer((req.url ?? "/").slice(1), JSON.parse(body) as Record<string, unknown> | null) };
        } catch (error) {
          answer = { thrown: error instanceof Error ? error.message : "error" };
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ clock: world.clock, ...answer }));
      })();
    });
  });
  await new Promise<void>((done) => rpcServer.listen(0, "127.0.0.1", done));
  rpcOrigin = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await Promise.all(
    daemons.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const gone = new Promise<void>((done) => child.once("exit", () => done()));
      child.kill("SIGKILL");
      await gone;
    }),
  );
  const workerClosed = new Promise<void>((done) => workerServer.close(() => done()));
  workerServer.closeAllConnections();
  await workerClosed;
  const rpcClosed = new Promise<void>((done) => rpcServer.close(() => done()));
  rpcServer.closeAllConnections();
  await rpcClosed;
  for (const entry of hosted.values()) {
    entry.service.stop();
    entry.store.close();
  }
  hosted.clear();
  await gateway.close();
  await world.cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

type ChildCallEnd = "verified" | "reservation_interrupted" | "not_signed" | "uncertain";

/** What each kill point leaves for the restart to settle (the documented outcomes; specs/delegated-d.md DB-7, DS-2). */
const EXPECT: Record<TestPausePoint, { readonly purchases: number; readonly childCall: ChildCallEnd }> = {
  after_child_bound: { purchases: 1, childCall: "verified" },
  after_tree_reserved: { purchases: 0, childCall: "reservation_interrupted" },
  after_call_reserved: { purchases: 0, childCall: "not_signed" },
  after_call_signed: { purchases: 0, childCall: "uncertain" },
  // Paid, hand-over not persisted: the Router returns it once (C8), so the call ends uncertain and is never re-bought.
  after_purchase_returned: { purchases: 1, childCall: "uncertain" },
  after_purchase: { purchases: 1, childCall: "verified" },
  after_child_ended: { purchases: 1, childCall: "verified" },
  before_child_supply: { purchases: 1, childCall: "verified" },
};

interface Killed {
  readonly taskId: string;
  readonly home: string;
  readonly before: { readonly purchased: readonly string[]; readonly signed: number; readonly events: readonly TreeEvent[] };
  readonly client: DaemonClient;
  readonly daemon: Daemon;
}

/**
 * Starts the daemon with `point` selected, submits a delegated hire, SIGKILLs the daemon at the point, then restarts it
 * with nothing removed by hand (the dead process's locks are taken over) and waits until the resumed hire ended `done`.
 */
async function killAndResume(point: TestPausePoint, atKill: (home: string, taskId: string, events: readonly TreeEvent[]) => void): Promise<Killed> {
  // 1. The daemon, with the point selected; a delegated hire submitted over its socket.
  const first = startDaemon(point);
  await first.ready;
  const submitter = await connectDaemon(dataDir);
  if (submitter === undefined) throw new Error("no daemon");
  clients.push(submitter);
  const hired = await request(submitter, "submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH reference price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
  expect(hired["error"]).toBeUndefined();
  const taskId = String(hired["taskId"]);
  submitter.close();
  const home = path.join(baseDir, taskId, "requester-home");

  // 2. It reaches the point and blocks; SIGKILL.
  await waitFor(() => existsSync(path.join(pauseDir, `${point}.paused`)), point);
  const before = { purchased: [...purchased], signed: signed.length, events: readTreeEvents(treeFile(home)) };
  await kill(first);
  atKill(home, taskId, before.events);

  // 3. What the killed process left: the data-directory lock and its per-home locks, each naming the dead process.
  //    From here on THE TEST REMOVES NO LOCK (specs/requester-crash-recovery.md): the restart has to take them over.
  const deadPid = first.child.pid!;
  const ownerLock = path.join(baseDir, LOCK_FILE);
  const ownedByTheDead = [expect.stringMatching(new RegExp(`^owner\\.${deadPid}\\.`))];
  expect(readdirSync(ownerLock)).toEqual(ownedByTheDead);
  // An inspection (what the service does at start) calls every one of them eligible, and renames none.
  const left = homeLocksOf(home);
  expect(left.blocking).toEqual([]);
  expect(left.eligible.length).toBeGreaterThan(0);
  for (const lock of left.eligible) {
    expect(lock).toMatchObject({ status: "eligible", pid: deadPid, line: `eligible for takeover: ${lock.lock} (process ${deadPid} is gone)` });
    expect(readdirSync(lock.lock)).toEqual(ownedByTheDead);
  }
  expect(left.eligible.map((lock) => lock.lock)).toContain(path.join(home, "hire.lock"));

  // 4. The restart: it takes the data-directory lock over, resumes the task, and the task runs to its end.
  const daemon = startDaemon();
  const ready = await daemon.ready;
  expect(ready.resumed).toEqual([taskId]);
  expect(ready.staleLocks).toEqual([]);
  const client = await connectDaemon(dataDir);
  if (client === undefined) throw new Error("no daemon");
  clients.push(client);
  const status = await ended(client, taskId);
  expect(status["state"], daemon.stderr()).toBe("done");

  // 5. What the restarted process said. The data-directory lock: taken over once. Every home lock: forecast as
  //    eligible at start, once; and taken over once by the resumed work that needed it — never before the forecast,
  //    and never twice. A lock the resumed work had no use for is still the dead owner's entry: nothing takes a lock
  //    over without acquiring it.
  const count = (text: string): number => daemon.stderr().split("\n").filter((line) => line.includes(text)).length;
  await waitFor(() => count(`took over ${path.join(home, "hire.lock")} from process ${deadPid}, which is gone (no such process; lock age `) >= 1, "the takeover line of the hire lock", 10_000);
  expect(count(`took over ${ownerLock} from process ${deadPid}, which is gone (no such process; lock age `)).toBe(1);
  expect(readdirSync(ownerLock)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${ready.pid}\\.`))]);
  for (const lock of left.eligible) {
    expect(count(`eligible for takeover: ${lock.lock} (process ${deadPid} is gone)`)).toBe(1);
    const takeovers = count(`took over ${lock.lock} from process ${deadPid}, which is gone (no such process; lock age `);
    const now = readdirSync(lock.lock);
    if (takeovers === 0) expect(now).toEqual(ownedByTheDead);
    else expect({ takeovers, now }).toEqual({ takeovers: 1, now: ["free"] });
  }
  expect(count(`took over ${path.join(home, "hire.lock")} from process ${deadPid}`)).toBe(1);
  expect(count("cannot be confirmed gone")).toBe(0);
  expect(count("NOT resumed")).toBe(0);
  return { taskId, home, before, client, daemon };
}

describe("poc serve killed with SIGKILL during the child's call or hire, then restarted (acceptance test 4, real process)", () => {
  for (const point of TEST_PAUSE_POINTS) {
    it(`kill -9 ${point}: no second purchase or child, books agree, the hire completes`, async () => {
      const w1 = hostWorker("w1", ROOT_NAME);
      const w2 = hostWorker("w2", CHILD_NAME);
      const { taskId, home, before, client, daemon: third } = await killAndResume(point, (at, task, events) => stateAtKill(point, at, task, events));

      // No payment id purchased twice; nothing bought beyond what the point allows; no purchase repeated after the kill.
      expect(new Set(purchased).size).toBe(purchased.length);
      expect(purchased).toHaveLength(EXPECT[point].purchases);
      for (const id of before.purchased) expect(purchased.filter((candidate) => candidate === id)).toHaveLength(1);
      // One signature at most in the whole tree, none for a call stopped before signing (never signed after a restart).
      const unsignedEnd = EXPECT[point].childCall === "reservation_interrupted" || EXPECT[point].childCall === "not_signed";
      expect(signed).toHaveLength(unsignedEnd ? 0 : 1);
      expect(signed.length).toBeGreaterThanOrEqual(before.signed);

      // One child, hired once.
      const events = readTreeEvents(treeFile(home));
      expect(events.filter((event) => event.type === "child_bound")).toHaveLength(1);
      expect(events.filter((event) => event.type === "child_ended")).toHaveLength(1);
      const bound = events.find((event) => event.type === "child_bound");
      const childTaskId = bound !== undefined && bound.type === "child_bound" ? bound.node.taskId : "";
      expect(readdirSync(path.join(home, "children"))).toEqual([childTaskId]);
      expect(w2.accepts).toEqual([childTaskId]);
      expect(w1.accepts).toEqual([taskId]);
      expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
      // Journal lines written before the kill are kept as they were (nothing rewritten, nothing re-reserved).
      expect(events.slice(0, before.events.length)).toEqual(before.events);
      const reserved = events.filter((event): event is Reserved => event.type === "tree_reserved");
      expect(reserved).toHaveLength(1);
      expect(reserved[0]).toMatchObject({ path: [taskId, childTaskId], callNumber: 1 });

      // Journal and ledgers agree; the child's one call ended as documented for this point.
      const childHome = path.join(home, "children", childTaskId);
      booksAgree(home, events, unsignedEnd ? [{ node: childTaskId, callNumber: 1 }] : []);
      const childLedger = readLedger(path.join(childHome, "ledger.jsonl"));
      const child = parseChildResult(JSON.parse(readFileSync(path.join(childHome, "child-result.json"), "utf8")));
      expect(child.ok).toBe(true);
      if (!child.ok) return;
      expect(child.value).toMatchObject({ acceptanceValid: true, worker: { ensName: CHILD_NAME, address: w2.signer.address } });
      switch (EXPECT[point].childCall) {
        case "verified":
          expect(childLedger.filter((line) => line.type === "call_verdict")).toMatchObject([{ callNumber: 1, verified: true }]);
          expect(child.value.calls).toMatchObject([{ callNumber: 1, outcome: "verified" }]);
          break;
        case "reservation_interrupted":
          expect(childLedger.filter((line) => line.type === "call_purchase")).toMatchObject([{ callNumber: 1, outcome: "not_signed", reason: "reservation_interrupted" }]);
          break;
        case "not_signed":
          expect(childLedger.filter((line) => line.type === "call_purchase")).toMatchObject([{ callNumber: 1, outcome: "not_signed", reason: "interrupted" }]);
          break;
        case "uncertain":
          expect(childLedger.filter((line) => line.type === "call_purchase")).toMatchObject([{ callNumber: 1, outcome: "uncertain", reason: point === "after_purchase_returned" ? "interrupted:awaiting_session" : "interrupted:awaiting_payment" }]);
          break;
      }
      expect(childLedger.filter((line) => line.type === "call_reserved")).toHaveLength(1);

      // W1's delegated answer verified; the whole tree audited with no disagreement.
      expect(readHire(home)?.result).toMatchObject({ valid: true });
      const audited = await auditDelegated({ lab: world.lab }, { home });
      expect(audited.ok).toBe(true);
      if (!audited.ok) return;
      expect(audited.report.disagreements, JSON.stringify(audited.report)).toBe(0);

      client.close();
      third.child.kill("SIGTERM");
      expect((await third.exited).code).toBe(0);
    }, 120_000);
  }
});

/** Root-node calls: W2 is not hosted, so its name does not resolve; W1 (sub-hire) then calls the API itself. */
const ROOT_POINTS = [
  { point: "after_tree_reserved", purchase: { outcome: "not_signed", reason: "reservation_interrupted" }, signs: 0 },
  { point: "after_call_reserved", purchase: { outcome: "not_signed", reason: "interrupted" }, signs: 0 },
  { point: "after_call_signed", purchase: { outcome: "uncertain", reason: "interrupted:awaiting_payment" }, signs: 1 },
] as const;

describe("poc serve killed with SIGKILL during a delegated ROOT call, then restarted (DB-7 on the root node, real process)", () => {
  for (const { point, purchase, signs } of ROOT_POINTS) {
    it(`kill -9 ${point} of W1's own call: charged once to [root], nothing purchased, nothing re-planned`, async () => {
      const w1 = hostWorker("w1", ROOT_NAME);
      const atKill = (home: string, _taskId: string, events: readonly TreeEvent[]): void => {
        const last = events[events.length - 1]!;
        const rootLedger = readLedger(path.join(home, "ledger.jsonl"));
        expect(events.map((event) => event.type)).toEqual(["tree_root", "child_bound", "child_ended", "tree_reserved"]);
        expect(last).toMatchObject({ path: [events[0]!.type === "tree_root" ? events[0]!.node.taskId : ""] });
        if (point === "after_tree_reserved") expect(rootLedger.some((line) => line.type === "call_reserved")).toBe(false);
        else expect(rootLedger[rootLedger.length - 1]?.type).toBe(point === "after_call_reserved" ? "call_reserved" : "call_signed");
        expect(purchased).toEqual([]);
      };
      const { taskId, home, before, client, daemon } = await killAndResume(point, atKill);

      expect(purchased).toEqual([]);
      expect(signed).toHaveLength(signs);
      const events = readTreeEvents(treeFile(home));
      expect(events.slice(0, before.events.length)).toEqual(before.events);
      expect(events.map((event) => event.type)).toEqual(["tree_root", "child_bound", "child_ended", "tree_reserved"]);
      expect(events[3]).toMatchObject({ path: [taskId], callNumber: 1 });
      booksAgree(home, events, signs === 0 ? [{ node: taskId, callNumber: 1 }] : []);
      const rootLedger = readLedger(path.join(home, "ledger.jsonl"));
      expect(rootLedger.filter((line) => line.type === "call_reserved")).toHaveLength(1);
      expect(rootLedger.filter((line) => line.type === "call_purchase")).toMatchObject([{ callNumber: 1, ...purchase }]);
      // The child was never resolvable: one resolution, its unresolved result, no identity invented, no new attempt.
      expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
      expect(w1.accepts).toEqual([taskId]);
      const bound = events[1]!;
      const childTaskId = bound.type === "child_bound" ? bound.node.taskId : "";
      const child = parseChildResult(JSON.parse(readFileSync(path.join(home, "children", childTaskId, "child-result.json"), "utf8")));
      expect(child.ok && child.value).toMatchObject({ status: "no_answer", reason: "child_unresolved", worker: { address: null }, calls: [] });

      expect(readHire(home)?.result).toMatchObject({ valid: true });
      const audited = await auditDelegated({ lab: world.lab }, { home });
      expect(audited.ok).toBe(true);
      if (!audited.ok) return;
      expect(audited.report.disagreements, JSON.stringify(audited.report)).toBe(0);

      client.close();
      daemon.child.kill("SIGTERM");
      expect((await daemon.exited).code).toBe(0);
    }, 120_000);
  }
});

describe("the pause hook cannot be enabled by accident", () => {
  it("needs NODE_ENV=test, the exact point name and an existing absolute directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pockill-guard-"));
    scratch.push(dir);
    const on = { NODE_ENV: "test", POC_TEST_PAUSE_AT: "after_call_signed", POC_TEST_PAUSE_DIR: dir };
    expect(testPauseSelected("after_call_signed", on)).toBe(dir);
    expect(testPauseSelected("after_purchase", on)).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { ...on, NODE_ENV: "production" })).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { ...on, NODE_ENV: undefined })).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { ...on, POC_TEST_PAUSE_DIR: undefined })).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { ...on, POC_TEST_PAUSE_DIR: "relative/dir" })).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { ...on, POC_TEST_PAUSE_DIR: path.join(dir, "missing") })).toBeUndefined();
    expect(testPauseSelected("after_call_signed", { NODE_ENV: "test", POC_TEST_PAUSE_DIR: dir })).toBeUndefined();
  });
});

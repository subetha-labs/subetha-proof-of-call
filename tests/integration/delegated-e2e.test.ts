/**
 * Variant D integration, end to end on this machine (specs/delegated-d.md 3.3): `poc serve` (the daemon over its local
 * socket) runs a delegated root hire with REAL worker services (lane W, `WORKER_BRAIN=sub-hire`) on a loopback TLS
 * server, reached through the pinned MCP transport (`ensHireSeam`). W1 asks R to hire W2; R's child runner resolves W2
 * by its configured name, runs and pays W2's one call with R's key through the gateway double, verifies it, supplies
 * the child result to W1, verifies W1's delegated signature, builds the delegated task verdict and audits the whole
 * tree (`auditDelegated`) with no disagreement.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type Provider } from "../../agents/requester-mcp/src/core.js";
import { auditAnyTask, auditDelegated } from "../../agents/requester/src/audit-children.js";
import { readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import { ensHireSeam, type EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { readHire, unfinishedHire } from "../../agents/requester/src/hire.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { brainFactory } from "../../agents/worker-service/src/brain.js";
import { workerConfigFromEnv } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { canonicalFinalOrder, HIRE_RECORD_VERSION, parseChildResult } from "../../packages/protocol/src/index.js";
import { readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { connectDaemon, type DaemonClient } from "../../packages/toolkit/src/serve-client.js";
import { ServeLog, startServe, type ServeHandle } from "../../packages/toolkit/src/serve.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { startGatewayDouble, type GatewayDouble } from "../requester-remote/gateway-double.js";
import { newWorld, TARGET, type World } from "../requester-remote/world.js";
import { CHILD_NAME, ROOT_NAME } from "./delegated-helpers.js";

const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: TARGET.host, path: TARGET.path, profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
const MANDATE = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "30000", maxCalls: 3, expiresInMinutes: 60 };
const tls = makeTestCert();

interface HostedWorker {
  readonly name: string;
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
}

let world: World;
let gateway: GatewayDouble;
let dataDir: string;
let baseDir: string;
let server: HttpsServer;
let port = 0;
const hosted = new Map<string, HostedWorker>();
const scratch: string[] = [];
const resolutions: string[] = [];
const destinations: string[] = [];
let handle: ServeHandle | undefined;
let client: DaemonClient | undefined;

/** Every requester home of every task, children included (the witness reads the facts from the Router). */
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

/** Virtual time for the requester, a short real wait so the workers' brains can run. */
const sleep = async (ms: number): Promise<void> => {
  world.clock += Math.max(ms, 1);
  await new Promise((done) => setTimeout(done, 5));
};

/** A real worker service configured as its deployment would be (`WORKER_BRAIN=sub-hire`), served under `/<prefix>/mcp`. */
function hostWorker(prefix: string, name: string): HostedWorker {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-d-e2e-worker-"));
  scratch.push(dir);
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const loaded = workerConfigFromEnv({ WORKER_DATA_DIR: dir, WORKER_SIGNER_KEY_FILE: path.join(dir, "key"), WORKER_ENDPOINT: endpoint, WORKER_ENS_NAMES: name, WORKER_BRAIN: "sub-hire" });
  if (!loaded.ok) throw new Error(loaded.reason);
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const service = new WorkerService({ store, signer, own: { endpoint, ensNames: loaded.config.ensNames }, brainFor: brainFactory(loaded.config), brainName: loaded.config.brain, limits: loaded.config.limits, now: world.now });
  const entry: HostedWorker = { name, signer, endpoint, service, store };
  hosted.set(prefix, entry);
  return entry;
}

const snapshotOf = (worker: HostedWorker): EnsSnapshot => ({ ensName: worker.name, chainId: 11155111, address: worker.signer.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "test worker", endpoints: { mcp: worker.endpoint } });

/** The fake ENS port: each configured name resolves to its hosted worker. */
const resolve: EnsResolutionPort = async (name) => {
  resolutions.push(name);
  const worker = [...hosted.values()].find((candidate) => candidate.name === name);
  return worker === undefined ? { ok: false, reason: "ens_name_not_found", ensName: name } : { ok: true, snapshot: snapshotOf(worker) };
};

function newCore(): RequesterCore {
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) throw new Error(`budget: ${opened.reason}`);
  const transportFor = (home: string): WitnessTransport =>
    new WitnessTransport({ home, witnessOrigin: gateway.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: async (text) => signPersonalWithKey(world.fundingKey, text), now: world.now, sleep: world.sleep, pollMs: 1_000 });
  // The production seam: fresh pinned resolution per hire, the MCP client over the pinned TLS transport.
  const seam = ensHireSeam({
    router: world.router,
    lab: world.lab,
    resolve,
    connection: {
      // The loopback test server is let through the classifier here only; production uses the real one.
      pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false },
      fetch: { port, ca: tls.cert, onConnect: (remote) => destinations.push(remote) },
    },
    transportFor,
    requester: world.payer,
    now: world.now,
    sleep,
    idleTimeoutMs: 120_000,
  });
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
    hireEns: seam,
    secrets: ["witness-token"],
    now: world.now,
    sleep,
    quotesPerMinute: 100,
    childNames: [CHILD_NAME],
  });
}

async function ask(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await client!.request(op, args);
  if (!result.ok) return { error: result.error, detail: result.detail };
  return result.value as Record<string, unknown>;
}

beforeEach(async () => {
  world = newWorld();
  dataDir = mkdtempSync(path.join(os.tmpdir(), "pocd2e-"));
  baseDir = path.join(dataDir, "tasks");
  gateway = await startGatewayDouble({ facts: factsFrom, now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  resolutions.length = 0;
  destinations.length = 0;
  server = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    const prefix = (request.url ?? "").split("/")[1] ?? "";
    const target = hosted.get(prefix);
    if (target === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    request.url = (request.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, port, [`${TEST_HOSTNAME}:${port}`]) })(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  client?.close();
  await handle?.stop();
  handle = undefined;
  client = undefined;
  await new Promise<void>((done) => server.close(() => done()));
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

describe("variant D end to end: poc serve, real sub-hire workers over pinned MCP, one verified child call", () => {
  it("W1 hires W2 through R's child runner; W1's answer cites the child call; delegated verdict and auditDelegated are clean", async () => {
    const w1 = hostWorker("w1", ROOT_NAME);
    const w2 = hostWorker("w2", CHILD_NAME);
    const core = newCore();
    handle = await startServe({ dataDir, core, log: new ServeLog(dataDir, () => ["witness-token"]) });
    client = await connectDaemon(dataDir);
    if (client === undefined) throw new Error("no daemon");

    const hired = await ask("submit", { ...MANDATE, name: ROOT_NAME, task: "Report the ETH reference price, using a sub-worker.", delegated: { maxChildren: 1, childNames: [CHILD_NAME] } });
    expect(hired["error"]).toBeUndefined();
    const taskId = String(hired["taskId"]);
    // The commander's session closes; the service keeps working.
    client.close();
    await core.idle();
    client = await connectDaemon(dataDir);
    const status = await ask("task_status", { taskId });
    expect(status["state"]).toBe("done");

    const home = path.join(baseDir, taskId, "requester-home");
    // One purchase in the whole tree, made by R under the child task id and charged to [root, child].
    expect(world.router.counts.purchase).toBe(1);
    expect(resolutions).toEqual([ROOT_NAME, CHILD_NAME]);
    expect(new Set(destinations)).toEqual(new Set(["127.0.0.1"]));
    const events = readTreeEvents(treeFile(home));
    expect(events.map((event) => event.type)).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    const bound = events.find((event) => event.type === "child_bound");
    const childTaskId = bound !== undefined && bound.type === "child_bound" ? bound.node.taskId : "";
    expect(childTaskId).toMatch(/^c-[0-9a-f]{32}$/);
    expect(events.find((event) => event.type === "tree_reserved")).toMatchObject({ path: [taskId, childTaskId], callNumber: 1 });
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_reserved")).toHaveLength(0);
    const childHome = path.join(home, "children", childTaskId);
    expect(readLedger(path.join(childHome, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toMatchObject([{ callNumber: 1, verified: true }]);

    // W2 answered (signed by its pinned address) from its verified call; R recorded the child result.
    const child = parseChildResult(JSON.parse(readFileSync(path.join(childHome, "child-result.json"), "utf8")));
    expect(child.ok).toBe(true);
    if (!child.ok) return;
    expect(child.value).toMatchObject({ status: "answered", acceptanceValid: true, answerSignatureValid: true, worker: { ensName: CHILD_NAME, address: w2.signer.address } });
    expect(child.value.calls).toMatchObject([{ callNumber: 1, outcome: "verified" }]);

    // W1's delegated signature (over the child-result digest) verified against its pinned address.
    const record = readHire(home);
    expect(record?.acceptance?.valid).toBe(true);
    expect(record?.result).toMatchObject({ valid: true });
    expect(record?.worker).toMatchObject({ address: w1.signer.address });
    // W1's answer cites the child call as (childTaskId, callNumber).
    const answer = JSON.parse(readFileSync(path.join(home, "worker-answer.json"), "utf8")) as { claims: { childTaskId?: string; callNumber: number }[] };
    expect(answer.claims.length).toBeGreaterThan(0);
    for (const claim of answer.claims) expect(claim).toMatchObject({ childTaskId, callNumber: 1 });

    // The delegated task verdict: the cited child call backs W1's claims; the child section is clean.
    const verdict = JSON.parse(readFileSync(path.join(home, "task-verdict.json"), "utf8"));
    expect(verdict.worker).toMatchObject({ ensName: ROOT_NAME, acceptanceValid: true, answerSignatureValid: true });
    expect(verdict.summary).toMatchObject({ quotes: "all_matched" });
    expect(verdict.delegated).toMatchObject({ version: "subetha-task-verdict-delegated-v1", rootTaskId: taskId, problems: [], refusedHires: [] });
    expect(verdict.delegated.children).toMatchObject([{ childTaskId, ensName: CHILD_NAME, status: "answered", attribution: { acceptanceValid: true, answerSignatureValid: true }, summary: { paidCalls: 1, verifiedCalls: 1 }, problems: [] }]);

    // The audit through the service (core.auditTask → auditDelegated for a delegated root) and directly: no disagreement.
    const audited = await ask("audit_task", { taskId });
    expect(audited["mode"]).toBe("delegated");
    expect(audited["disagreements"]).toBe(0);
    const direct = await auditDelegated({ lab: world.lab }, { home });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.report.disagreements).toBe(0);
    expect(direct.report.root.answerSignatureValid).toBe(true);
    expect(direct.report.children).toMatchObject([{ childTaskId, acceptanceValid: true, answerSignatureValid: true }]);

    // get_result through the service: W1's claims keep (childTaskId, callNumber); the child section and the tree
    // usage are shown; the root's own ledger figures are labelled as such.
    const shown = await ask("get_result", { taskId });
    expect(shown["state"]).toBe("done");
    const quotes = shown["quotes"] as Record<string, unknown>[];
    expect(quotes.length).toBeGreaterThan(0);
    for (const quote of quotes) expect(quote).toMatchObject({ childTaskId, callNumber: 1, status: "backed" });
    expect(shown["spent"]).toMatchObject({ consumedAtomic: "0", reservedCalls: 0, scope: "root_ledger_only" });
    const delegated = shown["delegated"] as Record<string, unknown>;
    expect(delegated["children"]).toMatchObject([{ childTaskId, ensName: CHILD_NAME, status: "answered", attribution: { acceptanceValid: true, answerSignatureValid: true }, summary: { paidCalls: 1, verifiedCalls: 1 }, reservedCalls: [{ callNumber: 1, zkTlsVerdict: "verified" }] }]);
    expect((delegated["tree"] as { nodes: Record<string, unknown>[] }).nodes.find((node) => node["taskId"] === taskId)).toMatchObject({ used: { calls: 1, children: 1 } });

    // A delegated root whose journal disappeared is still audited as delegated (fails closed, never the default auditor).
    rmSync(treeFile(home));
    const missing = await auditAnyTask({ lab: world.lab }, { home, handoffDir: path.join(baseDir, taskId, "handoff") });
    expect(missing.ok && missing.view["mode"]).toBe("delegated");
    expect(missing.ok && missing.disagreements).toBeGreaterThan(0);
  }, 60_000);
});

describe("resumability of an ended hire (daemon restart, DS-2)", () => {
  it("only worker_gone without a worker result is resumed; any other end, or a result, is final", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "poc-d-unfinished-"));
    scratch.push(home);
    const record = { version: HIRE_RECORD_VERSION, taskId: "task-1", worker: { kind: "ens" }, seqs: [], supplied: [] };
    const input = { version: "subetha-hire-input-v1" };
    writePrivateJson(path.join(home, "hire.json"), record);
    writePrivateJson(path.join(home, "hire-input.json"), input);
    expect(unfinishedHire(home)).toBe(true);
    writePrivateJson(path.join(home, "hire-input.json"), { ...input, ended: "worker_gone" });
    expect(unfinishedHire(home)).toBe(true);
    writePrivateJson(path.join(home, "hire-input.json"), { ...input, ended: "idle_timeout" });
    expect(unfinishedHire(home)).toBe(false);
    writePrivateJson(path.join(home, "hire-input.json"), { ...input, ended: "worker_gone" });
    writePrivateJson(path.join(home, "hire.json"), { ...record, result: { answerSha256: "a", claimsSha256: "b", signature: "0x", valid: false } });
    expect(unfinishedHire(home)).toBe(false);
  });
});

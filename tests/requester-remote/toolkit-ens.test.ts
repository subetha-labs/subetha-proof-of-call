/**
 * The toolkit MCP server's ENS path (`poc mcp` wiring: `toolkitEns` → `ensHireSeam` → `RequesterCore.hireEns`), end to
 * end on this machine: the real worker service on a loopback TLS server reached through the pinned transport, a fake
 * ENS resolution port, the gateway double as the witness, and the Router and lab doubles. The client goes through the
 * MCP tools: resolve_worker → create_mandate → hire_worker → task_status → get_result → audit_task.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type Provider } from "../../agents/requester-mcp/src/core.js";
import { serverFor, toolkitServerFor } from "../../agents/requester-mcp/src/tools.js";
import type { EnsHireSeam, EnsResolutionPort, WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { readHire } from "../../agents/requester/src/hire.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { quoteFirstValues, scriptedBrain } from "../../agents/worker/src/agent.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { canonicalFinalOrder } from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { toolkitEns } from "../../packages/toolkit/src/mcp.js";
import { TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { startGatewayDouble, type GatewayDouble } from "./gateway-double.js";
import { newWorld, TARGET, type World } from "./world.js";

/**
 * Durability is not what this file checks (tests/durability.test.ts and the stores' own tests do): the fsync of every
 * durable write is skipped here; the writes, renames, modes and contents stay real. Measured on this machine, one ENS
 * hire makes 162 fsyncs (~560 ms of its ~680 ms) and the pacing test makes two hires; with fsync skipped a hire takes
 * ~56 ms. While other test files fsync at the same time, each fsync and every file-system call queued behind it waits
 * longer, which is how this test reached 32 s in a full run.
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fsyncSync = (_fd: number): void => undefined;
  return { ...actual, fsyncSync, default: { ...actual, fsyncSync } };
});

const NAME = "research.subetha-agents.eth";
const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: TARGET.host, path: TARGET.path, profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
const tls = makeTestCert();

interface HostedWorker {
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
  accepts: number;
}

let port = 0;
let server: HttpsServer;
let world: World;
let gateway: GatewayDouble;
let baseDir: string;
const hosted = new Map<string, HostedWorker>();
const dirs: string[] = [];
let current: EnsSnapshot;
let resolutions = 0;
let held: Promise<void> | undefined;

const resolve: EnsResolutionPort = async (name) => {
  resolutions += 1;
  if (held !== undefined) await held;
  return name === NAME ? { ok: true, snapshot: current } : { ok: false, reason: "ens_name_not_found", ensName: name };
};

function hostWorker(prefix: string): HostedWorker {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-toolkit-ens-worker-"));
  dirs.push(dir);
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const service = new WorkerService({ store, signer, own: { endpoint, ensNames: [NAME] }, brainFor: (task) => scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes)), brainName: "scripted", limits: DEFAULT_LIMITS, now: world.now });
  const entry: HostedWorker = { signer, endpoint, service, store, accepts: 0 };
  hosted.set(prefix, entry);
  return entry;
}

const snapshotOf = (worker: HostedWorker, address = worker.signer.address): EnsSnapshot => ({ ensName: NAME, chainId: 11155111, address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: worker.endpoint } });

const connection = (): WorkerConnection => ({
  pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false },
  fetch: { port, ca: tls.cert },
});

/** The gateway double's facts read, over every task home of the core (the witness would read them from the Router). */
function factsFrom(paymentId: string) {
  const homes = [world.home, ...(existsSync(baseDir) ? readdirSync(baseDir).map((task) => path.join(baseDir, task, "requester-home")) : [])];
  for (const home of homes) {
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

/** Virtual time for the requester, a short real wait so the worker's brain can run. */
const sleep = async (ms: number): Promise<void> => {
  world.clock += Math.max(ms, 1);
  await new Promise((done) => setTimeout(done, 5));
};

interface Setup {
  readonly core: RequesterCore;
  readonly budget: HireBudget;
  readonly client: Client;
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> & { error?: string }>;
  close(): Promise<void>;
}

const transportFor = (home: string): WitnessTransport =>
  new WitnessTransport({ home, witnessOrigin: gateway.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: async (text) => signPersonalWithKey(world.fundingKey, text), now: world.now, sleep: world.sleep, pollMs: 1_000 });

function seamOf(): EnsHireSeam {
  const ens = toolkitEns({}, {}, { router: world.router, lab: world.lab, transportFor, requester: world.payer, resolve, connection: connection(), now: world.now, sleep, idleTimeoutMs: 60_000 });
  if (!ens.ok || ens.seam === undefined) throw new Error("ens seam");
  return ens.seam;
}

async function setupToolkit(options: { readonly local?: boolean; readonly maxTotalAtomic?: bigint; readonly providers?: readonly Provider[]; readonly quotesPerMinute?: number } = {}): Promise<Setup> {
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) throw new Error("budget");
  const seam = seamOf();
  const core = new RequesterCore({
    ...(options.quotesPerMinute === undefined ? {} : { quotesPerMinute: options.quotesPerMinute }),
    router: world.router,
    lab: world.lab,
    providers: options.providers ?? [PROVIDER],
    limits: { maxTotalAtomic: options.maxTotalAtomic ?? 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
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
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (options.local === true ? serverFor(core, { resolve }) : toolkitServerFor(core, TOOLKIT_VERSION, { resolve })).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return {
    core,
    budget: opened.budget,
    client,
    call: async (name, args) => JSON.parse((((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!).text) as Record<string, unknown>,
    close: async () => {
      await client.close();
      await core.shutdown();
    },
  };
}

const MANDATE = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "30000", maxCalls: 2, expiresInMinutes: 30 };

beforeEach(async () => {
  world = newWorld();
  baseDir = path.join(world.root, "tasks");
  gateway = await startGatewayDouble({ facts: factsFrom, now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  world.gateway = gateway;
  resolutions = 0;
  held = undefined;
  server = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    const prefix = (request.url ?? "").split("/")[1] ?? "";
    const target = hosted.get(prefix);
    if (target === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (request.method === "POST") target.accepts += 1;
    request.url = (request.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, port, [`${TEST_HOSTNAME}:${port}`]) })(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  for (const entry of hosted.values()) {
    entry.service.stop();
    entry.store.close();
  }
  hosted.clear();
  await world.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("toolkit MCP server: hiring by ENS name", () => {
  it("resolve_worker → create_mandate → hire_worker (taskId at once) → task_status → get_result → audit_task", async () => {
    const worker = hostWorker("a");
    current = snapshotOf(worker);
    const t = await setupToolkit();

    const looked = await t.call("resolve_worker", { name: NAME });
    expect(looked).toMatchObject({ ensName: NAME, address: worker.signer.address, blockNumber: "7000000", endpoints: { mcp: worker.endpoint } });
    expect(worker.accepts).toBe(0);

    const mandate = await t.call("create_mandate", MANDATE);
    const hired = await t.call("hire_worker", { mandateId: mandate["mandateId"], task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } });
    expect(hired["error"]).toBeUndefined();
    const taskId = String(hired["taskId"]);
    // Returned at once: the hire is queued, the worker not yet contacted, the cap already committed.
    expect(hired).toMatchObject({ state: "queued", worker: { kind: "ens", name: NAME }, ensSnapshot: { ensName: NAME, chainId: 11155111, blockNumber: "7000000", address: worker.signer.address, endpoint: worker.endpoint, pinnedAddress: "127.0.0.1" } });
    expect(worker.accepts).toBe(0);
    expect(t.budget.committed).toBe(30_000n);
    const early = await t.call("task_status", { taskId });
    expect(["queued", "running"]).toContain(early["state"]);
    expect(early["hire"]).toMatchObject({ ensSnapshot: { ensName: NAME }, signatureChecks: { acceptance: "pending", answer: "pending" } });

    await t.core.idle();
    const status = await t.call("task_status", { taskId });
    expect(status).toMatchObject({
      state: "done",
      worker: { kind: "ens", name: NAME },
      hire: { signatureChecks: { acceptance: "valid", answer: "valid", signer: worker.signer.address }, requests: [{ seq: 1, apiId: "eth-price", state: "supplied", callNumber: 1, suppliedOutcome: "verified" }] },
    });
    const events = (status["events"] as { type: string }[]).map((event) => event.type);
    expect(events).toEqual(["worker_accepted", "worker_asked", "call_verdict", "result_supplied_to_worker", "worker_answered", "ended"]);
    expect((status["events"] as Record<string, unknown>[])[2]).toMatchObject({ callNumber: 1, verified: true });

    const result = await t.call("get_result", { taskId });
    expect(result).toMatchObject({
      state: "done",
      endedBecause: "done",
      worker: { kind: "ens", name: NAME },
      hire: { ensSnapshot: { ensName: NAME, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, address: worker.signer.address, endpoint: worker.endpoint, pinnedAddress: "127.0.0.1" }, signatureChecks: { acceptance: "valid", answer: "valid" } },
      answerFromWorker: { untrusted: true, present: true },
      reservedCalls: [{ callNumber: 1, api: `GET https://${TARGET.host}${TARGET.path}`, zkTlsVerdict: "verified" }],
      summary: { paidCalls: 1, verifiedCalls: 1, quotes: "all_matched" },
      spent: { reservedCalls: 1, totalMaxAtomic: "30000" },
    });
    const quotes = result["quotes"] as { status: string; callNumber: number }[];
    expect(quotes.length).toBeGreaterThan(0);
    expect(quotes.every((quote) => quote.status === "backed" && quote.callNumber === 1)).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
    // One resolution for resolve_worker, one for the hire; the hire never resolved again.
    expect(resolutions).toBe(2);

    // The task secret shared with the worker never appears in a result.
    const hireInput = readJson(path.join(baseDir, taskId, "requester-home", "hire-input.json")) as { taskSecret: string };
    expect(hireInput.taskSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([status, result])).not.toContain(hireInput.taskSecret);

    const audited = await t.call("audit_task", { taskId });
    expect(audited).toMatchObject({ taskId, disagreements: 0, hire: { acceptanceValid: true, answerSignatureValid: true, suppliedDigestsMatch: true } });

    // ENS records are written by whoever controls the name: a lookup that would echo a task's secret, or this
    // process's Router token, is withheld like every other result.
    current = { ...snapshotOf(worker), agentContext: `hello ${hireInput.taskSecret}` };
    expect(await t.call("resolve_worker", { name: NAME })).toMatchObject({ error: "withheld" });
    current = { ...snapshotOf(worker), endpoints: { mcp: `${worker.endpoint}?k=witness-token` } };
    expect(await t.call("resolve_worker", { name: NAME })).toMatchObject({ error: "withheld" });
    await t.close();
  });

  it("shutdown stops a running ENS hire at its next safe point; the hire resumes from its record", async () => {
    const worker = hostWorker("a");
    current = snapshotOf(worker);
    const t = await setupToolkit();
    const mandate = (await t.call("create_mandate", MANDATE)) as { mandateId: string };
    const hired = await t.core.hireEns({ mandateId: mandate.mandateId, task: "Report the ETH reference price.", name: NAME });
    if (!hired.ok) throw new Error(hired.error);
    const taskId = String(hired.value["taskId"]);
    // The hire has started (the worker is being contacted); shutdown is asked now.
    await t.client.close();
    await t.core.shutdown();
    const home = path.join(baseDir, taskId, "requester-home");
    expect(t.core.taskStatus(taskId)).toMatchObject({ ok: true, value: { state: "failed", failure: "requester_stopping" } });
    // Stopped after the signed acceptance and before any request: nothing quoted or paid, nothing marked ended.
    expect(readHire(home)?.acceptance?.valid).toBe(true);
    expect(world.router.counts.quote).toBe(0);
    // The hire lock was given back: its directory holds the free baton, nobody's entry.
    expect(readdirSync(path.join(home, "hire.lock"))).toEqual(["free"]);
    // Resumed from the record (no new resolution): it runs to its end.
    const before = resolutions;
    const resumed = await seamOf().run({ home, handoffDir: path.join(baseDir, taskId, "handoff"), trust: "lab-fixture-ca", worker: readHire(home)!.worker as never, instruction: "Report the ETH reference price.", apis: [{ id: PROVIDER.id, description: PROVIDER.description, target: { method: "GET", host: PROVIDER.host, path: PROVIDER.path } }] });
    expect(resumed.ok && resumed.ended).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    expect(resolutions).toBe(before);
  });

  describe("stop points of a hire (world's own home, through the seam)", () => {
    const API = { id: PROVIDER.id, description: PROVIDER.description, target: { method: "GET" as const, host: PROVIDER.host, path: PROVIDER.path } };
    const runIn = async (hooks: { shouldStop?: () => boolean; beforeCall?: () => Promise<void> }) => {
      const seam = seamOf();
      const resolved = await seam.resolve(NAME);
      if (!resolved.ok) throw new Error(resolved.reason);
      return seam.run({ home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: (readHire(world.home)?.worker as never) ?? resolved.worker, instruction: "Report the ETH reference price.", apis: [API], ...hooks });
    };
    const notEnded = (): void => {
      expect((readJson(path.join(world.home, "hire-input.json")) as Record<string, unknown>)["ended"]).toBeUndefined();
      expect(readdirSync(path.join(world.home, "hire.lock"))).toEqual(["free"]);
    };

    it("a stop asked during the quote pacing plans nothing; the resumed hire plans that request then", async () => {
      current = snapshotOf(hostWorker("a"));
      let stop = false;
      let paced = 0;
      const stopped = await runIn({ shouldStop: () => stop, beforeCall: async () => {
        paced += 1;
        stop = true;
      } });
      expect(stopped).toEqual({ ok: false, reason: "requester_stopping" });
      expect(paced).toBe(1);
      expect(world.router.counts.quote).toBe(0);
      expect(readHire(world.home)?.seqs.map((entry) => entry.history[entry.history.length - 1]?.state)).toEqual(["planning"]);
      notEnded();
      const resumed = await runIn({ beforeCall: async () => void (paced += 1) });
      expect(resumed.ok && resumed.ended).toBe("done");
      expect(paced).toBe(2);
      expect(world.router.counts.purchase).toBe(1);
    });

    it("a stop asked once a call is reserved: that call is paid, verified and supplied first; nothing is bought twice", async () => {
      current = snapshotOf(hostWorker("a"));
      let stop = false;
      const quote = world.router.privateQuote.bind(world.router);
      world.router.privateQuote = async (input) => {
        stop = true;
        return quote(input);
      };
      const stopped = await runIn({ shouldStop: () => stop });
      world.router.privateQuote = quote;
      expect(stopped).toEqual({ ok: false, reason: "requester_stopping" });
      expect(world.router.counts.purchase).toBe(1);
      expect(readHire(world.home)?.seqs[0]?.history.map((state) => state.state)).toEqual(["received", "planning", "call_ended", "supplying", "supplied"]);
      expect(readHire(world.home)?.supplied[0]).toMatchObject({ outcome: "verified", callNumber: 1 });
      expect(readHire(world.home)?.result).toBeUndefined();
      notEnded();
      const resumed = await runIn({});
      expect(resumed.ok && resumed.ended).toBe("done");
      expect(resumed.ok && resumed.verdict?.worker).toMatchObject({ acceptanceValid: true, answerSignatureValid: true });
      expect(world.router.counts.purchase).toBe(1);
    });
  });

  it("ENS hires share the requester's quote pacing", async () => {
    const other: Provider = { ...PROVIDER, id: "eth-other", description: "Another ETH figure", path: "/v1/other" };
    const gapWith = async (quotesPerMinute: number): Promise<number> => {
      const worker = hostWorker(`p${quotesPerMinute}`);
      current = snapshotOf(worker);
      const times: number[] = [];
      const quote = world.router.privateQuote.bind(world.router);
      world.router.privateQuote = async (input) => {
        times.push(world.clock);
        return quote(input);
      };
      const t = await setupToolkit({ providers: [PROVIDER, other], quotesPerMinute });
      const mandate = await t.call("create_mandate", { ...MANDATE, allowedApis: ["eth-price", "eth-other"] });
      const hired = await t.call("hire_worker", { mandateId: mandate["mandateId"], task: "Report both ETH figures.", worker: { kind: "ens", name: NAME } });
      await t.core.idle();
      expect(await t.call("task_status", { taskId: hired["taskId"] })).toMatchObject({ state: "done" });
      world.router.privateQuote = quote;
      await t.close();
      expect(times).toHaveLength(2);
      return times[1]! - times[0]!;
    };
    expect(await gapWith(3)).toBeLessThan(61_000);
    rmSync(baseDir, { recursive: true, force: true });
    expect(await gapWith(1)).toBeGreaterThanOrEqual(61_000);
  });

  it("an ENS address that is not the worker's key: the task fails worker_not_authenticated, nothing quoted or paid", async () => {
    const worker = hostWorker("a");
    current = snapshotOf(worker, privateKeyToAccount(generatePrivateKey()).address);
    const t = await setupToolkit();
    const mandate = await t.call("create_mandate", MANDATE);
    const hired = await t.call("hire_worker", { mandateId: mandate["mandateId"], task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } });
    await t.core.idle();
    const taskId = String(hired["taskId"]);
    expect(await t.call("task_status", { taskId })).toMatchObject({ state: "failed", failure: "worker_not_authenticated", hire: { signatureChecks: { acceptance: "invalid", answer: "pending" }, requests: [] } });
    const result = await t.call("get_result", { taskId });
    expect(result).toMatchObject({ state: "failed", endedBecause: "worker_not_authenticated", hire: { signatureChecks: { acceptance: "invalid", reason: "worker_not_authenticated" } }, reservedCalls: [], spent: { reservedCalls: 0, consumedAtomic: "0" } });
    expect({ quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase }).toEqual({ quote: 0, sign: 0, purchase: 0 });
    await t.close();
  });

  it("a name that does not resolve: a fixed refusal; nothing committed, no task created", async () => {
    const t = await setupToolkit();
    const mandate = await t.call("create_mandate", MANDATE);
    const refused = await t.call("hire_worker", { mandateId: mandate["mandateId"], task: "Report the ETH reference price.", worker: { kind: "ens", name: "nobody.eth" } });
    expect(refused).toMatchObject({ error: "ens_name_not_found" });
    expect(t.budget.committed).toBe(0n);
    expect(readdirSync(baseDir).filter((entry) => entry.startsWith("task-"))).toEqual([]);
    await t.close();
  });

  it("the ceiling is checked before resolving and again after: a hire that no longer fits commits nothing", async () => {
    const worker = hostWorker("a");
    current = snapshotOf(worker);
    const t = await setupToolkit();
    const mandate = await t.call("create_mandate", MANDATE);
    const args = { mandateId: mandate["mandateId"], task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } };
    // Room changes while the name is being resolved.
    let release!: () => void;
    held = new Promise<void>((done) => (release = done));
    const pending = t.call("hire_worker", args);
    await new Promise((done) => setTimeout(done, 20));
    expect(resolutions).toBe(1);
    expect(t.budget.commit("task-other", 40_000n)).toBe(true);
    release();
    expect(await pending).toMatchObject({ error: "over_ceiling" });
    expect(t.budget.committed).toBe(40_000n);
    // Already full: refused before any resolution.
    held = undefined;
    expect(await t.call("hire_worker", args)).toMatchObject({ error: "over_ceiling" });
    expect(resolutions).toBe(1);
    expect(worker.accepts).toBe(0);
    await t.close();
  });

  it("the local server's hire_worker takes a local kind or { kind: \"ens\", name } and routes the latter to the ENS hire", async () => {
    const t = await setupToolkit({ local: true });
    const tool = (await t.client.listTools()).tools.find((entry) => entry.name === "hire_worker");
    expect(JSON.stringify(tool?.inputSchema)).toContain("\"ens\"");
    const mandate = await t.call("create_mandate", MANDATE);
    expect(await t.call("hire_worker", { mandateId: mandate["mandateId"], task: "Report the ETH reference price.", worker: { kind: "ens", name: "nobody.eth" } })).toMatchObject({ error: "ens_name_not_found" });
    expect(resolutions).toBe(1);
    await t.close();
  });
});

describe("poc mcp ENS wiring (toolkitEns)", () => {
  const base = { router: undefined as never, lab: undefined as never, transportFor: () => undefined as never, requester: "0x0000000000000000000000000000000000000001" };
  it("no RPC anywhere: no seam and no resolver (the tools say ENS is not configured)", () => {
    expect(toolkitEns({}, {}, base)).toEqual({ ok: true });
  });
  it("an RPC from setup's configuration or from ENS_RPC_URL gives the resolver and the hire seam; an invalid one is refused", () => {
    const fromConfig = toolkitEns({ ensRpcUrl: "https://sepolia.rpc.example" }, {}, base);
    expect(fromConfig.ok && typeof fromConfig.resolve === "function" && typeof fromConfig.seam?.run === "function").toBe(true);
    const fromEnv = toolkitEns({}, { ENS_RPC_URL: "https://sepolia.rpc.example" }, base);
    expect(fromEnv.ok && fromEnv.seam !== undefined).toBe(true);
    expect(toolkitEns({ ensRpcUrl: "https://sepolia.rpc.example" }, { ENS_RPC_URL: "http://plain.example" }, base)).toMatchObject({ ok: false, reason: expect.stringMatching(/https/) });
    expect(toolkitEns({}, { ENS_RPC_URL: "https://sepolia.rpc.example", ENS_UNIVERSAL_RESOLVER: "nope" }, base)).toMatchObject({ ok: false });
  });
});

/**
 * Task WT1 of specs/worker-executor-tasks.md: the TOOLKIT-TO-REAL-HIRE integration test of worker-executor mode.
 *
 * The toolkit's own MCP tools (`toolkitServerFor(gatedCore(...))`, the server `poc mcp` serves) in a data directory set
 * up in worker-executor mode, wired by the toolkit's own `prepareRequester` — the configuration, the funding key file
 * read at signing time, the description gate, `transportForHome`, the per-home selector `workerExecutorFor`, WR3's
 * factory and its MCP adapter, `httpGrantWitnessAccess` over HTTP — driving the real `core.ts`, `hire-ens.ts`,
 * `hire.ts`, `plan-call.ts`, `verify.ts` and `WorkerExecutorTransport` against:
 *  - a REAL worker service (`WorkerService` with `WorkerExecutor`, the real MCP handlers of
 *    agents/worker-service/src/mcp.ts behind TLS on loopback) whose runner is WK2's fake runner;
 *  - doubles for the witness (WR1's `witnessDouble` behind a loopback HTTP server: the description and the two owner
 *    routes of the grant path family), the Router and the lab (`tests/fakes.ts`, through `TestPorts`), and the ENS
 *    resolution and pin (`TestPorts.ens`).
 *
 * What stands in for what cannot run here: the fake runner does not attach to the witness, so the wrapper around it
 * records, at the witness double and the Router double, what a real attach and a real session would (the grantee's
 * claim of the purchase; the session recorded). Everything that decides which mode a call runs in is real.
 *
 * Counters are outside the code under test: the witness HTTP double's per-route counts (registrations, views, slot
 * requests, `POST /v1/executions`, upgrade requests), spies on the worker service's three execution entry points, the
 * fake runner's run count, the Router double's counts, and the toolkit's log lines.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type CoreDeps } from "../../agents/requester-mcp/src/core.js";
import { toolkitServerFor } from "../../agents/requester-mcp/src/tools.js";
import type { EnsResolutionPort, WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { readHire } from "../../agents/requester/src/hire.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import type { Brain } from "../../agents/worker/src/agent.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { ExecutionStore } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor, type CallRunner } from "../../agents/worker-service/src/executor.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { taskViewOf, WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { GRANT_PATH, HEADER_OWNER_KEY, parseGrantBody, SESSION_PATH_PREFIX, SESSION_UPGRADE_TOKEN, grantErrorBody, type TaskBody } from "../../packages/protocol/src/index.js";
import { readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { CONFIG_VERSION, configFile, type PocConfig } from "../../packages/toolkit/src/config.js";
import { platformRefusal, sha256File } from "../../packages/toolkit/src/delivery.js";
import { gatedCore, prepareRequester } from "../../packages/toolkit/src/mcp.js";
import { WorkerExecutorHomeTransport } from "../../packages/toolkit/src/mode.js";
import { DELIVERY_SHA256_PINS, TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { makeFakeRunner, makeKeys, removeTempDirs, type FakeHarness, type Keys } from "../worker-service/executor-fakes.js";
import { granteeClaim, witnessDouble, type Clock, type WitnessDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const NAME = "research.subetha-agents.eth";
const ENDPOINT = `https://${TEST_HOSTNAME}/mcp`;
const ACCESS = { principalId: "witness-judge", token: "witness-token" };
const RECIPIENT = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
/** The binary the worker commits to: one of the toolkit's published pins (the fake runner reports it). */
const PIN = DELIVERY_SHA256_PINS[0]!;
const ENTRY = { id: "eth-price", description: "Reference ETH price in USDC", host: TARGET.host, path: TARGET.path, profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
const BUNDLE = Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa" }));
const SESSIONS = {
  path: `${SESSION_PATH_PREFIX}{paymentId}`,
  upgrade: SESSION_UPGRADE_TOKEN,
  maxLifetimeMs: 180_000,
  idleMs: 30_000,
  maxBytesEachWay: 1_048_576,
  maxBufferedBytes: 262_144,
  signatureMaxAheadMs: 120_000,
  concurrent: { total: 2, perAddress: 1, perPayer: 1 },
  pending: { total: 8, perAddress: 2, perPrincipal: 4 },
  authenticationBudgetMs: 15_000,
  attachesPerMinute: { perAddress: 6, perPrincipal: 30 },
};

const tls = makeTestCert();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  removeTempDirs();
});

// ---------------------------------------------------------------------------------------------------------------
// The witness: WR1's double behind a loopback HTTP server
// ---------------------------------------------------------------------------------------------------------------

interface HttpWitness {
  readonly origin: string;
  readonly double: WitnessDouble;
  /** Requests by route, counted at the server. */
  readonly counts: { describe: number; register: number; view: number; slots: number; executions: number; upgrades: number; other: number };
}

async function startWitness(clock: Clock, payer: string): Promise<HttpWitness> {
  const counts = { describe: 0, register: 0, view: 0, slots: 0, executions: 0, upgrades: 0, other: 0 };
  let double: WitnessDouble | undefined;
  let origin = "";
  const send = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const server: HttpServer = createHttpServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const url = request.url ?? "";
        const ownerKey = String(request.headers[HEADER_OWNER_KEY] ?? "");
        if (request.method === "GET" && url === "/v1/witness") {
          counts.describe += 1;
          return send(response, 200, description(origin, payer));
        }
        if (request.method === "POST" && url === GRANT_PATH) {
          counts.register += 1;
          const parsed = parseGrantBody(Buffer.concat(chunks).toString("utf8"));
          if (!parsed.ok) return send(response, 400, grantErrorBody("grant_invalid"));
          const answer = await double!.access.register(parsed.value, ownerKey);
          return send(response, answer.status, answer.body);
        }
        if (request.method === "GET" && url.startsWith(`${GRANT_PATH}/`) && !url.endsWith("/session")) {
          counts.view += 1;
          const answer = await double!.access.view(decodeURIComponent(url.slice(GRANT_PATH.length + 1)), ownerKey);
          return send(response, answer.status, answer.body);
        }
        if (request.method === "POST" && url === "/v1/execution-slots") {
          counts.slots += 1;
          return send(response, 503, { error: "admission_off" });
        }
        if (request.method === "POST" && url === "/v1/executions") {
          counts.executions += 1;
          return send(response, 503, { error: "admission_off" });
        }
        counts.other += 1;
        return send(response, 404, { message: "no route" });
      })().catch(() => {
        if (!response.headersSent) response.statusCode = 500;
        response.end();
      });
    });
  });
  server.on("upgrade", (_request, socket) => {
    counts.upgrades += 1;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  double = witnessDouble(clock, payer, { origin });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  return { origin, double, counts };
}

/** `GET /v1/witness` of a witness with worker-executor mode in restricted acceptance for `payer` (today's highest stage). */
function description(origin: string, payer: string): Record<string, unknown> {
  return {
    version: "subetha-witness-v1",
    origin,
    routerRecipient: RECIPIENT,
    executorVersion: "fake-1",
    admission: "on",
    catalogue: { version: "catalogue-1", profiles: [ENTRY] },
    modes: ["witness-executor", "requester-executor"],
    modesRestricted: ["worker-executor"],
    restricted: { modes: ["worker-executor"], profiles: [], payers: [payer] },
    verifierSessions: SESSIONS,
    verifierGrants: { registerPath: GRANT_PATH, sessionPath: `${GRANT_PATH}/{paymentId}/session`, upgrade: "subetha-verifier-grant-stream/1", grantMaxAheadMs: 120_000 },
    disclosures: { requesterExecutor: "In requester-executor mode the requester runs the TLS client and the proof on its own machine." },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The worker: the real worker service with WK2's fake runner, behind TLS on loopback
// ---------------------------------------------------------------------------------------------------------------

interface HostedWorker {
  readonly keys: Keys;
  readonly service: WorkerService;
  readonly taskStore: TaskStore;
  readonly harness: FakeHarness;
  readonly port: number;
  /** Called when a brain is made for a task (the worker accepted it). */
  onBrain: ((task: TaskBody) => void) | undefined;
}

async function startWorker(world: World, clock: Clock, witness: HttpWitness): Promise<HostedWorker> {
  const keys = makeKeys();
  const root = mkdtempSync(path.join(os.tmpdir(), "poc-wt1-worker-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const harness = await makeFakeRunner({ clock: world.now }, { witnessOrigin: witness.origin, deliverySha256: PIN });
  // What a real attach and a real session record elsewhere: the grantee's claim at the witness, the session at the Router.
  const runner: CallRunner = {
    run: async (call, on) => {
      const view = witness.double.viewOf(call.grant.paymentId);
      if (view !== undefined) witness.double.claim(call.grant.paymentId, granteeClaim(view.grantSha256, keys.worker.address, world.now(), "closed"));
      sessionRecorded(world.router, call.grant.paymentId);
      harness.fake.nextRun({ kind: "bundle", bundle: BUNDLE, response: Buffer.from(CANARY.response) });
      return harness.fake.run(call, on);
    },
    cleanup: (record) => harness.fake.cleanup(record),
    recover: (input) => harness.fake.recover(input),
    resolveByOperator: (input) => harness.fake.resolveByOperator(input),
    listRunRoot: () => harness.fake.listRunRoot(),
    binarySha256: () => harness.fake.binarySha256(),
  };
  const taskStore = new TaskStore(path.join(root, "data"));
  taskStore.open();
  const execStore = new ExecutionStore(path.join(root, "executions"), executorBoundsV1(), world.now);
  const executor = new WorkerExecutor({
    store: execStore,
    runner,
    sign: (text) => keys.worker.signText(text),
    address: keys.worker.address,
    config: { on: true, witnessOrigins: [witness.origin], deliveryBin: "/opt/delivery", srsDat: "/opt/srs.dat", deliverySha256: PIN, runDir: harness.runDir, executionDir: path.join(root, "executions"), storage: "capped" },
    now: world.now,
    taskOf: (taskId) => {
      const task = taskStore.get(taskId);
      return task === undefined ? undefined : taskViewOf(task, world.now());
    },
    storageCheck: () => ({ ok: true, totalBytes: 32 * 1024 * 1024 }),
    log: () => undefined,
    collectEveryMs: 0,
  });
  expect((await executor.startup()).enabled).toBe(true);
  const hosted = { keys, taskStore, harness, onBrain: undefined } as { keys: Keys; taskStore: TaskStore; harness: FakeHarness; service: WorkerService; port: number; onBrain: ((task: TaskBody) => void) | undefined };
  // One call to the API of the task, then an answer from what the call gave.
  const brainFor = (task: TaskBody): Brain => {
    hosted.onBrain?.(task);
    return {
      name: "one-call",
      async run(context) {
        const outcome = await context.callApi("eth-price");
        return { answer: outcome.ok ? `ETH is ${outcome.responseText.slice(0, 40)}` : `no price (${outcome.reason})`, claims: [] };
      },
    };
  };
  const service = new WorkerService({ store: taskStore, signer: keys.worker, own: { endpoint: ENDPOINT, ensNames: [NAME] }, brainFor, brainName: "test", limits: DEFAULT_LIMITS, now: world.now, log: () => undefined, executor });
  await service.start();
  hosted.service = service;
  let listener: ReturnType<typeof workerRequestListener> | undefined;
  const server: HttpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => listener!(request, response));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  listener = workerRequestListener({ service, access: workerAccessOf(ENDPOINT, port, [`${TEST_HOSTNAME}:${port}`, TEST_HOSTNAME]) });
  hosted.port = port;
  cleanups.push(async () => {
    await new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
    service.stop();
    await executor.idle();
    executor.stop();
    taskStore.close();
    execStore.close();
  });
  return hosted;
}

// ---------------------------------------------------------------------------------------------------------------
// The toolkit: a data directory set up in a mode, `prepareRequester`, the requester core and its MCP tools
// ---------------------------------------------------------------------------------------------------------------

interface Bench {
  readonly world: World;
  readonly clock: Clock;
  readonly witness: HttpWitness;
  readonly worker: HostedWorker;
  readonly dataDir: string;
  readonly logged: string[];
  /** ENS resolutions asked of the stand-in port. */
  resolutions: number;
  writeConfig(mode: NonNullable<PocConfig["executionMode"]>, acceptance: boolean): Promise<void>;
  /** One toolkit process: `prepareRequester`, the core, its MCP tools over an in-memory client. */
  start(): Promise<Toolkit>;
}

interface Toolkit {
  readonly core: RequesterCore;
  readonly deps: Omit<CoreDeps, "budget" | "baseDir">;
  call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown> }>;
  /** Polls `task_status` (no waiting inside the core) until the task has ended; bounded in real time. */
  ended(taskId: string): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

async function bench(): Promise<Bench> {
  const world = newWorld();
  cleanups.push(() => world.cleanup());
  // The Router's issued credential must outlive the mode's registration margin (as the real quote's policy says).
  world.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const clock: Clock = {
    get ms() {
      return world.clock;
    },
    set ms(value: number) {
      world.clock = value;
    },
    now: world.now,
  };
  const witness = await startWitness(clock, world.payer);
  const worker = await startWorker(world, clock, witness);
  const scratch = mkdtempSync(path.join(os.tmpdir(), "poc-wt1-toolkit-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const file = (name: string, content: string, mode = 0o600): string => {
    const target = path.join(scratch, name);
    writeFileSync(target, content);
    chmodSync(target, mode);
    return target;
  };
  const dataDir = path.join(scratch, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  const deliveryBin = file("delivery", "#!/bin/sh\nexit 0\n", 0o755);
  const logged: string[] = [];
  const b: Bench = {
    world,
    clock,
    witness,
    worker,
    dataDir,
    logged,
    resolutions: 0,
    writeConfig: async (mode, acceptance) => {
      const config: PocConfig = {
        version: CONFIG_VERSION,
        witnessOrigin: witness.origin,
        routerUrl: witness.origin,
        fundingKeyFile: existsSync(path.join(scratch, "key")) ? path.join(scratch, "key") : file("key", world.fundingKey),
        payerAddress: world.payer,
        routerAccessFile: existsSync(path.join(scratch, "access")) ? path.join(scratch, "access") : file("access", JSON.stringify(ACCESS)),
        deliveryBin,
        deliverySha256: await sha256File(deliveryBin),
        deliverySource: "own",
        srsFile: existsSync(path.join(scratch, "srs.dat")) ? path.join(scratch, "srs.dat") : file("srs.dat", "srs-stand-in", 0o644),
        witness: { routerRecipient: RECIPIENT, executorVersion: "fake-1", catalogueVersion: "catalogue-1", seenAtMs: 1 },
        executionMode: mode,
        ...(acceptance ? { acceptance: true as const } : {}),
      };
      writePrivateJson(configFile(dataDir), config);
    },
    start: async () => {
      const snapshot: EnsSnapshot = { ensName: NAME, chainId: 11155111, address: worker.keys.worker.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: ENDPOINT } };
      const resolve: EnsResolutionPort = async () => {
        b.resolutions += 1;
        return { ok: true, snapshot };
      };
      const connection: WorkerConnection = { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: worker.port, ca: tls.cert } };
      // The hire's clock advances by what it waits for, and yields to the worker's own work meanwhile.
      const sleep = async (ms: number): Promise<void> => {
        world.clock += Math.max(ms, 1);
        await new Promise<void>((done) => setTimeout(done, 2));
      };
      const prepared = await prepareRequester(
        dataDir,
        { PATH: process.env["PATH"] },
        (reason) => {
          throw new Error(`refused to start: ${reason}`);
        },
        { log: (line) => void logged.push(line), ports: { router: world.router, lab: world.lab, ens: { resolve, connection }, clock: { now: world.now, sleep } } },
      );
      const baseDir = path.join(dataDir, "tasks");
      const opened = HireBudget.open(baseDir);
      if (!opened.ok) throw new Error("budget");
      const core = new RequesterCore({ ...prepared.deps, budget: opened.budget, baseDir, now: world.now, sleep });
      const server = toolkitServerFor(gatedCore(core, prepared.newWork), TOOLKIT_VERSION, prepared.resolve === undefined ? {} : { resolve: prepared.resolve });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "wt1-requester-agent", version: "0.0.0" });
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      let stopped = false;
      const toolkit: Toolkit = {
        core,
        deps: prepared.deps,
        call: async (name, args = {}) => {
          const reply = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
          return { isError: reply.isError === true, body: JSON.parse(reply.content[0]!.text) as Record<string, unknown> };
        },
        ended: async (taskId) => {
          const until = Date.now() + 60_000;
          for (;;) {
            const status = await toolkit.call("task_status", { taskId });
            const state = status.body["state"];
            if (state === "done" || state === "failed") return status.body;
            if (Date.now() > until) throw new Error(`task ${taskId} did not end: ${JSON.stringify(status.body)}`);
            await new Promise<void>((done) => setTimeout(done, 20));
          }
        },
        stop: async () => {
          if (stopped) return;
          stopped = true;
          await core.shutdown();
          await client.close();
          await server.close();
        },
      };
      cleanups.push(() => toolkit.stop());
      return toolkit;
    },
  };
  return b;
}

const homeOf = (b: Bench, taskId: string): string => path.join(b.dataDir, "tasks", taskId, "requester-home");
const TERMS = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 };
const supported = platformRefusal() === undefined;

describe("the toolkit's hire_worker in a worker-executor home, through the real hire code, against the real worker service", () => {
  it.skipIf(!supported)("hires by ENS through the toolkit's own tools; the worker receives reserve_execution and execute_call through the production adapter; the call ends verified and attributed", async () => {
    const b = await bench();
    await b.writeConfig("worker-executor", true);
    const reserve = vi.spyOn(b.worker.service, "reserveExecution");
    const execute = vi.spyOn(b.worker.service, "executeCall");
    const state = vi.spyOn(b.worker.service, "executionState");
    const toolkit = await b.start();
    expect(toolkit.deps.modeFor?.()).toBe("worker-executor");

    const mandateId = String((await toolkit.call("create_mandate", TERMS)).body["mandateId"]);
    const hired = await toolkit.call("hire_worker", { mandateId, task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } });
    expect(hired.isError).toBe(false);
    const taskId = String(hired.body["taskId"]);
    const status = await toolkit.ended(taskId);
    expect(status).toMatchObject({ state: "done" });
    const home = homeOf(b, taskId);

    // The task was created in this mode, and its home's own transport is not a witness or requester-executor one.
    expect(JSON.parse(readFileSync(path.join(home, "mode.json"), "utf8"))).toEqual({ version: "subetha-task-mode-v1", mode: "worker-executor" });
    expect(toolkit.deps.transportFor!(home)).toBeInstanceOf(WorkerExecutorHomeTransport);
    // The worker accepted a v2 task (the executor member, the accepted target) and signed the v2 acceptance.
    expect(b.worker.taskStore.all()).toHaveLength(1);
    expect(b.worker.taskStore.all()[0]!.executor).toEqual({ mode: "worker-executor", witnessOrigin: b.witness.origin, deliverySha256: PIN });
    expect(readHire(home)?.acceptance?.valid).toBe(true);
    // The worker's three tools arrived, through the production adapter, exactly as one call needs them.
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    // `execute_call` answers `admitted` (the run happens after it): the bundle can only have come back through
    // `execution_state`, and R stored exactly the bytes the worker's runner produced.
    expect(state.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(readFileSync(path.join(home, "calls", "1", "bundle.json")).equals(BUNDLE)).toBe(true);
    expect(b.worker.harness.fake.runs()).toBe(1);
    // One purchase, one grant registered at the witness, nothing asked of the old paths.
    expect({ ...b.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(b.witness.double.registered).toHaveLength(1);
    expect(b.witness.counts).toMatchObject({ register: 1, slots: 0, executions: 0, upgrades: 0, other: 0 });
    // The call ended verified and attributed, from the saved files.
    expect(readJson(path.join(home, "calls", "1", "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
    // The worker was given the verified response's digest, and answered.
    const result = await toolkit.call("get_result", { taskId });
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain(CANARY.bearer);
    // The home's own (refusing) transport was never asked for anything.
    expect(b.logged.filter((line) => line.includes("without the hire's own transport"))).toEqual([]);
  }, 90_000);

  // Not a process kill (WE1 has those): the toolkit's core is shut down and REBUILT in the same process — a new
  // `prepareRequester`, budget, core and MCP server over the same data directory — and resumes the task from its files.
  it.skipIf(!supported)("the same after the toolkit's core is reconstructed mid-hire (same process): the resumed task is run through the factory, with no second acceptance or resolution", async () => {
    const b = await bench();
    await b.writeConfig("worker-executor", true);
    const reserve = vi.spyOn(b.worker.service, "reserveExecution");
    const execute = vi.spyOn(b.worker.service, "executeCall");
    const first = await b.start();
    // The requester stops while the worker accepts the task: the hire stops at its next safe point, resumable.
    let stopping: Promise<void> | undefined;
    b.worker.onBrain = () => {
      stopping = first.core.shutdown();
    };
    const mandateId = String((await first.call("create_mandate", TERMS)).body["mandateId"]);
    const taskId = String((await first.call("hire_worker", { mandateId, task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } })).body["taskId"]);
    const stopped = await first.ended(taskId);
    expect(stopped).toMatchObject({ state: "failed", failure: "requester_stopping" });
    await stopping;
    await first.stop();
    b.worker.onBrain = undefined;
    const home = homeOf(b, taskId);
    expect(readHire(home)?.acceptance?.valid).toBe(true);
    expect({ ...b.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(reserve).not.toHaveBeenCalled();
    const resolutions = b.resolutions;

    // A reconstructed toolkit core (same process) on the same data directory resumes the task in its recorded mode.
    const second = await b.start();
    expect(second.core.resumeTasks()).toEqual([taskId]);
    expect(await second.ended(taskId)).toMatchObject({ state: "done" });
    expect(b.resolutions).toBe(resolutions);
    expect(b.worker.taskStore.all()).toHaveLength(1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect({ ...b.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(b.witness.counts).toMatchObject({ register: 1, slots: 0, executions: 0, upgrades: 0 });
    expect(readJson(path.join(home, "calls", "1", "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: true } });
  }, 90_000);

  it.skipIf(!supported)("a home in another mode still uses its old transport: the same toolkit and worker, a witness-executor configuration, a v1 hire and the witness transport", async () => {
    const b = await bench();
    await b.writeConfig("witness-executor", false);
    const reserve = vi.spyOn(b.worker.service, "reserveExecution");
    const toolkit = await b.start();
    const mandateId = String((await toolkit.call("create_mandate", TERMS)).body["mandateId"]);
    const taskId = String((await toolkit.call("hire_worker", { mandateId, task: "Report the ETH reference price.", worker: { kind: "ens", name: NAME } })).body["taskId"]);
    await toolkit.ended(taskId);
    const home = homeOf(b, taskId);
    expect(JSON.parse(readFileSync(path.join(home, "mode.json"), "utf8"))).toEqual({ version: "subetha-task-mode-v1", mode: "witness-executor" });
    // The home's transport is the witness one, and it is what the call went to (its slot request reached the witness).
    expect(toolkit.deps.transportFor!(home)).toBeInstanceOf(WitnessTransport);
    expect(b.witness.counts.slots).toBeGreaterThanOrEqual(1);
    // Nothing of worker-executor mode: a v1 task at the worker, no execution tool, no grant.
    expect(b.worker.taskStore.all()).toHaveLength(1);
    expect(b.worker.taskStore.all()[0]!.executor).toBeUndefined();
    expect((readJson(path.join(home, "hire-input.json")) as Record<string, unknown>)["executor"]).toBeUndefined();
    expect(reserve).not.toHaveBeenCalled();
    expect(b.witness.counts.register).toBe(0);
    expect(b.witness.double.registered).toEqual([]);
  }, 90_000);
});

/**
 * WK2: the worker service with an executor (specs/worker-executor-design.md 3.5, 3.6, 7.5, 11.3; tasks 5 "WK2").
 *
 * - `accept_task` v2: the strict v2 input, the v2 acceptance over the accepted targets, the v2 body persisted with the
 *   task and PROJECTED TO v1 before the brain exists; `mode_unavailable` whenever the executor is not enabled (switch
 *   off, pause file, not ready); an acceptance without `executor` byte for byte today's v1.
 * - The three tools through the real MCP handlers (the WET-1 tool-table rows), the 512 KiB response limit of the two
 *   bundle-returning tools, the unknown-task answer.
 * - `supply_result` v2, the `CallPort` that gives the brain the worker's OWN text only when `responseSha256` matches,
 *   the v2 answer.
 * - The persisted body as the basis of the target check after a restart (WT-4).
 * - The instructions by `WORKER_EXECUTOR`; the configuration (WW-3's forbidden variables with the executor on).
 * - WET-10 on doubles at the service: the credential never in the task store, a log or the model's input.
 *
 * Throwaway keys; an injected clock; barriers.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { recoverTextSigner, verifyAcceptance } from "../../packages/identity/src/sign.js";
import {
  acceptanceExecutorOf,
  acceptanceSha256V2,
  acceptanceTextV2,
  answerTextV2,
  apiTargetsSha256,
  MAX_WORKER_EXECUTION_RESPONSE_BYTES,
  parseExecutionStateOutput,
  parseReserveExecutionOutput,
  parseWorkerExecutionJson,
  parseWorkerToolJson,
  suppliedRowsSha256V2,
  taskBodyV1Of,
  WORKER_EXECUTOR_FORBIDDEN_PHRASES,
  workerInstructionsExecutor,
  type TaskBodyV2,
} from "../../packages/protocol/src/execution-grant.js";
import { answerSha256, claimsSha256, parseAcceptTaskOutput, sha256Hex, type CallOutcome, type HireBinding, type TaskBody, type WorkerResult } from "../../packages/protocol/src/witness.js";
import type { Brain } from "../../agents/worker/src/agent.js";
import { DEFAULT_LIMITS, workerConfigFromEnv } from "../../agents/worker-service/src/config.js";
import { ExecutionStore } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor } from "../../agents/worker-service/src/executor.js";
import { createWorkerHttpServer, executorResultOf, WORKER_MCP_INSTRUCTIONS, WORKER_MCP_INSTRUCTIONS_EXECUTOR, workerAccessOf, workerMcpInstructions } from "../../agents/worker-service/src/mcp.js";
import { MODE_UNAVAILABLE, taskViewOf, WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore, type StoredTask } from "../../agents/worker-service/src/store.js";
import {
  barrier,
  BTC_API,
  Clock,
  DEAD_PID,
  DEFAULT_RESPONSE,
  DELIVERY_SHA256,
  ETH_API,
  handOver,
  makeFakeRunner,
  makeKeys,
  removeTempDirs,
  secretOf,
  taskBodyV2,
  tempDir,
  WITNESS_ORIGIN,
  type Barrier,
  type FakeHarness,
  type Keys,
} from "./executor-fakes.js";

const ENDPOINT = "https://worker.example.org/mcp";
const NAME = "worker.example.eth";
const own = { endpoint: ENDPOINT, ensNames: [NAME] };

let clock: Clock;
let harness: FakeHarness;
let keys: Keys;
let dataDir: string;
let execDir: string;
let logs: string[];
let running: { service: WorkerService; executor: WorkerExecutor; taskStore: TaskStore; execStore: ExecutionStore }[] = [];
const closers: (() => Promise<void>)[] = [];

beforeEach(async () => {
  clock = new Clock();
  harness = await makeFakeRunner({ clock: clock.now });
  keys = makeKeys();
  const root = tempDir("poc-exec-tools-");
  dataDir = path.join(root, "data");
  execDir = path.join(root, "executions");
  logs = [];
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const entry of running.splice(0)) {
    entry.service.stop();
    await entry.executor.idle();
    entry.executor.stop();
    entry.taskStore.close();
    entry.execStore.close();
  }
  removeTempDirs();
});

/** What the brain saw: the task body it was built from, the context's APIs, each outcome. */
interface Seen {
  readonly bodies: TaskBody[];
  readonly apis: unknown[];
  readonly outcomes: CallOutcome[];
  requested: Barrier;
}
function recordingBrain(seen: Seen, apiId = "eth-price"): (task: TaskBody) => Brain {
  return (task) => {
    seen.bodies.push(task);
    return {
      name: "recording",
      async run(context) {
        seen.apis.push(context.apis);
        const call = context.callApi(apiId);
        seen.requested.open();
        const outcome = await call;
        seen.outcomes.push(outcome);
        return { answer: outcome.ok ? `price ${outcome.responseText}` : `failed ${outcome.reason}`, claims: [] };
      },
    };
  };
}
const newSeen = (): Seen => ({ bodies: [], apis: [], outcomes: [], requested: barrier() });

async function makeService(options: { on?: boolean; pauseFile?: string; brainFor?: (task: TaskBody) => Brain; withExecutor?: boolean; restart?: boolean } = {}): Promise<{ service: WorkerService; executor: WorkerExecutor; taskStore: TaskStore; execStore: ExecutionStore }> {
  if (options.restart === true) {
    // The previous instance is gone as after SIGKILL: nothing of it runs its shutdown (its brains are simply
    // abandoned, so no task is closed by it), and both locks name a dead process.
    for (const entry of running.splice(0)) entry.executor.stop();
    writeFileSync(path.join(dataDir, "owner.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
    writeFileSync(path.join(execDir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: clock.nowMs }));
  }
  const taskStore = new TaskStore(dataDir);
  taskStore.open();
  const execStore = new ExecutionStore(execDir, executorBoundsV1(), clock.now);
  const executor = new WorkerExecutor({
    store: execStore,
    runner: harness.runner,
    sign: (text) => keys.worker.signText(text),
    address: keys.worker.address,
    config: { on: options.on ?? true, ...(options.pauseFile === undefined ? {} : { pauseFile: options.pauseFile }), witnessOrigins: [WITNESS_ORIGIN], deliveryBin: "/opt/delivery", srsDat: "/opt/srs.dat", deliverySha256: DELIVERY_SHA256, runDir: harness.runDir, executionDir: execDir, storage: "capped" },
    now: clock.now,
    taskOf: (taskId) => {
      const task = taskStore.get(taskId);
      return task === undefined ? undefined : taskViewOf(task, clock.now());
    },
    storageCheck: () => ({ ok: true, totalBytes: 32 * 1024 * 1024 }),
    log: (line) => logs.push(line),
    collectEveryMs: 0,
  });
  await executor.startup();
  const service = new WorkerService({
    store: taskStore,
    signer: keys.worker,
    own,
    brainFor: options.brainFor ?? recordingBrain(newSeen()),
    brainName: "test",
    limits: DEFAULT_LIMITS,
    now: clock.now,
    log: (line) => logs.push(line),
    ...(options.withExecutor === false ? {} : { executor }),
  });
  await service.start();
  const entry = { service, executor, taskStore, execStore };
  running.push(entry);
  return entry;
}

function hireOf(taskId: string, nonce = "2".repeat(32)): HireBinding {
  return { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: NAME, ensBlock: "7000000", endpoint: ENDPOINT, requester: keys.requester.address, taskId, mandateSha256: "1".repeat(64), nonce, expiresAtMs: clock.nowMs + 10 * 60_000 };
}
function acceptInput(taskId: string, task: TaskBodyV2 = taskBodyV2(taskId, [ETH_API, BTC_API]), witnessOrigin = WITNESS_ORIGIN): { hire: HireBinding; task: TaskBodyV2; taskSecret: string; executor: { mode: "worker-executor"; witnessOrigin: string } } {
  return { hire: hireOf(taskId), task, taskSecret: secretOf(taskId), executor: { mode: "worker-executor", witnessOrigin } };
}

/** Accepts a worker-executor task and waits (barrier) until its brain has published the call request. */
async function acceptAndAsk(service: WorkerService, seen: Seen, taskId: string): Promise<{ hire: HireBinding; task: TaskBodyV2; signature: string }> {
  const input = acceptInput(taskId);
  const output = await service.acceptTask(input);
  if (!output.accepted) throw new Error(`refused: ${output.reason}`);
  await seen.requested.promise;
  return { hire: input.hire, task: input.task, signature: output.signature };
}

const reserveArgs = (taskId: string, seq = 1) => ({ taskId, taskSecret: secretOf(taskId), seq });

/** reserve + a valid hand-over + idle: the call has run to bundle_ready and been cleaned. */
async function runCall(service: WorkerService, executor: WorkerExecutor, taskId: string, extra: { header?: string } = {}) {
  const reserved = service.reserveExecution(reserveArgs(taskId));
  if (!reserved.ok || !reserved.value.ok) throw new Error(`reserve: ${JSON.stringify(reserved)}`);
  const input = await handOver({ keys, taskId, seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs, ...extra });
  const admitted = await service.executeCall(input);
  if (!admitted.ok || !admitted.value.ok) throw new Error(`execute: ${JSON.stringify(admitted)}`);
  await executor.idle();
  return input;
}

describe("accept_task v2 (design 3.5, 3.6)", () => {
  it("signs the v2 acceptance over the accepted targets with the configured pin, persists the v2 body, and gives the brain the v1 projection only", async () => {
    const seen = newSeen();
    const { service, taskStore } = await makeService({ brainFor: recordingBrain(seen) });
    const { hire, task, signature } = await acceptAndAsk(service, seen, "a1");
    const text = acceptanceTextV2(hire, task, { deliverySha256: DELIVERY_SHA256, witnessOrigin: WITNESS_ORIGIN });
    expect(await recoverTextSigner(text, signature)).toBe(keys.worker.address);
    expect(acceptanceExecutorOf(text)).toEqual({ ok: true, value: { mode: "worker-executor", deliverySha256: DELIVERY_SHA256, witnessOrigin: WITNESS_ORIGIN, targetsSha256: apiTargetsSha256(task.apis) } });
    const stored = taskStore.get("a1")!;
    expect(stored.task).toEqual(task);
    expect(stored.executor).toEqual({ mode: "worker-executor", witnessOrigin: WITNESS_ORIGIN, deliverySha256: DELIVERY_SHA256 });
    expect(stored.acceptance.text).toBe(text);
    // The brain was built from, and runs on, the v1 body: ids and descriptions, no target, no host, no path.
    expect(seen.bodies).toEqual([taskBodyV1Of(task)]);
    const shown = JSON.stringify([seen.bodies, seen.apis]);
    for (const leak of ["api.example.com", "/v1/eth", "/v1/btc", "target", "https"]) expect(shown).not.toContain(leak);
    expect(service.nextAction("a1", secretOf("a1"))).toEqual({ ok: true, value: { kind: "call", seq: 1, apiId: "eth-price" } });
    // An identical repeat returns the stored acceptance; any difference is task_conflict.
    expect(await service.acceptTask(acceptInput("a1"))).toEqual({ accepted: true, signer: keys.worker.address, signature });
    expect(await service.acceptTask(acceptInput("a1", taskBodyV2("a1", [ETH_API, { ...BTC_API, path: "/v1/other" }])))).toEqual({ accepted: false, reason: "task_conflict" });
    expect(await service.acceptTask({ ...acceptInput("a1"), taskSecret: "5".repeat(64) })).toEqual({ accepted: false, reason: "task_conflict" });
    const { executor: _executor, ...v1Shaped } = acceptInput("a1");
    expect(await service.acceptTask({ ...v1Shaped, task: taskBodyV1Of(task) })).toEqual({ accepted: false, reason: "task_conflict" });
  });

  it("refuses strictly and signs nothing: off-list witness, sponsored requester, a v1 body, delegated terms, a foreign endpoint", async () => {
    const { service, taskStore } = await makeService();
    expect(await service.acceptTask(acceptInput("b1", undefined, "https://other-witness.example.org"))).toEqual({ accepted: false, reason: "witness_not_allowed" });
    expect(await service.acceptTask({ ...acceptInput("b2"), hire: { ...hireOf("b2"), requester: "sponsored:https://witness.example.org" } })).toMatchObject({ accepted: false });
    expect(await service.acceptTask({ ...acceptInput("b3"), task: taskBodyV1Of(taskBodyV2("b3")) })).toMatchObject({ accepted: false, reason: "task_body_shape" });
    expect(await service.acceptTask({ ...acceptInput("b4"), delegated: {} })).toEqual({ accepted: false, reason: "accept_shape" });
    expect(await service.acceptTask({ ...acceptInput("b5"), hire: { ...hireOf("b5"), endpoint: "https://other.example.org/mcp" } })).toEqual({ accepted: false, reason: "endpoint_not_mine" });
    expect(taskStore.all()).toEqual([]);
  });

  it("mode_unavailable when the executor is not enabled: switch off, pause file present, not ready — and accepted again once the pause file is gone", async () => {
    const off = await makeService({ on: false });
    expect(await off.service.acceptTask(acceptInput("m1"))).toEqual({ accepted: false, reason: MODE_UNAVAILABLE });
    expect(off.taskStore.all()).toEqual([]);
    const pauseFile = path.join(tempDir("poc-exec-pause-"), "pause");
    writeFileSync(pauseFile, "");
    const paused = await makeService({ restart: true, pauseFile });
    expect(await paused.service.acceptTask(acceptInput("m2"))).toEqual({ accepted: false, reason: MODE_UNAVAILABLE });
    rmSync(pauseFile);
    expect(await paused.service.acceptTask(acceptInput("m2"))).toMatchObject({ accepted: true });
    // Not ready: something unexpected under the run root.
    mkdirSync(path.join(harness.runDir, "stray"));
    const unready = await makeService({ restart: true });
    expect(unready.executor.enabled()).toBe(false);
    expect(await unready.service.acceptTask(acceptInput("m3"))).toEqual({ accepted: false, reason: MODE_UNAVAILABLE });
  });

  it("[v1] an acceptance without `executor` is byte for byte today's v1, also on a service with an executor; without an executor the member is refused as before", async () => {
    const { service, taskStore } = await makeService();
    const task: TaskBody = { taskId: "v1t", instruction: "Report the ETH price.", apis: [{ id: "eth-price", description: "ETH price" }], maxCalls: 1 };
    const hire = hireOf("v1t");
    const output = await service.acceptTask({ hire, task, taskSecret: secretOf("v1t") });
    if (!output.accepted) throw new Error("refused");
    expect((await verifyAcceptance(hire, task, output.signature, keys.worker.address, clock.nowMs)).valid).toBe(true);
    const stored = taskStore.get("v1t")!;
    expect(Object.keys(stored)).not.toContain("executor");
    expect(stored.acceptance.text.startsWith("SubEtha Proof of Call - task acceptance v1\n")).toBe(true);
    // The executor's tools do not serve a v1 task: the unknown-task answer.
    expect(service.reserveExecution(reserveArgs("v1t"))).toEqual({ ok: false, error: "unauthorized" });
    const plain = await makeService({ withExecutor: false, restart: true });
    expect(await plain.service.acceptTask(acceptInput("nx"))).toEqual({ accepted: false, reason: "accept_shape" });
  });
});

describe("supply v2 and the CallPort (design 3.5, WR-5)", () => {
  it("verified with the matching responseSha256: the brain gets this worker's own text; the answer is v2 over outcome rows and verifies for R", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    const { hire, task } = await acceptAndAsk(service, seen, "s1");
    await runCall(service, executor, "s1");
    const responseSha256 = sha256Hex(DEFAULT_RESPONSE);
    expect(await service.supplyResult({ taskId: "s1", taskSecret: secretOf("s1"), seq: 1, outcome: "verified", callNumber: 1, responseSha256 })).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    await service.settled("s1");
    expect(seen.outcomes).toEqual([{ ok: true, callNumber: 1, apiId: "eth-price", responseText: DEFAULT_RESPONSE.toString("utf8") }]);
    const got = service.getResult("s1", secretOf("s1"));
    if (!got.ok || !("signature" in got.value)) throw new Error("no result");
    const result = got.value as WorkerResult;
    const acceptance = acceptanceTextV2(hire, task, { deliverySha256: DELIVERY_SHA256, witnessOrigin: WITNESS_ORIGIN });
    const answer = answerTextV2({ acceptanceSha256: acceptanceSha256V2(acceptance), taskId: "s1", answerSha256: answerSha256(result.answer), claimsSha256: claimsSha256(result.claims), suppliedSha256: suppliedRowsSha256V2([[1, "verified", 1, responseSha256]]) });
    expect(await recoverTextSigner(answer, result.signature)).toBe(keys.worker.address);
    // Idempotent supply; a conflicting one refused; the v1 shape refused for this task.
    expect(await service.supplyResult({ taskId: "s1", taskSecret: secretOf("s1"), seq: 1, outcome: "verified", callNumber: 1, responseSha256 })).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    expect(await service.supplyResult({ taskId: "s1", taskSecret: secretOf("s1"), seq: 1, outcome: "verified", callNumber: 2, responseSha256 })).toEqual({ ok: false, error: "supply_conflict" });
    expect(await service.supplyResult({ taskId: "s1", taskSecret: secretOf("s1"), seq: 1, outcome: "verified", callNumber: 1, text: "x", textSha256: sha256Hex("x") })).toEqual({ ok: false, error: "supply_shape" });
  });

  it("a responseSha256 that does not match this worker's own response: the brain gets no text (response_mismatch), and the held response is dropped", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "s2");
    await runCall(service, executor, "s2");
    await service.supplyResult({ taskId: "s2", taskSecret: secretOf("s2"), seq: 1, outcome: "verified", callNumber: 1, responseSha256: "f".repeat(64) });
    await service.settled("s2");
    expect(seen.outcomes).toEqual([{ ok: false, reason: "response_mismatch", callNumber: 1 }]);
    expect(executor.takeResponse("s2", 1)).toBeUndefined();
  });

  it("not_verified: the brain gets the outcome, never text; with no execution at all `verified` gives response_unavailable", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "s3");
    await runCall(service, executor, "s3");
    await service.supplyResult({ taskId: "s3", taskSecret: secretOf("s3"), seq: 1, outcome: "not_verified", callNumber: 1 });
    await service.settled("s3");
    expect(seen.outcomes).toEqual([{ ok: false, reason: "not_verified", callNumber: 1 }]);
    expect(executor.takeResponse("s3", 1)).toBeUndefined();

    const other = newSeen();
    const second = await makeService({ brainFor: recordingBrain(other), restart: true });
    await acceptAndAsk(second.service, other, "s4");
    await second.service.supplyResult({ taskId: "s4", taskSecret: secretOf("s4"), seq: 1, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(DEFAULT_RESPONSE) });
    await second.service.settled("s4");
    expect(other.outcomes).toEqual([{ ok: false, reason: "response_unavailable", callNumber: 1 }]);
  });
});

describe("[WT-4] the persisted v2 body is the basis of the target check, also after a restart", () => {
  it("after a worker restart, a substituted order and target (agreeing with each other) is target_mismatch; the correct one is admitted", async () => {
    const seen = newSeen();
    const first = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(first.service, seen, "w1");
    const reserved = first.service.reserveExecution(reserveArgs("w1"));
    if (!reserved.ok || !reserved.value.ok) throw new Error("reserve");
    const { service, taskStore } = await makeService({ restart: true });
    // Reloaded from disk: the accepted targets, exactly.
    expect(taskViewOf(taskStore.get("w1")!, clock.nowMs).executor?.task).toEqual(taskBodyV2("w1", [ETH_API, BTC_API]));
    const evil = { id: "eth-price", host: "evil.example.net", path: "/v1/eth" };
    const substituted = await handOver({ keys, taskId: "w1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs, api: evil, target: evil });
    expect(await service.executeCall(substituted)).toEqual({ ok: true, value: { ok: false, reason: "target_mismatch" } });
    const otherApi = await handOver({ keys, taskId: "w1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs, api: BTC_API });
    expect(await service.executeCall(otherApi)).toEqual({ ok: true, value: { ok: false, reason: "target_mismatch" } });
    expect(harness.fake.runs()).toBe(0);
    const correct = await handOver({ keys, taskId: "w1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs });
    expect(await service.executeCall(correct)).toMatchObject({ ok: true, value: { ok: true, state: "admitted" } });
  });
});

describe("the three tools through the real MCP handlers (WET-1 tool-table rows; response limits)", () => {
  async function connect(service: WorkerService): Promise<Client> {
    const probe = createWorkerHttpServer({ service, access: { hosts: [], origins: [] } });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const server: Server = createWorkerHttpServer({ service, access: workerAccessOf(ENDPOINT, port) });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    lastPort = port;
    const client = new Client({ name: "test-requester", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    closers.unshift(() => client.close());
    return client;
  }
  let lastPort = 0;
  const getHealth = (port: number): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/health", method: "GET", headers: { host: `127.0.0.1:${port}` } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      request.on("error", reject);
      request.end();
    });
  const textOf = (result: unknown): string => (result as { content: { text: string }[] }).content[0]!.text;

  it("rows: reserve (new, repeat, consumed), execute (admitted, identical replay, conflict), state, execution_not_found, the unknown-task answer — each parsed by the requester's readers", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "t1");
    const client = await connect(service);
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(tools).toEqual(["accept_task", "execute_call", "execution_state", "get_result", "next_action", "reserve_execution", "supply_result"]);
    expect(client.getInstructions()).toBe(WORKER_MCP_INSTRUCTIONS_EXECUTOR);

    const reserve = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "reserve_execution", arguments: args });
      return { text: textOf(result), isError: result.isError === true };
    };
    const first = await reserve(reserveArgs("t1"));
    const parsedFirst = parseWorkerToolJson(first.text);
    if (!parsedFirst.ok) throw new Error("json");
    const reservation = parseReserveExecutionOutput(parsedFirst.value);
    if (!reservation.ok || !reservation.value.ok) throw new Error("reservation");
    expect(first.isError).toBe(false);
    expect((await reserve(reserveArgs("t1"))).text).toBe(first.text);
    const unknown = await reserve({ taskId: "t1", taskSecret: "5".repeat(64), seq: 1 });
    expect(unknown).toEqual({ text: JSON.stringify({ error: "unauthorized" }), isError: true });
    const notCurrent = await reserve(reserveArgs("t1", 2));
    expect(notCurrent.isError).toBe(true);
    expect(parseReserveExecutionOutput(JSON.parse(notCurrent.text))).toEqual({ ok: true, value: { ok: false, reason: "seq_not_current" } });

    const input = await handOver({ keys, taskId: "t1", seq: 1, reservationId: reservation.value.reservationId, nowMs: clock.nowMs });
    const execute = async (args: unknown) => textOf(await client.callTool({ name: "execute_call", arguments: args as Record<string, unknown> }));
    const admitted = parseExecutionStateOutput((parseWorkerExecutionJson(await execute(input)) as { value: unknown }).value);
    expect(admitted).toMatchObject({ ok: true, value: { ok: true, state: "admitted" } });
    await executor.idle();
    const replay = await execute(input);
    const replayed = parseExecutionStateOutput((parseWorkerExecutionJson(replay) as { value: unknown }).value);
    expect(replayed).toMatchObject({ ok: true, value: { ok: true, state: "bundle_ready" } });
    const stateText = textOf(await client.callTool({ name: "execution_state", arguments: reserveArgs("t1") }));
    expect(stateText).toBe(replay);
    const conflict = JSON.parse(await execute({ ...input, deadlines: { ...input.deadlines, sessionBy: input.deadlines.sessionBy + 1 } }));
    expect(parseExecutionStateOutput(conflict)).toEqual({ ok: true, value: { ok: false, reason: "handover_conflict" } });
    expect(JSON.parse((await reserve(reserveArgs("t1"))).text)).toEqual({ ok: false, reason: "reservation_consumed" });
    expect(JSON.parse(textOf(await client.callTool({ name: "execution_state", arguments: reserveArgs("t1", 2) })))).toEqual({ ok: false, reason: "execution_not_found" });
    expect(JSON.parse(textOf(await client.callTool({ name: "execution_state", arguments: { taskId: "t1", taskSecret: "5".repeat(64), seq: 1 } })))).toEqual({ error: "unauthorized" });
    const malformed = JSON.parse(await execute({ ...input, finalOrderB64: "!!" }));
    expect(malformed).toEqual({ ok: false, reason: "handover_invalid" });
  });

  it("a maximum-size bundle (256 KiB) is returned through execution_state and a replayed execute_call within the 512 KiB limit", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "t2");
    const big = Buffer.alloc(256 * 1024, 0x61);
    harness.nextRun({ kind: "bundle", bundle: big, response: DEFAULT_RESPONSE });
    const client = await connect(service);
    const input = await runCall(service, executor, "t2");
    for (const text of [textOf(await client.callTool({ name: "execution_state", arguments: reserveArgs("t2") })), textOf(await client.callTool({ name: "execute_call", arguments: input as unknown as Record<string, unknown> }))]) {
      expect(Buffer.byteLength(text)).toBeGreaterThan(256 * 1024);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_WORKER_EXECUTION_RESPONSE_BYTES);
      expect(parseWorkerToolJson(text).ok).toBe(false);
      const parsed = parseWorkerExecutionJson(text);
      if (!parsed.ok) throw new Error("json");
      const state = parseExecutionStateOutput(parsed.value);
      expect(state.ok && state.value.ok && state.value.bundle?.bytes).toBe(256 * 1024);
    }
  });

  it("the response limit itself: an answer over the tool's limit is never sent (response_too_large)", () => {
    const huge = { ok: true as const, padding: "x".repeat(MAX_WORKER_EXECUTION_RESPONSE_BYTES) };
    expect(executorResultOf({ ok: true, value: huge }, MAX_WORKER_EXECUTION_RESPONSE_BYTES)).toEqual({ content: [{ type: "text", text: JSON.stringify({ error: "response_too_large" }) }], isError: true });
    const fits = { ok: true as const, padding: "x".repeat(1000) };
    expect(executorResultOf({ ok: true, value: fits }, MAX_WORKER_EXECUTION_RESPONSE_BYTES)).toEqual({ content: [{ type: "text", text: JSON.stringify(fits) }] });
  });

  it("a service without an executor serves the four tools with today's instructions and schemas (no executor members)", async () => {
    const { service } = await makeService({ withExecutor: false });
    const client = await connect(service);
    const listed = (await client.listTools()).tools;
    expect(listed.map((tool) => tool.name).sort()).toEqual(["accept_task", "get_result", "next_action", "supply_result"]);
    expect(client.getInstructions()).toBe(WORKER_MCP_INSTRUCTIONS);
    const accept = listed.find((tool) => tool.name === "accept_task")!;
    const supply = listed.find((tool) => tool.name === "supply_result")!;
    expect(Object.keys(accept.inputSchema.properties ?? {}).sort()).toEqual(["delegated", "hire", "task", "taskSecret"]);
    expect(Object.keys(supply.inputSchema.properties ?? {})).not.toContain("responseSha256");
    // No health route without an executor: the listener is today's.
    expect((await getHealth(lastPort)).status).toBe(404);
  });

  it("[review 1] through the real handlers, every unauthenticated request — unknown task, wrong secret, a malformed or mistyped envelope — gets the one unknown-task answer, for all three tools", async () => {
    const seen = newSeen();
    const { service } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "u1");
    const client = await connect(service);
    const reserved = service.reserveExecution(reserveArgs("u1"));
    if (!reserved.ok || !reserved.value.ok) throw new Error("reserve");
    const input = await handOver({ keys, taskId: "u1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs });
    const unauthorized = JSON.stringify({ error: "unauthorized" });
    const cases: Record<string, unknown>[] = [
      { ...input, taskSecret: "5".repeat(64) },
      { ...input, taskId: "nobody", taskSecret: secretOf("nobody") },
      { ...input, seq: "1" },
      { ...input, seq: 1.5 },
      { ...input, taskSecret: 5 },
      { ...input, taskId: ["u1"] },
      { taskId: "u1" },
      {},
      { ...input, taskSecret: "5".repeat(64), finalOrderB64: 7, grant: "x", extra: true },
    ];
    for (const args of cases) {
      for (const name of ["reserve_execution", "execute_call", "execution_state"]) {
        const result = await client.callTool({ name, arguments: args });
        expect(textOf(result), `${name} ${JSON.stringify(Object.keys(args))}`).toBe(unauthorized);
        expect(result.isError).toBe(true);
      }
    }
    expect(harness.fake.runs()).toBe(0);
  });

  it("[review 1] the same task-store and execution-store lookups for an unknown task as for a wrong secret, through the real handlers", async () => {
    const seen = newSeen();
    const { service, taskStore, execStore } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "u2");
    const client = await connect(service);
    const calls: string[] = [];
    const realGet = taskStore.get.bind(taskStore);
    const realRead = execStore.read.bind(execStore);
    taskStore.get = (taskId: string) => {
      calls.push("task");
      return realGet(taskId);
    };
    execStore.read = (taskId: string, seq: number) => {
      calls.push("execution");
      return realRead(taskId, seq);
    };
    const trace = async (name: string, args: Record<string, unknown>): Promise<string[]> => {
      calls.length = 0;
      await client.callTool({ name, arguments: args });
      return [...calls];
    };
    for (const name of ["reserve_execution", "execute_call", "execution_state"]) {
      const wrong = await trace(name, { taskId: "u2", taskSecret: "5".repeat(64), seq: 1 });
      const unknown = await trace(name, { taskId: "nobody", taskSecret: secretOf("nobody"), seq: 1 });
      expect(wrong).toEqual(unknown);
      expect(wrong).toEqual(["task", "execution"]);
    }
  });

  it("[review 8] an authenticated hand-over with an extra top-level member reaches the strict parser over MCP: handover_invalid; reserve/state: input_invalid", async () => {
    const seen = newSeen();
    const { service } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "x1");
    const client = await connect(service);
    const reserved = service.reserveExecution(reserveArgs("x1"));
    if (!reserved.ok || !reserved.value.ok) throw new Error("reserve");
    const input = await handOver({ keys, taskId: "x1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs });
    expect(JSON.parse(textOf(await client.callTool({ name: "execute_call", arguments: { ...input, extra: 1 } as unknown as Record<string, unknown> })))).toEqual({ ok: false, reason: "handover_invalid" });
    expect(JSON.parse(textOf(await client.callTool({ name: "reserve_execution", arguments: { ...reserveArgs("x1"), extra: 1 } })))).toEqual({ error: "input_invalid" });
    expect(JSON.parse(textOf(await client.callTool({ name: "execution_state", arguments: { ...reserveArgs("x1"), extra: 1 } })))).toEqual({ error: "input_invalid" });
    expect(harness.fake.runs()).toBe(0);
  });

  it("[review 9] GET /health answers the executor's state only: paused while a granted reservation is live, drained once nothing is live", async () => {
    const pauseFile = path.join(tempDir("poc-exec-pause-"), "pause");
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen), pauseFile });
    await acceptAndAsk(service, seen, "h1");
    await connect(service);
    expect(await getHealth(lastPort)).toEqual({ status: 200, body: JSON.stringify({ executor: "ready" }) });
    const reserved = service.reserveExecution(reserveArgs("h1"));
    if (!reserved.ok || !reserved.value.ok) throw new Error("reserve");
    writeFileSync(pauseFile, "");
    expect(await getHealth(lastPort)).toEqual({ status: 200, body: JSON.stringify({ executor: "paused" }) });
    const input = await handOver({ keys, taskId: "h1", seq: 1, reservationId: reserved.value.reservationId, nowMs: clock.nowMs });
    expect(await service.executeCall(input)).toMatchObject({ ok: true, value: { ok: true, state: "admitted" } });
    await executor.idle();
    expect(await getHealth(lastPort)).toEqual({ status: 200, body: JSON.stringify({ executor: "drained" }) });
    expect(logs.filter((line) => line.includes("drained"))).toHaveLength(1);
  });
});

describe("[review 2, 5] supply and acceptance do not reveal a task before authentication; a latched fault stops v2 acceptance", () => {
  it("a valid v2 supply with a wrong secret gets the same answer for an existing worker-executor task as for an unknown task", async () => {
    const seen = newSeen();
    const { service } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "sp");
    const supply = { seq: 1, outcome: "verified", callNumber: 1, responseSha256: "a".repeat(64) };
    const existing = await service.supplyResult({ taskId: "sp", taskSecret: "5".repeat(64), ...supply });
    const unknown = await service.supplyResult({ taskId: "nobody", taskSecret: "5".repeat(64), ...supply });
    expect(existing).toEqual(unknown);
    expect(existing).toEqual({ ok: false, error: "unauthorized" });
    // Unauthenticated supplies never reach a parser: a malformed v1-shaped payload and a missing secret alike.
    expect(await service.supplyResult({ taskId: "sp", taskSecret: "5".repeat(64), seq: 1, outcome: "verified", text: "x" })).toEqual({ ok: false, error: "unauthorized" });
    expect(await service.supplyResult({ taskId: "sp", seq: 1, outcome: "bogus" })).toEqual({ ok: false, error: "unauthorized" });
  });

  it("[review 3] a present task's secret rules: a retained record's OLD secret is unauthorized while a live task with that id has another secret; with the task absent it authenticates a replay again", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "rr");
    const oldInput = await runCall(service, executor, "rr");
    const oldSecret = secretOf("rr");
    const taskFile = path.join(dataDir, "tasks", `${sha256Hex("rr")}.json`);
    // The task-store entry disappears; public accept_task recreates the id with ANOTHER secret.
    rmSync(taskFile);
    const newSecret = sha256Hex("another secret for rr");
    const recreated = await service.acceptTask({ ...acceptInput("rr"), hire: hireOf("rr", "9".repeat(32)), taskSecret: newSecret });
    expect(recreated).toMatchObject({ accepted: true });
    const old = { taskId: "rr", taskSecret: oldSecret, seq: 1 };
    expect(service.executionState(old)).toEqual({ ok: false, error: "unauthorized" });
    expect(service.reserveExecution(old)).toEqual({ ok: false, error: "unauthorized" });
    expect(await service.executeCall(oldInput)).toEqual({ ok: false, error: "unauthorized" });
    expect(await service.supplyResult({ ...old, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(DEFAULT_RESPONSE) })).toEqual({ ok: false, error: "unauthorized" });
    // The live secret authenticates.
    const live = service.executionState({ taskId: "rr", taskSecret: newSecret, seq: 1 });
    expect(live.ok).toBe(true);
    // With the task absent again, the retained record's secret authenticates a state read and an identical replay.
    rmSync(taskFile);
    const retained = service.executionState(old);
    expect(retained).toMatchObject({ ok: true, value: { ok: true, state: "bundle_ready" } });
    expect(await service.executeCall(oldInput)).toEqual(retained);
    expect(harness.fake.runs()).toBe(1);
  });

  it("[review 2] the task view is built only after authentication: a wrong secret on an existing worker-executor task never builds it", async () => {
    const seen = newSeen();
    const { service } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "vw");
    let built = 0;
    const real = service.viewOfTask.bind(service);
    service.viewOfTask = (task) => {
      built += 1;
      return real(task);
    };
    const wrong = { taskId: "vw", taskSecret: "5".repeat(64), seq: 1 };
    expect(service.reserveExecution(wrong)).toEqual({ ok: false, error: "unauthorized" });
    expect(service.executionState(wrong)).toEqual({ ok: false, error: "unauthorized" });
    expect(await service.executeCall({ ...wrong, reservationId: "R".repeat(32) })).toEqual({ ok: false, error: "unauthorized" });
    expect(service.reserveExecution({ taskId: "vw", seq: 1 })).toEqual({ ok: false, error: "unauthorized" });
    expect(built).toBe(0);
    expect(service.reserveExecution(reserveArgs("vw"))).toMatchObject({ ok: true, value: { ok: true } });
    expect(built).toBe(1);
  });

  it("after a storage fault the service gives no v2 acceptance (mode_unavailable) and no reservation", async () => {
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "lf");
    await runCall(service, executor, "lf");
    writeFileSync(path.join(execDir, "lf-1.json"), "{broken");
    expect(service.executionState(reserveArgs("lf"))).toEqual({ ok: true, value: { ok: false, reason: "executor_off" } });
    expect(await service.acceptTask(acceptInput("lf2"))).toEqual({ accepted: false, reason: MODE_UNAVAILABLE });
  });
});

describe("[WD-4] the instructions by WORKER_EXECUTOR", () => {
  it("on: the service's text, then the protocol's executor text with the published bounds; no forbidden phrase; no unqualified no-credential claim. Off: today's text", () => {
    expect(workerMcpInstructions(false)).toBe(WORKER_MCP_INSTRUCTIONS);
    const on = workerMcpInstructions(true);
    expect(on.endsWith(workerInstructionsExecutor())).toBe(true);
    expect(on).toContain("an unused reservation lapses after 120 s");
    expect(on).toContain("one single-use payment header");
    expect(on).not.toContain("never pays and holds no payment credential");
    for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(on.toLowerCase()).not.toContain(phrase);
  });

  it("an executor switched off (the hard switch) keeps today's text", async () => {
    const { service } = await makeService({ on: false });
    expect(service.executor?.config.on).toBe(false);
    expect(workerMcpInstructions(service.executor?.config.on === true)).toBe(WORKER_MCP_INSTRUCTIONS);
  });
});

describe("configuration (design 7.1; WW-3)", () => {
  const base = { WORKER_DATA_DIR: "/srv/worker/data", WORKER_SIGNER_KEY_FILE: "/srv/worker/key.json", WORKER_ENDPOINT: ENDPOINT, WORKER_ENS_NAMES: NAME, WORKER_BRAIN: "scripted" };
  const executorEnv = { WORKER_EXECUTOR: "1", WORKER_WITNESS_ORIGINS: WITNESS_ORIGIN, SUBETHA_ZKTLS_DELIVERY_BIN: "/opt/delivery/bin/delivery", SUBETHA_ZKTLS_SRS_DAT: "/opt/delivery/srs.dat", WORKER_DELIVERY_SHA256: DELIVERY_SHA256, WORKER_RUN_DIR: "/run/worker-exec", WORKER_EXECUTION_DIR: "/srv/worker/executions" };

  it("the forbidden-variable refusal still holds with WORKER_EXECUTOR=1, before anything else", () => {
    const refused = workerConfigFromEnv({ ...base, ...executorEnv, ROUTER_TOKEN: "x" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toContain("ROUTER_TOKEN");
      expect(refused.reason).not.toContain("x,");
    }
    expect(workerConfigFromEnv({ ...base, ...executorEnv, WORKER_WALLET_KEY: "y" }).ok).toBe(false);
  });

  it("parses the executor variables; v1 configuration unchanged without them; the hard switch keeps a configuration with the switch off", () => {
    const v1 = workerConfigFromEnv(base);
    expect(v1.ok && "executor" in v1.config).toBe(false);
    const on = workerConfigFromEnv({ ...base, ...executorEnv, WORKER_EXECUTOR_PAUSE_FILE: "/run/worker-exec.pause" });
    expect(on.ok && on.config.executor).toEqual({ on: true, pauseFile: "/run/worker-exec.pause", witnessOrigins: [WITNESS_ORIGIN], deliveryBin: "/opt/delivery/bin/delivery", srsDat: "/opt/delivery/srs.dat", deliverySha256: DELIVERY_SHA256, runDir: "/run/worker-exec", executionDir: "/srv/worker/executions", storage: "capped" });
    const hard = workerConfigFromEnv({ ...base, WORKER_EXECUTOR: "0", WORKER_RUN_DIR: "/run/worker-exec", WORKER_EXECUTION_DIR: "/srv/worker/executions" });
    expect(hard.ok && hard.config.executor?.on).toBe(false);
  });

  it("refuses: a bad switch, missing pieces, an execution directory inside the data directory, a bad pin or origin, unbounded-local off loopback — naming the variable, never its value", () => {
    const reasonOf = (env: Record<string, string>): string => {
      const loaded = workerConfigFromEnv({ ...base, ...env });
      return loaded.ok ? "ok" : loaded.reason;
    };
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTOR: "yes" })).toContain("WORKER_EXECUTOR must be");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTION_DIR: "" })).toContain("WORKER_EXECUTION_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTION_DIR: "/srv/worker/data" })).toContain("WORKER_EXECUTION_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTION_DIR: "/srv/worker" })).toContain("WORKER_EXECUTION_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTION_DIR: "/srv/worker/data/tasks/exec" })).toContain("WORKER_EXECUTION_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTION_DIR: "/srv/worker/data/executions" })).toBe("ok");
    expect(reasonOf({ ...executorEnv, WORKER_RUN_DIR: "/srv/worker/executions/run" })).toContain("WORKER_RUN_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_RUN_DIR: "" })).toContain("WORKER_RUN_DIR");
    expect(reasonOf({ ...executorEnv, WORKER_WITNESS_ORIGINS: "" })).toContain("WORKER_WITNESS_ORIGINS");
    expect(reasonOf({ ...executorEnv, WORKER_WITNESS_ORIGINS: "http://witness.example.org" })).toContain("WORKER_WITNESS_ORIGINS");
    expect(reasonOf({ ...executorEnv, WORKER_DELIVERY_SHA256: "ABC" })).toContain("WORKER_DELIVERY_SHA256");
    expect(reasonOf({ ...executorEnv, WORKER_DELIVERY_SHA256: "" })).toContain("WORKER_DELIVERY_SHA256");
    expect(reasonOf({ ...executorEnv, SUBETHA_ZKTLS_DELIVERY_BIN: "" })).toContain("SUBETHA_ZKTLS_DELIVERY_BIN");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTOR_STORAGE: "unbounded-local" })).toContain("unbounded-local");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTOR_STORAGE: "unbounded-local", WORKER_WITNESS_ORIGINS: "http://127.0.0.1:8443" })).toBe("ok");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTOR_STORAGE: "unbounded-local", WORKER_WITNESS_ORIGINS: "http://127.0.0.1:8443", WORKER_HOST: "0.0.0.0" })).toContain("unbounded-local");
    expect(reasonOf({ ...executorEnv, WORKER_EXECUTOR_STORAGE: "big" })).toContain("WORKER_EXECUTOR_STORAGE");
  });
});

describe("WET-10 on doubles at the service: the payment credential never reaches the task store, a log or the model", () => {
  it("a full call with a credential marker in the payment header and a payload marker in the response", async () => {
    const CREDENTIAL = "CREDENTIAL-MARKER-c0ffee";
    const PAYLOAD = "PAYLOAD-MARKER-d00d";
    const response = Buffer.from(`{"price":"${PAYLOAD}"}`);
    const seen = newSeen();
    const { service, executor } = await makeService({ brainFor: recordingBrain(seen) });
    await acceptAndAsk(service, seen, "mk");
    harness.nextRun({ kind: "bundle", bundle: Buffer.from("bundle"), response });
    const input = await runCall(service, executor, "mk", { header: CREDENTIAL });
    await service.supplyResult({ taskId: "mk", taskSecret: secretOf("mk"), seq: 1, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(response) });
    await service.settled("mk");
    // The model saw the response (allowed), never the credential.
    expect(JSON.stringify(seen)).toContain(PAYLOAD);
    const credentialMarkers = [CREDENTIAL, Buffer.from(CREDENTIAL).toString("hex"), input.finalOrderB64, input.grant.payerSignature, secretOf("mk")];
    expect(JSON.stringify(seen)).not.toContain(CREDENTIAL);
    for (const dir of [path.join(dataDir, "tasks"), execDir]) {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        let text: string;
        try {
          text = readFileSync(file).toString("latin1");
        } catch {
          continue;
        }
        for (const marker of credentialMarkers) expect(text.includes(marker), `${name} holds a credential marker`).toBe(false);
        expect(text.includes(Buffer.from(PAYLOAD).toString("hex"))).toBe(false);
        if (dir === execDir) expect(text.includes(PAYLOAD)).toBe(false);
      }
    }
    for (const line of logs) for (const marker of [...credentialMarkers, PAYLOAD]) expect(line.includes(marker)).toBe(false);
    expect(readdirSync(harness.runDir)).toEqual([]);
    const stored: StoredTask = JSON.parse(readFileSync(path.join(dataDir, "tasks", `${sha256Hex("mk")}.json`), "utf8"));
    expect(stored.supplied).toEqual([{ taskId: "mk", seq: 1, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(response) }]);
  });
});

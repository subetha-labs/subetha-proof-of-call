/**
 * The requester's side as agent tools (agents/requester-mcp): the operator's own agent writes the terms of a hire,
 * hires a worker and reads back what the requester could establish. Router and lab are the doubles of agent mode;
 * the worker runs in-process here (the process boundary and its environment are tested on the launcher's spec).
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { fabricatedAnswer } from "../agents/requester-mcp/src/cheating-worker.js";
import { RequesterCore, units6, type CoreDeps, type Provider, type WorkerKind } from "../agents/requester-mcp/src/core.js";
import { serverFor } from "../agents/requester-mcp/src/server.js";
import { workerSpecOf } from "../agents/requester-mcp/src/workers.js";
import { quoteFirstValues, runAgent, scriptedBrain } from "../agents/worker/src/agent.js";
import { parseAgentTask } from "../packages/protocol/src/index.js";
import { readJson, writePrivateJson } from "../packages/runtime/src/fsutil.js";
import { agentWorld, APIS, type AgentWorld } from "./agent-doubles.js";
import { CANARY } from "./fakes.js";
import { PAY_TO, USDC } from "./helpers.js";

let root: string;
let clock: number;
let world: AgentWorld;
let started: WorkerKind[];
let ids: number;
const now = (): number => clock;
const sleep = async (): Promise<void> => {
  clock += 50;
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const PROVIDERS: Provider[] = APIS.map((api) => ({ id: api.id, description: api.description, method: "GET", host: api.host, path: api.path, profileId: api.profileId, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }));

/** The worker, in-process: the same code the worker process runs, per kind. */
function startWorker(kind: WorkerKind, dirs: { handoffDir: string; workDir: string }): { done: Promise<void>; kill(): void } {
  started.push(kind);
  if (kind === "cheating") {
    const task = parseAgentTask(readJson(path.join(dirs.handoffDir, "agent-task.json")));
    if (!task.ok) throw new Error("no task");
    writePrivateJson(path.join(dirs.handoffDir, "answer.json"), fabricatedAnswer(task.value.taskId, task.value.apis));
    return { done: Promise.resolve(), kill: () => undefined };
  }
  const task = parseAgentTask(readJson(path.join(dirs.handoffDir, "agent-task.json")));
  if (!task.ok) throw new Error("no task");
  const brain = scriptedBrain(
    task.value.apis.slice(0, task.value.maxCalls).map((api) => ({ call: api.id })),
    (outcomes) => quoteFirstValues(outcomes),
  );
  const done = runAgent({ lab: world.lab, brain, now, sleep }, { handoffDir: dirs.handoffDir, workDir: dirs.workDir, pollMs: 50, replyTimeoutMs: 20_000 }).then(() => undefined);
  return { done, kill: () => undefined };
}

function coreOf(overrides: Partial<CoreDeps> = {}): RequesterCore {
  return new RequesterCore({
    router: world.router,
    lab: world.lab,
    providers: PROVIDERS,
    limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
    baseDir: path.join(root, "tasks"),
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

function allFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFilesUnder(full));
    else out.push(full);
  }
  return out;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-requester-mcp-"));
  clock = 100_000;
  world = agentWorld(now);
  started = [];
  ids = 0;
});
afterEach(() => {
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
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    value(core.hire({ mandateId, task: "First.", worker: "cheating" }));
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
    const mandateId = String(value(core.createMandate({ ...TERMS, expiresInMinutes: 1 }))["mandateId"]);
    expect(core.hire({ mandateId: "mandate-none", task: "x", worker: "scripted" })).toMatchObject({ ok: false, error: "unknown_mandate" });
    expect(core.hire({ mandateId, task: "x", worker: "root" })).toMatchObject({ ok: false, error: "bad_worker" });
    expect(core.hire({ mandateId, task: "  \n ", worker: "scripted" })).toMatchObject({ ok: false, error: "bad_task" });
    clock += 61_000;
    expect(core.hire({ mandateId, task: "x", worker: "scripted" })).toMatchObject({ ok: false, error: "mandate_expired" });
    expect(started).toEqual([]);
  });
});

describe("hiring a worker", () => {
  it("an honest worker: the requester pays for the calls it asked for, each is verified, every quote matches", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const hired = value(core.hire({ mandateId, task: "What are the ETH and SOL mark prices?", worker: "scripted" }));
    const taskId = String(hired["taskId"]);
    expect(hired["state"]).toBe("queued");
    expect(core.getResult(taskId)).toMatchObject({ ok: false, error: "not_finished" });
    await core.idle();

    const status = value(core.taskStatus(taskId));
    expect(status["state"]).toBe("done");
    expect((status["events"] as { type: string }[]).map((event) => event.type)).toEqual(["worker_asked", "paid_and_handed_to_worker", "call_verdict", "worker_asked", "paid_and_handed_to_worker", "call_verdict", "worker_answered", "ended"]);

    const result = value(core.getResult(taskId));
    expect((result["paidCalls"] as Record<string, unknown>[]).map((call) => [call["callNumber"], call["api"], call["zkTlsVerdict"], call["totalAtomic"]])).toEqual([
      [1, "GET https://api.example.com/v1/eth/snapshot", "verified", "11000"],
      [2, "GET https://api.example.com/v1/sol/snapshot", "verified", "11000"],
    ]);
    expect((result["quotes"] as Record<string, unknown>[]).every((quote) => quote["status"] === "backed")).toBe(true);
    expect(result["summary"]).toMatchObject({ paidCalls: 2, verifiedCalls: 2, quotes: "all_matched", consumed: "22000", totalMax: "30000" });
    expect(result["spent"]).toMatchObject({ consumedAtomic: "22000", totalMaxAtomic: "30000", perCallMaxAtomic: "12000", paidCalls: 2, maxCalls: 3 });
    expect((result["notChecked"] as string[]).length).toBeGreaterThan(0);
    expect((result["nonClaims"] as string[]).length).toBeGreaterThan(0);
    expect((result["answerFromWorker"] as Record<string, unknown>)["untrusted"]).toBe(true);
    // The report is on disk, private, and names the worker kind.
    const report = String(result["reportFile"]);
    expect(statSync(report).mode & 0o777).toBe(0o600);
    expect(readFileSync(report, "utf8")).toContain("submitted quotes matched proven API responses");
    // The mandate the requester wrote for this task allows exactly the two chosen APIs.
    expect(world.quotedProfiles).toEqual(["priv-a-x402-get", "priv-a-x402-get"]);
  });

  it("asking for the result again returns the same result and pays nothing more", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const taskId = String(value(core.hire({ mandateId, task: "Prices?", worker: "scripted" }))["taskId"]);
    await core.idle();
    const first = core.getResult(taskId);
    const counts = { ...world.router.counts };
    expect(core.getResult(taskId)).toEqual(first);
    expect(core.getResult(taskId)).toEqual(first);
    expect(world.router.counts).toEqual(counts);
  });

  it("a cheating worker: a confident answer, no paid call, nothing verified, no quote matched, nothing spent", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const taskId = String(value(core.hire({ mandateId, task: "What are the ETH and SOL mark prices?", worker: "cheating" }))["taskId"]);
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(String((result["answerFromWorker"] as Record<string, unknown>)["text"])).toContain("I checked the APIs");
    expect(result["paidCalls"]).toEqual([]);
    expect((result["quotes"] as Record<string, unknown>[]).length).toBe(4);
    expect((result["quotes"] as Record<string, unknown>[]).some((quote) => quote["status"] === "backed")).toBe(false);
    expect(result["summary"]).toMatchObject({ paidCalls: 0, verifiedCalls: 0, backedClaims: 0, quotes: "none_matched", consumed: "0" });
    expect(result["spent"]).toMatchObject({ consumedAtomic: "0", paidCalls: 0 });
    expect(world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  });

  it("honest and cheating under the same mandate: the answers are both confident, the records differ", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const honest = String(value(core.hire({ mandateId, task: "Prices?", worker: "scripted" }))["taskId"]);
    const cheat = String(value(core.hire({ mandateId, task: "Prices?", worker: "cheating" }))["taskId"]);
    await core.idle();
    expect(started).toEqual(["scripted", "cheating"]);
    expect(value(core.getResult(honest))["summary"]).toMatchObject({ verifiedCalls: 2, quotes: "all_matched" });
    expect(value(core.getResult(cheat))["summary"]).toMatchObject({ verifiedCalls: 0, quotes: "none_matched" });
  });

  it("a worker that asks for an API outside the mandate is refused before any payment, and the task goes on", async () => {
    // The mandate allows ETH only; the scripted worker of this test asks for hello first.
    const core = coreOf({
      startWorker: (kind, dirs) => {
        started.push(kind);
        const brain = scriptedBrain([{ callTarget: { host: "hello.example.org", path: "/hello" } }, { call: "eth-snapshot" }], (outcomes) => quoteFirstValues(outcomes));
        return { done: runAgent({ lab: world.lab, brain, now, sleep }, { handoffDir: dirs.handoffDir, workDir: dirs.workDir, pollMs: 50, replyTimeoutMs: 20_000 }).then(() => undefined), kill: () => undefined };
      },
    });
    const mandateId = String(value(core.createMandate({ ...TERMS, allowedApis: ["eth-snapshot"] }))["mandateId"]);
    const taskId = String(value(core.hire({ mandateId, task: "ETH price?", worker: "scripted" }))["taskId"]);
    await core.idle();
    const result = value(core.getResult(taskId));
    expect(result["refusedBeforePayment"]).toEqual([{ api: "https://hello.example.org/hello", reason: "api_not_allowed" }]);
    expect((result["paidCalls"] as unknown[]).length).toBe(1);
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
  });
});

describe("what never leaves the requester", () => {
  it("no tool result carries the funding key, the Router token, an owner key or a payment header", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const taskId = String(value(core.hire({ mandateId, task: "Prices?", worker: "scripted" }))["taskId"]);
    await core.idle();
    const everything = JSON.stringify([core.listProviders(), core.createMandate(TERMS), core.taskStatus(taskId), core.getResult(taskId), core.workOrder()]);
    for (const canary of Object.values(CANARY)) expect(everything).not.toContain(canary);
    expect(everything).not.toMatch(/payment_header|ownerKey|PAYMENT-SIGNATURE/i);
  });

  it("a result that would carry a secret of this process is withheld", () => {
    // The provider's description is operator text; if it ever held a secret, the result is withheld, not sent.
    const leaky: Provider[] = [{ ...PROVIDERS[0]!, description: `debug ${CANARY.principalToken}` }];
    expect(coreOf({ providers: leaky }).listProviders()).toEqual({ ok: false, error: "withheld", detail: "The requester withheld this result." });
  });

  it("the worker's files hold nothing of the requester: no key, no token, no owner key, no mandate amounts", async () => {
    const core = coreOf();
    const mandateId = String(value(core.createMandate(TERMS))["mandateId"]);
    const taskId = String(value(core.hire({ mandateId, task: "Prices?", worker: "scripted" }))["taskId"]);
    await core.idle();
    const taskDir = path.join(root, "tasks", taskId);
    const workerSide = [...allFilesUnder(path.join(taskDir, "handoff")), ...allFilesUnder(path.join(taskDir, "worker-home"))];
    expect(workerSide.length).toBeGreaterThan(0);
    for (const file of workerSide) {
      const bytes = readFileSync(file);
      for (const canary of [CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey]) expect(bytes.includes(canary), `${canary} in ${path.basename(file)}`).toBe(false);
    }
    // The task the worker reads names the APIs, not the caps.
    const envelope = readFileSync(path.join(taskDir, "handoff", "agent-task.json"), "utf8");
    expect(envelope).not.toContain("12000");
    expect(envelope).not.toContain("30000");
  });

  it("the worker process is given the hand-off, its own home and the lab locations, and nothing of the requester", () => {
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
      const spec = workerSpecOf(kind, dirs, { repoRoot: "/repo", env, node: "/usr/bin/node" });
      const text = JSON.stringify(spec);
      expect(text).not.toContain(CANARY.fundingKey);
      expect(text).not.toContain(CANARY.principalToken);
      expect(text).not.toContain("CANARY-OTHER-SECRET");
      for (const name of ["SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ROUTER_TOKEN", "SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_DIR", "REQUESTER_PROVIDERS_FILE", "AWS_SECRET_ACCESS_KEY"]) expect(Object.keys(spec.env)).not.toContain(name);
      expect(spec.env["AGENT_HANDOFF_DIR"]).toBe(dirs.handoffDir);
      expect(spec.env["AGENT_WORKER_HOME"]).toBe(dirs.workDir);
      expect(spec.args).toContain(dirs.handoffDir);
    }
    expect(workerSpecOf("scripted", dirs, { repoRoot: "/repo", env }).env["HOME"]).toBe(dirs.workDir);
    expect(workerSpecOf("cheating", dirs, { repoRoot: "/repo", env }).args.join(" ")).toContain("cheating-worker.ts");
    const model = workerSpecOf("claude-subagent", dirs, { repoRoot: "/repo", env });
    expect(model.env["AGENT_WORKER_BRAIN"]).toBe("claude-cli");
    expect(model.env["SUBETHA_ZKTLS_DELIVERY_BIN"]).toBe("/srv/delivery");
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
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["create_mandate", "get_result", "hire_subagent", "list_providers", "task_status", "work_order"]);
    expect(((await call("list_providers")).body["providers"] as unknown[]).length).toBe(3);
    expect(await call("create_mandate", { ...TERMS, totalMax: "999999" })).toMatchObject({ isError: true, body: { error: "over_ceiling" } });
    const mandateId = String((await call("create_mandate", TERMS)).body["mandateId"]);
    const taskId = String((await call("hire_subagent", { mandateId, task: "ETH and SOL mark prices?", worker: "scripted" })).body["taskId"]);
    // Waiting for the end instead of polling: the tool answers when the task is done (or the wait is over).
    expect((await call("task_status", { taskId, waitSeconds: 50 })).body["state"]).toBe("done");
    expect((await call("task_status", { taskId: "task-none", waitSeconds: 50 })).isError).toBe(true);
    await core.idle();
    expect((await call("task_status", { taskId })).body["state"]).toBe("done");
    const result = await call("get_result", { taskId });
    expect(result.isError).toBe(false);
    expect(result.body["summary"]).toMatchObject({ verifiedCalls: 2, quotes: "all_matched" });
    expect((await call("get_result", { taskId: "task-none" })).isError).toBe(true);
    expect((await call("work_order")).body).toMatchObject({ available: false });
    await client.close();
  });
});

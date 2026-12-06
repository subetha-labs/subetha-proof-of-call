/**
 * Task WR3 of specs/worker-executor-tasks.md: the production MCP adapter of worker-executor mode
 * (`workerExecutionPortOf`, `hire-transport.ts`) and the two pinned clients `hire-ens.ts` opens for a hire.
 *
 * Three parts:
 *  1. the adapter over the REAL client stack — `mcpWorkerClient` on the MCP SDK's Streamable HTTP client, the pinned
 *     fetch of `packages/identity`, TLS to a loopback server with a throwaway certificate — against an MCP server
 *     whose tools answer scripted texts: a 350 KiB answer is accepted from `execution_state` and from `execute_call`,
 *     the same answer is refused from every other tool, and 512 KiB + 1 is refused everywhere;
 *  2. the adapter over in-process clients: which client carries which tool, the readers' exact limits, and that the
 *     port never throws;
 *  3. a whole hire through `hireEns` over that stack (the real `hire.ts`, `hire-transport.ts`, `planCall`,
 *     `verifyCall`, `WorkerExecutorTransport`), with a bundle that only fits the 512 KiB client, and its resume in a
 *     new run: both clients connect to the address pinned in the hire record, with no second resolution.
 *
 * Counters are outside the code under test: the server's own counts of tool calls and of MCP initializations (one
 * per client connection), the pinned fetch's `onConnect` destinations, the DNS and ENS resolution counts, and the
 * Router, worker and witness doubles'. Nothing here leaves the loopback interface.
 */
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod/v4";

import { ensHireSeam, hireEns, type EnsResolutionPort, type WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { mcpWorkerClient, readHire, type HireApi, type WorkerClient } from "../../agents/requester/src/hire.js";
import { workerExecutionPortOf, workerExecutorHireDeps } from "../../agents/requester/src/hire-transport.js";
import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import type { RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { UNREADABLE_STATEMENT } from "../../agents/requester/src/worker-execution-port.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import type { PinnedHost } from "../../packages/identity/src/safe-fetch.js";
import {
  acceptanceSha256V2,
  acceptanceTextV2,
  answerSha256,
  answerTextV2,
  claimsSha256,
  executionStatementText,
  MAX_WORKER_EXECUTION_RESPONSE_BYTES,
  MAX_WORKER_PAYLOAD_BYTES,
  sha256Hex,
  suppliedRowsSha256V2,
  type AcceptTaskInputV2,
  type ExecuteCallInput,
} from "../../packages/protocol/src/index.js";
import { fsHooks, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { sessionRecorded } from "../fakes.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { granteeClaim, ORIGIN, witnessDouble, workerDouble, type Clock } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const KIB = 1024;
const tls = makeTestCert();
const ENDPOINT = `https://${TEST_HOSTNAME}/mcp`;
const PIN_HOST: PinnedHost = { hostname: TEST_HOSTNAME, address: "127.0.0.1", family: 4 };
const TASK = { taskId: "task-1", taskSecret: "5e".repeat(32) };
const DIGEST = "ab".repeat(32);

// ---------------------------------------------------------------------------------------------------------------
// The loopback MCP server: every tool answers what `handlers` says, as one text result
// ---------------------------------------------------------------------------------------------------------------

const TOOLS = ["accept_task", "next_action", "supply_result", "get_result", "reserve_execution", "execute_call", "execution_state"] as const;
type Tool = (typeof TOOLS)[number];
let handlers: Partial<Record<Tool, (args: Record<string, unknown>) => Promise<string> | string>> = {};
/** Tool calls that ARRIVED, by tool; MCP initializations (one per client connection). */
let arrived: Record<string, number> = {};
let initializations = 0;
let destinations: string[] = [];
/** When it answers true for a request (its JSON-RPC method, the number of initializations so far), the server answers 503. */
let unavailable: ((method: string, initializations: number) => boolean) | undefined;
/** TCP connections the server accepted and saw closed, counted at the server. */
const sockets = { opened: 0, closed: 0, epoch: 0 };
let server: HttpsServer;
let port = 0;

beforeAll(async () => {
  server = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        if (request.method !== "POST") {
          response.statusCode = 405;
          response.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string };
        if (body.method === "initialize") initializations += 1;
        // A scripted outage: the request is answered 503 and reaches no tool.
        if (unavailable?.(body.method ?? "", initializations) === true) {
          response.statusCode = 503;
          response.end();
          return;
        }
        const mcp = new McpServer({ name: "scripted-worker", version: "1.0.0" });
        for (const tool of TOOLS) {
          mcp.registerTool(tool, { description: tool, inputSchema: z.looseObject({}) }, async (args: unknown) => {
            arrived[tool] = (arrived[tool] ?? 0) + 1;
            const handler = handlers[tool];
            if (handler === undefined) return { content: [{ type: "text" as const, text: JSON.stringify({ error: "unauthorized" }) }], isError: true };
            return { content: [{ type: "text" as const, text: await handler(args as Record<string, unknown>) }] };
          });
        }
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0]);
        response.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(request, response, body);
      })().catch(() => {
        if (!response.headersSent) response.statusCode = 500;
        response.end();
      });
    });
  });
  server.on("connection", (socket) => {
    // The epoch keeps a late close of an earlier test's connection out of this test's count.
    const epoch = sockets.epoch;
    sockets.opened += 1;
    socket.on("close", () => {
      if (epoch === sockets.epoch) sockets.closed += 1;
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});
beforeEach(() => {
  handlers = {};
  arrived = {};
  initializations = 0;
  unavailable = undefined;
  sockets.epoch += 1;
  sockets.opened = 0;
  sockets.closed = 0;
  destinations = [];
});

type Closable = WorkerClient & { close(): Promise<void> };
const opened: Closable[] = [];
afterEach(async () => {
  for (const client of opened.splice(0)) await client.close().catch(() => undefined);
});
/** The two clients as `hire-ens.ts` opens them: the default limit, and `maxBytes` 512 KiB. */
async function clients(): Promise<{ standard: Closable; large: Closable }> {
  const fetchOptions = { port, ca: tls.cert, onConnect: (remote: string) => destinations.push(remote) };
  const standard = await mcpWorkerClient(ENDPOINT, PIN_HOST, fetchOptions);
  const large = await mcpWorkerClient(ENDPOINT, PIN_HOST, { ...fetchOptions, maxBytes: MAX_WORKER_EXECUTION_RESPONSE_BYTES });
  opened.push(standard, large);
  return { standard, large };
}

/** A `bundle_ready` answer whose bundle is `bundleBytes` long, with a statement signed by a throwaway key, as a worker's tool text. */
const statementKey = privateKeyToAccount(generatePrivateKey());
async function bundleAnswer(bundleBytes: number): Promise<string> {
  const bundle = Buffer.alloc(bundleBytes, 0x61);
  const text = executionStatementText({ acceptanceSha256: DIGEST, taskId: TASK.taskId, seq: 1, paymentId: "pay_1", grantSha256: DIGEST, outcome: "bundle", bundleSha256: sha256Hex(bundle) });
  const statement = { text, signer: statementKey.address, signature: await statementKey.signMessage({ message: text }) };
  return JSON.stringify({ ok: true, state: "bundle_ready", handoverSha256: DIGEST, recordRetainUntilMs: 9_000_000, bundle: { sha256: sha256Hex(bundle), bytes: bundle.length, b64: bundle.toString("base64") }, statement });
}
/** Valid JSON of exactly `bytes` bytes: an answer padded with whitespace (which the bounded readers allow). */
const padded = (answer: string, bytes: number): string => answer + " ".repeat(bytes - Buffer.byteLength(answer, "utf8"));
const HANDOVER = { seq: 1, reservationId: "r".repeat(24), grant: {}, finalOrderB64: "", target: { host: TARGET.host, port: 443, path: TARGET.path, method: "GET" }, deadlines: { credentialExpiresAt: 1, sessionBy: 2 } } as unknown as Omit<ExecuteCallInput, "taskId" | "taskSecret">;
const TRANSPORT_FAILURE = { ok: false, reason: "transport" };

describe("the adapter over the real MCP client and the pinned fetch: the enlarged limit reaches the two bundle-returning tools and no other", () => {
  it("a 350 KiB answer is accepted from `execution_state` and from `execute_call`", async () => {
    // A bundle of the maximum size (256 KiB raw) is about 350,000 bytes as base64: well over the 256 KiB (262,144)
    // of every other tool, under the 512 KiB (524,288) of these two.
    const answer = await bundleAnswer(256 * KIB);
    expect(Buffer.byteLength(answer, "utf8")).toBeGreaterThan(350_000);
    expect(Buffer.byteLength(answer, "utf8")).toBeLessThan(352_000);
    handlers = { execution_state: () => answer, execute_call: () => answer };
    const worker = workerExecutionPortOf(await clients(), TASK);
    const state = await worker.state(1);
    expect(state).toMatchObject({ ok: true, state: "bundle_ready", bundle: { bytes: 262_144 } });
    const executed = await worker.execute(HANDOVER);
    expect(executed).toMatchObject({ ok: true, state: "bundle_ready", bundle: { bytes: 262_144 } });
    expect(arrived).toEqual({ execution_state: 1, execute_call: 1 });
    // Every exchange went to the pinned address.
    expect([...new Set(destinations)]).toEqual(["127.0.0.1"]);
  });

  it("the same 350 KiB answer is refused from every other tool: a failed read, never a truncated one", async () => {
    const answer = await bundleAnswer(256 * KIB);
    handlers = Object.fromEntries(TOOLS.map((tool) => [tool, () => answer]));
    const { standard, large } = await clients();
    const worker = workerExecutionPortOf({ standard, large }, TASK);
    // `reserve_execution` keeps the 256 KiB client: the answer does not arrive at all.
    expect(await worker.reserve(1)).toEqual(TRANSPORT_FAILURE);
    // The four tools of the hire, through the hire's own (standard) client: each read fails as a whole.
    await expect(standard.acceptTask({} as never)).rejects.toThrow();
    await expect(standard.nextAction(TASK)).rejects.toThrow();
    await expect(standard.supplyResult({ ...TASK, seq: 1, outcome: "refused" } as never)).rejects.toThrow();
    await expect(standard.getResult(TASK)).rejects.toThrow();
    // The standard client cannot carry a bundle answer either, whichever tool it is asked for.
    await expect(standard.callRaw!("execution_state", { ...TASK, seq: 1 })).rejects.toThrow();
    // The server did answer each of them: the refusal is the client's.
    expect(arrived).toEqual({ reserve_execution: 1, accept_task: 1, next_action: 1, supply_result: 1, get_result: 1, execution_state: 1 });
    // And the adapter still reads the two bundle tools through the other client.
    expect(await worker.state(1)).toMatchObject({ ok: true, state: "bundle_ready" });
  });

  it("512 KiB + 1 is refused from `execution_state` and from `execute_call`; a small answer right after is read again", async () => {
    const over = padded(await bundleAnswer(64 * KIB), MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1);
    expect(Buffer.byteLength(over, "utf8")).toBe(524_289);
    handlers = { execution_state: () => over, execute_call: () => over };
    const worker = workerExecutionPortOf(await clients(), TASK);
    expect(await worker.state(1)).toEqual(TRANSPORT_FAILURE);
    expect(await worker.execute(HANDOVER)).toEqual(TRANSPORT_FAILURE);
    expect(arrived).toEqual({ execution_state: 1, execute_call: 1 });
    handlers = { execution_state: () => JSON.stringify({ ok: false, reason: "execution_not_found" }) };
    expect(await worker.state(1)).toEqual({ ok: false, reason: "execution_not_found" });
  });

  it("a `bundle_ready` answer with no statement, or with a malformed one, is delivered with its bundle: the adapter reads through the port's reader", async () => {
    const whole = JSON.parse(await bundleAnswer(64 * KIB)) as Record<string, unknown>;
    const { statement: _statement, ...without } = whole;
    const malformed = { ...whole, statement: { text: "not a statement", signer: "nobody", signature: "0x00" } };
    const worker = workerExecutionPortOf(await clients(), TASK);
    // (i) no statement at all.
    handlers = { execution_state: () => JSON.stringify(without), execute_call: () => JSON.stringify(without) };
    for (const answer of [await worker.state(1), await worker.execute(HANDOVER)]) {
      expect(answer).toMatchObject({ ok: true, state: "bundle_ready", bundle: { bytes: 65_536 } });
      expect(Object.hasOwn(answer, "statement")).toBe(false);
    }
    // (ii) a malformed statement: the bundle arrives, the statement as the port's frozen placeholder (nothing of W's).
    handlers = { execution_state: () => JSON.stringify(malformed), execute_call: () => JSON.stringify(malformed) };
    for (const answer of [await worker.state(1), await worker.execute(HANDOVER)]) {
      expect(answer).toMatchObject({ ok: true, state: "bundle_ready", bundle: { bytes: 65_536 } });
      expect((answer as { statement?: unknown }).statement).toBe(UNREADABLE_STATEMENT);
    }
    expect(arrived).toEqual({ execution_state: 2, execute_call: 2 });
  });

  it("an answer that is not one of the tool's own (the worker's `unauthorized`) is a failed read", async () => {
    const worker = workerExecutionPortOf(await clients(), TASK);
    expect(await worker.reserve(1)).toEqual(TRANSPORT_FAILURE);
    expect(await worker.state(1)).toEqual(TRANSPORT_FAILURE);
    expect(await worker.execute(HANDOVER)).toEqual(TRANSPORT_FAILURE);
    expect(arrived).toEqual({ reserve_execution: 1, execution_state: 1, execute_call: 1 });
  });
});

describe("the adapter over in-process clients: routing, the readers' limits, and no throw", () => {
  function recording(answers: Partial<Record<string, string | Error>>): { client: WorkerClient; calls: { tool: string; args: Readonly<Record<string, unknown>> }[] } {
    const calls: { tool: string; args: Readonly<Record<string, unknown>> }[] = [];
    const never = async (): Promise<never> => Promise.reject(new Error("not an execution tool"));
    return {
      calls,
      client: {
        acceptTask: never,
        nextAction: never,
        supplyResult: never,
        getResult: never,
        callRaw: async (tool, args) => {
          calls.push({ tool, args });
          const answer = answers[tool];
          if (answer === undefined || answer instanceof Error) throw answer ?? new Error("no answer");
          return answer;
        },
      },
    };
  }
  const reserved = JSON.stringify({ ok: true, reservationId: "r".repeat(24), expiresAtMs: 5_000_000 });
  const running = JSON.stringify({ ok: true, state: "attached", handoverSha256: DIGEST, recordRetainUntilMs: 9_000_000 });

  it("`reserve_execution` goes through the standard client only; `execute_call` and `execution_state` through the large one only; the task id and secret are added to each", async () => {
    const standard = recording({ reserve_execution: reserved });
    const large = recording({ execute_call: running, execution_state: running });
    const worker = workerExecutionPortOf({ standard: standard.client, large: large.client }, TASK);
    expect(await worker.reserve(3)).toEqual({ ok: true, reservationId: "r".repeat(24), expiresAtMs: 5_000_000 });
    expect(await worker.execute({ ...HANDOVER, seq: 3 })).toMatchObject({ ok: true, state: "attached" });
    expect(await worker.state(3)).toMatchObject({ ok: true, state: "attached" });
    expect(standard.calls).toEqual([{ tool: "reserve_execution", args: { ...TASK, seq: 3 } }]);
    expect(large.calls.map((call) => call.tool)).toEqual(["execute_call", "execution_state"]);
    expect(large.calls[0]!.args).toEqual({ ...TASK, seq: 3, reservationId: HANDOVER.reservationId, grant: HANDOVER.grant, finalOrderB64: HANDOVER.finalOrderB64, target: HANDOVER.target, deadlines: HANDOVER.deadlines });
    expect(large.calls[1]!.args).toEqual({ ...TASK, seq: 3 });
  });

  it("the parse limits are the tools' own: 512 KiB exactly is read from the bundle tools and one byte more is not; 256 KiB for the reservation", async () => {
    const at = (tool: string, text: string): Promise<unknown> => {
      const standard = recording({ [tool]: text });
      const large = recording({ [tool]: text });
      const worker = workerExecutionPortOf({ standard: standard.client, large: large.client }, TASK);
      return tool === "reserve_execution" ? worker.reserve(1) : tool === "execute_call" ? worker.execute(HANDOVER) : worker.state(1);
    };
    for (const tool of ["execute_call", "execution_state"]) {
      expect(await at(tool, padded(running, MAX_WORKER_EXECUTION_RESPONSE_BYTES)), tool).toMatchObject({ ok: true, state: "attached" });
      expect(await at(tool, padded(running, MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1)), tool).toEqual(TRANSPORT_FAILURE);
    }
    expect(await at("reserve_execution", padded(reserved, MAX_WORKER_PAYLOAD_BYTES))).toMatchObject({ ok: true });
    expect(await at("reserve_execution", padded(reserved, MAX_WORKER_PAYLOAD_BYTES + 1))).toEqual(TRANSPORT_FAILURE);
    // A reservation answer of 350 KiB is refused although it would fit the other tools' limit.
    expect(await at("reserve_execution", padded(reserved, 350 * KIB))).toEqual(TRANSPORT_FAILURE);
  });

  it("never throws: a client without raw tool text, a call that throws, a duplicated key and a text that is not JSON are each a failed read", async () => {
    const noRaw: WorkerClient = { acceptTask: async () => ({}), nextAction: async () => ({}), supplyResult: async () => ({}), getResult: async () => ({}) };
    const absent = workerExecutionPortOf({ standard: noRaw, large: noRaw }, TASK);
    expect([await absent.reserve(1), await absent.state(1), await absent.execute(HANDOVER)]).toEqual([TRANSPORT_FAILURE, TRANSPORT_FAILURE, TRANSPORT_FAILURE]);
    for (const answer of [new Error("socket hang up"), "not json", '{"ok":false,"reason":"execution_not_found","reason":"executor_off"}']) {
      const client = recording({ reserve_execution: answer, execute_call: answer, execution_state: answer }).client;
      const worker = workerExecutionPortOf({ standard: client, large: client }, TASK);
      expect([await worker.reserve(1), await worker.state(1), await worker.execute(HANDOVER)]).toEqual([TRANSPORT_FAILURE, TRANSPORT_FAILURE, TRANSPORT_FAILURE]);
    }
  });
});

describe("a whole hire through `hireEns` over the real client stack, and its resume", () => {
  const NAME = "research.subetha-agents.eth";
  const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
  const DELIVERY_PIN = "de".repeat(32);
  /** A bundle that does not fit the 256 KiB client once it is base64 in a tool answer (about 270 KiB). */
  const BIG_BUNDLE = Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa", padding: "p".repeat(200 * KIB) }));
  const worlds: World[] = [];
  afterEach(async () => {
    for (const world of worlds.splice(0)) await world.cleanup();
  });

  it("both clients use the endpoint and the pin of the hire record; the bundle arrives through the 512 KiB client; a resumed run resolves nothing again", async () => {
    const world = newWorld();
    worlds.push(world);
    const clock: Clock = {
      get ms() {
        return world.clock;
      },
      set ms(value: number) {
        world.clock = value;
      },
      now: world.now,
    };
    world.router.tamperQuote = (quote) => {
      quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
    };
    const double = workerDouble(clock, { taskId: "task-1" });
    const witness = witnessDouble(clock, world.payer);

    // The hosted worker: the four hire tools scripted here, the three execution tools answered by the worker double.
    let accepted: AcceptTaskInputV2 | undefined;
    let acceptance = "";
    const supplied: Record<string, unknown>[] = [];
    handlers = {
      accept_task: async (args) => {
        accepted = args as unknown as AcceptTaskInputV2;
        acceptance = acceptanceTextV2(accepted.hire, accepted.task, { deliverySha256: DELIVERY_PIN, witnessOrigin: accepted.executor.witnessOrigin });
        return JSON.stringify({ accepted: true, signer: double.address, signature: await double.sign(acceptance) });
      },
      next_action: () => JSON.stringify(supplied.length === 0 ? { kind: "call", seq: 1, apiId: "eth-price" } : { kind: "done" }),
      supply_result: (args) => {
        if (!supplied.some((item) => item["seq"] === args["seq"])) supplied.push(args);
        return JSON.stringify({ ok: true });
      },
      get_result: async () => {
        const body = { taskId: "task-1", answer: "ETH is 3120.55 USDC.", claims: [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }] };
        const rows = supplied.map((item) => [item["seq"] as number, item["outcome"] as string, (item["callNumber"] as number | undefined) ?? null, (item["responseSha256"] as string | undefined) ?? null] as const);
        const text = answerTextV2({ acceptanceSha256: acceptanceSha256V2(acceptance), taskId: body.taskId, answerSha256: answerSha256(body.answer), claimsSha256: claimsSha256(body.claims), suppliedSha256: suppliedRowsSha256V2(rows) });
        return JSON.stringify({ ...body, signer: double.address, signature: await double.sign(text) });
      },
      reserve_execution: async (args) => JSON.stringify(await double.port.reserve(args["seq"] as number)),
      execution_state: async (args) => JSON.stringify(await double.port.state(args["seq"] as number)),
      execute_call: async (args) => {
        const answer = await double.port.execute({ seq: args["seq"], reservationId: args["reservationId"], grant: args["grant"], finalOrderB64: args["finalOrderB64"], target: args["target"], deadlines: args["deadlines"] } as never);
        if (answer.ok) {
          const paymentId = (args["grant"] as { paymentId: string }).paymentId;
          await double.finish(args["seq"] as number, BIG_BUNDLE, { acceptanceSha256: acceptanceSha256V2(acceptance) });
          witness.claim(paymentId, granteeClaim(witness.viewOf(paymentId)!.grantSha256, double.address, world.now(), "closed"));
          sessionRecorded(world.router, paymentId);
        }
        return JSON.stringify(answer);
      },
    };

    let resolutions = 0;
    let dnsLookups = 0;
    const snapshot: EnsSnapshot = { ensName: NAME, chainId: 11155111, address: double.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: ENDPOINT } };
    const resolve: EnsResolutionPort = async () => {
      resolutions += 1;
      return { ok: true, snapshot };
    };
    const connection: WorkerConnection = {
      pin: {
        resolve: async () => {
          dnsLookups += 1;
          return [{ address: "127.0.0.1", family: 4 }];
        },
        isForbidden: () => false,
      },
      fetch: { port, ca: tls.cert, onConnect: (remote) => destinations.push(remote) },
    };
    const oldTransportUses: string[] = [];
    const oldTransport = { kind: "witness", witnessOrigin: "https://old-witness.example", reserve: async () => (oldTransportUses.push("reserve"), { ok: false, reason: "old" }), start: async () => (oldTransportUses.push("start"), { outcome: "refused", reason: "old" }), collect: async () => (oldTransportUses.push("collect"), { earlyReason: "no_bundle" }) } as unknown as RequesterTransport;
    const run = (extra: { shouldStop?: () => boolean; onAccepted?: (valid: boolean) => void } = {}) =>
      hireEns(
        {
          router: world.router,
          lab: world.lab,
          transport: oldTransport,
          resolve,
          connection,
          now: world.now,
          sleep: world.sleep,
          ...workerExecutorHireDeps({ witness: witness.access, payerAddress: world.payer, deliveryPins: [DELIVERY_PIN], now: world.now, sleep: world.sleep, signText: async (text) => signPersonalWithKey(world.fundingKey, text) }),
          ...extra,
        },
        { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", name: NAME, requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
      );

    // Run 1 stops right after the acceptance.
    let stop = false;
    expect(await run({ shouldStop: () => stop, onAccepted: () => (stop = true) })).toEqual({ ok: false, reason: "requester_stopping" });
    expect(readHire(world.home)?.acceptance?.valid).toBe(true);
    expect({ resolutions, dnsLookups }).toEqual({ resolutions: 1, dnsLookups: 1 });
    expect(arrived).toEqual({ accept_task: 1 });
    expect({ ...world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });

    // Run 2: a new process would have new clients and a new transport; the record gives the endpoint and the pin.
    const before = initializations;
    const result = await run();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    // No second ENS resolution, no second DNS lookup, no second acceptance.
    expect({ resolutions, dnsLookups }).toEqual({ resolutions: 1, dnsLookups: 1 });
    expect(arrived["accept_task"]).toBe(1);
    // Two clients were connected in this run (one MCP initialization each), all to the recorded pin.
    expect(initializations - before).toBe(2);
    expect([...new Set(destinations)]).toEqual(["127.0.0.1"]);
    // The bundle answer was larger than the standard client's limit and arrived all the same.
    const bundle = readJson(path.join(callDirOf(world.home, 1), "bundle.json"), 512 * KIB);
    expect(bundle).toMatchObject({ proof: "aa" });
    expect(Buffer.from(BIG_BUNDLE.toString("base64")).length).toBeGreaterThan(MAX_WORKER_PAYLOAD_BYTES);
    expect(readJson(path.join(callDirOf(world.home, 1), "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
    expect({ ...world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect({ reserve: arrived["reserve_execution"], execute: arrived["execute_call"] }).toEqual({ reserve: 1, execute: 1 });
    expect(double.admitted).toBe(1);
    expect(oldTransportUses).toEqual([]);
    expect(supplied).toHaveLength(1);
    expect(supplied[0]).toMatchObject({ seq: 1, outcome: "verified", callNumber: 1 });
    expect(Object.keys(supplied[0]!).sort()).toEqual(["callNumber", "outcome", "responseSha256", "seq", "taskId", "taskSecret"]);
    // Both clients are closed when the hire ends: no connection to the worker stays open.
    const open = await new Promise<number>((done) => server.getConnections((_error, count) => done(count)));
    expect(open).toBe(0);
  });
});

describe("the two clients on error paths, and the per-home selector of the seam", () => {
  const NAME = "research.subetha-agents.eth";
  const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
  const DELIVERY_PIN = "de".repeat(32);
  const worlds: World[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const world of worlds.splice(0)) await world.cleanup();
  });

  /** Waits (bounded) until the server holds no connection, then answers how many it accepted and saw closed. */
  async function settledSockets(): Promise<{ opened: number; closed: number; open: number }> {
    let open = -1;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      open = await new Promise<number>((done) => server.getConnections((_error, count) => done(count)));
      if (open === 0 && sockets.opened === sockets.closed) break;
      await new Promise((done) => setTimeout(done, 10));
    }
    return { opened: sockets.opened, closed: sockets.closed, open };
  }

  /** A hosted worker that accepts in this mode and asks for one call; the execution tools go to the worker double. */
  function hosted(options: { readonly accept?: "v2" | "refuse" } = {}) {
    const world = newWorld();
    worlds.push(world);
    const clock: Clock = {
      get ms() {
        return world.clock;
      },
      set ms(value: number) {
        world.clock = value;
      },
      now: world.now,
    };
    world.router.tamperQuote = (quote) => {
      quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
    };
    const double = workerDouble(clock, { taskId: "task-1" });
    const witness = witnessDouble(clock, world.payer);
    const acceptedInputs: Record<string, unknown>[] = [];
    const supplied: Record<string, unknown>[] = [];
    let acceptance = "";
    handlers = {
      accept_task: async (args) => {
        acceptedInputs.push(args);
        if (options.accept === "refuse") return JSON.stringify({ accepted: false, reason: "not_now" });
        const input = args as unknown as AcceptTaskInputV2;
        acceptance = acceptanceTextV2(input.hire, input.task, { deliverySha256: DELIVERY_PIN, witnessOrigin: input.executor.witnessOrigin });
        return JSON.stringify({ accepted: true, signer: double.address, signature: await double.sign(acceptance) });
      },
      next_action: () => JSON.stringify(supplied.length === 0 ? { kind: "call", seq: 1, apiId: "eth-price" } : { kind: "done" }),
      supply_result: (args) => {
        if (!supplied.some((item) => item["seq"] === args["seq"])) supplied.push(args);
        return JSON.stringify({ ok: true });
      },
      get_result: async () => {
        const body = { taskId: "task-1", answer: "No answer.", claims: [] };
        const rows = supplied.map((item) => [item["seq"] as number, item["outcome"] as string, (item["callNumber"] as number | undefined) ?? null, (item["responseSha256"] as string | undefined) ?? null] as const);
        const text = answerTextV2({ acceptanceSha256: acceptanceSha256V2(acceptance), taskId: body.taskId, answerSha256: answerSha256(body.answer), claimsSha256: claimsSha256(body.claims), suppliedSha256: suppliedRowsSha256V2(rows) });
        return JSON.stringify({ ...body, signer: double.address, signature: await double.sign(text) });
      },
      reserve_execution: async (args) => JSON.stringify(await double.port.reserve(args["seq"] as number)),
      execution_state: async (args) => JSON.stringify(await double.port.state(args["seq"] as number)),
      execute_call: async (args) => JSON.stringify(await double.port.execute({ seq: args["seq"], reservationId: args["reservationId"], grant: args["grant"], finalOrderB64: args["finalOrderB64"], target: args["target"], deadlines: args["deadlines"] } as never)),
    };
    const snapshot: EnsSnapshot = { ensName: NAME, chainId: 11155111, address: double.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: ENDPOINT } };
    const resolve: EnsResolutionPort = async () => ({ ok: true, snapshot });
    const connection: WorkerConnection = { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port, ca: tls.cert } };
    const oldTransportUses: string[] = [];
    const oldTransport = { kind: "witness", witnessOrigin: "https://old-witness.example", reserve: async () => (oldTransportUses.push("reserve"), { ok: false, reason: "old" }), start: async () => (oldTransportUses.push("start"), { outcome: "refused", reason: "old" }), collect: async () => (oldTransportUses.push("collect"), { earlyReason: "no_bundle" }) } as unknown as RequesterTransport;
    const mode = workerExecutorHireDeps({ witness: witness.access, payerAddress: world.payer, deliveryPins: [DELIVERY_PIN], now: world.now, sleep: world.sleep, signText: async (text) => signPersonalWithKey(world.fundingKey, text) });
    const base = { router: world.router, lab: world.lab, transport: oldTransport, resolve, connection, now: world.now, sleep: world.sleep };
    const hireOptions = { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca" as const, name: NAME, requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 };
    return { world, double, witness, acceptedInputs, supplied, oldTransport, oldTransportUses, mode, base, hireOptions, resolve, connection, run: () => hireEns({ ...base, ...mode }, hireOptions) };
  }

  it("the worker cannot be reached at all: mode_unavailable, nothing spent, and every connection the two clients opened is closed", async () => {
    const bench = hosted();
    unavailable = () => true;
    const result = await bench.run();
    expect(result.ok && result.ended).toBe("mode_unavailable");
    expect(arrived).toEqual({});
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    const after = await settledSockets();
    expect(after.opened).toBeGreaterThan(0);
    expect({ open: after.open, leaked: after.opened - after.closed }).toEqual({ open: 0, leaked: 0 });
  });

  it("the 512 KiB client cannot initialize: nothing is handed over through the other client, the paid call ends not verified once, and no connection stays open", async () => {
    const bench = hosted();
    // The second initialization is the 512 KiB client's (it starts once the first client is connected).
    unavailable = (method, count) => method === "initialize" && count === 2;
    const result = await bench.run();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    // Neither bundle-returning tool ever arrived — in particular not through the standard client.
    expect(arrived["execute_call"]).toBeUndefined();
    expect(arrived["execution_state"]).toBeUndefined();
    expect(arrived["reserve_execution"]).toBe(1);
    expect(bench.double.received).toEqual([]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(bench.supplied.map((item) => item["outcome"])).toEqual(["not_verified"]);
    expect(bench.oldTransportUses).toEqual([]);
    const after = await settledSockets();
    expect({ open: after.open, leaked: after.opened - after.closed }).toEqual({ open: 0, leaked: 0 });
  });

  it("the hire throws in the middle of a call: both clients are closed all the same", async () => {
    const bench = hosted();
    class Interrupted extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"type":"call_reserved"')) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.run()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
    expect(initializations).toBe(2);
    expect({ ...bench.world.router.counts }).toMatchObject({ sign: 0, purchase: 0 });
    const after = await settledSockets();
    expect(after.opened).toBeGreaterThan(0);
    expect({ open: after.open, leaked: after.opened - after.closed }).toEqual({ open: 0, leaked: 0 });
  });

  it("the seam's selector decides alone: a home it answers `undefined` for runs in its own mode although the mode's members were also given for every home", async () => {
    for (const recorded of ["witness-executor", undefined] as const) {
      const bench = hosted({ accept: "refuse" });
      if (recorded !== undefined) writePrivateJson(path.join(bench.world.home, "mode.json"), { version: "subetha-task-mode-v1", mode: recorded });
      let asked = 0;
      const seam = ensHireSeam({ router: bench.world.router, lab: bench.world.lab, resolve: bench.resolve, connection: bench.connection, now: bench.world.now, sleep: bench.world.sleep, transportFor: () => bench.oldTransport, requester: bench.world.payer, ...bench.mode, workerExecutorFor: () => ((asked += 1), undefined) });
      const worker = await seam.resolve(NAME);
      if (!worker.ok) throw new Error(worker.reason);
      const before = initializations;
      const result = await seam.run({ home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: worker.worker, instruction: "Report the ETH reference price.", apis: [API] });
      // The ordinary hire ran: a v1 `accept_task` without targets, judged by the ordinary rule — not `mode_unavailable`.
      expect(result.ok && result.ended, String(recorded)).toBe("worker_not_authenticated");
      expect(asked, String(recorded)).toBe(1);
      expect(bench.acceptedInputs, String(recorded)).toHaveLength(1);
      expect(Object.keys(bench.acceptedInputs[0]!).sort(), String(recorded)).toEqual(["hire", "task", "taskSecret"]);
      expect(Object.keys(bench.acceptedInputs[0]!["task"] as object).sort(), String(recorded)).toEqual(["apis", "instruction", "maxCalls", "taskId"]);
      expect(JSON.stringify(bench.acceptedInputs[0]), String(recorded)).not.toContain(TARGET.host);
      // One client only: no 512 KiB client is opened for a hire of another mode.
      expect(initializations - before, String(recorded)).toBe(1);
      expect((readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>)["executor"], String(recorded)).toBeUndefined();
    }
    // And a home the selector answers for is hired in this mode.
    const bench = hosted({ accept: "refuse" });
    const seam = ensHireSeam({ router: bench.world.router, lab: bench.world.lab, resolve: bench.resolve, connection: bench.connection, now: bench.world.now, sleep: bench.world.sleep, transportFor: () => bench.oldTransport, requester: bench.world.payer, workerExecutorFor: () => bench.mode });
    const worker = await seam.resolve(NAME);
    if (!worker.ok) throw new Error(worker.reason);
    const result = await seam.run({ home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: worker.worker, instruction: "Report the ETH reference price.", apis: [API] });
    expect(result.ok && result.ended).toBe("mode_unavailable");
    expect(Object.keys(bench.acceptedInputs[0]!).sort()).toEqual(["executor", "hire", "task", "taskSecret"]);
  });
});

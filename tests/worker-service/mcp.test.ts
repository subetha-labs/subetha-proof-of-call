import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { pinHost, pinnedFetch } from "../../packages/identity/src/safe-fetch.js";
import { signerFromPrivateKey, verifyAcceptance, verifyAnswer } from "../../packages/identity/src/sign.js";
import { parseAcceptTaskOutput, parseNextAction, parseWorkerResult, sha256Hex, suppliedEntryOf, type HireBinding, type SupplyResultInput, type TaskBody } from "../../packages/protocol/src/witness.js";
import { quoteFirstValues, scriptedBrain } from "../../agents/worker/src/agent.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { createWorkerHttpServer, workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";

const signer = signerFromPrivateKey(generatePrivateKey());
const requester = privateKeyToAccount(generatePrivateKey()).address;
const NAME = "worker.example.eth";

let dir: string;
let store: TaskStore;
let service: WorkerService;
const closers: (() => Promise<void>)[] = [];

function setup(endpoint: string): void {
  store = new TaskStore(dir);
  store.open();
  service = new WorkerService({ store, signer, own: { endpoint, ensNames: [NAME] }, brainFor: (task) => scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes)), brainName: "scripted", limits: DEFAULT_LIMITS });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-worker-mcp-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  service.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function textOf(result: unknown): unknown {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0]!.text);
}

async function hireOverMcp(client: Client, endpoint: string): Promise<void> {
  const task: TaskBody = { taskId: "mcp-1", instruction: "Report the ETH price.", apis: [{ id: "eth-price", description: "ETH spot price" }], maxCalls: 1 };
  const hire: HireBinding = { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: NAME, ensBlock: "7000000", endpoint, requester, taskId: "mcp-1", mandateSha256: "1".repeat(64), nonce: "2".repeat(32), expiresAtMs: Date.now() + 600_000 };
  const taskSecret = "3".repeat(64);
  const accepted = parseAcceptTaskOutput(textOf(await client.callTool({ name: "accept_task", arguments: { hire, task, taskSecret } })));
  expect(accepted.ok && accepted.value.accepted).toBe(true);
  if (!accepted.ok || !accepted.value.accepted) return;
  const acceptance = await verifyAcceptance(hire, task, accepted.value.signature, signer.address, Date.now());
  expect(acceptance.valid).toBe(true);
  if (!acceptance.valid) return;

  let next = parseNextAction(textOf(await client.callTool({ name: "next_action", arguments: { taskId: "mcp-1", taskSecret } })));
  for (let tries = 0; next.ok && next.value.kind === "waiting" && tries < 100; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    next = parseNextAction(textOf(await client.callTool({ name: "next_action", arguments: { taskId: "mcp-1", taskSecret } })));
  }
  expect(next).toEqual({ ok: true, value: { kind: "call", seq: 1, apiId: "eth-price" } });
  const text = '{"price":"3120.55"}';
  const supply: SupplyResultInput = { taskId: "mcp-1", taskSecret, seq: 1, outcome: "verified", callNumber: 1, text, textSha256: sha256Hex(text) };
  expect(textOf(await client.callTool({ name: "supply_result", arguments: { ...supply } }))).toEqual({ ok: true, seq: 1 });
  const conflict = await client.callTool({ name: "supply_result", arguments: { ...supply, callNumber: 2 } });
  expect(conflict.isError).toBe(true);
  expect(textOf(conflict)).toEqual({ error: "supply_conflict" });
  await service.settled("mcp-1");
  const raw = textOf(await client.callTool({ name: "get_result", arguments: { taskId: "mcp-1", taskSecret } }));
  const result = parseWorkerResult(raw);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect((await verifyAnswer(acceptance.text, result.value, [suppliedEntryOf(supply)], signer.address)).valid).toBe(true);
  const unauthorized = await client.callTool({ name: "get_result", arguments: { taskId: "mcp-1", taskSecret: "4".repeat(64) } });
  expect(textOf(unauthorized)).toEqual({ error: "unauthorized" });
}

describe("worker MCP endpoint (K-1)", () => {
  it("serves the four tools over Streamable HTTP", async () => {
    const endpoint = "https://worker.example.org/mcp";
    setup(endpoint);
    let server: Server | undefined;
    // Port first, then the access list that names it.
    const probe = createWorkerHttpServer({ service, access: { hosts: [], origins: [] } });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    server = createWorkerHttpServer({ service, access: workerAccessOf(endpoint, port) });
    await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server!.close(() => resolve())));

    const client = new Client({ name: "test-requester", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    closers.push(() => client.close());
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(tools).toEqual(["accept_task", "get_result", "next_action", "supply_result"]);
    await hireOverMcp(client, endpoint);

    // A request through a name that is not the service's own is refused before any tool runs.
    const status = await new Promise<number>((resolve) => {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: "rebound.example", "content-type": "application/json" } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.end("{}");
    });
    expect(status).toBe(403);
  });

  it("a requester reaches it through the pinned TLS transport for initialization and every later exchange (AT-11)", async () => {
    const tls = makeTestCert();
    const endpoint = `https://${TEST_HOSTNAME}/mcp`;
    setup(endpoint);
    let lookups = 0;
    const pinned = await pinHost(TEST_HOSTNAME, {
      resolve: async () => {
        lookups += 1;
        return [{ address: "127.0.0.1", family: 4 }];
      },
      isForbidden: () => false,
    });
    if (!pinned.ok) throw new Error("pin");
    let port = 0;
    const https: HttpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => listener(request, response));
    let listener: ReturnType<typeof workerRequestListener> = (_request, response) => response.end();
    await new Promise<void>((resolve) => https.listen(0, "127.0.0.1", resolve));
    port = (https.address() as AddressInfo).port;
    listener = workerRequestListener({ service, access: workerAccessOf(endpoint, port, [`${TEST_HOSTNAME}:${port}`]) });
    closers.push(() => new Promise((resolve) => https.close(() => resolve())));

    const destinations: string[] = [];
    const fetch = pinnedFetch(pinned.pin, { port, ca: tls.cert, onConnect: (remote) => destinations.push(remote) });
    const client = new Client({ name: "test-requester", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`https://${TEST_HOSTNAME}:${port}/mcp`), { fetch }));
    closers.push(() => client.close());
    await hireOverMcp(client, endpoint);
    expect(lookups).toBe(1);
    expect(destinations.length).toBeGreaterThan(4);
    expect(new Set(destinations)).toEqual(new Set(["127.0.0.1"]));
  });
});

/**
 * The worker service's MCP endpoint (specs/witness-design.md section 9, requirements K-1): four tools over
 * Streamable HTTP, stateless (one JSON response per request), every call initiated by the requester. Host and Origin
 * are checked as in `live/src/mcp.ts`: a request that reached this service through a name that is not its own is
 * refused before any tool runs.
 *
 * Tool names, descriptions and schemas are fixed text. Payloads are parsed strictly by the protocol parsers
 * (`packages/protocol/src/witness.ts`) after the schema check; results are JSON text, errors a fixed code.
 */
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

import { MAX_WORKER_PAYLOAD_BYTES, parseJsonBody } from "../../../packages/protocol/src/witness.js";
import type { ToolAnswer, WorkerService } from "./service.js";

export const WORKER_MCP_INSTRUCTIONS =
  "SubEtha Proof of Call worker service. A requester hires this worker: accept_task (signed acceptance), then next_action / supply_result until next_action says done, then get_result (signed answer). " +
  "The worker never pays and holds no payment credential: every paid call is made, paid and verified by the requester.";

export interface WorkerAccess {
  /** Lower-case `host[:port]` values accepted in the Host header. */
  readonly hosts: readonly string[];
  /** Lower-case origins accepted in an Origin header. */
  readonly origins: readonly string[];
}

/** The service's own names: its public endpoint's host, and the loopback names of its listening port. */
export function workerAccessOf(endpoint: string, listeningPort: number, extraHosts: readonly string[] = []): WorkerAccess {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  const add = (origin: string): void => {
    const url = new URL(origin);
    hosts.add(url.host.toLowerCase());
    origins.add(`${url.protocol}//${url.host.toLowerCase()}`);
  };
  add(new URL(endpoint).origin);
  for (const name of ["127.0.0.1", "localhost", "[::1]"]) add(`http://${name}:${listeningPort}`);
  for (const host of extraHosts) add(`https://${host}`);
  return { hosts: [...hosts], origins: [...origins] };
}

export function accessRefusal(headers: IncomingMessage["headers"], access: WorkerAccess): "host_not_allowed" | "origin_not_allowed" | undefined {
  const host = typeof headers.host === "string" ? headers.host.trim().toLowerCase() : "";
  if (host === "" || !access.hosts.includes(host)) return "host_not_allowed";
  const origin = headers.origin;
  if (origin === undefined) return undefined;
  if (typeof origin !== "string" || !access.origins.includes(origin.trim().toLowerCase())) return "origin_not_allowed";
  return undefined;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function resultOf<T>(answer: ToolAnswer<T>): ToolResult {
  if (answer.ok) return { content: [{ type: "text", text: JSON.stringify(answer.value) }] };
  return { content: [{ type: "text", text: JSON.stringify({ error: answer.error }) }], isError: true };
}

const TASK_ID = z.string().max(64).describe("The taskId of the accepted task.");
const TASK_SECRET = z.string().max(64).describe("The task secret the requester sent with accept_task (64 hex).");

function serverFor(service: WorkerService): McpServer {
  const server = new McpServer({ name: "subetha-proof-of-call-worker", version: "1.0.0" }, { instructions: WORKER_MCP_INSTRUCTIONS });
  server.registerTool(
    "accept_task",
    {
      title: "Accept a task",
      description:
        "Offer this worker a task under a hire binding (protocol subetha-hire-v1). Returns { accepted: true, signer, signature } with an EIP-191 signature over the acceptance text, or { accepted: false, reason }. Repeating the identical input returns the same stored acceptance; a different input for the same taskId is refused (task_conflict).",
      inputSchema: {
        hire: z.record(z.string(), z.unknown()).describe("The hire binding: protocol, ensChainId, ensName, ensBlock, endpoint, requester, taskId, mandateSha256, nonce, expiresAtMs."),
        task: z.record(z.string(), z.unknown()).describe("The task body: taskId, instruction, apis [{ id, description }], maxCalls."),
        taskSecret: z.string().max(64).describe("32 random bytes, lowercase hex, chosen by the requester; required by every later call."),
        delegated: z.record(z.string(), z.unknown()).optional().describe("Delegated mode only: the delegated terms (subetha-delegated-terms-v1). Absent on the default path."),
      },
    },
    async ({ hire, task, taskSecret, delegated }) => {
      // The member is passed only when sent, so the default path's input is exactly `{hire, task, taskSecret}`.
      const output = await service.acceptTask(delegated === undefined ? { hire, task, taskSecret } : { hire, task, taskSecret, delegated });
      return { content: [{ type: "text" as const, text: JSON.stringify(output) }], ...(output.accepted ? {} : { isError: true }) };
    },
  );
  server.registerTool(
    "next_action",
    {
      title: "What the worker asks for next",
      description:
        'Returns { kind: "call", seq, apiId } (the worker asks the requester to pay for one call; returned again until supply_result answers it), { kind: "waiting", retryAfterMs }, or { kind: "done" } (call get_result). Delegated mode only: { kind: "hire", seq, ensName, instruction, apiIds, budget, maxDepth } (the worker asks the requester to hire a sub-worker; a request, never an authorization).',
      inputSchema: { taskId: TASK_ID, taskSecret: TASK_SECRET },
    },
    async ({ taskId, taskSecret }) => resultOf(service.nextAction(taskId, taskSecret)),
  );
  server.registerTool(
    "supply_result",
    {
      title: "Supply the result of one requested call",
      description:
        "The requester's answer to the request with this seq: outcome verified (with callNumber, text and textSha256), not_verified (callNumber, reason), refused or failed (reason). Repeating an identical payload is accepted; a conflicting one is refused (supply_conflict); an unknown or future seq is refused (seq_unknown).",
      inputSchema: {
        taskId: TASK_ID,
        taskSecret: TASK_SECRET,
        seq: z.number().describe("The seq of the request being answered."),
        outcome: z.string().max(16).describe("verified, not_verified, refused or failed."),
        callNumber: z.number().optional().describe("The requester's call number, when a call was made."),
        text: z.string().max(4000).optional().describe("The exact sanitized text supplied (response, or explanation)."),
        textSha256: z.string().max(64).optional().describe("sha256 of text, lowercase hex."),
        reason: z.string().max(120).optional().describe("A reason code."),
        child: z.record(z.string(), z.unknown()).optional().describe("Delegated mode, outcome child_result only: the child-result payload (subetha-child-result-v1)."),
        childSha256: z.string().max(64).optional().describe("Delegated mode, outcome child_result only: sha256 of the child result's canonical JSON."),
      },
    },
    async (args) => {
      const payload: Record<string, unknown> = {};
      for (const key of ["taskId", "taskSecret", "seq", "outcome", "callNumber", "text", "textSha256", "reason", "child", "childSha256"] as const) if (args[key] !== undefined) payload[key] = args[key];
      return resultOf(await service.supplyResult(payload));
    },
  );
  server.registerTool(
    "get_result",
    {
      title: "Get the signed result",
      description:
        'Returns { kind: "waiting", retryAfterMs } until the task is done, then the signed result { taskId, answer, claims, signer, signature }, unchanged on every later call. The signature is EIP-191 over the answer text, which binds the acceptance, the answer, the claims and every result the requester supplied.',
      inputSchema: { taskId: TASK_ID, taskSecret: TASK_SECRET },
    },
    async ({ taskId, taskSecret }) => resultOf(service.getResult(taskId, taskSecret)),
  );
  return server;
}

/** Handles one `POST /mcp`. `body` is the parsed JSON-RPC message; the caller has already applied `accessRefusal`. */
export async function handleWorkerMcp(request: IncomingMessage, response: ServerResponse, body: unknown, deps: { readonly service: WorkerService; readonly access: WorkerAccess }): Promise<void> {
  const server = serverFor(deps.service);
  // Stateless mode is `sessionIdGenerator: undefined`; its type does not allow an explicit `undefined` under
  // `exactOptionalPropertyTypes`, hence the cast. The SDK's DNS-rebinding protection is on with the same lists.
  const options = { sessionIdGenerator: undefined, enableJsonResponse: true, enableDnsRebindingProtection: true, allowedHosts: [...deps.access.hosts], allowedOrigins: [...deps.access.origins] } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0];
  const transport = new StreamableHTTPServerTransport(options);
  response.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

function refuse(response: ServerResponse, status: number, code: string): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ error: code }));
}

/** The request listener: `POST /mcp` only, Host/Origin checked, body at most 256 KiB of strict JSON. */
export function workerRequestListener(deps: { readonly service: WorkerService; readonly access: WorkerAccess }): RequestListener {
  return (request, response) => {
    const url = (request.url ?? "").split("?")[0];
    if (url !== "/mcp") return refuse(response, 404, "not_found");
    const refusal = accessRefusal(request.headers, deps.access);
    if (refusal !== undefined) return refuse(response, 403, refusal);
    if (request.method !== "POST") return refuse(response, 405, "method_not_allowed");
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_WORKER_PAYLOAD_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) return refuse(response, 413, "body_too_large");
      const parsed = parseJsonBody(Buffer.concat(chunks), MAX_WORKER_PAYLOAD_BYTES);
      if (!parsed.ok) return refuse(response, 400, parsed.reason);
      handleWorkerMcp(request, response, parsed.value, deps).catch(() => refuse(response, 500, "internal_error"));
    });
    request.on("error", () => refuse(response, 400, "request_error"));
  };
}

/** A plain HTTP server for the listener (TLS is terminated in front of it, e.g. by Caddy, for the https endpoint). */
export function createWorkerHttpServer(deps: { readonly service: WorkerService; readonly access: WorkerAccess }): Server {
  return createServer(workerRequestListener(deps));
}

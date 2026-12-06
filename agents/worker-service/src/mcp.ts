/**
 * The worker service's MCP endpoint (specs/witness-design.md section 9, requirements K-1): four tools over
 * Streamable HTTP, stateless (one JSON response per request), every call initiated by the requester. Host and Origin
 * are checked as in `live/src/mcp.ts`: a request that reached this service through a name that is not its own is
 * refused before any tool runs.
 *
 * Tool names, descriptions and schemas are fixed text. Payloads are parsed strictly by the protocol parsers
 * (`packages/protocol/src/witness.ts`) after the schema check; results are JSON text, errors a fixed code.
 *
 * A service with a worker-executor executor (specs/worker-executor-design.md 3.5) also serves `reserve_execution`,
 * `execute_call` and `execution_state`, and its `accept_task` / `supply_result` schemas gain the optional `executor` /
 * `responseSha256` members. Without one, the four tools, their schemas and the instructions are exactly as before.
 */
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

import { MAX_WORKER_PAYLOAD_BYTES, parseJsonBody } from "../../../packages/protocol/src/witness.js";
import { MAX_WORKER_EXECUTION_RESPONSE_BYTES, WORKER_EXECUTOR_TOOLS, workerInstructionsExecutor } from "../../../packages/protocol/src/execution-grant.js";
import type { ExecutorToolAnswer, ToolAnswer, WorkerService } from "./service.js";

export const WORKER_MCP_INSTRUCTIONS =
  "SubEtha Proof of Call worker service. A requester hires this worker: accept_task (signed acceptance), then next_action / supply_result until next_action says done, then get_result (signed answer). " +
  "The worker never pays and holds no payment credential: every paid call is made, paid and verified by the requester.";

/**
 * The instructions of a worker whose executor is switched on (`WORKER_EXECUTOR=1`; design 11.3, WD-4): the service's
 * own text first — the no-credential statement kept true by limiting it to the other modes — then the protocol's
 * worker-executor text with the published bounds. With the switch off: `WORKER_MCP_INSTRUCTIONS`, unchanged.
 */
export const WORKER_MCP_INSTRUCTIONS_EXECUTOR =
  "SubEtha Proof of Call worker service. A requester hires this worker: accept_task (signed acceptance), then next_action / supply_result until next_action says done, then get_result (signed answer); in a worker-executor hire, reserve_execution, execute_call and execution_state for each call. " +
  "The worker never pays. Outside worker-executor hires it holds no payment credential: every paid call is made, paid and verified by the requester. " +
  workerInstructionsExecutor();

export function workerMcpInstructions(executorOn: boolean): string {
  return executorOn ? WORKER_MCP_INSTRUCTIONS_EXECUTOR : WORKER_MCP_INSTRUCTIONS;
}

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

/**
 * A worker-executor tool's result (design 3.5): the JSON of the executor's answer — a refusal `{ ok: false, reason }`
 * is an error result — or the existing tools' `{ error }` for an unknown task, a wrong secret or an unavailable
 * service. An answer over the tool's response limit is never sent: `response_too_large` instead.
 */
export function executorResultOf<T extends { readonly ok: boolean }>(answer: ExecutorToolAnswer<T>, maxBytes: number): ToolResult {
  if (!answer.ok) return { content: [{ type: "text", text: JSON.stringify({ error: answer.error }) }], isError: true };
  const text = JSON.stringify(answer.value);
  if (Buffer.byteLength(text, "utf8") > maxBytes) return { content: [{ type: "text", text: JSON.stringify({ error: "response_too_large" }) }], isError: true };
  return { content: [{ type: "text", text }], ...(answer.value.ok ? {} : { isError: true }) };
}

/**
 * The input schema of the three worker-executor tools: documentation only. Every member is `unknown` and unknown
 * members are KEPT, so the SDK's argument schema neither refuses nor strips any object argument (arguments that are
 * not a JSON object still fail the SDK's JSON-RPC/MCP envelope validation, alike for every task): the executor authenticates the bounded identity
 * envelope first (one answer for every unauthenticated request, malformed ones included) and then applies the strict
 * protocol parser to exactly what was sent.
 */
function looseInput(members: Record<string, string>): z.ZodType {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, description] of Object.entries(members)) shape[name] = z.unknown().optional().describe(description);
  return z.looseObject(shape);
}
const TASK_ID_DOC = "The taskId of the accepted task.";
const TASK_SECRET_DOC = "The task secret the requester sent with accept_task (64 hex).";
const SEQ_DOC = "The seq of the worker's published call request.";

function serverFor(service: WorkerService): McpServer {
  const executor = service.executor;
  const server = new McpServer({ name: "subetha-proof-of-call-worker", version: "1.0.0" }, { instructions: workerMcpInstructions(executor?.config.on === true) });
  // Without an executor every schema is byte for byte the existing one; the executor members exist only with one.
  const acceptExecutorMember =
    executor === undefined
      ? {}
      : { executor: z.record(z.string(), z.unknown()).optional().describe('Worker-executor mode only: { mode: "worker-executor", witnessOrigin }. With it, task is the v2 body (version subetha-task-body-v2, apis [{ id, description, target }]) and the acceptance is v2.') };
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
        ...acceptExecutorMember,
      },
    },
    async (args: Record<string, unknown>) => {
      const { hire, task, taskSecret, delegated } = args;
      const executorMember = args["executor"];
      // The members are passed only when sent, so the default path's input is exactly `{hire, task, taskSecret}`.
      const input: Record<string, unknown> = { hire, task, taskSecret };
      if (delegated !== undefined) input["delegated"] = delegated;
      if (executorMember !== undefined) input["executor"] = executorMember;
      const output = await service.acceptTask(input);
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
        ...(executor === undefined ? {} : { responseSha256: z.string().max(64).optional().describe("Worker-executor mode, outcome verified only: sha256 of the exact response body bytes the requester decrypted (supply v2: no text).") }),
      },
    },
    async (args) => {
      const payload: Record<string, unknown> = {};
      for (const key of ["taskId", "taskSecret", "seq", "outcome", "callNumber", "text", "textSha256", "reason", "child", "childSha256"] as const) if (args[key] !== undefined) payload[key] = args[key];
      const responseSha256 = (args as { responseSha256?: unknown }).responseSha256;
      if (responseSha256 !== undefined) payload["responseSha256"] = responseSha256;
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
  if (executor !== undefined) registerExecutorTools(server, service);
  return server;
}

/**
 * The three worker-executor tools (design 3.5), served only by a service with an executor. Arguments are passed to the
 * strict protocol parsers as sent and are never logged. `execute_call` and `execution_state` may carry a bundle: their
 * answers are limited to `MAX_WORKER_EXECUTION_RESPONSE_BYTES` (512 KiB); `reserve_execution` keeps
 * `MAX_WORKER_PAYLOAD_BYTES` (256 KiB). Requests keep the 256 KiB limit of every tool.
 */
function registerExecutorTools(server: McpServer, service: WorkerService): void {
  const identity = { taskId: TASK_ID_DOC, taskSecret: TASK_SECRET_DOC, seq: SEQ_DOC };
  server.registerTool(
    WORKER_EXECUTOR_TOOLS.reserve,
    {
      title: "Reserve this worker's executor for one call",
      description:
        "Worker-executor mode: reserves the worker's one executor slot for (taskId, seq) before the requester buys. Returns { ok: true, reservationId, expiresAtMs } — the same id and expiry while it is live, never renewed — or { ok: false, reason[, retryAfterMs] } (no_capacity, executor_off, seq_not_current, reservation_consumed, reservation_expired).",
      inputSchema: looseInput(identity),
    },
    async (args: unknown) => executorResultOf(service.reserveExecution(args), MAX_WORKER_PAYLOAD_BYTES),
  );
  server.registerTool(
    WORKER_EXECUTOR_TOOLS.execute,
    {
      title: "Hand over one paid call",
      description:
        "Worker-executor mode: the requester hands over the reservation, its signed execution grant, the canonical final order (base64) and the call's deadlines. The worker validates all of it before anything is launched; the answer is the execution's state { ok: true, state, handoverSha256, recordRetainUntilMs, ... } or a refusal { ok: false, reason }. An identical replay returns the current state and launches nothing.",
      inputSchema: looseInput({
        ...identity,
        reservationId: "The reservationId of reserve_execution.",
        grant: "The execution grant (subetha-execution-grant-v1), signed by the hire's requester.",
        finalOrderB64: "The canonical final-order bytes, standard base64.",
        target: "{ host, port: 443, path, method: GET } — must equal the target this worker accepted for the API.",
        deadlines: "{ credentialExpiresAt, sessionBy }, ms since epoch.",
      }),
    },
    async (args: unknown) => executorResultOf(await service.executeCall(args), MAX_WORKER_EXECUTION_RESPONSE_BYTES),
  );
  server.registerTool(
    WORKER_EXECUTOR_TOOLS.state,
    {
      title: "The state of one handed-over call",
      description:
        "Worker-executor mode: { ok: true, state, handoverSha256, recordRetainUntilMs, bundle?, statement?, failure? } — the bundle (base64) while it is retained, the worker's signed execution statement once the call is bundle_ready or failed — or { ok: false, reason } (execution_not_found).",
      inputSchema: looseInput(identity),
    },
    async (args: unknown) => executorResultOf(service.executionState(args), MAX_WORKER_EXECUTION_RESPONSE_BYTES),
  );
}

/**
 * Design 7.5's health answer, served at `GET /health` (Host/Origin checked like `/mcp`) only by a service with an
 * executor: `{ "executor": "off" | "ready" | "paused" | "drained" }` and nothing else — no task, key, path or reason.
 */
export function workerHealthBody(service: WorkerService): string | undefined {
  const executor = service.executor;
  return executor === undefined ? undefined : JSON.stringify({ executor: executor.health() });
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
    if (url === "/health" && deps.service.executor !== undefined) {
      const denied = accessRefusal(request.headers, deps.access);
      if (denied !== undefined) return refuse(response, 403, denied);
      if (request.method !== "GET") return refuse(response, 405, "method_not_allowed");
      // Computed only after the access and method checks.
      const health = workerHealthBody(deps.service);
      if (health === undefined) return refuse(response, 404, "not_found");
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(health);
      return;
    }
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

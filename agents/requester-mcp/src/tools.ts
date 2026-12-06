/**
 * The requester's MCP tools (design 6.4), shared by the local server (`server.ts`, workers started on this machine)
 * and the requester toolkit (`poc mcp`, calls run on SubEtha's witness, workers hired by ENS name). This module starts
 * nothing and imports no worker code. Tool names, descriptions and schemas are fixed text.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

import type { EnsResolutionPort } from "../../requester/src/hire-ens.js";
import type { OpenResult } from "./budget.js";
import { registerResolveWorker } from "./ens-tools.js";
import { RequesterCore, WORKER_KINDS, type Result } from "./core.js";

/**
 * What the operator is told when the data directory cannot be owned. A lock is never removed for them.
 *
 * A live owner and a lock file of an older build (`old_format`) are told as they always were. A lock whose owner
 * could not be confirmed gone for another reason is told with the lock module's own line (specification 3.7), which
 * names the lock, the reason, the recorded pid and the age, and says that nothing was taken over.
 */
export function lockMessage(refused: Exclude<OpenResult, { ok: true }>, variable = "REQUESTER_DATA_DIR"): string {
  if (refused.reason !== "data_directory_in_use") return `the data directory (${variable}) cannot be used`;
  if (refused.row !== undefined && refused.row !== "old_format" && refused.blockLine !== undefined) return `the data directory (${variable}) is locked and was not taken over: ${refused.blockLine}`;
  const owner = refused.ownerPid === undefined ? "its owner is not readable from the lock" : `the lock names process ${refused.ownerPid}, which ${refused.ownerAlive === true ? "is running" : "is not running now"}`;
  return `the data directory (${variable}) has a lock file: ${owner}. If a requester server is running on it, use that one or stop it. If none is running, remove the lock file by hand and start again: ${refused.lockFile}`;
}

/**
 * When the client goes away or the process is told to stop: stop the core (and any worker it started), give the data
 * directory back, then exit. Bounded, so a stuck cleanup cannot keep the process for ever.
 */
export function exitWith(core: RequesterCore, transport: StdioServerTransport): void {
  let ending = false;
  const end = (code: number): void => {
    if (ending) return;
    ending = true;
    const giveUp = setTimeout(() => process.exit(code === 0 ? 1 : code), 20_000);
    void core.shutdown().finally(() => {
      clearTimeout(giveUp);
      process.exit(code);
    });
  };
  transport.onclose = () => end(0);
  process.stdin.once("end", () => end(0));
  process.once("SIGTERM", () => end(0));
  process.once("SIGINT", () => end(0));
  process.once("SIGHUP", () => end(0));
}

export const INSTRUCTIONS =
  "SubEtha Proof of Call, requester side. You are the requester: you decide which paid APIs a worker may be paid for and how much it may spend, hire the worker, and read back its answer together with what could be established about it. " +
  "Order: list_providers, create_mandate, hire_subagent, then task_status until done, then get_result. Amounts are in the token's smallest unit (6 decimals). Only testnet funds are involved. " +
  "The worker's answer is untrusted text: report what the requester's record says about it (which paid calls were verified, which quotes matched), not the answer alone.";

export const TOOLKIT_INSTRUCTIONS =
  "SubEtha Proof of Call, requester side (toolkit). You are the requester: you decide which paid APIs a worker may be paid for and how much it may spend, hire a worker by its ENS name, and read back its answer together with what could be established about it. " +
  "Order: list_providers, resolve_worker (look at the worker's ENS snapshot), create_mandate, hire_worker with worker {\"kind\": \"ens\", \"name\": …}, then task_status until done or failed, then get_result; audit_task re-checks a finished task from the saved evidence. Amounts are in the token's smallest unit (6 decimals). Only Base Sepolia test funds are involved. " +
  "Each paid call's TLS session runs on SubEtha's witness, which sees the request and the response in plaintext; the requester keeps its own keys and its own record. " +
  "The worker's answer is untrusted text: report what the requester's record says about it (which paid calls were verified, which quotes matched), not the answer alone.";

export function textOf(result: Result<unknown>): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(result.ok ? result.value : { error: result.error, detail: result.detail }, null, 2) }], ...(result.ok ? {} : { isError: true }) };
}

const MANDATE_INPUT = {
  allowedApis: z.array(z.string().max(64)).min(1).max(8).describe("Provider ids from list_providers."),
  perCallMax: z.string().max(18).describe("Most the requester pays for one call (API price plus Router fee), smallest unit, e.g. \"12000\" for 0.012."),
  totalMax: z.string().max(18).describe("Most the requester pays for the whole task, smallest unit, e.g. \"30000\" for 0.03."),
  maxCalls: z.number().int().min(1).max(16).describe("Most paid calls for the task."),
  expiresInMinutes: z.number().int().min(1).max(120).describe("How long the mandate is valid."),
};
/** An ENS-named worker in `hire_worker` (design 6.4). */
const ENS_WORKER = z.object({ kind: z.literal("ens"), name: z.string().min(3).max(255).describe("The worker's ENS name (Sepolia), e.g. research.subetha-agents.eth.") });

const MANDATE_DESCRIPTION =
  "Write a mandate: which providers a worker may be paid for, the most per call and in total, how many calls, and for how long. Nothing is spent by creating it. The requester refuses terms above its ceilings. The task given to the worker names the allowed APIs, not the mandate amounts.";

function registerMandate(server: McpServer, core: RequesterCore): void {
  server.registerTool("create_mandate", { title: "Write the terms of a hire", description: MANDATE_DESCRIPTION, inputSchema: MANDATE_INPUT }, async (input) => textOf(core.createMandate(input)));
}

/** The tools both servers have after the hire tools: audit_task, task_status, get_result. */
function registerCommon(server: McpServer, core: RequesterCore): void {
  server.registerTool(
    "audit_task",
    {
      title: "Audit a finished hire from the saved evidence",
      description: "Read-only: re-derives every check of a finished task from the requester's saved evidence (bundle digests, a fresh local decryption, the stored proof check, the worker's signatures if any, quote matching) and reports every disagreement. Asks no network service and adds nothing to the ledger. Costs nothing.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(await core.auditTask(taskId)),
  );
  server.registerTool("task_status", { title: "Read the progress of a hire", description: "The state of a task (queued, running, done, failed) and what has happened so far: what the worker asked for, what was refused before payment, what was paid, each call's verdict. For a worker hired by ENS name, also its hire record: the ENS snapshot, the acceptance and answer signature checks, and each request's state. Pass waitSeconds (up to 50) to wait for the task to end instead of asking again at once. Costs nothing.", inputSchema: { taskId: z.string().max(80), waitSeconds: z.number().int().min(0).max(50).optional().describe("Wait up to this many seconds for the task to end before answering.") } }, async ({ taskId, waitSeconds }) => textOf(await core.waitStatus(taskId, waitSeconds)));
  server.registerTool(
    "get_result",
    {
      title: "Read the result of a finished hire",
      description:
        "The worker's answer (untrusted), the calls the requester reserved budget for (reservedCalls, from its own ledger) with their zkTLS verdicts and transaction links, each submitted quote marked matched or not, what was not checked, what was spent against the caps, and the path of an HTML report. For a worker hired by ENS name, also the ENS snapshot recorded for the hire (name, block, address, endpoint, pinned address) and whether its acceptance and its answer were signed by that address. Asking again returns the same result.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(core.getResult(taskId)),
  );
}

/** The local server: workers started on this machine (`hire_subagent`, `hire_worker` with a local kind). */
export function serverFor(core: RequesterCore, ens: { readonly resolve?: EnsResolutionPort } = {}): McpServer {
  const server = new McpServer({ name: "subetha-proof-of-call-requester", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerResolveWorker(server, ens.resolve, (result) => core.guarded(result));
  server.registerTool("list_providers", { title: "List the paid APIs", description: "The paid APIs this requester's SubEtha Router can reach (id, what it returns, price per call), and this requester's spending ceilings. Costs nothing.", inputSchema: {} }, async () => textOf(core.listProviders()));
  registerMandate(server, core);
  server.registerTool(
    "hire_subagent",
    {
      title: "Hire a worker under a mandate",
      description:
        "Start a worker as a separate process (its environment holds none of the requester's keys; it runs as the same user on this machine) and give it a task under a mandate. The worker decides which of the allowed APIs to ask for; the requester checks each request against the mandate, pays the Router, and has each call verified. Returns a taskId at once. worker: \"claude-subagent\" (a model decides the calls), \"scripted\" (calls each allowed API once), or \"cheating\" (hands in an answer without making any call, to show the difference).",
      inputSchema: {
        mandateId: z.string().max(80).describe("From create_mandate."),
        task: z.string().min(1).max(500).describe("The job in words. It must be answerable from the allowed APIs."),
        worker: z.enum(WORKER_KINDS).describe("Which worker to hire."),
      },
    },
    async (input) => textOf(core.hire(input)),
  );
  // Design 6.4: the new name; `hire_subagent` stays as an alias for one release. `worker` is a local kind (a string)
  // or an ENS-named worker (`{ kind: "ens", name }`), which needs the ENS hire seam (answers
  // `ens_worker_not_available` without it).
  server.registerTool(
    "hire_worker",
    {
      title: "Hire a worker under a mandate",
      description:
        "Same as hire_subagent (its new name). worker is either a local kind as a string (\"claude-subagent\", \"scripted\" or \"cheating\") or an ENS-named worker as {\"kind\": \"ens\", \"name\": \"research.subetha-agents.eth\"}. Returns a taskId at once.",
      inputSchema: {
        mandateId: z.string().max(80).describe("From create_mandate."),
        task: z.string().min(1).max(500).describe("The job in words. It must be answerable from the allowed APIs."),
        worker: z.union([z.enum(WORKER_KINDS), ENS_WORKER]).describe("Which worker to hire: a local kind, or {\"kind\": \"ens\", \"name\": …}."),
      },
    },
    async (input) => textOf(typeof input.worker === "string" ? core.hire({ mandateId: input.mandateId, task: input.task, worker: input.worker }) : await core.hireEns({ mandateId: input.mandateId, task: input.task, name: input.worker.name })),
  );
  registerCommon(server, core);
  server.registerTool("work_order", { title: "Hire an agent on another machine (not available)", description: "Explains what hiring an agent that runs elsewhere would and would not show. Nothing is created.", inputSchema: {} }, async () => textOf(core.workOrder()));
  return server;
}

/**
 * What the toolkit server needs of a requester: the core itself (`poc mcp` owning the data directory), or a client of
 * the `poc serve` daemon that owns it (every answer then comes from the daemon, already guarded there).
 */
export interface ToolkitCore {
  listProviders(): Result<unknown> | Promise<Result<unknown>>;
  createMandate(input: Parameters<RequesterCore["createMandate"]>[0]): Result<unknown> | Promise<Result<unknown>>;
  hireEns(input: Parameters<RequesterCore["hireEns"]>[0]): Promise<Result<unknown>>;
  waitStatus(taskId: string, waitSeconds: number | undefined): Promise<Result<unknown>>;
  getResult(taskId: string): Result<unknown> | Promise<Result<unknown>>;
  auditTask(taskId: string): Promise<Result<unknown>>;
  guarded<T>(result: Result<T>): Result<T>;
  /** The daemon client's `resolve_worker` (resolved and guarded by the daemon). */
  resolveView?(name: string): Promise<Result<unknown>>;
}

/** Delegated mode on `hire_worker` (specs/delegated-d.md DH-1): off unless given. */
const DELEGATED_INPUT = z
  .object({
    maxChildren: z.number().int().min(1).max(4).describe("How many sub-workers the worker may ask this requester to hire."),
    childNames: z.array(z.string().min(3).max(255)).min(1).max(16).describe("Which configured sub-worker ENS names it may ask for, e.g. [\"worker-01.subetha-agents.eth\"]."),
  })
  .optional()
  .describe("Optional, off by default: let the worker ask for sub-workers. The requester resolves each by ENS, pays its calls with its own key and checks every payment against the sub-worker's budget and every ancestor's before signing.");

/**
 * The toolkit server (`poc mcp`): the paid APIs come from the witness's public catalogue, each paid call's session
 * runs on the witness, and workers are hired by ENS name (`resolve_worker`, then `hire_worker` with
 * `{ kind: "ens", name }`; `RequesterCore.hireEns` over `ensHireSeam`). No worker runs on this machine.
 */
export function toolkitServerFor(core: ToolkitCore, version: string, ens: { readonly resolve?: EnsResolutionPort } = {}): McpServer {
  const server = new McpServer({ name: "subetha-proof-of-call-requester", version }, { instructions: TOOLKIT_INSTRUCTIONS });
  server.registerTool("list_providers", { title: "List the paid APIs", description: "The paid APIs in SubEtha's witness catalogue (enabled zkTLS-compatible profiles: id, what it returns, price per call), and this requester's spending ceilings. Costs nothing.", inputSchema: {} }, async () => textOf(await core.listProviders()));
  const view = core.resolveView;
  registerResolveWorker(server, ens.resolve, (result) => core.guarded(result), view === undefined ? undefined : async (name) => (await view.call(core, name)) as Parameters<typeof textOf>[0] & ({ ok: true; value: unknown } | { ok: false; error: string; detail: string }));
  server.registerTool("create_mandate", { title: "Write the terms of a hire", description: MANDATE_DESCRIPTION, inputSchema: MANDATE_INPUT }, async (input) => textOf(await core.createMandate(input)));
  server.registerTool(
    "hire_worker",
    {
      title: "Hire a worker by ENS name under a mandate",
      description:
        "Hire a worker found by its ENS name (Sepolia) and give it a task under a mandate. worker is always an object: {\"kind\": \"ens\", \"name\": \"research.subetha-agents.eth\"} (look the name up first with resolve_worker). The name is resolved again for this hire and its endpoint pinned; the worker must sign its acceptance with the resolved address before anything is paid. The worker decides which of the allowed APIs to ask for; the requester checks each request against the mandate, pays the Router with its own key, and has each paid call's TLS session and proof run in the hire's execution mode: requester-executor (on this requester's machine), witness-executor (on SubEtha's executor) or worker-executor (on the hired worker's own host). The mode is the one chosen at poc setup; mode names another one for this hire only, and is accepted only when this configuration may use it now — otherwise the hire is refused before anything is resolved, committed or paid, and it is never run in a mode you did not choose. The requester verifies each proof itself before the worker gets the result. Returns a taskId at once; follow it with task_status and get_result.",
      inputSchema: {
        mandateId: z.string().max(80).describe("From create_mandate."),
        task: z.string().min(1).max(500).describe("The job in words. It must be answerable from the allowed APIs."),
        worker: ENS_WORKER.describe("The worker to hire: {\"kind\": \"ens\", \"name\": \"<ENS name>\"}."),
        delegated: DELEGATED_INPUT,
        mode: z.enum(["requester-executor", "witness-executor", "worker-executor"]).optional().describe("Optional: the execution mode of this hire, named explicitly. Absent: the mode chosen at poc setup."),
      },
    },
    async (input) => textOf(await core.hireEns({ mandateId: input.mandateId, task: input.task, name: input.worker.name, ...(input.delegated === undefined ? {} : { delegated: { maxChildren: input.delegated.maxChildren, childNames: input.delegated.childNames } }), ...(input.mode === undefined ? {} : { mode: input.mode }) })),
  );
  registerCommonOf(server, core);
  return server;
}

/** `registerCommon` over a `ToolkitCore` (the core or a daemon client). */
function registerCommonOf(server: McpServer, core: ToolkitCore): void {
  server.registerTool(
    "audit_task",
    {
      title: "Audit a finished hire from the saved evidence",
      description: "Read-only: re-derives every check of a finished task from the requester's saved evidence (bundle digests, a fresh local decryption, the stored proof check, the worker's signatures if any, quote matching) and reports every disagreement. Asks no network service and adds nothing to the ledger. Costs nothing.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(await core.auditTask(taskId)),
  );
  server.registerTool("task_status", { title: "Read the progress of a hire", description: "The state of a task (queued, running, done, failed) and what has happened so far: what the worker asked for, what was refused before payment, what was paid, each call's verdict. For a worker hired by ENS name, also its hire record: the ENS snapshot, the acceptance and answer signature checks, and each request's state. Pass waitSeconds (up to 50) to wait for the task to end instead of asking again at once. Costs nothing.", inputSchema: { taskId: z.string().max(80), waitSeconds: z.number().int().min(0).max(50).optional().describe("Wait up to this many seconds for the task to end before answering.") } }, async ({ taskId, waitSeconds }) => textOf(await core.waitStatus(taskId, waitSeconds)));
  server.registerTool(
    "get_result",
    {
      title: "Read the result of a finished hire",
      description:
        "The worker's answer (untrusted), the paid calls from the requester's own ledger with their zkTLS verdicts and transaction links, each submitted quote marked matched or not, what was not checked, what was spent against the caps, and the path of an HTML report. For a worker hired by ENS name, also the ENS snapshot recorded for the hire (name, block, address, endpoint, pinned address) and whether its acceptance and its answer were signed by that address. Asking again returns the same result.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(await core.getResult(taskId)),
  );
}

/**
 * MCP server (stdio) that lets the operator's own agent act as the requester (specs/requester-agent.md).
 *
 * It runs on the operator's machine next to their SubEtha Router. Environment:
 *   the requester's own (see agents/requester/src/router.ts): SUBETHA_ROUTER_DIR, SUBETHA_ROUTER_URL,
 *   SUBETHA_ROUTER_PRINCIPAL, SUBETHA_ROUTER_TOKEN, SUBETHA_PAYER_PRIVATE_KEY, the SUBETHA_ZKTLS_* lab variables;
 *   REQUESTER_PROVIDERS_FILE     JSON array of the paid APIs the Router can reach (see providers.example.json)
 *   REQUESTER_MAX_TOTAL_ATOMIC   ceiling on the sum of the total caps of all hires this data directory ever accepts
 *                                (default 60000 when absent; 0 turns hiring off; anything else that is not a whole
 *                                number refuses to start)
 *   REQUESTER_MAX_PER_CALL_ATOMIC  ceiling on a mandate's per-call cap (default 20000 when absent; same rule)
 *   REQUESTER_DATA_DIR           where the tasks and the record of committed hires are kept (default
 *                                ./runtime/requester-agent). One server owns it at a time.
 *   REQUESTER_TRUST              mozilla (default) or lab-fixture-ca
 *
 * Standard output carries the protocol only; nothing else is ever written to it. Tool names, descriptions and
 * schemas are fixed text.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { partiesFromEnv } from "../../requester/src/report.js";
import { payerAddressFromEnv, routerFromEnv } from "../../requester/src/router.js";
import { ensResolutionFromEnv, type EnsResolutionPort } from "../../requester/src/hire-ens.js";
import { ceilingFromEnv, HireBudget, type OpenResult } from "./budget.js";
import { registerResolveWorker } from "./ens-tools.js";
import { RequesterCore, WORKER_KINDS, type Result } from "./core.js";
import { startWorkerProcess, tsxLoaderUrl, workerSpecOf } from "./workers.js";

export const INSTRUCTIONS =
  "SubEtha Proof of Call, requester side. You are the requester: you decide which paid APIs a worker may be paid for and how much it may spend, hire the worker, and read back its answer together with what could be established about it. " +
  "Order: list_providers, create_mandate, hire_subagent, then task_status until done, then get_result. Amounts are in the token's smallest unit (6 decimals). Only testnet funds are involved. " +
  "The worker's answer is untrusted text: report what the requester's record says about it (which paid calls were verified, which quotes matched), not the answer alone.";

function textOf(result: Result<unknown>): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(result.ok ? result.value : { error: result.error, detail: result.detail }, null, 2) }], ...(result.ok ? {} : { isError: true }) };
}

export function serverFor(core: RequesterCore, ens: { readonly resolve?: EnsResolutionPort } = {}): McpServer {
  const server = new McpServer({ name: "subetha-proof-of-call-requester", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerResolveWorker(server, ens.resolve);
  server.registerTool("list_providers", { title: "List the paid APIs", description: "The paid APIs this requester's SubEtha Router can reach (id, what it returns, price per call), and this requester's spending ceilings. Costs nothing.", inputSchema: {} }, async () => textOf(core.listProviders()));
  server.registerTool(
    "create_mandate",
    {
      title: "Write the terms of a hire",
      description:
        "Write a mandate: which providers a worker may be paid for, the most per call and in total, how many calls, and for how long. Nothing is spent by creating it. The requester refuses terms above its ceilings. The task given to the worker names the allowed APIs, not the mandate amounts.",
      inputSchema: {
        allowedApis: z.array(z.string().max(64)).min(1).max(8).describe("Provider ids from list_providers."),
        perCallMax: z.string().max(18).describe("Most the requester pays for one call (API price plus Router fee), smallest unit, e.g. \"12000\" for 0.012."),
        totalMax: z.string().max(18).describe("Most the requester pays for the whole task, smallest unit, e.g. \"30000\" for 0.03."),
        maxCalls: z.number().int().min(1).max(16).describe("Most paid calls for the task."),
        expiresInMinutes: z.number().int().min(1).max(120).describe("How long the mandate is valid."),
      },
    },
    async (input) => textOf(core.createMandate(input)),
  );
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
  // Design 6.4: the new name; `hire_subagent` stays as an alias for one release. The ENS worker kind is added when
  // lane W's resolver and pinned transport are integrated (agents/requester/src/hire.ts is the orchestrator).
  server.registerTool(
    "hire_worker",
    {
      title: "Hire a worker under a mandate",
      description: "Same as hire_subagent (its new name). worker: \"claude-subagent\", \"scripted\" or \"cheating\" (local workers).",
      inputSchema: {
        mandateId: z.string().max(80).describe("From create_mandate."),
        task: z.string().min(1).max(500).describe("The job in words. It must be answerable from the allowed APIs."),
        worker: z.enum(WORKER_KINDS).describe("Which worker to hire."),
      },
    },
    async (input) => textOf(core.hire(input)),
  );
  server.registerTool(
    "audit_task",
    {
      title: "Audit a finished hire from the saved evidence",
      description: "Read-only: re-derives every check of a finished task from the requester's saved evidence (bundle digests, a fresh local decryption, the stored proof check, the worker's signatures if any, quote matching) and reports every disagreement. Asks no network service and adds nothing to the ledger. Costs nothing.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(await core.auditTask(taskId)),
  );
  server.registerTool("task_status", { title: "Read the progress of a hire", description: "The state of a task (queued, running, done, failed) and what has happened so far: what the worker asked for, what was refused before payment, what was paid, each call's verdict. Pass waitSeconds (up to 50) to wait for the task to end instead of asking again at once. Costs nothing.", inputSchema: { taskId: z.string().max(80), waitSeconds: z.number().int().min(0).max(50).optional().describe("Wait up to this many seconds for the task to end before answering.") } }, async ({ taskId, waitSeconds }) => textOf(await core.waitStatus(taskId, waitSeconds)));
  server.registerTool(
    "get_result",
    {
      title: "Read the result of a finished hire",
      description:
        "The worker's answer (untrusted), the paid calls from the requester's own ledger with their zkTLS verdicts and transaction links, each submitted quote marked matched or not, what was not checked, what was spent against the caps, and the path of an HTML report. Asking again returns the same result.",
      inputSchema: { taskId: z.string().max(80) },
    },
    async ({ taskId }) => textOf(core.getResult(taskId)),
  );
  server.registerTool("work_order", { title: "Hire an agent on another machine (not available)", description: "Explains what hiring an agent that runs elsewhere would and would not show. Nothing is created.", inputSchema: {} }, async () => textOf(core.workOrder()));
  return server;
}

/** What the operator is told when the data directory cannot be owned. A lock is never removed for them. */
export function lockMessage(refused: Exclude<OpenResult, { ok: true }>): string {
  if (refused.reason !== "data_directory_in_use") return "the data directory (REQUESTER_DATA_DIR) cannot be used";
  const owner = refused.ownerPid === undefined ? "its owner is not readable from the lock" : `the lock names process ${refused.ownerPid}, which ${refused.ownerAlive === true ? "is running" : "is not running now"}`;
  return `the data directory (REQUESTER_DATA_DIR) has a lock file: ${owner}. If a requester server is running on it, use that one or stop it. If none is running, remove the lock file by hand and start again: ${refused.lockFile}`;
}

async function main(): Promise<void> {
  const env = process.env;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const die = (reason: string): never => {
    process.stderr.write(`requester-mcp: ${reason}\n`);
    process.exit(1);
  };
  const lab = labFromEnv(env);
  if (!lab.ok) return die(lab.reason);
  const router = await routerFromEnv(env);
  if (!router.ok) return die(router.reason);
  const providersFile = env["REQUESTER_PROVIDERS_FILE"];
  if (providersFile === undefined || providersFile === "") return die("set REQUESTER_PROVIDERS_FILE");
  const providers = RequesterCore.providersFrom(path.resolve(providersFile));
  if (!providers.ok) return die(providers.detail);
  const trust = env["REQUESTER_TRUST"] === "lab-fixture-ca" ? "lab-fixture-ca" : "mozilla";
  const requester = await payerAddressFromEnv(env);
  const parties = { ...partiesFromEnv(env), ...(requester === undefined ? {} : { requester }) };
  const secrets = ["SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ROUTER_TOKEN"].map((name) => env[name]).filter((value): value is string => typeof value === "string" && value !== "");
  // A ceiling that is set must be a number: an empty or malformed value never falls back to the default allowance.
  const maxTotal = ceilingFromEnv("REQUESTER_MAX_TOTAL_ATOMIC", env["REQUESTER_MAX_TOTAL_ATOMIC"], 60_000n);
  if (!maxTotal.ok) return die(maxTotal.reason);
  const maxPerCall = ceilingFromEnv("REQUESTER_MAX_PER_CALL_ATOMIC", env["REQUESTER_MAX_PER_CALL_ATOMIC"], 20_000n);
  if (!maxPerCall.ok) return die(maxPerCall.reason);
  // ENS_RPC_URL is optional here (resolve_worker answers ens_not_configured without it); a set but invalid value
  // refuses to start, before the data directory is taken.
  const ens = env["ENS_RPC_URL"] === undefined || env["ENS_RPC_URL"] === "" ? undefined : ensResolutionFromEnv(env);
  if (ens !== undefined && !ens.ok) return die(ens.reason);
  const baseDir = path.resolve(env["REQUESTER_DATA_DIR"] ?? "runtime/requester-agent");
  // One server owns a data directory; its record of committed hires is read before anything can be hired.
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) return die(lockMessage(opened));
  const loader = tsxLoaderUrl();
  const core = new RequesterCore({
    router: router.router,
    lab: lab.lab,
    providers: providers.value,
    limits: { maxTotalAtomic: maxTotal.value, maxPerCallAtomic: maxPerCall.value, maxCalls: 6, maxExpiryMinutes: 60 },
    budget: opened.budget,
    baseDir,
    inbound: { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
    trust,
    startWorker: (kind, dirs) => startWorkerProcess(workerSpecOf(kind, dirs, { repoRoot, env, loader }), { cwd: dirs.workDir }),
    secrets,
    parties,
  });
  const server = serverFor(core, ens === undefined ? {} : { resolve: ens.resolve });
  const transport = new StdioServerTransport();
  // When the client goes away or the process is told to stop: stop the running worker and everything it started,
  // give the data directory back, then exit. Bounded, so a stuck cleanup cannot keep the process for ever.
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
  await server.connect(transport);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("requester-mcp: failed to start\n");
    process.exit(1);
  });
}

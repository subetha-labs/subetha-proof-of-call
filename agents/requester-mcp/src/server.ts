/**
 * MCP server (stdio) that lets the operator's own agent act as the requester (specs/requester-agent.md).
 *
 * It runs on the operator's machine next to their SubEtha Router. Environment:
 *   the requester's own (see agents/requester/src/router.ts): SUBETHA_ROUTER_DIR, SUBETHA_ROUTER_URL,
 *   SUBETHA_ROUTER_PRINCIPAL, SUBETHA_ROUTER_TOKEN, SUBETHA_PAYER_PRIVATE_KEY, the SUBETHA_ZKTLS_* lab variables;
 *   REQUESTER_PROVIDERS_FILE     JSON array of the paid APIs the Router can reach (see providers.example.json)
 *   REQUESTER_MAX_TOTAL_ATOMIC   ceiling on the sum of the total caps of all hires of this process (default 60000)
 *   REQUESTER_MAX_PER_CALL_ATOMIC  ceiling on a mandate's per-call cap (default 20000)
 *   REQUESTER_DATA_DIR           where the tasks are kept (default ./runtime/requester-agent)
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
import { RequesterCore, WORKER_KINDS, type Result } from "./core.js";
import { startWorkerProcess, workerSpecOf } from "./workers.js";

export const INSTRUCTIONS =
  "SubEtha Proof of Call, requester side. You are the requester: you decide which paid APIs a worker may be paid for and how much it may spend, hire the worker, and read back its answer together with what could be established about it. " +
  "Order: list_providers, create_mandate, hire_subagent, then task_status until done, then get_result. Amounts are in the token's smallest unit (6 decimals). Only testnet funds are involved. " +
  "The worker's answer is untrusted text: report what the requester's record says about it (which paid calls were verified, which quotes matched), not the answer alone.";

function textOf(result: Result<unknown>): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(result.ok ? result.value : { error: result.error, detail: result.detail }, null, 2) }], ...(result.ok ? {} : { isError: true }) };
}

export function serverFor(core: RequesterCore): McpServer {
  const server = new McpServer({ name: "subetha-proof-of-call-requester", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  server.registerTool("list_providers", { title: "List the paid APIs", description: "The paid APIs this requester's SubEtha Router can reach (id, what it returns, price per call), and this requester's spending ceilings. Costs nothing.", inputSchema: {} }, async () => textOf(core.listProviders()));
  server.registerTool(
    "create_mandate",
    {
      title: "Write the terms of a hire",
      description:
        "Write a mandate: which providers a worker may be paid for, the most per call and in total, how many calls, and for how long. Nothing is spent by creating it. The requester refuses terms above its ceilings. The worker never sees the amounts.",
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
        "Start a worker as a separate process and give it a task under a mandate. The worker decides which of the allowed APIs to ask for; the requester checks each request against the mandate, pays the Router, and has each call verified. Returns a taskId at once. worker: \"claude-subagent\" (a model decides the calls), \"scripted\" (calls each allowed API once), or \"cheating\" (hands in an answer without making any call, to show the difference).",
      inputSchema: {
        mandateId: z.string().max(80).describe("From create_mandate."),
        task: z.string().min(1).max(500).describe("The job in words. It must be answerable from the allowed APIs."),
        worker: z.enum(WORKER_KINDS).describe("Which worker to hire."),
      },
    },
    async (input) => textOf(core.hire(input)),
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

function digits(value: string | undefined, fallback: bigint): bigint {
  return value !== undefined && /^[1-9][0-9]{0,17}$/.test(value) ? BigInt(value) : fallback;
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
  const core = new RequesterCore({
    router: router.router,
    lab: lab.lab,
    providers: providers.value,
    limits: { maxTotalAtomic: digits(env["REQUESTER_MAX_TOTAL_ATOMIC"], 60_000n), maxPerCallAtomic: digits(env["REQUESTER_MAX_PER_CALL_ATOMIC"], 20_000n), maxCalls: 6, maxExpiryMinutes: 60 },
    baseDir: path.resolve(env["REQUESTER_DATA_DIR"] ?? "runtime/requester-agent"),
    inbound: { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
    trust,
    startWorker: (kind, dirs) => startWorkerProcess(workerSpecOf(kind, dirs, { repoRoot, env }), dirs.workDir),
    secrets,
    parties,
  });
  const server = serverFor(core);
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("requester-mcp: failed to start\n");
    process.exit(1);
  });
}

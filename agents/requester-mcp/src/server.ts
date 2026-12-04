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
 *   ENS_RPC_URL                  optional; enables resolve_worker (ENS_UNIVERSAL_RESOLVER optional override)
 *
 * Standard output carries the protocol only; nothing else is ever written to it. Tool names, descriptions and
 * schemas are fixed text (tools.ts). The requester toolkit's server (`poc mcp`) is in packages/toolkit.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { partiesFromEnv } from "../../requester/src/report.js";
import { payerAddressFromEnv, routerFromEnv } from "../../requester/src/router.js";
import { ensResolutionFromEnv } from "../../requester/src/hire-ens.js";
import { ceilingFromEnv, HireBudget } from "./budget.js";
import { RequesterCore } from "./core.js";
import { exitWith, lockMessage, serverFor } from "./tools.js";
import { startWorkerProcess, tsxLoaderUrl, workerSpecOf } from "./workers.js";

export { INSTRUCTIONS, lockMessage, serverFor } from "./tools.js";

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
  exitWith(core, transport);
  await server.connect(transport);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("requester-mcp: failed to start\n");
    process.exit(1);
  });
}

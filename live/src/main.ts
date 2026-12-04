/**
 * Entry point of the live demo service.
 *
 *   npx tsx live/src/main.ts
 *
 * Reads everything from the environment (see live/README.md for the names) and prints no secret. The Router
 * credentials and the funding key stay in the environment of this process and are handed only to the requester
 * child processes; the worker child processes get the lab variables alone.
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { payerAddressFromEnv } from "../../agents/requester/src/router.js";
import { AgentTasks, cliAgentSteps } from "./agent-tasks.js";
import { agentApisOf, ConfigError, configOf, partiesOf, SECRET_ENV_NAMES, shutdownLimitMs, type LiveConfig } from "./config.js";
import { forbiddenValuesOf, outputGuard } from "./guard.js";
import { initializeBudget } from "./limits.js";
import { createLiveServer } from "./server.js";
import { LiveService, resumePaidRuns } from "./service.js";
import { cliSteps, partyEnvOf } from "./steps.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const log = (line: string): void => void process.stderr.write(`${line}\n`);

async function main(): Promise<void> {
  const env = process.env;
  let config: LiveConfig;
  try {
    config = configOf(env, repoRoot);
  } catch (error) {
    log(`live: ${error instanceof ConfigError ? error.message : "the configuration could not be read"}`);
    process.exit(2);
  }

  // Operator commands. They touch the books only, and need none of the Router or key variables.
  const command = process.argv[2];
  if (command === "init-budget") {
    // Once, for a NEW deployment. Refused when a budget file exists or the data directory has been used.
    const result = initializeBudget(config.dataDir, Date.now());
    log(
      result.ok
        ? "live: the budget file was created: nothing spent yet"
        : result.reason === "budget_exists"
          ? "live: not done: a budget file already exists"
          : result.reason === "data_directory_in_use"
            ? "live: not done: the data directory already holds runs, working files, recovery states or evidence, so the budget file was lost rather than never there. Restore it from a backup, or write one by hand with the real lifetime spend (see live/DEPLOY.md)"
            : "live: not done: the budget file could not be written",
    );
    process.exit(result.ok ? 0 : 1);
  }
  if (command === "resume-paid") {
    const result = resumePaidRuns(config.dataDir);
    log(result.ok ? "live: paid runs are admitted again from the next start of the service" : "live: not done: the paid-admission file could not be written");
    process.exit(result.ok ? 0 : 1);
  }
  if (command !== undefined) {
    log("live: unknown command. Use no argument to serve, or: init-budget | resume-paid");
    process.exit(2);
  }
  const missing = ["SUBETHA_ROUTER_DIR", "SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_TOKEN", "SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ZKTLS_SRS_DAT"].filter((name) => env[name] === undefined || env[name] === "");
  if (missing.length > 0) {
    log(`live: set ${missing.join(", ")}`);
    process.exit(2);
  }
  if ((env["SUBETHA_ZKTLS_DELIVERY_BIN"] ?? "") === "" && (env["SUBETHA_ZKTLS_LAB_DIR"] ?? "") === "") {
    log("live: set SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR");
    process.exit(2);
  }

  // Who is who on chain for this deployment. The requester's paying address is derived from its key (by the Router
  // checkout's own signing helper; the key does not leave this process). The Router's inbound recipient and the
  // address it pays APIs from are the Router operator's statement (`DEMO_ROUTER_INBOUND_RECIPIENT`,
  // `DEMO_ROUTER_OUTBOUND_ADDRESS`); what is not stated is not shown.
  const requesterAddress = await payerAddressFromEnv(env).catch(() => undefined);
  config = { ...config, parties: partiesOf(env, requesterAddress) };
  const toolEnv = { ...env, ...partyEnvOf(config.parties) };

  const localPaths = [config.dataDir, repoRoot, os.homedir(), env["SUBETHA_ROUTER_DIR"] ?? "", env["SUBETHA_ZKTLS_LAB_DIR"] ?? "", env["SUBETHA_ZKTLS_DELIVERY_BIN"] ?? "", env["SUBETHA_ZKTLS_SRS_DAT"] ?? ""];
  const guard = outputGuard(forbiddenValuesOf(env, SECRET_ENV_NAMES, localPaths));
  // A tool's process group that cannot be confirmed gone: do not start anything next to it. The process exits
  // non-zero; the service manager then removes whatever is left of the unit and starts it again, and the run's
  // reservation, still on disk, is resolved (kept counted) at that start.
  const onCleanupFailure = (): void => {
    log("live: a tool's processes could not be confirmed stopped; exiting so that the service manager can clean up");
    process.exit(70);
  };
  const service = new LiveService({ config, steps: cliSteps({ repoRoot, env: toolEnv, timeoutMs: config.stepTimeoutMs, onCleanupFailure }), log, guard });
  // How long an MCP tool call waits for its paid call before answering `pending` (1 to 55 seconds; default 45).
  const waitSeconds = Number(env["LIVE_TOOL_WAIT_SECONDS"] ?? "");
  const toolWaitMs = Number.isInteger(waitSeconds) && waitSeconds >= 1 && waitSeconds <= 55 ? waitSeconds * 1000 : undefined;
  // Agent tasks over MCP ("bring your own agent"): on unless LIVE_AGENT_TASKS=0. They use the service's own gate:
  // the same queue, pacing, budget, rate limits and pause as the scenario runs.
  const tasks = env["LIVE_AGENT_TASKS"] === "0" ? undefined : new AgentTasks({ config, service, steps: cliAgentSteps({ repoRoot, env: toolEnv, timeoutMs: config.stepTimeoutMs, onCleanupFailure }), apis: agentApisOf(env), guard, log, ...(toolWaitMs === undefined ? {} : { toolWaitMs }) });
  if (tasks === undefined) {
    // Nobody will close a task an earlier process left open: its reservation stays counted, as spent.
    for (const { id, amount } of service.unresolvedTasks()) service.settleTask(id, amount, "unknown");
  }
  const server = createLiveServer({ config, service, guard, publicDir: path.join(here, "..", "public"), log, ...(tasks === undefined ? {} : { tasks }) });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.maxHeadersCount = 60;
  // First the books of the tasks an earlier process left open (from their own files), then the door.
  void (tasks?.recover() ?? Promise.resolve())
    .catch(() => log("live: agent tasks left by an earlier process could not all be closed; their reservations stay counted"))
    .then(() => {
      server.listen(config.port, config.host, () => {
        log(`live: listening on ${config.host}:${config.port}${config.disabled ? " (new runs are paused: LIVE_DISABLED=1)" : ""}${tasks === undefined ? "" : " (agent tasks over /mcp are on)"}`);
      });
    });

  const stop = (): void => {
    log("live: stopping (no new runs; queued runs are cancelled; a run that has reached its paid step is left to finish)");
    // Refuse and cancel first, then stop listening: nothing new is started from here on.
    service.stop();
    server.close();
    server.closeIdleConnections();
    // Open agent tasks are closed with their history published and their reservations settled.
    void Promise.all([service.idle(), tasks?.stop()]).then(() => process.exit(0));
    // The run in flight has at most its remaining steps to go, each bounded by the step timeout and its cleanup.
    setTimeout(() => process.exit(0), shutdownLimitMs(config)).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main();

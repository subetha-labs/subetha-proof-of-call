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
import { HIRE_SECRET_ENV_NAMES, hireConfigOf, hireDeskFromEnv, type HireConfig, type HireDesk } from "./hire.js";
import { initializeBudget } from "./limits.js";
import { startWitnessServer } from "../../witness/src/http.js";
import { startShared, witnessFromEnv, type BuiltWitness } from "../../witness/src/main.js";
import { clientAddressOf, createLiveServer } from "./server.js";
import { labGatedAgentSteps, LiveService, resumePaidRuns } from "./service.js";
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
  const guard = outputGuard(forbiddenValuesOf(env, [...SECRET_ENV_NAMES, ...HIRE_SECRET_ENV_NAMES], localPaths));
  // `/hire` (witness design 10): off unless HIRE_ENABLED=1.
  let hireConfig: HireConfig | undefined;
  try {
    hireConfig = hireConfigOf(env, config);
  } catch (error) {
    log(`live: ${error instanceof ConfigError ? error.message : "the /hire configuration could not be read"}`);
    process.exit(2);
  }
  // A tool's process group that cannot be confirmed gone: do not start anything next to it. The process exits
  // non-zero; the service manager then removes whatever is left of the unit and starts it again, and the run's
  // reservation, still on disk, is resolved (kept counted) at that start.
  const onCleanupFailure = (): void => {
    log("live: a tool's processes could not be confirmed stopped; exiting so that the service manager can clean up");
    process.exit(70);
  };
  // The witness gateway (witness design 12, D1-A): in this process, on a second loopback listener, sharing one
  // scheduler with this service's lab steps so that a demo run and a witness execution never prove at the same time.
  // Off unless `WITNESS_PORT` is set; new executions are admitted only with `WITNESS_ENABLED=1`.
  let witness: (BuiltWitness & { readonly host: string; readonly port: number; readonly allowedHosts: readonly string[] }) | undefined;
  try {
    witness = witnessOf(env);
  } catch (error) {
    // Fixed messages that name a variable, never its value.
    log(`live: ${error instanceof Error && error.message.startsWith("witness: ") ? error.message : "witness: the configuration could not be read"}`);
    process.exit(2);
  }
  const service = new LiveService({ config, steps: cliSteps({ repoRoot, env: toolEnv, timeoutMs: config.stepTimeoutMs, onCleanupFailure }), log, guard, ...(witness === undefined ? {} : { lab: witness.scheduler }) });
  // The sponsored requester of /hire. Its hires' reservations are recovered first, from their own files, before the
  // agent tasks' recovery would count them as unknown agent tasks.
  let hire: HireDesk | undefined;
  if (hireConfig !== undefined) {
    try {
      hire = await hireDeskFromEnv(env, hireConfig, { dataDir: config.dataDir, guard, gate: service, log });
    } catch (error) {
      log(`live: ${error instanceof ConfigError ? error.message : "/hire could not be set up"}`);
      process.exit(2);
    }
    hire.recover();
  }
  // How long an MCP tool call waits for its paid call before answering `pending` (1 to 55 seconds; default 45).
  const waitSeconds = Number(env["LIVE_TOOL_WAIT_SECONDS"] ?? "");
  const toolWaitMs = Number.isInteger(waitSeconds) && waitSeconds >= 1 && waitSeconds <= 55 ? waitSeconds * 1000 : undefined;
  // Agent tasks over MCP ("bring your own agent"): on unless LIVE_AGENT_TASKS=0. They use the service's own gate:
  // the same queue, pacing, budget, rate limits and pause as the scenario runs.
  const agentSteps = cliAgentSteps({ repoRoot, env: toolEnv, timeoutMs: config.stepTimeoutMs, onCleanupFailure });
  const tasks = env["LIVE_AGENT_TASKS"] === "0" ? undefined : new AgentTasks({ config, service, steps: witness === undefined ? agentSteps : labGatedAgentSteps(agentSteps, service), apis: agentApisOf(env), guard, log, ...(toolWaitMs === undefined ? {} : { toolWaitMs }) });
  if (tasks === undefined) {
    // Nobody will close a task an earlier process left open: its reservation stays counted, as spent.
    for (const { id, amount } of service.unresolvedTasks()) service.settleTask(id, amount, "unknown");
  }
  const server = createLiveServer({ config, service, guard, publicDir: path.join(here, "..", "public"), log, ...(tasks === undefined ? {} : { tasks }), ...(hire === undefined ? {} : { hire }) });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.maxHeadersCount = 60;
  let witnessServer: Awaited<ReturnType<typeof startWitnessServer>> | undefined;
  // The witness's restart recovery comes first, before this service starts any tool: its containment check (design
  // 5.3 step 1) requires that the unit's control group holds this process alone, and its recovered executions re-take
  // their scheduler tickets before any new reservation. Then the books of the agent tasks an earlier process left open
  // (from their own files), then the doors.
  const witnessStart = witness === undefined ? Promise.resolve(false) : startWitness(witness);
  let witnessUp = false;
  void witnessStart
    .then((up) => {
      witnessUp = up;
      return tasks?.recover();
    })
    .catch(() => log("live: agent tasks left by an earlier process could not all be closed; their reservations stay counted"))
    .then(async () => {
      // A witness that did not start (containment, owner lock, recovery) opens no listener and runs no maintenance;
      // its scheduler is fenced, so the demo's verified runs and agent calls refuse (`lab_unavailable`) until an
      // operator has looked and restarted. Free scenarios still run.
      if (witness !== undefined && witnessUp) {
        try {
          witnessServer = await startWitnessServer(witness.gateway, { host: witness.host, port: witness.port, allowedHosts: witness.allowedHosts, clientIp: (request) => clientAddressOf(request.socket.remoteAddress, request.headers["x-forwarded-for"], config.trustProxy) });
          log(`live: witness gateway listening on ${witness.host}:${witness.port}${witness.gateway.admissionOn ? "" : " (admission off)"}`);
        } catch {
          log("live: the witness gateway's listener could not be opened");
          process.exit(2);
        }
      }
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
    // The witness: no new admission; executions already admitted finish through the scheduler (design 12 step 6).
    // Its listener stays open meanwhile, so that owners can still read their executions while they drain.
    const witnessDrained = witness === undefined || !witnessUp ? Promise.resolve() : witness.gateway.stop().then(() => witnessServer?.close());
    // Open agent tasks are closed with their history published and their reservations settled.
    // The hire in flight stops at its next paid gate (the service is stopping) and closes its books.
    void Promise.all([service.idle(), tasks?.stop(), hire?.stop(), witnessDrained]).then(() => process.exit(0));
    // The run in flight has at most its remaining steps to go, each bounded by the step timeout and its cleanup.
    setTimeout(() => process.exit(0), shutdownLimitMs(config)).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/**
 * The witness gateway's wiring on this host (witness design 12, D1-A), or undefined when `WITNESS_PORT` is not set.
 *
 *   WITNESS_PORT            the gateway's own listener (e.g. 8610); the reverse proxy routes the witness paths there
 *   WITNESS_HOST            default 127.0.0.1; must be a loopback address (the proxy runs on the same host)
 *   WITNESS_ALLOWED_HOSTS   comma-separated Host values accepted; default: the host of WITNESS_ORIGIN and
 *                           127.0.0.1:<WITNESS_PORT> (an SSH tunnel to the same local port)
 *   and the variables of `witness/src/main.ts` (WITNESS_ENABLED, WITNESS_ORIGIN, WITNESS_DATA_DIR, WITNESS_TMP_DIR, …).
 */
function witnessOf(env: NodeJS.ProcessEnv): (BuiltWitness & { readonly host: string; readonly port: number; readonly allowedHosts: readonly string[] }) | undefined {
  const portText = (env["WITNESS_PORT"] ?? "").trim();
  if (portText === "") return undefined;
  const port = Number(portText);
  if (!/^[0-9]{1,5}$/.test(portText) || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("witness: WITNESS_PORT must be a port number");
  const host = (env["WITNESS_HOST"] ?? "").trim() || "127.0.0.1";
  if (!(host === "127.0.0.1" || host === "::1" || host === "localhost")) throw new Error("witness: WITNESS_HOST must be a loopback address");
  const origin = (env["WITNESS_ORIGIN"] ?? "").trim();
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new Error("witness: set WITNESS_ORIGIN");
  }
  const listed = (env["WITNESS_ALLOWED_HOSTS"] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const allowedHosts = listed.length > 0 ? listed : [originHost, `127.0.0.1:${port}`];
  return { ...witnessFromEnv(env), host, port, allowedHosts };
}

/** Containment check, owner lock and restart recovery (design 5.3); a refusal fences the shared scheduler. */
async function startWitness(witness: BuiltWitness): Promise<boolean> {
  const started = await startShared(witness);
  log(started.ok ? `live: witness gateway started (recovered: ${JSON.stringify(started.recovered)})` : `live: witness gateway refused to start (${started.reason}); no witness listener, and paid lab work (verified runs, agent calls) is off until an operator has looked and restarted the service`);
  return started.ok;
}

void main();

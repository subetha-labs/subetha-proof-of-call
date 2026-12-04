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

import { ConfigError, configOf, SECRET_ENV_NAMES } from "./config.js";
import { forbiddenValuesOf, outputGuard } from "./guard.js";
import { createLiveServer } from "./server.js";
import { LiveService } from "./service.js";
import { cliSteps } from "./steps.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const log = (line: string): void => void process.stderr.write(`${line}\n`);

function main(): void {
  const env = process.env;
  let config;
  try {
    config = configOf(env, repoRoot);
  } catch (error) {
    log(`live: ${error instanceof ConfigError ? error.message : "the configuration could not be read"}`);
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

  const localPaths = [config.dataDir, repoRoot, os.homedir(), env["SUBETHA_ROUTER_DIR"] ?? "", env["SUBETHA_ZKTLS_LAB_DIR"] ?? "", env["SUBETHA_ZKTLS_DELIVERY_BIN"] ?? "", env["SUBETHA_ZKTLS_SRS_DAT"] ?? ""];
  const guard = outputGuard(forbiddenValuesOf(env, SECRET_ENV_NAMES, localPaths));
  const service = new LiveService({ config, steps: cliSteps({ repoRoot, env, timeoutMs: config.stepTimeoutMs }), log, guard });
  const server = createLiveServer({ config, service, guard, publicDir: path.join(here, "..", "public"), log });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.maxHeadersCount = 60;
  server.listen(config.port, config.host, () => {
    log(`live: listening on ${config.host}:${config.port}${config.disabled ? " (new runs are paused: LIVE_DISABLED=1)" : ""}`);
  });

  const stop = (): void => {
    log("live: stopping (no new runs; queued runs are cancelled; a run that may have paid is left to finish)");
    // Refuse and cancel first, then stop listening: nothing new is started from here on.
    service.stop();
    server.close();
    server.closeIdleConnections();
    void service.idle().then(() => process.exit(0));
    // The run in flight is bounded by the step timeouts; do not hang forever on a stuck child.
    setTimeout(() => process.exit(0), 5 * 60_000).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main();

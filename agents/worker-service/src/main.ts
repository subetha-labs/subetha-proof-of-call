/**
 * Starts the hireable worker service (specs/witness-design.md section 9):
 *
 *   WORKER_DATA_DIR=... WORKER_SIGNER_KEY_FILE=... WORKER_ENDPOINT=https://.../mcp WORKER_ENS_NAMES=<name> \
 *   WORKER_BRAIN=anthropic-api npx tsx agents/worker-service/src/main.ts
 *
 * The identity key is read from the configured file; the model credential (for `anthropic-api`) is found by the SDK
 * in the environment and never read or printed here. Only the signer address, the endpoint and the brain are logged.
 * TLS for the https endpoint is terminated in front of this process (it listens on loopback by default).
 */
import { loadSignerFile } from "../../../packages/identity/src/sign.js";
import { brainFactory } from "./brain.js";
import { workerConfigFromEnv } from "./config.js";
import { createWorkerHttpServer, workerAccessOf } from "./mcp.js";
import { WorkerService } from "./service.js";
import { TaskStore } from "./store.js";

async function main(): Promise<void> {
  const loaded = workerConfigFromEnv(process.env);
  if (!loaded.ok) {
    process.stderr.write(`${loaded.reason}\n`);
    process.exit(2);
  }
  const config = loaded.config;
  const signer = loadSignerFile(config.signerKeyFile, config.expectedAddress === undefined ? {} : { expectedAddress: config.expectedAddress });
  const store = new TaskStore(config.dataDir);
  store.open();
  const log = (line: string): void => void process.stdout.write(`${line}\n`);
  let server: ReturnType<typeof createWorkerHttpServer> | undefined;
  // Fail-stop on a failed store write: exit non-zero so systemd (Restart=on-failure) restarts the process, whose
  // restart rule then recovers every task from the store. The owner lock names this dead pid and is taken over.
  const onFatal = (): void => {
    process.stderr.write("worker service stopped: task_store_write_failed\n");
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 2000);
    if (server === undefined) process.exit(1);
    else server.close(() => process.exit(1));
  };
  const service = new WorkerService({ store, signer, own: { endpoint: config.endpoint, ensNames: config.ensNames }, brainFor: brainFactory(config), brainName: config.brain, limits: config.limits, log, onFatal });
  await service.start();
  const http = createWorkerHttpServer({ service, access: workerAccessOf(config.endpoint, config.port) });
  server = http;
  http.listen(config.port, config.host, () => log(`worker service: signer ${signer.address}, endpoint ${config.endpoint}, brain ${config.brain}, listening on ${config.host}:${config.port}`));
  const shutdown = (): void => {
    service.stop();
    http.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  // Fixed words only (identity_key_* codes from loadSignerFile, worker_store_locked); never a key or a path's content.
  const code = error instanceof Error && /^[a-z_0-9]+$/.test(error.message) ? error.message : "start_failed";
  process.stderr.write(`worker service failed to start: ${code}\n`);
  process.exit(1);
});

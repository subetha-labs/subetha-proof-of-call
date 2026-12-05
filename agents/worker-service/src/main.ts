/**
 * Starts the hireable worker service (specs/witness-design.md section 9):
 *
 *   WORKER_DATA_DIR=... WORKER_SIGNER_KEY_FILE=... WORKER_ENDPOINT=https://.../mcp WORKER_ENS_NAMES=<name> \
 *   WORKER_BRAIN=anthropic-api npx tsx agents/worker-service/src/main.ts
 *
 * The identity key is read from the configured file; the model credential (for `anthropic-api`) is found by the SDK
 * in the environment and never read or printed here. Only the signer address, the endpoint and the brain are logged.
 * TLS for the https endpoint is terminated in front of this process (it listens on loopback by default).
 *
 * Worker-executor mode (specs/worker-executor-design.md 7; `WORKER_EXECUTOR`, `WORKER_EXECUTION_DIR`, …): the
 * execution store and the executor are built, and the executor's startup (design 7.4: lock, filesystem checks,
 * reconciliation, collector, readiness) completes BEFORE the listener serves any tool. Until task WK3 supplies the
 * real runner, the runner here refuses everything: it cannot list the run root, so the executor is never enabled
 * (`executor_off`, no v2 acceptance) and nothing under the run root is touched.
 */
import { loadSignerFile } from "../../../packages/identity/src/sign.js";
import { brainFactory } from "./brain.js";
import { workerConfigFromEnv } from "./config.js";
import { ExecutionStore } from "./execution-store.js";
import { executorBoundsV1, startupWithLockRetry, unavailableRunner, WorkerExecutor } from "./executor.js";
import { createWorkerHttpServer, workerAccessOf } from "./mcp.js";
import { taskViewOf, WorkerService } from "./service.js";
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
  let executor: WorkerExecutor | undefined;
  let executionStore: ExecutionStore | undefined;
  if (config.executor !== undefined) {
    executionStore = new ExecutionStore(config.executor.executionDir, executorBoundsV1(), Date.now);
    executor = new WorkerExecutor({
      store: executionStore,
      runner: unavailableRunner(),
      sign: (text) => signer.signText(text),
      address: signer.address,
      config: config.executor,
      now: Date.now,
      taskOf: (taskId) => {
        const task = store.get(taskId);
        return task === undefined ? undefined : taskViewOf(task, Date.now());
      },
      log,
    });
    // Design 7.4: before any tool is served. A held lock (another instance, or one acquiring now) is retried with
    // bounded backoff and never proceeds to reconciliation; after the last attempt, and on any other error, no start.
    const report = await startupWithLockRetry(executor);
    log(`worker executor: ${report.enabled ? "enabled" : "not enabled"}${report.reasons.length > 0 ? ` (${report.reasons.join(", ")})` : ""}`);
  }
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
  const service = new WorkerService({
    store,
    signer,
    own: { endpoint: config.endpoint, ensNames: config.ensNames },
    brainFor: brainFactory(config),
    brainName: config.brain,
    limits: config.limits,
    log,
    onFatal,
    ...(executor === undefined ? {} : { executor }),
  });
  await service.start();
  const http = createWorkerHttpServer({ service, access: workerAccessOf(config.endpoint, config.port) });
  server = http;
  http.listen(config.port, config.host, () => log(`worker service: signer ${signer.address}, endpoint ${config.endpoint}, brain ${config.brain}, listening on ${config.host}:${config.port}`));
  const shutdown = (): void => {
    service.stop();
    executor?.stop();
    http.close(() => {
      store.close();
      executionStore?.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error: unknown) => {
  // Fixed words only (identity_key_* codes from loadSignerFile, worker_store_locked, execution_store_locked); never a
  // key or a path's content.
  const message = error instanceof Error ? error.message : "";
  const code = /^[a-z_0-9]+$/.test(message) ? message : (/^execution_store_[a-z_]+/.exec(message)?.[0] ?? "start_failed");
  process.stderr.write(`worker service failed to start: ${code}\n`);
  process.exit(1);
});

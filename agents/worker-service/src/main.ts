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
 * execution store, the real runner (`runner.ts`: the committed gated supervisor and loopback forwarder, the grantee
 * attach) and the executor are built, and the executor's startup (design 7.4: lock, filesystem checks,
 * reconciliation and containment, collector, readiness) completes BEFORE the listener serves any tool. Every
 * obligation the startup could not close is listed by its key in the startup report.
 *
 * The operator command (design 7.1, 7.4; tasks "From WS3"):
 *
 *   <the service's environment> npx tsx agents/worker-service/src/main.ts executor-resolve <key>
 *
 * - Run it as the service's user with the service's environment (the same environment file): it needs the same
 *   directories, the identity key (a recovered call's statement is signed) and permission to signal the service's
 *   own process groups.
 * - THE SERVICE MUST BE STOPPED. The command takes the task store's lock and the execution store's single-instance
 *   lock exactly as the service does and refuses (exit 3) while either is held; it never waits for one.
 * - It first runs the service's own startup reconciliation (design 7.4 (i)–(vii): nothing is started, owned residue
 *   whose groups are confirmed gone is cleaned, anything unexpected is quarantined), then resolves `<key>` through
 *   `WorkerExecutor.resolve` — the only route to the runner's operator-authorized path. An obligation that an
 *   execution record owns and whose process groups are gone is therefore already closed by that reconciliation; the
 *   command reports it `resolved` all the same.
 * - `<key>` is `<taskId>-<seq>` for an execution, `entry-<sha256 of the entry name>` for a run-root entry no record
 *   owns. Without a key, or with an unknown one, it lists the keys that are outstanding.
 * - For an entry no record owns, running the command IS the operator's statement that nothing of it is running: the
 *   command prints the entry's name and says that it removes it, before it does. For an execution the recorded
 *   process groups are checked again; if one cannot be confirmed gone nothing is deleted.
 * - Output: fixed lines on stdout. Exit 0 `resolved`; 1 `unconfirmed` (the completion of the named obligation could not
 *   be confirmed — NOT "nothing changed": the startup reconciliation may have changed other obligations, and the named
 *   one may be partly or wholly cleaned, its quarantine or record already resolved before a later step failed); 2
 *   usage or configuration; 3 a lock is held (the service is running); 4 `unknown` key (nothing is done for that key;
 *   the startup reconciliation may still have changed obligations). Then start the service: its startup evaluates
 *   readiness again, and its report shows what is outstanding.
 */
import { startForwarder } from "../../requester/src/forwarder.js";
import { loadSignerFile, type IdentitySigner } from "../../../packages/identity/src/sign.js";
import { confirmGroupGone, startGated } from "../../../packages/runtime/src/gated-exec.js";
import { attachGrantee } from "./attach-client.js";
import { brainFactory } from "./brain.js";
import { workerConfigFromEnv, type WorkerServiceConfig } from "./config.js";
import { ExecutionStore, ExecutionStoreError } from "./execution-store.js";
import { executorBoundsV1, startupWithLockRetry, WorkerExecutor, type ExecutorConfig } from "./executor.js";
import { createWorkerHttpServer, workerAccessOf } from "./mcp.js";
import { createRunner } from "./runner.js";
import { taskViewOf, WorkerService } from "./service.js";
import { TaskStore } from "./store.js";

const log = (line: string): void => void process.stdout.write(`${line}\n`);

/** The executor over the real runner: the same wiring for the service and for the operator command. */
function buildExecutor(executorConfig: ExecutorConfig, signer: IdentitySigner, store: TaskStore, options: { collectEveryMs?: number } = {}): { executor: WorkerExecutor; executionStore: ExecutionStore } {
  const bounds = executorBoundsV1();
  const executionStore = new ExecutionStore(executorConfig.executionDir, bounds, Date.now);
  const runner = createRunner({
    config: executorConfig,
    bounds,
    startGated,
    confirmGroupGone,
    startForwarder,
    attach: attachGrantee,
    signText: (text) => signer.signText(text),
    address: signer.address,
    now: Date.now,
  });
  const executor = new WorkerExecutor({
    store: executionStore,
    runner,
    sign: (text) => signer.signText(text),
    address: signer.address,
    config: executorConfig,
    now: Date.now,
    taskOf: (taskId) => {
      const task = store.get(taskId);
      return task === undefined ? undefined : taskViewOf(task, Date.now());
    },
    log,
    ...(options.collectEveryMs === undefined ? {} : { collectEveryMs: options.collectEveryMs }),
  });
  return { executor, executionStore };
}

/** One line per obligation the startup could not close (design 7.4: listed in the startup report). `undefined`: the store cannot be listed. */
function outstanding(executionStore: ExecutionStore): { key: string; line: string }[] | undefined {
  try {
    const listing = executionStore.list();
    const quarantined = new Set(listing.quarantine.map((record) => record.key));
    const out: { key: string; line: string }[] = [];
    for (const record of listing.quarantine) {
      const entry = record.origin === "execution" ? record.runToken : record.entryName;
      out.push({ key: record.key, line: `${record.key} (quarantine, ${record.origin === "execution" ? "execution" : "no record owns it"}, run-root entry ${JSON.stringify(entry ?? "")})` });
    }
    for (const record of listing.records) {
      const key = `${record.taskId}-${record.seq}`;
      if (record.cleanup !== "done" && !quarantined.has(key)) out.push({ key, line: `${key} (execution, cleanup ${record.cleanup}, run-root entry ${JSON.stringify(record.runToken)})` });
    }
    return out;
  } catch {
    return undefined;
  }
}

function loadConfig(): WorkerServiceConfig {
  const loaded = workerConfigFromEnv(process.env);
  if (!loaded.ok) {
    process.stderr.write(`${loaded.reason}\n`);
    process.exit(2);
  }
  return loaded.config;
}

/** `executor-resolve <key>`: see the header. Returns the exit code. */
async function resolveCommand(args: readonly string[]): Promise<number> {
  const say = (line: string): void => log(`executor-resolve: ${line}`);
  const key = args[0];
  if (args.length > 1 || (key !== undefined && !/^[A-Za-z0-9._-]{1,200}$/.test(key))) {
    process.stderr.write("usage: executor-resolve <key>   (the service stopped; the service's user and environment)\n");
    return 2;
  }
  const config = loadConfig();
  if (config.executor === undefined) {
    process.stderr.write("executor-resolve: no executor is configured (WORKER_EXECUTION_DIR is not set)\n");
    return 2;
  }
  const signer = loadSignerFile(config.signerKeyFile, config.expectedAddress === undefined ? {} : { expectedAddress: config.expectedAddress });
  const store = new TaskStore(config.dataDir);
  try {
    store.open();
  } catch (error) {
    if (error instanceof Error && error.message === "worker_store_locked") {
      process.stderr.write("executor-resolve: the task store is locked: stop the worker service first\n");
      return 3;
    }
    throw error;
  }
  const { executor, executionStore } = buildExecutor(config.executor, signer, store, { collectEveryMs: 0 });
  try {
    // What was outstanding when the command began (a read; nothing is changed before the lock is held).
    const before = new Set((outstanding(executionStore) ?? []).map((entry) => entry.key));
    try {
      // One attempt, no waiting: a held lock means the service (or another command) is running.
      await executor.startup();
    } catch (error) {
      if (error instanceof ExecutionStoreError && error.code === "locked") {
        process.stderr.write("executor-resolve: the execution store is locked: stop the worker service first\n");
        return 3;
      }
      throw error;
    }
    const listKeys = (): void => {
      const entries = outstanding(executionStore);
      if (entries === undefined) say("the execution store cannot be listed");
      else if (entries.length === 0) say("nothing is outstanding");
      else for (const entry of entries) say(`outstanding: ${entry.line}`);
    };
    const readiness = (): void => {
      const reasons = executor.reasons();
      say(executor.enabled() ? "the executor is ready; start the service" : `the executor is still not enabled (${reasons.length > 0 ? reasons.join(", ") : "paused"}); start the service to evaluate readiness again`);
    };
    if (key === undefined) {
      listKeys();
      process.stderr.write("usage: executor-resolve <key>\n");
      return 2;
    }
    const now = outstanding(executionStore);
    if (before.has(key) && now !== undefined && !now.some((entry) => entry.key === key)) {
      // An obligation an execution record owns, whose process groups the startup reconciliation just confirmed gone.
      say(`${key}: resolved — this command's startup reconciliation confirmed its recorded process groups gone and removed its run directory`);
      readiness();
      return 0;
    }
    // Exit 1 never claims that nothing changed (runbook, "Quarantine and executor-resolve"): the startup reconciliation
    // above may have changed obligations, and a resolution can fail after part of it is done (the entry removed and
    // its sync failed; the quarantine resolved, or the record published `cleanup: "done"`, before the slot release).
    const mayHaveChanged = (): void => {
      say(`${key}: cleanup or record resolution may already have occurred, and this command's startup reconciliation may have changed other obligations; do not assume the key remains outstanding: the next start's report shows what is`);
    };
    let quarantine: ReturnType<ExecutionStore["readQuarantine"]>;
    try {
      quarantine = executionStore.readQuarantine(key);
    } catch {
      say(`${key}: unconfirmed — the quarantine record cannot be read, so the completion of this obligation could not be confirmed`);
      mayHaveChanged();
      return 1;
    }
    if (quarantine !== undefined && quarantine.origin !== "execution") {
      // Said BEFORE anything is deleted: what is removed, and on whose word.
      say(`${key} is the run-root entry ${JSON.stringify(quarantine.entryName ?? "")}. No execution record owns it, so nothing can be checked about it.`);
      say("Running this command is the operator's statement that nothing of that entry is running. The entry is removed now.");
    } else {
      say(`${key}: the recorded process groups are checked again; nothing of this obligation is removed unless every one is confirmed gone.`);
    }
    const outcome = await executor.resolve(key);
    if (outcome === "unknown") {
      say(`${key}: unknown — no outstanding cleanup has this key; this resolution did nothing for it, but this command's startup reconciliation and collection may have changed obligations`);
      listKeys();
      return 4;
    }
    if (outcome === "unconfirmed") {
      say(`${key}: unconfirmed — the completion of this obligation could not be confirmed (for example: a recorded process group could not be confirmed gone, the entry could not be removed or its removal synced, a store write or the slot release failed, or the store could not be read)`);
      mayHaveChanged();
      return 1;
    }
    say(`${key}: resolved — cleanup confirmed, the obligation is closed`);
    readiness();
    return 0;
  } finally {
    executor.stop();
    executionStore.close();
    store.close();
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "executor-resolve") {
    // The exit code is set and the process ends by itself, so every line above reaches a piped stdout first.
    process.exitCode = await resolveCommand(process.argv.slice(3));
    return;
  }
  const config = loadConfig();
  const signer = loadSignerFile(config.signerKeyFile, config.expectedAddress === undefined ? {} : { expectedAddress: config.expectedAddress });
  const store = new TaskStore(config.dataDir);
  store.open();
  let executor: WorkerExecutor | undefined;
  let executionStore: ExecutionStore | undefined;
  if (config.executor !== undefined) {
    ({ executor, executionStore } = buildExecutor(config.executor, signer, store));
    // Design 7.4: before any tool is served. A held lock (another instance, or one acquiring now) is retried with
    // bounded backoff and never proceeds to reconciliation; after the last attempt, and on any other error, no start.
    const report = await startupWithLockRetry(executor);
    log(`worker executor: ${report.enabled ? "enabled" : "not enabled"}${report.reasons.length > 0 ? ` (${report.reasons.join(", ")})` : ""}`);
    for (const entry of outstanding(executionStore) ?? []) log(`worker executor: unresolved ${entry.line}; resolve it with executor-resolve`);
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

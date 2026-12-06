/**
 * `poc serve` (specs/delegated-d.md DS-1..DS-6, lane R1): the requester as a long-running service on the user's own
 * machine, so hires keep running after the session that started them is closed.
 *
 * - DS-1: one owner of the data directory (the existing lock, `HireBudget.open`); SIGTERM / SIGINT stop it
 *   gracefully: no new hire or call starts after the stop request, a call in flight finishes or stays resumable, then
 *   the lock is given back. SIGHUP (the terminal closing) is ignored.
 * - DS-2: at start every unfinished task of the data directory is resumed from its records (never a second purchase,
 *   reservation or child), one at a time through the core's queue.
 * - DS-3: submission and status are local only: `poc mcp` (its front end) or `poc serve submit|status|result` talk to it
 *   over a Unix domain socket in the 0700 data directory (`serve.sock`, 0600). Nothing listens on a network interface;
 *   every exchange with the witness and the workers is initiated by the requester.
 * - DS-4: the log is bounded (`serve.log`, rotated to `serve.log.1` at 1 MiB) and a line that contains a secret this
 *   process knows (the Router token, any task's or call's secret) is replaced before it is written.
 * - DS-5 (as amended by specs/requester-crash-recovery.md 2.1): a lock whose owner is confirmed dead is taken over
 *   automatically, and the takeover is logged with the dead owner's pid and the lock's age; any other lock that
 *   blocks is reported with its pid (if it names one) and age, and is never deleted or taken over automatically. At
 *   start the service lists what is eligible for a takeover and what stays blocked.
 * - DS-6: the default path is unchanged; `poc mcp` without a running daemon behaves as before.
 */
import { appendFileSync, chmodSync, existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";

import { resolveWorkerView, type EnsResolutionPort } from "../../../agents/requester/src/hire-ens.js";
import { HireBudget, type OpenResult } from "../../../agents/requester-mcp/src/budget.js";
import { callSecretsOf, containsSecret, RequesterCore, type DelegatedOption, type Result, type TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";
import { privateDir } from "../../runtime/src/fsutil.js";
import { tasksDir } from "./config.js";
import { prepareRequester, type NewWorkGate } from "./mcp.js";
import { TOOLKIT_VERSION } from "./pins.js";
import { MAX_LINE_BYTES, socketPathOf, socketPathProblem } from "./serve-client.js";

export const LOG_FILE = "serve.log";
export const MAX_LOG_BYTES = 1024 * 1024;
/** How long a graceful stop waits for the call in flight before the process gives the lock back and exits anyway. */
export const STOP_GRACE_MS = 120_000;

/** DS-4: a size-capped log that never writes a line carrying a known secret. */
export class ServeLog {
  readonly file: string;
  readonly #secrets: () => readonly string[];
  readonly #echo: ((line: string) => void) | undefined;

  constructor(dataDir: string, secrets: () => readonly string[], echo?: (line: string) => void) {
    this.file = path.join(dataDir, LOG_FILE);
    this.#secrets = secrets;
    this.#echo = echo;
  }

  write(lineIn: string): void {
    // The whole line is checked before it is cut, so a secret across the cut cannot leak in part.
    let line = lineIn.replace(/[\r\n]+/g, " ");
    try {
      if (containsSecret(line, this.#secrets())) line = "[withheld: this log line contained a secret]";
    } catch {
      line = "[withheld: the secret check failed]";
    }
    line = line.slice(0, 2_000);
    const stamped = `${new Date().toISOString()} ${line}\n`;
    try {
      if (existsSync(this.file) && statSync(this.file).size + Buffer.byteLength(stamped, "utf8") > MAX_LOG_BYTES) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, stamped, { mode: 0o600 });
    } catch {
      // Logging never stops the service.
    }
    this.#echo?.(stamped.trimEnd());
  }
}

/**
 * DS-5: the operator is told who holds the lock and since when; the lock is never removed for them. A live owner and
 * a lock file of an older build are told as they always were; a lock whose owner could not be confirmed gone for
 * another reason is told with the lock module's own line (requester-crash-recovery 3.7).
 */
export function serveLockMessage(refused: Exclude<OpenResult, { ok: true }>, now: number = Date.now()): string {
  if (refused.reason !== "data_directory_in_use") return "the data directory cannot be used";
  if (refused.row !== undefined && refused.row !== "old_format" && refused.blockLine !== undefined) return `the data directory is locked and was not taken over: ${refused.blockLine}`;
  let age = "of unknown age";
  try {
    const seconds = Math.max(0, Math.round((now - statSync(refused.lockFile).mtimeMs) / 1000));
    age = `${seconds} s old`;
  } catch {
    // The lock vanished meanwhile; still reported.
  }
  const owner = refused.ownerPid === undefined ? "its owner is not readable from the lock" : `it names process ${refused.ownerPid}, which ${refused.ownerAlive === true ? "is running" : "is NOT running now (a stale lock)"}`;
  return `the data directory is locked (${age}): ${owner}. If a poc serve or poc mcp is running on it, use or stop that one. If none is running, remove the lock file by hand and start again: ${refused.lockFile}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => (typeof value === "number" ? value : Number.NaN);

function delegatedOf(value: unknown): DelegatedOption | undefined {
  if (!isRecord(value)) return undefined;
  return { maxChildren: num(value["maxChildren"]), childNames: Array.isArray(value["childNames"]) ? value["childNames"].filter((name): name is string => typeof name === "string") : [] };
}

export interface ServeOptions {
  readonly dataDir: string;
  readonly core: RequesterCore;
  readonly resolve?: EnsResolutionPort;
  /** `prepareRequester`'s gate for new work (absent: new work is not gated, as in tests that build their own core). */
  readonly newWork?: NewWorkGate;
  readonly log: ServeLog;
}

export interface ServeHandle {
  readonly socketPath: string;
  /** Ids of the unfinished tasks queued for resumption at start (DS-2). */
  readonly resumed: readonly string[];
  /** Graceful stop (DS-1): stop accepting, let the core stop at its next safe point, give the data directory back. */
  stop(): Promise<void>;
}

const NEW_WORK_OPS: ReadonlySet<string> = new Set(["list_providers", "create_mandate", "hire_worker", "submit"]);
/** How far ahead a submit's optional `notAfterMs` may lie. */
export const MAX_NOT_AFTER_AHEAD_MS = 3_600_000;

/** The requests the socket answers. Every answer is the core's guarded `Result`. */
export async function answer(core: RequesterCore, resolve: EnsResolutionPort | undefined, op: string, args: Record<string, unknown>, newWork?: NewWorkGate): Promise<Result<unknown>> {
  // New work needs the witness catalogue; while it is not known it is refused here, and everything about existing
  // tasks is answered as always.
  if (newWork !== undefined && NEW_WORK_OPS.has(op)) {
    const ready = await newWork.ready();
    if (!ready.ok) return core.guarded<unknown>(ready);
  }
  switch (op) {
    case "ping":
      return { ok: true, value: { service: "poc-serve", version: TOOLKIT_VERSION } };
    case "list_providers":
      return core.listProviders();
    case "resolve_worker":
      if (resolve === undefined) return { ok: false, error: "ens_not_configured", detail: "No ENS RPC is configured for the requester service: run poc setup --ens-rpc-url <url>, or set ENS_RPC_URL for poc serve." };
      return core.guarded(await resolveWorkerView(resolve, str(args["name"])));
    case "create_mandate":
      return core.createMandate({ allowedApis: Array.isArray(args["allowedApis"]) ? (args["allowedApis"] as string[]) : [], perCallMax: str(args["perCallMax"]), totalMax: str(args["totalMax"]), maxCalls: num(args["maxCalls"]), expiresInMinutes: num(args["expiresInMinutes"]) });
    case "hire_worker": {
      const delegated = delegatedOf(args["delegated"]);
      // A named mode is passed as given: the core refuses any value it does not allow, never replacing it by another.
      return core.hireEns({ mandateId: str(args["mandateId"]), task: str(args["task"]), name: str(args["name"]), ...(delegated === undefined ? {} : { delegated }), ...(args["mode"] === undefined ? {} : { mode: args["mode"] as TaskExecutionMode }) });
    }
    case "submit": {
      // `poc serve submit`: a mandate and a hire in one request.
      // Optional `notAfterMs` (absolute ms, set by the caller; the CLI never sends it): checked here, after the gate's
      // readiness refresh and right before the mandate is created; once passed, nothing is created.
      if (args["notAfterMs"] !== undefined) {
        const notAfter = args["notAfterMs"];
        const now = Date.now();
        if (typeof notAfter !== "number" || !Number.isSafeInteger(notAfter) || notAfter > now + MAX_NOT_AFTER_AHEAD_MS) return { ok: false, error: "bad_not_after", detail: "notAfterMs must be an absolute time in milliseconds, at most one hour ahead." };
        if (now > notAfter) return { ok: false, error: "submission_stale", detail: "This submission was processed after its notAfterMs; no mandate or task was created." };
      }
      const mandate = core.createMandate({ allowedApis: Array.isArray(args["allowedApis"]) ? (args["allowedApis"] as string[]) : [], perCallMax: str(args["perCallMax"]), totalMax: str(args["totalMax"]), maxCalls: num(args["maxCalls"]), expiresInMinutes: num(args["expiresInMinutes"]) });
      if (!mandate.ok) return mandate;
      const delegated = delegatedOf(args["delegated"]);
      return core.hireEns({ mandateId: String(mandate.value["mandateId"]), task: str(args["task"]), name: str(args["name"]), ...(delegated === undefined ? {} : { delegated }) });
    }
    case "task_status":
      return core.waitStatus(str(args["taskId"]), typeof args["waitSeconds"] === "number" ? args["waitSeconds"] : undefined);
    case "get_result":
      return core.getResult(str(args["taskId"]));
    case "audit_task":
      return core.auditTask(str(args["taskId"]));
    default:
      return { ok: false, error: "unknown_request", detail: "The requester service does not know this request." };
  }
}

/**
 * Serves `options.core` on the data directory's socket. The caller owns the data directory already (the core's
 * budget holds its lock), so a socket file found there is left over from a daemon that is gone and is replaced.
 */
export async function startServe(options: ServeOptions): Promise<ServeHandle> {
  const { core, log } = options;
  privateDir(options.dataDir);
  const socketPath = socketPathOf(options.dataDir);
  rmSync(socketPath, { force: true });
  const connections = new Set<Socket>();
  let stopping = false;
  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(message) || typeof message["id"] !== "number" || typeof message["op"] !== "string") continue;
        const id = message["id"];
        const op = message["op"];
        const args = isRecord(message["args"]) ? message["args"] : {};
        void (async () => {
          let result: Result<unknown>;
          try {
            result = stopping && op !== "ping" && op !== "task_status" && op !== "get_result" ? { ok: false, error: "stopping", detail: "The requester service is stopping." } : await answer(core, options.resolve, op, args, options.newWork);
          } catch {
            result = { ok: false, error: "requester_error", detail: "The requester service could not answer this request." };
          }
          if (op === "hire_worker" || op === "submit") log.write(`request ${op}: ${result.ok ? `accepted ${String((result.value as Record<string, unknown>)["taskId"])}` : `refused ${result.error}`}`);
          if (!socket.destroyed) socket.write(`${JSON.stringify({ id, result })}\n`);
        })();
      }
    });
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => connections.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(socketPath, 0o600);
  const resumed = core.resumeTasks();
  log.write(`serving on ${socketPath}${resumed.length === 0 ? "" : `; resuming ${resumed.length} unfinished task(s): ${resumed.join(", ")}`}`);
  // The start report of the per-home locks (requester-crash-recovery 3.7). `eligible for takeover` is a FORECAST from
  // an inspection that changed nothing: the takeover itself is logged later, once, by the resumed hire when it
  // acquires that lock. A lock whose owner cannot be confirmed gone gets its block line; a task that any held lock
  // keeps from being resumed gets the `NOT resumed` line. The lines are the lock module's texts as they are (each
  // names the lock by its path, which holds the task's id).
  for (const report of core.lockReport()) {
    for (const lock of report.eligible) if (lock.line !== undefined) log.write(lock.line);
    for (const lock of report.blocking) if (lock.line !== undefined) log.write(lock.line);
  }
  for (const stale of core.staleLocks()) log.write(`task ${stale.taskId} NOT resumed: lock file(s) left by a process that is gone (remove by hand after checking, then restart): ${stale.locks.join(" ")}`);
  return {
    socketPath,
    resumed,
    stop: async () => {
      if (stopping) return;
      stopping = true;
      log.write("stop requested: no new hire or call starts; waiting for the call in flight");
      // The core's stop flag is set synchronously here: no hire, request or call starts after this line.
      const shutdown = core.shutdown();
      // No new connection; open ones (a `poc mcp` front end) are closed, so they cannot hold the stop.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of connections) socket.destroy();
      await closed;
      await shutdown;
      rmSync(socketPath, { force: true });
      log.write("stopped; the data directory is free");
    },
  };
}

/** `poc serve`: the process entry point. Keeps running until SIGTERM / SIGINT. */
export async function runServe(dataDir: string, env: Readonly<Record<string, string | undefined>>): Promise<void> {
  const die = (reason: string): never => {
    process.stderr.write(`poc serve: ${reason}\n`);
    process.exit(1);
  };
  privateDir(dataDir);
  let secrets: () => readonly string[] = () => [];
  const log = new ServeLog(dataDir, () => secrets(), (line) => void process.stderr.write(`poc serve: ${line}\n`));
  const prepared = await prepareRequester(dataDir, env, die, { log: (line) => log.write(line) });
  const baseDir = tasksDir(dataDir);
  // A takeover of the data directory's lock from an owner that is confirmed dead, or the reason it was not taken
  // over, is written to the service log by the lock module (once).
  const opened = HireBudget.open(baseDir, { log: (line) => log.write(line) });
  if (!opened.ok) return die(serveLockMessage(opened));
  const seam = prepared.deps.hireEns;
  const core = new RequesterCore({ ...prepared.deps, budget: opened.budget, baseDir });
  // Every task's secrets are read from its home: a log line that would carry one is withheld (DS-4).
  secrets = () => {
    const out = [...prepared.deps.secrets];
    try {
      for (const name of taskDirsOf(baseDir)) out.push(...callSecretsOf(path.join(baseDir, name, "requester-home")));
    } catch {
      // No tasks yet.
    }
    return out;
  };
  if (seam === undefined) log.write("ENS is not configured: hires by ENS name (and their resumption) are refused until it is");
  let handle: ServeHandle;
  try {
    handle = await startServe({ dataDir, core, log, newWork: prepared.newWork, ...(prepared.resolve === undefined ? {} : { resolve: prepared.resolve }) });
  } catch (error) {
    opened.budget.close();
    const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? ` (${(error as { code: string }).code})` : "";
    const tooLong = socketPathProblem(socketPathOf(dataDir));
    return die(`could not open the local socket in the data directory${code}${tooLong === undefined ? "" : `: ${tooLong}`}`);
  }
  log.write(`poc serve ${TOOLKIT_VERSION} running (${prepared.summary}); pid ${process.pid}`);
  let ending = false;
  const end = (): void => {
    if (ending) return;
    ending = true;
    const giveUp = setTimeout(() => {
      log.write("the call in flight did not finish in time; it stays resumable from its records");
      opened.budget.close();
      process.exit(1);
    }, STOP_GRACE_MS);
    void handle.stop().finally(() => {
      clearTimeout(giveUp);
      process.exit(0);
    });
  };
  process.once("SIGTERM", end);
  process.once("SIGINT", end);
  // The terminal that started it closing is not a stop request.
  process.on("SIGHUP", () => log.write("SIGHUP ignored (stop with SIGTERM or Ctrl-C)"));
}

/** The task directories of the data directory (bounded). */
function taskDirsOf(dir: string): string[] {
  return readdirSync(dir).filter((name) => /^task-[a-z0-9-]{1,64}$/.test(name)).slice(0, 256);
}

/**
 * The local channel to a running `poc serve` (specs/delegated-d.md DS-3): a Unix domain socket in the data directory
 * (`serve.sock`, mode 0600 inside the 0700 data directory). Nothing listens on a network interface. One JSON object per
 * line each way: `{ id, op, args }` → `{ id, result }`, where `result` is the requester core's own `Result` (already
 * checked by the daemon's last guard against every secret it knows).
 */
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";

import type { Result } from "../../../agents/requester-mcp/src/core.js";
import type { ToolkitCore } from "../../../agents/requester-mcp/src/tools.js";

export const SOCKET_FILE = "serve.sock";

/**
 * A Unix domain socket's path has a small fixed limit (the kernel's `sun_path`: 104 bytes on macOS and the BSDs, 108
 * on Linux). The socket lives in the data directory, so a long data directory path cannot hold one. This is only an
 * explanation for a socket that could NOT be opened: it never refuses a path beforehand (the exact boundary depends
 * on the system). Returns what to tell the user when the path is long enough to be the likely reason, else
 * `undefined`.
 */
export function socketPathProblem(socketPath: string): string | undefined {
  const bytes = Buffer.byteLength(socketPath);
  return bytes < 104 ? undefined : `the data directory path is probably too long for the service's local socket (${socketPath} is ${bytes} bytes; local socket paths are limited to about 104 bytes on macOS and 108 on Linux): choose a shorter data directory (--data-dir, or POC_DATA_DIR)`;
}
/** One request or answer line at most (a task status or a result is far smaller). */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** The longest a request may take: task_status waits up to 50 s. */
const REQUEST_TIMEOUT_MS = 120_000;

export function socketPathOf(dataDir: string): string {
  return path.join(dataDir, SOCKET_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResult(value: unknown): value is Result<unknown> {
  return isRecord(value) && (value["ok"] === true ? "value" in value : value["ok"] === false && typeof value["error"] === "string" && typeof value["detail"] === "string");
}

export interface DaemonClient {
  request(op: string, args?: Record<string, unknown>): Promise<Result<unknown>>;
  close(): void;
}

/**
 * Connects to the daemon of `dataDir`, or `undefined` when none answers (no socket file, or a socket file left by a
 * daemon that is gone: then the caller owns the data directory as before, and its lock decides).
 */
export async function connectDaemon(dataDir: string, options: { readonly timeoutMs?: number } = {}): Promise<DaemonClient | undefined> {
  const file = socketPathOf(dataDir);
  if (!existsSync(file)) return undefined;
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const connection = createConnection(file);
      const timer = setTimeout(() => {
        connection.destroy();
        reject(new Error("timeout"));
      }, options.timeoutMs ?? 2_000);
      connection.once("connect", () => {
        clearTimeout(timer);
        resolve(connection);
      });
      connection.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } catch {
    return undefined;
  }
  const client = new SocketClient(socket);
  const ping = await client.request("ping").catch(() => undefined);
  if (ping === undefined || !ping.ok) {
    client.close();
    return undefined;
  }
  return client;
}

class SocketClient implements DaemonClient {
  readonly #socket: Socket;
  readonly #pending = new Map<number, { resolve: (value: Result<unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #buffer = "";
  #next = 1;
  #closed = false;

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#data(chunk));
    socket.on("close", () => this.#fail("daemon_gone"));
    socket.on("error", () => this.#fail("daemon_gone"));
  }

  #data(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_LINE_BYTES) {
      this.#fail("answer_too_large");
      this.#socket.destroy();
      return;
    }
    for (let index = this.#buffer.indexOf("\n"); index >= 0; index = this.#buffer.indexOf("\n")) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(message) || typeof message["id"] !== "number") continue;
      const pending = this.#pending.get(message["id"]);
      if (pending === undefined) continue;
      this.#pending.delete(message["id"]);
      clearTimeout(pending.timer);
      pending.resolve(isResult(message["result"]) ? message["result"] : { ok: false, error: "daemon_answer_invalid", detail: "The requester service answered something that is not a result." });
    }
  }

  #fail(reason: string): void {
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.#pending.delete(id);
    }
  }

  request(op: string, args: Record<string, unknown> = {}): Promise<Result<unknown>> {
    if (this.#closed) return Promise.reject(new Error("daemon_gone"));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("timeout"));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer });
      this.#socket.write(`${JSON.stringify({ id, op, args })}\n`);
    });
  }

  close(): void {
    this.#closed = true;
    this.#socket.end();
  }
}

const GONE: Result<never> = { ok: false, error: "requester_service_unreachable", detail: "The requester service (poc serve) did not answer. Hires it accepted keep running there; start it again with poc serve if it stopped." };

/** The toolkit server's view of the daemon: every tool is one request. */
export class DaemonCore implements ToolkitCore {
  readonly #client: DaemonClient;
  constructor(client: DaemonClient) {
    this.#client = client;
  }
  async #ask(op: string, args: Record<string, unknown> = {}): Promise<Result<unknown>> {
    try {
      return await this.#client.request(op, args);
    } catch {
      return GONE;
    }
  }
  listProviders(): Promise<Result<unknown>> {
    return this.#ask("list_providers");
  }
  createMandate(input: Record<string, unknown> & object): Promise<Result<unknown>> {
    return this.#ask("create_mandate", { ...input });
  }
  hireEns(input: Record<string, unknown> & object): Promise<Result<unknown>> {
    return this.#ask("hire_worker", { ...input });
  }
  waitStatus(taskId: string, waitSeconds: number | undefined): Promise<Result<unknown>> {
    return this.#ask("task_status", { taskId, ...(waitSeconds === undefined ? {} : { waitSeconds }) });
  }
  getResult(taskId: string): Promise<Result<unknown>> {
    return this.#ask("get_result", { taskId });
  }
  auditTask(taskId: string): Promise<Result<unknown>> {
    return this.#ask("audit_task", { taskId });
  }
  resolveView(name: string): Promise<Result<unknown>> {
    return this.#ask("resolve_worker", { name });
  }
  /** Answers come from the daemon, already guarded there. */
  guarded<T>(result: Result<T>): Result<T> {
    return result;
  }
}

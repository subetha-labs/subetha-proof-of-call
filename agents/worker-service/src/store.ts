/**
 * The worker service's persisted task store (specs/witness-design.md section 9). One file per task,
 * `<data>/tasks/<sha256(taskId)>.json`, published atomically (temp file, fsync, rename, fsync of the directory)
 * before the service answers. The data directory has a single owner process (`owner.lock`, exclusive creation).
 *
 * Stored per task: the accept input WITHOUT the task secret (only its sha256), the signed acceptance, each published
 * request `{seq, apiId}`, each supplied result (without the secret), and the signed final result.
 *
 * Worker-executor hires (specs/worker-executor-design.md 3.6): `task` is the accepted v2 body WITH its targets — the
 * basis of the executor's target check for the task's life, also after a restart — and `executor` the commitment the
 * v2 acceptance made. Supplies are v2 rows (a response digest, no text). Nothing of a hand-over (the order, the grant,
 * the payment header) is ever written here.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { fsHooks, writeAll } from "../../../packages/runtime/src/fsutil.js";
import { sha256Hex, type HireBinding, type SupplyResultInput, type TaskBody, type WorkerResult } from "../../../packages/protocol/src/witness.js";
import type { SupplyResultInputV2, TaskBodyV2 } from "../../../packages/protocol/src/execution-grant.js";
import type { DelegatedTerms } from "../../../packages/protocol/src/delegated.js";
import type { StoredChildSupply, StoredRequest } from "./delegated.js";

export const WORKER_TASK_VERSION = "subetha-worker-task-v1";

export type StoredSupply = Omit<SupplyResultInput, "taskSecret">;
/** A supply of a worker-executor hire (supply v2): outcome, call number, the digest of the response R decrypted. */
export type StoredSupplyV2 = Omit<SupplyResultInputV2, "taskSecret">;

/** What a worker-executor hire's v2 acceptance committed to (the binary pin and the witness origin). */
export interface StoredExecutorCommitment {
  readonly mode: "worker-executor";
  readonly witnessOrigin: string;
  readonly deliverySha256: string;
}

export interface StoredTask {
  readonly version: typeof WORKER_TASK_VERSION;
  readonly taskId: string;
  readonly hire: HireBinding;
  /** The v1 body; for a worker-executor hire (`executor` present) the accepted v2 body with its targets. */
  readonly task: TaskBody | TaskBodyV2;
  readonly secretSha256: string;
  readonly acceptance: { readonly text: string; readonly signer: string; readonly signature: string };
  readonly acceptedAtMs: number;
  /** End of the task's wall time. */
  readonly deadlineAtMs: number;
  readonly brain: string;
  /** Published requests, in seq order (a `hire` row only in delegated mode). */
  readonly requests: readonly StoredRequest[];
  /** Supplied results, in seq order (a `child_result` row only in delegated mode). */
  readonly supplied: readonly (StoredSupply | StoredChildSupply | StoredSupplyV2)[];
  /** Delegated mode only (specs/delegated-d.md DH-2): the terms R sent with `accept_task`. */
  readonly delegated?: DelegatedTerms;
  /** Worker-executor mode only: present exactly when the acceptance is v2. */
  readonly executor?: StoredExecutorCommitment;
  /** Set when a restart found the brain gone with a request outstanding (design 9 restart rule). */
  readonly restarted?: true;
  /** Set when no more requests may be published (supply timeout, wall time). */
  readonly closing?: string;
  readonly result?: WorkerResult;
}

/**
 * Publishes `text` durably with the shared writer (`packages/runtime/src/fsutil.ts`): `<file>.tmp` created exclusively
 * (a leftover of a crashed write is removed first; this process is the store's single owner), every byte written
 * (`writeAll` continues after short writes), fsync, rename, fsync of the directory. Any failure throws, so the caller
 * never answers as if a write that may not survive had been published.
 */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeAll(fd, Buffer.from(text, "utf8"));
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, file);
  fsHooks.fsyncDir(path.dirname(file));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class TaskStore {
  readonly dir: string;
  private readonly tasksDir: string;
  private readonly lockFile: string;
  private locked = false;

  constructor(dataDir: string) {
    this.dir = dataDir;
    this.tasksDir = path.join(dataDir, "tasks");
    this.lockFile = path.join(dataDir, "owner.lock");
  }

  /**
   * Takes the owner lock by exclusive creation. A lock naming a process that is no longer alive on this host is
   * taken over, and only under a second exclusive lock (`owner.lock.takeover`): two starters can never both replace
   * the same stale lock, because the second finds either the takeover lock or the first one's live lock. A live owner,
   * a lock from another host, or a leftover takeover lock (a crash during a takeover) is a refusal for the operator.
   */
  open(): void {
    mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    const body = JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString() });
    try {
      writeFileSync(this.lockFile, body, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const takeover = `${this.lockFile}.takeover`;
      try {
        writeFileSync(takeover, body, { flag: "wx", mode: 0o600 });
      } catch {
        throw new Error("worker_store_locked");
      }
      try {
        // Re-read under the takeover lock: the decision and the replacement are one exclusive step.
        let holder: { pid?: unknown; host?: unknown } = {};
        try {
          holder = JSON.parse(readFileSync(this.lockFile, "utf8")) as typeof holder;
        } catch {
          throw new Error("worker_store_locked");
        }
        if (holder.host !== os.hostname() || typeof holder.pid !== "number" || holder.pid === process.pid || pidAlive(holder.pid)) throw new Error("worker_store_locked");
        writeAtomic(this.lockFile, body);
      } finally {
        rmSync(takeover, { force: true });
      }
    }
    this.locked = true;
    // Unpublished temp files of a crashed write: the publication never happened, so they are dropped.
    for (const name of readdirSync(this.tasksDir)) if (name.endsWith(".tmp")) rmSync(path.join(this.tasksDir, name), { force: true });
  }

  close(): void {
    if (!this.locked) return;
    this.locked = false;
    rmSync(this.lockFile, { force: true });
  }

  private fileOf(taskId: string): string {
    return path.join(this.tasksDir, `${sha256Hex(taskId)}.json`);
  }

  get(taskId: string): StoredTask | undefined {
    try {
      return JSON.parse(readFileSync(this.fileOf(taskId), "utf8")) as StoredTask;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Publishes the task's whole record atomically (fsync before the caller answers). */
  put(task: StoredTask): void {
    if (!this.locked) throw new Error("worker_store_not_open");
    writeAtomic(this.fileOf(task.taskId), `${JSON.stringify(task)}\n`);
  }

  all(): StoredTask[] {
    const out: StoredTask[] = [];
    for (const name of readdirSync(this.tasksDir)) {
      if (!name.endsWith(".json")) continue;
      out.push(JSON.parse(readFileSync(path.join(this.tasksDir, name), "utf8")) as StoredTask);
    }
    return out;
  }
}

/**
 * The ceiling on everything the requester's agent may commit, kept on disk (specs/requester-agent.md section 3).
 *
 * One file in the data directory records every hire's total cap. A hire is written (temp file, fsync, rename, fsync
 * of the directory: `writePrivateJson`) BEFORE its worker starts, so a restart, a crash or a second server cannot
 * hand the same room out again. What was committed never comes back: to start over, use a new data directory.
 *
 * One process owns a data directory at a time: `owner.lock`, a lock that names its owner
 * (specs/requester-crash-recovery.md, `packages/runtime/src/owner-lock.ts`). It is taken over only from an owner that
 * is confirmed dead — a server that was killed no longer needs a person to remove its lock. A live owner, an owner
 * whose identity cannot be checked and a lock file written by an older build are never taken over and never
 * changed: the start is refused and the lock is reported. A file that is missing where hires already exist, or
 * that is not exactly a budget, is never replaced: hiring is refused and the file is left for the operator.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { privateDir, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { acquire, type AcquireResult, type BlockedRow, type HeldLock } from "../../../packages/runtime/src/owner-lock.js";

export const BUDGET_FILE = "hire-budget.json";
export const LOCK_FILE = "owner.lock";
const VERSION = "requester-hire-budget-v1";
const AMOUNT = /^(0|[1-9][0-9]{0,17})$/;
const TASK_ID = /^task-[a-z0-9-]{1,64}$/;
/** A first use of the lock that never finished (`owner.lock.init-<32 hex>`): not a sign that the directory holds hires. */
const LOCK_INIT = new RegExp(`^${LOCK_FILE.replace(".", "\\.")}\\.init-[0-9a-f]{32}$`);

/** `missing`: no budget file although the directory holds earlier hires. `unreadable`: not a valid budget. `unwritable`: a write failed. */
export type BudgetTrouble = "missing" | "unreadable" | "unwritable";

export type OpenResult =
  | { readonly ok: true; readonly budget: HireBudget }
  | { readonly ok: false; readonly reason: "data_directory_unusable" }
  /**
   * The lock is held by someone else and was not taken over. `ownerPid`: the pid the lock names, if it names one;
   * `ownerAlive`: whether such a process exists now. `row`: absent for a live owner; otherwise why the owner could
   * not be confirmed gone (`old_format`: `lockFile` is a lock file of an older build, left exactly as it is).
   * `blockLine` comes with every `row`: the lock module's report line for it (specification 3.7).
   */
  | { readonly ok: false; readonly reason: "data_directory_in_use"; readonly lockFile: string; readonly ownerPid?: number; readonly ownerAlive?: boolean; readonly row?: BlockedRow; readonly blockLine?: string };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return (error as { code?: string }).code === "EPERM";
  }
}

export class HireBudget {
  readonly #file: string;
  readonly #write: (file: string, value: unknown) => void;
  readonly #hires = new Map<string, bigint>();
  #committed = 0n;
  #trouble: BudgetTrouble | undefined;
  #closed = false;
  /** This process's hold on `owner.lock`: `close` gives back exactly this entry and nothing else. */
  readonly #held: HeldLock;

  private constructor(dir: string, write: (file: string, value: unknown) => void, held: HeldLock) {
    this.#file = path.join(dir, BUDGET_FILE);
    this.#write = write;
    this.#held = held;
  }

  /**
   * Takes ownership of the data directory and reads its budget. The lock is taken through the lock module only
   * (one acquisition, no waiting): of any number of processes starting at once, exactly one holds it, and a build
   * from before the lock named its owner can never hold it at the same time (its exclusive creation fails on the
   * lock directory; its lock file is never replaced by this one).
   *
   *  - Free, or left by an owner that is CONFIRMED DEAD (its process no longer exists, or it was written before the
   *    last boot of this machine): taken, by one rename of exactly the entry that was judged; a takeover is logged
   *    once. The budget file is then read as it was written — a takeover changes nothing else.
   *  - A live owner: refused as before, with the pid and `ownerAlive: true`.
   *  - An owner that cannot be confirmed gone (`row`): refused and reported, nothing taken over or changed. For a
   *    lock FILE of an older build (`old_format`) the pid is read from the file as it always was; a person removes
   *    the file by hand while no server is running.
   *
   * `log` receives the lock module's lines (takeover, block); without it they go to standard error. `isAlive`
   * replaces the existence check behind `ownerAlive` (tests); it decides nothing. `list` replaces the listing of the
   * data directory (tests: a listing that fails). If reading the budget throws, the lock is given back before the
   * error leaves this function.
   */
  static open(dir: string, options: { readonly write?: (file: string, value: unknown) => void; readonly isAlive?: (pid: number) => boolean; readonly log?: (line: string) => void; readonly list?: (dir: string) => string[] } = {}): OpenResult {
    try {
      privateDir(dir);
    } catch {
      return { ok: false, reason: "data_directory_unusable" };
    }
    const lockFile = path.join(dir, LOCK_FILE);
    let acquired: AcquireResult;
    try {
      acquired = acquire(lockFile, options.log === undefined ? {} : { log: options.log });
    } catch {
      return { ok: false, reason: "data_directory_unusable" };
    }
    if (acquired.status !== "held") {
      // The lock could not even be made or kept (an I/O failure, not somebody's lock): as before, unusable.
      if (acquired.status === "blocked" && acquired.row === "lock_io_error") return { ok: false, reason: "data_directory_unusable" };
      let ownerPid = acquired.pid;
      if (acquired.status === "blocked" && acquired.row === "old_format") {
        // A lock file of an older build (`<pid> <token>`): read as it always was, for the report only.
        ownerPid = undefined;
        try {
          const recorded = Number(readFileSync(lockFile, "utf8").trim().split(/\s+/)[0]);
          if (Number.isSafeInteger(recorded) && recorded > 0) ownerPid = recorded;
        } catch {
          // An unreadable lock is still a lock.
        }
      }
      return {
        ok: false,
        reason: "data_directory_in_use",
        lockFile,
        ...(ownerPid === undefined ? {} : { ownerPid, ownerAlive: (options.isAlive ?? alive)(ownerPid) }),
        ...(acquired.status === "blocked" ? { row: acquired.row, blockLine: acquired.message } : {}),
      };
    }
    const budget = new HireBudget(dir, options.write ?? writePrivateJson, acquired.lock);
    try {
      budget.#load(dir, options.list ?? readdirSync);
    } catch (error) {
      // No handle is returned on this path, so nobody could give the directory back later: it is given back here,
      // and the failure is the caller's as it was.
      budget.close();
      throw error;
    }
    return { ok: true, budget };
  }

  #load(dir: string, list: (dir: string) => string[]): void {
    if (!existsSync(this.#file)) {
      // A directory that already holds hires must have its budget: without it nothing says what was committed.
      // The lock itself and a first use of it that never finished are not hires.
      const used = list(dir).some((name) => name !== LOCK_FILE && !LOCK_INIT.test(name) && !name.startsWith(`${BUDGET_FILE}.tmp-`));
      if (used) {
        this.#trouble = "missing";
        return;
      }
      this.#persist();
      return;
    }
    // The whole file is read and checked before any of it is used; a file that fails is left exactly as it is.
    try {
      const doc = JSON.parse(readFileSync(this.#file, "utf8")) as unknown;
      if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Error("shape");
      const value = doc as Record<string, unknown>;
      const hires = value["hires"];
      if (value["version"] !== VERSION || typeof value["committed"] !== "string" || !AMOUNT.test(value["committed"]) || typeof hires !== "object" || hires === null || Array.isArray(hires)) throw new Error("shape");
      const read = new Map<string, bigint>();
      let sum = 0n;
      for (const [id, amount] of Object.entries(hires as Record<string, unknown>)) {
        if (!TASK_ID.test(id) || typeof amount !== "string" || !AMOUNT.test(amount)) throw new Error("entry");
        read.set(id, BigInt(amount));
        sum += BigInt(amount);
      }
      if (sum !== BigInt(value["committed"])) throw new Error("sum");
      for (const [id, amount] of read) this.#hires.set(id, amount);
      this.#committed = sum;
    } catch {
      this.#trouble = "unreadable";
    }
  }

  #persist(): boolean {
    try {
      this.#write(this.#file, { version: VERSION, committed: this.#committed.toString(), hires: Object.fromEntries([...this.#hires].map(([id, amount]) => [id, amount.toString()])) });
      return true;
    } catch {
      this.#trouble = "unwritable";
      return false;
    }
  }

  /** Why hiring is off, when it is. */
  get trouble(): BudgetTrouble | undefined {
    return this.#trouble;
  }

  /** The sum of the total caps of every hire this data directory has ever accepted. */
  get committed(): bigint {
    return this.#committed;
  }

  /**
   * Records a hire's total cap, on disk first. `false`: nothing was recorded (the budget is in trouble, the id is
   * taken, or the write failed) and the hire must not start.
   */
  commit(taskId: string, amount: bigint): boolean {
    if (this.#closed || this.#trouble !== undefined || !TASK_ID.test(taskId) || this.#hires.has(taskId) || amount < 0n) return false;
    this.#hires.set(taskId, amount);
    this.#committed += amount;
    if (this.#persist()) return true;
    // What is on disk no longer matches what was decided: hiring stays off until the operator has looked.
    this.#hires.delete(taskId);
    this.#committed -= amount;
    return false;
  }

  /** Gives the data directory back. The budget file stays. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // Only our own entry: the release names it. If the lock was removed by hand, or taken over, and another server
    // has since taken the directory, the entry there now is theirs and stays (the module logs `lock_lost`).
    try {
      this.#held.release();
    } catch {
      // Nothing else is touched.
    }
  }
}

export type Ceiling = { readonly ok: true; readonly value: bigint } | { readonly ok: false; readonly reason: string };

/**
 * A ceiling from the environment. Absent: the default. `0`: nothing may be committed (hiring is off). Anything else
 * must be a whole number of at most 18 digits; an empty, negative or malformed value is an error, never the default.
 */
export function ceilingFromEnv(name: string, value: string | undefined, fallback: bigint): Ceiling {
  if (value === undefined) return { ok: true, value: fallback };
  if (!AMOUNT.test(value)) return { ok: false, reason: `${name} must be a whole number in the token's smallest unit (0 turns hiring off); it is set to something else` };
  return { ok: true, value: BigInt(value) };
}

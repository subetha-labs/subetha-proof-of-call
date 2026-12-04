/**
 * The ceiling on everything the requester's agent may commit, kept on disk (specs/requester-agent.md section 3).
 *
 * One file in the data directory records every hire's total cap. A hire is written (temp file, fsync, rename, fsync
 * of the directory: `writePrivateJson`) BEFORE its worker starts, so a restart, a crash or a second server cannot
 * hand the same room out again. What was committed never comes back: to start over, use a new data directory.
 *
 * One process owns a data directory at a time (`owner.lock`, taken by exclusive creation and never taken over
 * automatically: a lock left behind by a server that died is removed by hand). A file that is missing where hires already exist, or
 * that is not exactly a budget, is never replaced: hiring is refused and the file is left for the operator.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

import { privateDir, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";

export const BUDGET_FILE = "hire-budget.json";
export const LOCK_FILE = "owner.lock";
const VERSION = "requester-hire-budget-v1";
const AMOUNT = /^(0|[1-9][0-9]{0,17})$/;
const TASK_ID = /^task-[a-z0-9-]{1,64}$/;

/** `missing`: no budget file although the directory holds earlier hires. `unreadable`: not a valid budget. `unwritable`: a write failed. */
export type BudgetTrouble = "missing" | "unreadable" | "unwritable";

export type OpenResult =
  | { readonly ok: true; readonly budget: HireBudget }
  | { readonly ok: false; readonly reason: "data_directory_unusable" }
  /** A lock file exists. `ownerPid`: the pid recorded in it, if readable; `ownerAlive`: whether such a process exists now. */
  | { readonly ok: false; readonly reason: "data_directory_in_use"; readonly lockFile: string; readonly ownerPid?: number; readonly ownerAlive?: boolean };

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
  readonly #lockFile: string;
  readonly #write: (file: string, value: unknown) => void;
  readonly #hires = new Map<string, bigint>();
  #committed = 0n;
  #trouble: BudgetTrouble | undefined;
  #closed = false;
  /** Written into the lock next to the pid: `close` removes the lock only while it still carries this value. */
  readonly #token = randomBytes(12).toString("hex");

  private constructor(dir: string, write: (file: string, value: unknown) => void) {
    this.#file = path.join(dir, BUDGET_FILE);
    this.#lockFile = path.join(dir, LOCK_FILE);
    this.#write = write;
  }

  /**
   * Takes ownership of the data directory and reads its budget. The lock is taken by exclusive creation only: of
   * any number of processes starting at once, exactly one gets it. A lock that already exists is NEVER taken over,
   * whether its owner is alive or not: the caller is told the recorded pid and whether that process exists, and a
   * person removes the file by hand while no server is running. (Taking a dead owner's lock over automatically
   * cannot be made safe with unlink-and-retry: two starters can each remove the other's fresh lock.)
   */
  static open(dir: string, options: { readonly write?: (file: string, value: unknown) => void; readonly pid?: number; readonly isAlive?: (pid: number) => boolean } = {}): OpenResult {
    try {
      privateDir(dir);
    } catch {
      return { ok: false, reason: "data_directory_unusable" };
    }
    const budget = new HireBudget(dir, options.write ?? writePrivateJson);
    try {
      const fd = openSync(budget.#lockFile, "wx", 0o600);
      try {
        writeSync(fd, `${options.pid ?? process.pid} ${budget.#token}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return { ok: false, reason: "data_directory_unusable" };
      let ownerPid: number | undefined;
      try {
        const recorded = Number(readFileSync(budget.#lockFile, "utf8").trim().split(/\s+/)[0]);
        if (Number.isSafeInteger(recorded) && recorded > 0) ownerPid = recorded;
      } catch {
        // An unreadable lock is still a lock.
      }
      return { ok: false, reason: "data_directory_in_use", lockFile: budget.#lockFile, ...(ownerPid === undefined ? {} : { ownerPid, ownerAlive: (options.isAlive ?? alive)(ownerPid) }) };
    }
    budget.#load(dir);
    return { ok: true, budget };
  }

  #load(dir: string): void {
    if (!existsSync(this.#file)) {
      // A directory that already holds hires must have its budget: without it nothing says what was committed.
      const used = readdirSync(dir).some((name) => name !== LOCK_FILE && !name.startsWith(`${BUDGET_FILE}.tmp-`));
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
    try {
      // Only our own lock: if the file was removed by hand and another server has since taken the directory, the
      // lock there now is theirs and stays.
      if (readFileSync(this.#lockFile, "utf8").trim().split(/\s+/)[1] === this.#token) unlinkSync(this.#lockFile);
    } catch {
      // Already gone.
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

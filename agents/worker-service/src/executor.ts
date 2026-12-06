/**
 * The worker-side executor (specs/worker-executor-design.md 7; tasks 4A "WK2 ↔ WK3"): everything the worker service
 * decides before a process is started, and everything it answers about an execution.
 *
 * AUTHENTICATION COMES FIRST, FOR EVERY TOOL (coordinator decision recorded with the WK2 review, amending design 7.2's
 * order where it put bounded parsing before authentication): only a bounded identity envelope — `taskId`, `taskSecret`,
 * `seq`, each shape-checked with fixed limits — is read before authentication. Authentication is ONE path for every
 * caller (the same sequence of operations, though file reads themselves take variable time): the execution store is
 * read for (task, seq), and the secret's digest is compared with `timingSafeEqual` against the task
 * store's digest, else the retained record's, else a dummy digest. Unknown task, wrong secret, task not in this mode and
 * a malformed envelope all get the one unknown-task answer. Only an authenticated caller gets a detailed refusal.
 *
 * - `reserve` (tool `reserve_execution`): the one executor slot, per (task, seq), through the durable store.
 * - `execute` (tool `execute_call`): authentication; bounded parsing of the whole hand-over (`handover_invalid`); the
 *   REPLAY LOOKUP before every admission check; then checks 4 to 10 of design 7.2 — and only then the reservation's
 *   consumption, which publishes the execution record (`admitted`, `cleanup: "pending"`). A refusal creates no record
 *   and signs nothing.
 * - `state` (tool `execution_state`): the retained state, decided by the clock at the request (expiry is logical).
 * - `startup`: design 7.4's order — lock, filesystem checks (noted only), load, reconciliation and containment through
 *   the runner (every unfinished record, every quarantine record, every unexpected run-root entry is one
 *   `RecoveryInput`; the answers are applied by the handling table of tasks 4A), temporary files, the collector's first
 *   pass, readiness. Containment never depends on whether a statement can be signed.
 *
 * Responsibilities (tasks 4A): the RUNNER alone touches the run root and the processes and confirms containment; this
 * executor alone writes the store (records, bundle copy, quarantine), signs the 7.7 statement, holds the response text
 * in memory, and releases the slot — only after confirmed cleanup.
 *
 * Storage faults are LATCHED: any failed read or write of the execution store observed by any path switches the
 * executor off (no v2 acceptance, `executor_off`) with a named reason, until a restart's reconciliation succeeds.
 *
 * What never reaches the store, a log or an error: the final order, the payment header in it, the grant's signature,
 * the task secret, the response. Nothing here logs an argument; every log line is a fixed text.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";

import {
  acceptedTargetOf,
  executionStatementText,
  grantSha256,
  grantTextOf,
  handoverOrderOf,
  handoverSha256,
  MAX_WORKER_RETRY_AFTER_MS,
  parseExecuteCallInput,
  parseExecutionStateInput,
  parseReserveExecutionInput,
  targetMatchesOrder,
  WORKER_EXECUTION_STATES,
  WORKER_EXECUTOR_BOUNDS_V1,
  WORKER_EXECUTOR_THRESHOLDS,
  WORKER_FAILURE_STAGES,
  type AcceptedApiTarget,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateOk,
  type ExecutionStateOutput,
  type ReserveExecutionOutput,
  type TaskBodyV2,
  type WorkerExecutionState,
  type WorkerFailureStage,
  type WorkerRefusal,
  type WorkerRefusalCode,
} from "../../../packages/protocol/src/execution-grant.js";
import { MAX_SEQ, sha256Hex, suppliedTextOf } from "../../../packages/protocol/src/witness.js";
import { recoverTextSigner } from "../../../packages/identity/src/sign.js";
import {
  ExecutionStore,
  ExecutionStoreError,
  executionKey,
  MAX_RETAINED_BUNDLE_BYTES,
  QUARANTINE_RECORD_VERSION,
  unownedQuarantineKey,
  validEntryName,
  type ExecutionRecord,
  type ExecutorBounds,
  type QuarantineRecord,
  type SupervisorIdentityRef,
} from "./execution-store.js";
import { checkRunRoot, type StorageCheck } from "./storage-check.js";

// ---------------------------------------------------------------------------------------------------------------
// The seam of tasks 4A (WK2 ↔ WK3)
// ---------------------------------------------------------------------------------------------------------------

/** What the task store tells the executor about a task. Built by service.ts from StoredTask; undefined when the task is gone. */
export interface StoredTaskView {
  readonly taskId: string;
  readonly taskSecretSha256: string;
  readonly deadlineAtMs: number;
  /** Accepted, not ended, before its deadline. */
  readonly live: boolean;
  /** The hire's payer address (signer of grants). */
  readonly requester: string;
  /**
   * Present exactly for a worker-executor hire. `deliverySha256` (an addition to tasks 4A) is the binary pin this
   * worker committed to in the signed v2 acceptance: check 10 compares the binary with it.
   */
  readonly executor?: { readonly witnessOrigin: string; readonly acceptanceSha256: string; readonly task: TaskBodyV2; readonly deliverySha256: string };
  /** The brain's published request, if any. */
  readonly currentRequest?: { readonly seq: number; readonly apiId: string };
}

/** Each is a durable state the executor publishes before the runner continues. */
export type RunUpdate =
  | { at: "supervisor_started"; supervisor: SupervisorIdentityRef }
  | { at: "attach_sent" }
  | { at: "attached" }
  | { at: "gate_opened" }
  | { at: "session_done" }
  | { at: "prover_started"; supervisor: SupervisorIdentityRef };

export type RunResult =
  /** The bundle read from the run root, size-checked; the response text and the raw body's sha256. */
  | { outcome: "bundle"; bundle: Buffer; responseText: string; responseSha256: string }
  | { outcome: "failed"; failure: { stage: "attach" | "session" | "prove" | "timeout" | "storage"; reason: string } };

/** What recovery is asked about: every stored obligation and every run-root entry is exactly one of these. */
export type RecoveryInput =
  | { kind: "execution"; record: ExecutionRecord; entryPresent: boolean }
  | { kind: "quarantine"; record: QuarantineRecord; entryPresent: boolean }
  | { kind: "unexpected_entry"; name: string; isDirectory: boolean };

export type RecoveryOutput =
  /** Containment confirmed AND the entry (if any) removed, by the runner. */
  | { kind: "cleaned" }
  /** Nothing was deleted. */
  | { kind: "unconfirmed" };

export interface CallRunner {
  /**
   * Design 7.3 steps 1–6: run directory, supervisor, attach, gate, session, proof. Awaits `on` at each update and
   * does not take the action that update guards before `on` has resolved; if `on` rejects (the durable write failed),
   * the runner takes no further guarded action and ends the call `failed{storage}`. Never throws.
   */
  run(
    call: { record: ExecutionRecord; grant: ExecutionGrant; finalOrder: Buffer; target: AcceptedApiTarget; deadlines: ExecuteCallInput["deadlines"]; witnessOrigin: string; deadlineAtMs: number },
    on: (update: RunUpdate) => Promise<void>,
  ): Promise<RunResult>;
  /** Design 7.3 step 8 for a call of THIS process: confirm the groups gone, then remove the run directory. */
  cleanup(record: ExecutionRecord): Promise<"done" | "unconfirmed">;
  /**
   * AUTOMATIC recovery (startup). Owned inputs: `cleaned` only when every recorded identity was confirmed gone (an
   * owned record with no identity included) and the DIRECTORY it names removed. The executor offers an owned input only
   * when the run-root entry of that name is absent or a directory named by that obligation alone. `unexpected_entry`
   * and an `unowned` quarantine: ALWAYS `unconfirmed`, nothing deleted.
   */
  recover(input: RecoveryInput): Promise<RecoveryOutput>;
  /** OPERATOR-AUTHORIZED resolution, reachable only from `WorkerExecutor.resolve`. */
  resolveByOperator(input: { record: QuarantineRecord; entryPresent: boolean; operatorConfirmed: true }): Promise<RecoveryOutput>;
  /** Lists the run root (for reconciliation); undefined when it cannot be listed. `isDirectory` is false for a symbolic link. */
  listRunRoot(): { name: string; isDirectory: boolean }[] | undefined;
  /** Hashes the configured binary now. */
  binarySha256(): Promise<string>;
}

export interface ExecutorConfig {
  /** `WORKER_EXECUTOR=1`. */
  on: boolean;
  pauseFile?: string;
  witnessOrigins: readonly string[];
  deliveryBin: string;
  srsDat: string;
  /** The pin committed in every v2 acceptance. */
  deliverySha256: string;
  runDir: string;
  executionDir: string;
  storage: "capped" | "unbounded-local";
}

/** The one answer of every tool for an unknown task, a wrong secret, a task not in this mode or a malformed envelope. */
export const EXECUTOR_UNAUTHORIZED: { readonly unauthorized: true } = Object.freeze({ unauthorized: true as const });
export type ExecutorUnauthorized = typeof EXECUTOR_UNAUTHORIZED;
/** An AUTHENTICATED caller's `reserve_execution` / `execution_state` input with members other than the three (fixed, sanitized). */
export const EXECUTOR_INPUT_INVALID: { readonly inputInvalid: true } = Object.freeze({ inputInvalid: true as const });
export type ExecutorInputInvalid = typeof EXECUTOR_INPUT_INVALID;

/**
 * What the service passes in place of a task view when the task store HAS the task but the request's secret is not
 * its secret: the tools answer the unknown-task answer and never authenticate against a retained record instead.
 */
export interface TaskPresentUnauthenticated {
  readonly presentUnauthenticated: true;
}
export const TASK_PRESENT_UNAUTHENTICATED: TaskPresentUnauthenticated = Object.freeze({ presentUnauthenticated: true as const });
export type TaskLookup = StoredTaskView | TaskPresentUnauthenticated | undefined;
function isTaskPresentUnauthenticated(task: TaskLookup): task is TaskPresentUnauthenticated {
  return task !== undefined && (task as { presentUnauthenticated?: unknown }).presentUnauthenticated === true;
}

/** `executor` in the service's health answer (design 7.5). */
export type ExecutorHealth = "off" | "ready" | "paused" | "drained";

/** The store's bounds from the protocol's published constants (design 7.1). */
export function executorBoundsV1(): ExecutorBounds {
  const b = WORKER_EXECUTOR_BOUNDS_V1;
  return {
    reservationMs: b.reservationMs,
    executionMaxMs: b.executionMaxMs,
    runFsBytesMax: b.runFsBytesMax,
    execDirBytesMax: b.execDirBytesMax,
    callDataReserveBytes: b.callDataReserveBytes,
    bundleRetainAfterDeadlineMs: b.bundleRetainAfterDeadlineMs,
    recordRetainAfterDeadlineMs: b.recordRetainAfterDeadlineMs,
    deletionGraceMs: b.deletionGraceMs,
    maxExecutionRecords: b.maxExecutionRecords,
  };
}

/**
 * A runner that starts nothing and deletes nothing (the service's runner is `runner.ts`, task WK3; this one remains for
 * tests and as a fail-closed stand-in). `listRunRoot` answers "cannot be listed", so startup leaves every cleanup
 * obligation outstanding and the executor stays off (`executor_off`, no v2 acceptance); every other operation fails
 * closed.
 */
export function unavailableRunner(): CallRunner {
  return {
    run: async () => ({ outcome: "failed", failure: { stage: "storage", reason: "runner_unavailable" } }),
    cleanup: async () => "unconfirmed",
    recover: async () => ({ kind: "unconfirmed" }),
    resolveByOperator: async () => ({ kind: "unconfirmed" }),
    listRunRoot: () => undefined,
    binarySha256: async () => {
      throw new Error("runner_unavailable");
    },
  };
}

export interface WorkerExecutorDeps {
  readonly store: ExecutionStore;
  readonly runner: CallRunner;
  /** EIP-191 signature by the worker's identity key. */
  readonly sign: (text: string) => Promise<string>;
  /** The worker's own EIP-55 address (the grantee every grant must name; the statement's signer). */
  readonly address: string;
  readonly config: ExecutorConfig;
  readonly now: () => number;
  /**
   * REQUIRED (an addition to tasks 4A): the task store's current view of a task — to sign the statement of a call
   * recovered at startup (it needs the acceptance digest, which no execution record holds), to re-check a task after
   * the asynchronous steps of an admission, and to drop a response nobody will take.
   */
  readonly taskOf: (taskId: string) => StoredTaskView | undefined;
  /** The run root's filesystem check; default `checkRunRoot(config.runDir, store.dir, runFsBytesMax)`. */
  readonly storageCheck?: () => StorageCheck;
  /** Fixed log lines only (never an argument). */
  readonly log?: (line: string) => void;
  /** The collector's period; default 60,000 ms; 0 = no timer (tests call `collect()`). */
  readonly collectEveryMs?: number;
}

const TERMINAL: ReadonlySet<string> = new Set(["bundle_ready", "failed"]);
const HEX64 = /^[0-9a-f]{64}$/;
const FAILURE_REASON = /^[A-Za-z0-9_.-]{1,64}$/;
const TASK_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** Compared against when no digest exists, so that an unknown task costs the same comparison as a wrong secret. */
const DUMMY_SECRET_SHA256 = sha256Hex("subetha-worker-executor: no task, no record");

function refusal(reason: WorkerRefusalCode, retryAfterMs?: number): WorkerRefusal {
  return retryAfterMs === undefined ? { ok: false, reason } : { ok: false, reason, retryAfterMs };
}

/** The bounded identity envelope every tool reads before authentication: nothing else of the input is looked at. */
function envelopeOf(raw: unknown): { taskId: string; taskSecret: string; seq: number } | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const taskId = record["taskId"];
  const taskSecret = record["taskSecret"];
  const seq = record["seq"];
  if (typeof taskId !== "string" || taskId.length > 64 || !TASK_ID.test(taskId)) return undefined;
  if (typeof taskSecret !== "string" || taskSecret.length !== 64 || !HEX64.test(taskSecret)) return undefined;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SEQ) return undefined;
  return { taskId, taskSecret, seq };
}

/** The secret's digest compared with `timingSafeEqual`; always one sha256 and one comparison of equal-sized buffers. */
function secretMatches(secret: string, expectedSha256: string): boolean {
  const expected = HEX64.test(expectedSha256) ? expectedSha256 : DUMMY_SECRET_SHA256;
  return timingSafeEqual(Buffer.from(sha256Hex(secret), "hex"), Buffer.from(expected, "hex")) && expected === expectedSha256;
}

/** A failure as the wire and the statement carry it: a known stage and a reason of `A-Za-z0-9_.-` (no colon). */
function cleanFailure(stage: unknown, reason: unknown): { stage: WorkerFailureStage; reason: string } {
  const knownStage = (WORKER_FAILURE_STAGES as readonly unknown[]).includes(stage) ? (stage as WorkerFailureStage) : "storage";
  return { stage: knownStage, reason: typeof reason === "string" && FAILURE_REASON.test(reason) ? reason : "unspecified" };
}

/** What `#recovered` gives for a record found at startup or at operator resolution. */
type Recovered = Partial<Pick<ExecutionRecord, "state" | "failure" | "bundle" | "statement">>;
type Found = ReturnType<ExecutionStore["read"]>;
type Authenticated = { readonly view: StoredTaskView | undefined; readonly found: Found; readonly readFault: boolean };

class StatementUnavailable extends Error {}
class BundleUnreadable extends Error {}

/**
 * `startup()` with design 7.4 (i)'s rule for a held lock: `locked` (another instance, or one acquiring right now) is
 * retried with bounded exponential backoff; reconciliation never runs while it is held; after the last attempt the
 * error is thrown. Any other error is thrown at once. With the defaults (6 attempts, first delay 250 ms, doubling,
 * capped at 8 s per wait) the waits are 250 + 500 + 1,000 + 2,000 + 4,000 ms = 7.75 s in total; the cap is never reached.
 */
export async function startupWithLockRetry(executor: WorkerExecutor, options: { attempts?: number; firstDelayMs?: number; wait?: (ms: number) => Promise<void> } = {}): Promise<{ enabled: boolean; reasons: string[] }> {
  const attempts = options.attempts ?? 6;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let delay = options.firstDelayMs ?? 250;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await executor.startup();
    } catch (error) {
      if (!(error instanceof ExecutionStoreError) || error.code !== "locked" || attempt >= attempts) throw error;
    }
    await wait(delay);
    delay = Math.min(delay * 2, 8_000);
  }
}

export class WorkerExecutor {
  readonly config: ExecutorConfig;
  readonly #deps: WorkerExecutorDeps;
  readonly #store: ExecutionStore;
  readonly #runner: CallRunner;
  readonly #log: (line: string) => void;
  #started = false;
  #ready = false;
  #reasons: string[] = ["not_started"];
  /** Storage faults observed since this instance started: the executor stays off until a restart reconciles. */
  readonly #latched = new Set<string>();
  #stopped = false;
  readonly #running = new Map<string, Promise<void>>();
  readonly #responses = new Map<string, { readonly taskId: string; readonly text: string; readonly sha256: string }>();
  /** Admissions and operator resolutions, one at a time (they span awaits; reservations are synchronous). */
  #chain: Promise<unknown> = Promise.resolve();
  #collector: NodeJS.Timeout | undefined;
  #drainLogged = false;

  constructor(deps: WorkerExecutorDeps) {
    if (typeof deps.taskOf !== "function") throw new Error("worker_executor_task_lookup_required");
    this.#deps = deps;
    this.config = deps.config;
    this.#store = deps.store;
    this.#runner = deps.runner;
    this.#log = deps.log ?? (() => undefined);
  }

  #now(): number {
    return this.#deps.now();
  }

  #paused(): boolean {
    const file = this.config.pauseFile;
    return file !== undefined && file !== "" && existsSync(file);
  }

  #checkStorage(): StorageCheck {
    if (this.config.storage === "unbounded-local") return { ok: true, totalBytes: 0 };
    return this.#deps.storageCheck?.() ?? checkRunRoot(this.config.runDir, this.#store.dir, this.#store.bounds.runFsBytesMax);
  }

  /** May a FIRST admission proceed: started, switched on, ready, no latched fault. The pause file does not stop it (7.5). */
  #admitting(): boolean {
    return this.#started && !this.#stopped && this.config.on && this.#ready && this.#latched.size === 0;
  }

  /** Whether the capability is offered now: v2 acceptances and new reservations (7.5: not while the pause file exists). */
  enabled(): boolean {
    return this.#admitting() && !this.#paused();
  }

  /** The startup report's reasons, the latest re-evaluation's, and every latched fault. */
  reasons(): readonly string[] {
    return [...new Set([...this.#reasons, ...this.#latched])];
  }

  /** Design 7.5's health answer: `drained` once paused and nothing is live or before `cleanup: "done"`. */
  health(): ExecutorHealth {
    if (!this.#admitting()) return "off";
    if (!this.#paused()) return "ready";
    this.#checkDrain();
    return this.#drained() ? "drained" : "paused";
  }

  #drained(): boolean {
    return this.#running.size === 0 && !this.#store.slotHeld();
  }

  /** The drain line (7.5): once per pause, when no reservation is live and no call is before `cleanup: "done"`. */
  #checkDrain(): void {
    if (!this.#paused()) {
      this.#drainLogged = false;
      return;
    }
    if (this.#drainLogged || !this.#drained()) return;
    this.#drainLogged = true;
    this.#log("worker executor: drained (pause file present, no reservation live, no call before cleanup done)");
  }

  /** Not ready until an operator resolution re-evaluates (cleanup unconfirmed, run-root contents). */
  #notReady(reason: string): void {
    this.#ready = false;
    if (!this.#reasons.includes(reason)) this.#reasons = [...this.#reasons, reason];
  }

  /** A storage fault: off until a restart's reconciliation succeeds. */
  #latch(reason: string): void {
    this.#ready = false;
    if (this.#latched.has(reason)) return;
    this.#latched.add(reason);
    this.#log(`worker executor: storage fault (${reason}); the executor is off until a restart reconciles`);
  }

  // ---- startup (design 7.4) -------------------------------------------------------------------------------------

  /**
   * Design 7.4's order. (i) the single-instance lock — a `locked` store error is thrown to the caller, which must not
   * serve anything (`startupWithLockRetry` retries it); (ii) the filesystem checks, noted only; (iii) every record;
   * (iv)–(v) reconciliation and containment through the runner, whatever (ii) answered and whatever `WORKER_EXECUTOR`
   * is; (vi) temporary files; (vii) the collector's first pass; with the switch off, a live reservation is dropped;
   * (viii) readiness — never while any startup obligation is unresolved or any reconciliation step failed.
   */
  async startup(): Promise<{ enabled: boolean; reasons: string[] }> {
    if (this.#started) return { enabled: this.enabled(), reasons: [...this.reasons()] };
    this.#store.lock();
    const reasons: string[] = [];
    if (!this.config.on) reasons.push("executor_switched_off");
    const storage = this.#checkStorage();
    if (!storage.ok) reasons.push(storage.reason);
    let listing: ReturnType<ExecutionStore["list"]> | undefined;
    try {
      listing = this.#store.list();
      if (listing.unreadable.length > 0) this.#latch("store_unreadable");
    } catch {
      this.#latch("store_unreadable");
    }
    if (listing !== undefined) await this.#reconcile(listing, reasons);
    try {
      this.#store.removeTemps();
    } catch {
      this.#latch("store_write_failed");
    }
    try {
      this.#store.collect();
    } catch {
      this.#latch("collector_failed");
    }
    if (!this.config.on) this.#dropLiveReservation();
    this.#started = true;
    this.#evaluate(reasons, storage.ok);
    const every = this.#deps.collectEveryMs ?? 60_000;
    if (every > 0) {
      this.#collector = setInterval(() => this.collect(), every);
      this.#collector.unref?.();
    }
    this.#log(this.#admitting() ? "worker executor: ready" : "worker executor: not enabled");
    return { enabled: this.enabled(), reasons: [...this.reasons()] };
  }

  /** The hard switch (7.5): a live, unconsumed reservation does not survive a restart with the switch off. */
  #dropLiveReservation(): void {
    try {
      const holder = this.#store.slotHolder();
      if (holder?.kind === "reservation") this.#store.releaseSlot(holder.key);
    } catch {
      this.#latch("store_inconsistent");
    }
  }

  /**
   * Readiness, from what is on disk now (never from memory alone): ready only with no reason at all — none from the
   * caller (switch off, filesystem check, reconciliation errors), no unreadable file, no unconfirmed or outstanding
   * cleanup of a call that is not running here, no execution left in a non-terminal state, a consistent slot, an
   * empty run root when nothing runs — and no latched fault.
   */
  #evaluate(reasons: string[], storageOk: boolean): void {
    const out = [...reasons];
    try {
      const listing = this.#store.list();
      if (listing.unreadable.length > 0) this.#latch("store_unreadable");
      if (listing.records.some((record) => record.cleanup === "unconfirmed") || listing.quarantine.length > 0) out.push("cleanup_unconfirmed");
      const idle = (record: ExecutionRecord): boolean => !this.#running.has(executionKey(record.taskId, record.seq));
      if (listing.records.some((record) => record.cleanup === "pending" && idle(record))) out.push("cleanup_outstanding");
      if (listing.records.some((record) => !TERMINAL.has(record.state) && idle(record))) out.push("state_unfinished");
    } catch {
      this.#latch("store_unreadable");
    }
    try {
      this.#store.slotHolder();
    } catch {
      this.#latch("store_inconsistent");
    }
    if (this.#running.size === 0) {
      const entries = this.#runner.listRunRoot();
      if (entries === undefined) out.push("run_root_inaccessible");
      else if (entries.length > 0) out.push("run_root_not_empty");
    }
    this.#reasons = [...new Set(out)];
    this.#ready = this.config.on && storageOk && this.#reasons.length === 0 && this.#latched.size === 0;
  }

  /** Re-evaluates readiness after an operator resolution: the filesystem check is made again; latched faults stay. */
  #reevaluate(): void {
    const reasons: string[] = [];
    if (!this.config.on) reasons.push("executor_switched_off");
    const storage = this.#checkStorage();
    if (!storage.ok) reasons.push(storage.reason);
    this.#evaluate(reasons, storage.ok);
  }

  /**
   * Steps (iv)–(v). The COMPLETE run-root listing is classified first. A name is usable for an owned removal only when
   * it is absent, or a directory named by exactly one obligation; a present non-directory (a file, a symbolic link) or a
   * name claimed by more than one obligation is never offered to an owned-removal path: the obligation is marked
   * unconfirmed without asking the runner, and the entry itself is handled as unexpected (an unowned quarantine).
   * Containment is attempted for every eligible obligation whether or not its statement can be signed now: what cannot
   * be completed (a statement, a publication) is a reason that keeps the executor off, and the record keeps what the
   * next start needs to finish it.
   */
  async #reconcile(listing: ReturnType<ExecutionStore["list"]>, reasons: string[]): Promise<void> {
    const entries = this.#runner.listRunRoot();
    const quarantinedKeys = new Set(listing.quarantine.map((record) => record.key));
    // A record whose cleanup is done but whose state never became terminal (its statement could not be signed): there
    // is nothing left to clean, so the runner is not asked; only its state is completed.
    for (const record of listing.records) {
      if (record.cleanup === "done" && !TERMINAL.has(record.state) && !quarantinedKeys.has(executionKey(record.taskId, record.seq))) await this.#settle(record, {}, "done", reasons);
    }
    const unfinished = listing.records.filter((record) => record.cleanup !== "done" && !quarantinedKeys.has(executionKey(record.taskId, record.seq)));
    if (entries === undefined) {
      // Nothing can be inspected: cleanup stays outstanding; an interrupted call is still over (7.4 last paragraph).
      reasons.push("run_root_inaccessible");
      for (const record of unfinished) if (!TERMINAL.has(record.state)) await this.#settle(record, {}, record.cleanup, reasons);
      return;
    }
    const owners = new Map<string, Set<string>>();
    const claim = (entry: string, key: string): void => {
      const set = owners.get(entry) ?? new Set<string>();
      set.add(key);
      owners.set(entry, set);
    };
    for (const record of listing.records) if (record.cleanup !== "done") claim(record.runToken, executionKey(record.taskId, record.seq));
    for (const record of listing.quarantine) {
      if (record.origin === "execution" && record.runToken !== undefined) claim(record.runToken, record.key);
      if (record.origin === "unowned" && record.entryName !== undefined) claim(record.entryName, record.key);
    }
    const found = new Map(entries.map((entry) => [entry.name, entry]));
    /** An owned obligation's name may go to an owned-removal path only when absent, or a directory it alone names. */
    const ownedUsable = (name: string | undefined): boolean => {
      if (name === undefined) return true;
      if ((owners.get(name)?.size ?? 0) > 1) return false;
      const entry = found.get(name);
      return entry === undefined || entry.isDirectory;
    };

    for (const record of unfinished) {
      const key = executionKey(record.taskId, record.seq);
      let recovered: Recovered = {};
      try {
        recovered = await this.#recovered(record);
      } catch (error) {
        // The terminal state cannot be established now (no statement, or an unreadable bundle copy): containment goes
        // on and the state is completed at a later start.
        reasons.push(error instanceof BundleUnreadable ? "bundle_unreadable" : "statement_unavailable");
      }
      if (!ownedUsable(record.runToken)) {
        await this.#settle(record, recovered, "unconfirmed", reasons);
        reasons.push("cleanup_unconfirmed");
        continue;
      }
      const output = await this.#recover({ kind: "execution", record, entryPresent: found.has(record.runToken) });
      if (output === "cleaned") {
        if (await this.#settle(record, recovered, "done", reasons)) {
          try {
            this.#store.releaseSlot(key);
          } catch {
            this.#latch("store_write_failed");
          }
        }
      } else {
        await this.#settle(record, recovered, "unconfirmed", reasons);
        reasons.push("cleanup_unconfirmed");
      }
    }

    for (const record of listing.quarantine) {
      const entryName = record.origin === "execution" ? record.runToken : record.entryName;
      if (record.origin === "execution" && !ownedUsable(entryName)) {
        reasons.push("cleanup_unconfirmed");
        continue;
      }
      const output = await this.#recover({ kind: "quarantine", record, entryPresent: entryName !== undefined && found.has(entryName) });
      if (record.origin === "unowned") {
        // Automatic recovery must never clean an unowned obligation (4A): `cleaned` here changes nothing.
        if (output === "cleaned") this.#contractViolation(reasons);
        reasons.push("cleanup_unconfirmed");
        continue;
      }
      if (output === "cleaned") {
        try {
          this.#store.resolveQuarantine(record.key);
          if (record.holdsSlot) this.#store.releaseSlot(record.key);
        } catch {
          this.#latch("store_write_failed");
        }
      } else {
        reasons.push("cleanup_unconfirmed");
      }
    }

    for (const entry of entries) {
      const named = owners.get(entry.name);
      if (named !== undefined && named.size === 1) {
        const key = [...named][0]!;
        // Owned: a directory of one execution obligation, or the entry an unowned quarantine already stands for.
        if (key.startsWith("entry-") || entry.isDirectory) continue;
      }
      if (!validEntryName(entry.name)) {
        reasons.push("run_root_unexpected_entry");
        continue;
      }
      const key = unownedQuarantineKey(entry.name);
      let existing: QuarantineRecord | undefined;
      try {
        existing = this.#store.readQuarantine(key);
      } catch {
        this.#latch("store_unreadable");
        continue;
      }
      if (existing !== undefined) {
        reasons.push("cleanup_unconfirmed");
        continue;
      }
      const output = await this.#recover({ kind: "unexpected_entry", name: entry.name, isDirectory: entry.isDirectory });
      if (output === "cleaned") {
        this.#contractViolation(reasons);
        continue;
      }
      try {
        this.#store.publishQuarantine({
          version: QUARANTINE_RECORD_VERSION, key, origin: "unowned", entryName: entry.name, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: this.#now(),
        });
      } catch {
        this.#latch("store_write_failed");
      }
      reasons.push("cleanup_unconfirmed");
    }
  }

  #contractViolation(reasons: string[]): void {
    reasons.push("runner_contract_violation");
    this.#log("worker executor: the runner answered cleaned for an obligation automatic recovery may not clean; nothing was changed");
  }

  async #recover(input: RecoveryInput): Promise<"cleaned" | "unconfirmed"> {
    try {
      const output = await this.#runner.recover(input);
      return output?.kind === "cleaned" ? "cleaned" : "unconfirmed";
    } catch {
      return "unconfirmed";
    }
  }

  /** Publishes a record's recovered state (possibly none) with a cleanup status. `false` (and a latched fault) if the write failed. */
  async #settle(record: ExecutionRecord, recovered: Recovered, cleanup: ExecutionRecord["cleanup"], reasons: string[]): Promise<boolean> {
    let state = recovered;
    if (Object.keys(state).length === 0 && !TERMINAL.has(record.state)) {
      try {
        state = await this.#recovered(record);
      } catch (error) {
        reasons.push(error instanceof BundleUnreadable ? "bundle_unreadable" : "statement_unavailable");
        state = {};
      }
    }
    try {
      this.#store.publish({ ...record, ...state, cleanup, updatedAtMs: this.#now() });
      return true;
    } catch {
      this.#latch("store_write_failed");
      return false;
    }
  }

  /**
   * Design 7.4's table: what an execution found after a restart becomes. A terminal state stays. `session_done` or
   * `proving` with the service's own bundle copy complete (present, within 256 KiB, matching the record) becomes
   * `bundle_ready` with a statement for that copy's digest; without it `failed{restart: prove_interrupted}` — no proof is
   * ever started again. `admitted` without `attach_sent`: `failed{restart: not_started}`; after the attach latch, or
   * `attached`: `failed{restart: session_interrupted}`. Every new terminal state carries its signed 7.7 statement; when
   * none can be signed this throws and the record's state is left as it is (to be completed at a later start).
   */
  async #recovered(record: ExecutionRecord): Promise<Recovered> {
    if (TERMINAL.has(record.state)) return {};
    if (record.state === "session_done" || record.state === "proving") {
      let bytes: Buffer | undefined;
      try {
        bytes = this.#store.readBundle(record.taskId, record.seq);
      } catch {
        // UNREADABLE is not ABSENT: no terminal state may claim the bundle is missing. The fault is latched, the state
        // is left as it is (containment goes on without it), and a later start retries.
        this.#latch("store_unreadable");
        throw new BundleUnreadable("bundle");
      }
      if (bytes !== undefined && bytes.length >= 1 && bytes.length <= MAX_RETAINED_BUNDLE_BYTES) {
        const bundle = { sha256: sha256Hex(bytes), bytes: bytes.length };
        const statement = await this.#statement(record, { outcome: "bundle", bundleSha256: bundle.sha256 });
        return { state: "bundle_ready", bundle, statement };
      }
      return this.#failedState(record, { stage: "restart", reason: "prove_interrupted" });
    }
    const reason = record.state === "admitted" && record.attachSentAtMs === undefined ? "not_started" : "session_interrupted";
    return this.#failedState(record, { stage: "restart", reason });
  }

  async #failedState(record: ExecutionRecord, failure: { stage: WorkerFailureStage; reason: string }): Promise<Recovered> {
    const statement = await this.#statement(record, { outcome: "failed", reason: `${failure.stage}:${failure.reason}` });
    return { state: "failed", failure, statement };
  }

  /** The 7.7 statement, signed by the worker's identity key. Needs the acceptance digest (from the task's view). */
  async #statement(record: ExecutionRecord, outcome: { outcome: "bundle"; bundleSha256: string } | { outcome: "failed"; reason: string }, acceptanceSha256?: string): Promise<{ text: string; signer: string; signature: string }> {
    let acceptance = acceptanceSha256;
    if (acceptance === undefined) {
      try {
        acceptance = this.#deps.taskOf(record.taskId)?.executor?.acceptanceSha256;
      } catch {
        acceptance = undefined;
      }
    }
    if (acceptance === undefined) throw new StatementUnavailable("acceptance");
    const text = executionStatementText({
      acceptanceSha256: acceptance,
      taskId: record.taskId,
      seq: record.seq,
      paymentId: record.paymentId,
      grantSha256: record.grantSha256,
      ...(outcome.outcome === "bundle" ? { outcome: "bundle" as const, bundleSha256: outcome.bundleSha256 } : { outcome: "failed" as const, reason: outcome.reason }),
    });
    return { text, signer: this.#deps.address, signature: await this.#deps.sign(text) };
  }

  // ---- authentication: one path for every caller -----------------------------------------------------------------

  /**
   * The same steps for every well-formed envelope: one execution-store read of (task, seq), one sha256 of the secret,
   * one `timingSafeEqual` comparison — against the task store's digest, else the retained record's, else a dummy digest
   * (the same sequence of operations; the file read itself takes variable time).
   * `undefined` (the unknown-task answer) unless the comparison matched a real digest AND the task is in this mode (or
   * gone with its record retained). A store read failure is latched; it is reported only to an authenticated caller.
   */
  #authenticate(envelope: { taskId: string; taskSecret: string; seq: number }, task: TaskLookup): Authenticated | undefined {
    let found: Found;
    let readFault = false;
    try {
      found = this.#store.read(envelope.taskId, envelope.seq);
    } catch {
      found = undefined;
      readFault = true;
      this.#latch("store_unreadable");
    }
    // The task store answered "present, but this secret is not its secret": unauthorized, and the retained record is
    // NEVER a fallback (a present task's digest takes precedence). The comparison is still made, against the dummy.
    if (isTaskPresentUnauthenticated(task)) {
      secretMatches(envelope.taskSecret, DUMMY_SECRET_SHA256);
      return undefined;
    }
    const view = task !== undefined && task.taskId === envelope.taskId ? task : undefined;
    // The retained record's digest authenticates only when the task store has no such task.
    const recordDigest = view === undefined && found?.kind === "record" && !found.expired ? found.record.taskSecretSha256 : undefined;
    const matched = secretMatches(envelope.taskSecret, view?.taskSecretSha256 ?? recordDigest ?? DUMMY_SECRET_SHA256);
    const known = view !== undefined ? view.executor !== undefined : recordDigest !== undefined;
    if (!matched || !known) return undefined;
    return { view, found, readFault };
  }

  // ---- reserve_execution (design 3.5) ---------------------------------------------------------------------------

  /**
   * Authentication (the task must be in the task store and in this mode); the input exactly the three members; then
   * the task live and `seq` its brain's published request (`seq_not_current`); an execution of this seq
   * (`reservation_consumed`); the live reservation of this seq, honoured whatever else holds (the same id and expiry,
   * never renewed); the executor on, ready, not paused (`executor_off`); the slot held for another call (`no_capacity`);
   * the run root's filesystem check and emptiness (`executor_off`); then the store's own answer.
   */
  reserve(input: unknown, task: TaskLookup):ReserveExecutionOutput | ExecutorUnauthorized | ExecutorInputInvalid {
    const envelope = envelopeOf(input);
    if (envelope === undefined) return EXECUTOR_UNAUTHORIZED;
    const auth = this.#authenticate(envelope, task);
    if (auth === undefined || auth.view === undefined) return EXECUTOR_UNAUTHORIZED;
    if (!parseReserveExecutionInput(input).ok) return EXECUTOR_INPUT_INVALID;
    if (auth.readFault) return refusal("executor_off");
    try {
      return this.#reserveAuthenticated(auth.view, envelope.taskId, envelope.seq, auth.found);
    } finally {
      this.#checkDrain();
    }
  }

  #reserveAuthenticated(task: StoredTaskView, taskId: string, seq: number, found: Found): ReserveExecutionOutput {
    if (!task.live || task.currentRequest === undefined || task.currentRequest.seq !== seq) return refusal("seq_not_current");
    if (!this.#started || this.#stopped) return refusal("executor_off");
    const key = executionKey(taskId, seq);
    if (found !== undefined) return refusal("reservation_consumed");
    try {
      const holder = this.#store.slotHolder();
      if (holder?.kind === "reservation" && holder.key === key) return this.#storeReserve(taskId, seq);
      if (!this.enabled()) return refusal("executor_off");
      if (holder !== undefined) return this.#storeReserve(taskId, seq);
    } catch {
      this.#latch("store_inconsistent");
      return refusal("executor_off");
    }
    const storage = this.#checkStorage();
    if (!storage.ok) {
      this.#notReady(storage.reason);
      return refusal("executor_off");
    }
    if (this.#running.size === 0) {
      const entries = this.#runner.listRunRoot();
      if (entries === undefined || entries.length > 0) {
        // Something is under the run root that no running call owns: only reconciliation may judge it.
        this.#notReady(entries === undefined ? "run_root_inaccessible" : "run_root_not_empty");
        return refusal("executor_off");
      }
    }
    return this.#storeReserve(taskId, seq);
  }

  #storeReserve(taskId: string, seq: number): ReserveExecutionOutput {
    let result: ReturnType<ExecutionStore["reserve"]>;
    try {
      result = this.#store.reserve(taskId, seq);
    } catch {
      this.#latch("store_write_failed");
      return refusal("executor_off");
    }
    if (result.ok) return { ok: true, reservationId: result.reservationId, expiresAtMs: result.expiresAtMs };
    if (result.reason === "consumed") return refusal("reservation_consumed");
    if (result.reason === "expired") return refusal("reservation_expired");
    // no_capacity, storage, record_limit: the wire's `no_capacity`, always with its delay (1 to the maximum).
    const after = result.retryAfterMs ?? this.#store.bounds.reservationMs;
    return refusal("no_capacity", Math.min(MAX_WORKER_RETRY_AFTER_MS, Math.max(1, Math.ceil(after))));
  }

  // ---- execute_call (design 7.2, authentication first) ------------------------------------------------------------

  /** One admission at a time; an identical replay is answered from the record whatever has happened since. */
  execute(input: unknown, task: TaskLookup):Promise<ExecutionStateOutput | ExecutorUnauthorized> {
    const run = this.#chain.then(() => this.#executeOne(input, task));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #executeOne(raw: unknown, task: TaskLookup):Promise<ExecutionStateOutput | ExecutorUnauthorized> {
    // Authentication, through the bounded envelope only.
    const envelope = envelopeOf(raw);
    if (envelope === undefined) return EXECUTOR_UNAUTHORIZED;
    const auth = this.#authenticate(envelope, task);
    if (auth === undefined) return EXECUTOR_UNAUTHORIZED;
    if (auth.readFault) return refusal("executor_off");
    const { taskId, seq } = envelope;

    // 1. Bounded parsing of the whole hand-over. A grant that does not parse is check 6's refusal (`grant_invalid`):
    //    the rest of the hand-over is well formed (the parser checks the grant last), and steps 3–5 come first.
    const parsed = parseExecuteCallInput(raw);
    if (!parsed.ok && parsed.reason !== "grant_invalid") return refusal("handover_invalid");
    const input: ExecuteCallInput | undefined = parsed.ok ? parsed.value : undefined;
    const reservationId = (raw as { reservationId: string }).reservationId;

    // 3. Replay lookup — before every admission check.
    const found = auth.found;
    if (found !== undefined) {
      if (found.kind === "quarantine" || found.expired) return refusal("execution_not_found");
      if (input === undefined || handoverSha256(input) !== found.record.handoverSha256) return refusal("handover_conflict");
      return this.#stateOf(found.record);
    }
    const view = auth.view;
    if (view === undefined || view.executor === undefined || !view.live) return refusal("execution_not_found");
    const accepted = view.executor;

    // 4. The executor on and without unresolved cleanup; the task live, in this mode; seq the brain's request for an API of the task.
    if (!this.#admitting()) return refusal("executor_off");
    const current = view.currentRequest;
    if (current === undefined || current.seq !== seq || acceptedTargetOf(accepted.task, current.apiId) === undefined) return refusal("seq_not_current");

    // 5. The reservation: this (task, seq)'s, live, unconsumed.
    let reservation: ReturnType<ExecutionStore["peekReservation"]>;
    try {
      reservation = this.#store.peekReservation(taskId, seq, reservationId);
    } catch {
      this.#latch("store_unreadable");
      return refusal("executor_off");
    }
    if (reservation === "unknown") return refusal("reservation_unknown");
    if (reservation === "expired") return refusal("reservation_expired");
    if (reservation === "consumed") return refusal("handover_conflict");

    // 6. The grant: parses; its 7.5 text rebuilt with the acceptance's witness origin (on the allow-list) is signed by
    //    the hire's requester; its grantee is this worker.
    if (input === undefined) return refusal("grant_invalid");
    const grant = input.grant;
    if (!this.config.witnessOrigins.includes(accepted.witnessOrigin)) return refusal("witness_not_allowed");
    let grantText: string;
    try {
      grantText = grantTextOf(grant, accepted.witnessOrigin);
    } catch {
      return refusal("grant_invalid");
    }
    const signer = await recoverTextSigner(grantText, grant.payerSignature);
    if (signer === undefined || signer !== view.requester) return refusal("grant_signer");
    if (grant.grantee !== this.#deps.address) return refusal("grant_grantee");

    // 7. K_admit: the grant's expiry, the credential's expiry and the session deadline at least T_admit away.
    const tAdmit = WORKER_EXECUTOR_THRESHOLDS.tAdmitMs;
    const atAdmit = this.#now();
    if (grant.expiresAtMs - atAdmit < tAdmit || input.deadlines.credentialExpiresAt - atAdmit < tAdmit || input.deadlines.sessionBy - atAdmit < tAdmit) return refusal("deadline_too_close");

    // 8. The order: already canonical; its digest the grant's; its order id the grant's.
    const order = handoverOrderOf(input);
    if (!order.ok) return refusal(order.reason === "order_not_canonical" ? "order_not_canonical" : "handover_invalid");
    if (order.value.sha256 !== grant.finalOrderSha256) return refusal("order_digest");
    if (order.value.order.order_id !== grant.orderId) return refusal("order_mismatch");

    // 9. The target, against the task body this worker accepted and persisted, for the API the brain asked for at this
    //    seq. The hand-over's `target` must equal it too, but is never the basis.
    const target = acceptedTargetOf(accepted.task, current.apiId);
    if (target === undefined || !targetMatchesOrder(target, order.value.order.target)) return refusal("target_mismatch");
    if (input.target.host !== target.host || input.target.path !== target.path || input.target.port !== target.port || input.target.method !== target.method) return refusal("target_mismatch");

    // 10. The binary, hashed now, against the pin committed in the acceptance.
    let pin: string | undefined;
    try {
      pin = await this.#runner.binarySha256();
    } catch {
      pin = undefined;
    }
    if (pin === undefined || pin !== accepted.deliverySha256) return refusal("binary_pin");

    // The asynchronous steps are over: the task must still be live and asking for this seq.
    let again: StoredTaskView | undefined;
    try {
      again = this.#deps.taskOf(taskId);
    } catch {
      again = undefined;
    }
    if (again === undefined || !again.live || again.currentRequest?.seq !== seq || again.currentRequest.apiId !== current.apiId) return refusal("seq_not_current");
    if (!this.#admitting()) return refusal("executor_off");

    // Consume the reservation and publish the execution record, as one step (7.3 step 1).
    const nowMs = this.#now();
    const bounds = this.#store.bounds;
    const record: ExecutionRecord = {
      version: "subetha-worker-execution-v1",
      taskId,
      seq,
      taskSecretSha256: view.taskSecretSha256,
      taskDeadlineAtMs: view.deadlineAtMs,
      handoverSha256: handoverSha256(input),
      paymentId: grant.paymentId,
      grantSha256: grantSha256(grantText),
      state: "admitted",
      runToken: randomBytes(18).toString("base64url"),
      supervisors: [],
      bundleRetainUntilMs: view.deadlineAtMs + bounds.bundleRetainAfterDeadlineMs,
      recordRetainUntilMs: view.deadlineAtMs + bounds.recordRetainAfterDeadlineMs,
      cleanup: "pending",
      admittedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    let consumed: ReturnType<ExecutionStore["consume"]>;
    try {
      consumed = this.#store.consume(taskId, seq, reservationId, record);
    } catch {
      this.#latch("store_write_failed");
      return refusal("executor_off");
    }
    if (consumed === "unknown") return refusal("reservation_unknown");
    if (consumed === "expired") return refusal("reservation_expired");
    if (consumed === "consumed") return refusal("handover_conflict");
    // Launched first (it is then running here), answered from the admitted record (`admitted`).
    this.#launch(record, { grant, finalOrder: order.value.bytes, target, deadlines: input.deadlines, witnessOrigin: accepted.witnessOrigin, acceptanceSha256: accepted.acceptanceSha256 });
    return this.#stateOf(record);
  }

  // ---- running one admitted call (design 7.3, the executor's side) ---------------------------------------------

  #launch(record: ExecutionRecord, call: { grant: ExecutionGrant; finalOrder: Buffer; target: AcceptedApiTarget; deadlines: ExecuteCallInput["deadlines"]; witnessOrigin: string; acceptanceSha256: string }): void {
    const key = executionKey(record.taskId, record.seq);
    const run = this.#run(record, call)
      .catch(() => {
        this.#latch("internal_error");
      })
      .finally(() => {
        this.#running.delete(key);
        this.#checkDrain();
      });
    this.#running.set(key, run);
  }

  async #run(admitted: ExecutionRecord, call: { grant: ExecutionGrant; finalOrder: Buffer; target: AcceptedApiTarget; deadlines: ExecuteCallInput["deadlines"]; witnessOrigin: string; acceptanceSha256: string }): Promise<void> {
    const key = executionKey(admitted.taskId, admitted.seq);
    let current = admitted;
    const publish = (patch: Partial<ExecutionRecord>): void => {
      const next = { ...current, ...patch, updatedAtMs: this.#now() };
      this.#store.publish(next);
      current = next;
    };
    // Each update is made durable BEFORE the runner takes the action it guards (`on` is awaited by the runner).
    const on = async (update: RunUpdate): Promise<void> => {
      try {
        switch (update.at) {
          case "supervisor_started":
            publish({ supervisors: [...current.supervisors, update.supervisor] });
            break;
          case "attach_sent":
            publish({ attachSentAtMs: this.#now() });
            break;
          case "attached":
            publish({ state: "attached" });
            break;
          case "gate_opened":
            publish({ gateOpenedAtMs: this.#now() });
            break;
          case "session_done":
            publish({ state: "session_done" });
            break;
          case "prover_started":
            publish({ state: "proving", supervisors: [...current.supervisors, update.supervisor] });
            break;
        }
      } catch (error) {
        this.#latch("store_write_failed");
        throw error;
      }
    };
    let result: RunResult;
    try {
      result = await this.#runner.run(
        { record: admitted, grant: call.grant, finalOrder: call.finalOrder, target: call.target, deadlines: call.deadlines, witnessOrigin: call.witnessOrigin, deadlineAtMs: admitted.admittedAtMs + this.#store.bounds.executionMaxMs },
        on,
      );
    } catch {
      result = { outcome: "failed", failure: { stage: "storage", reason: "runner_error" } };
    }
    try {
      if (result.outcome === "bundle") {
        let bundle: { sha256: string; bytes: number } | undefined;
        try {
          bundle = this.#store.publishBundle(admitted.taskId, admitted.seq, result.bundle);
        } catch (error) {
          // Over 256 KiB or empty is the runner's output, refused before any write; anything else is a storage fault.
          if (!(error instanceof ExecutionStoreError && error.code === "too_large")) this.#latch("store_write_failed");
          bundle = undefined;
        }
        if (bundle !== undefined) {
          const statement = await this.#statement(current, { outcome: "bundle", bundleSha256: bundle.sha256 }, call.acceptanceSha256);
          publish({ state: "bundle_ready", bundle, statement });
          this.#holdResponse(key, admitted.taskId, result.responseText, result.responseSha256);
        } else {
          await this.#publishFailed(current, { stage: "storage", reason: "bundle_rejected" }, call.acceptanceSha256, publish);
        }
      } else {
        await this.#publishFailed(current, cleanFailure(result.failure?.stage, result.failure?.reason), call.acceptanceSha256, publish);
      }
    } catch {
      this.#latch("store_write_failed");
    }
    // Step 8: confirmed cleanup, then `cleanup: "done"`, then — and only then — the slot.
    let cleaned: "done" | "unconfirmed";
    try {
      cleaned = (await this.#runner.cleanup(current)) === "done" ? "done" : "unconfirmed";
    } catch {
      cleaned = "unconfirmed";
    }
    if (cleaned === "done") {
      try {
        publish({ cleanup: "done" });
        this.#store.releaseSlot(key);
      } catch {
        this.#latch("store_write_failed");
      }
    } else {
      try {
        publish({ cleanup: "unconfirmed" });
      } catch {
        this.#latch("store_write_failed");
      }
      this.#notReady("cleanup_unconfirmed");
      this.#log("worker executor: cleanup of a call could not be confirmed; the executor is off until it is resolved");
    }
  }

  async #publishFailed(record: ExecutionRecord, failure: { stage: WorkerFailureStage; reason: string }, acceptanceSha256: string, publish: (patch: Partial<ExecutionRecord>) => void): Promise<void> {
    const statement = await this.#statement(record, { outcome: "failed", reason: `${failure.stage}:${failure.reason}` }, acceptanceSha256);
    publish({ state: "failed", failure, statement });
  }

  /** Step 9: the response text (bounded, sanitised) and the raw body's digest, in memory only, for the brain. */
  #holdResponse(key: string, taskId: string, text: unknown, sha256: unknown): void {
    if (typeof text !== "string" || typeof sha256 !== "string" || !HEX64.test(sha256)) return;
    let view: StoredTaskView | undefined;
    try {
      view = this.#deps.taskOf(taskId);
    } catch {
      view = undefined;
    }
    if (view === undefined || !view.live) return;
    this.#responses.set(key, { taskId, text: suppliedTextOf(Buffer.from(text, "utf8")), sha256 });
  }

  /** In memory only; cleared when taken, at the supply timeout, when the task ends, and at shutdown. */
  takeResponse(taskId: string, seq: number): { text: string; sha256: string } | undefined {
    if (typeof taskId !== "string" || !TASK_ID.test(taskId)) return undefined;
    const key = `${taskId}-${seq}`;
    const held = this.#responses.get(key);
    this.#responses.delete(key);
    return held === undefined ? undefined : { text: held.text, sha256: held.sha256 };
  }

  /**
   * The task ended (an addition to tasks 4A, called by the service): its held responses are dropped and a live
   * unconsumed reservation of it is released (design 7.1: "released (task end)"). Executions are not touched.
   */
  taskEnded(taskId: string): void {
    for (const [key, held] of this.#responses) if (held.taskId === taskId) this.#responses.delete(key);
    try {
      const holder = this.#store.slotHolder();
      if (holder?.kind === "reservation" && holder.key.slice(0, holder.key.lastIndexOf("-")) === taskId) this.#store.releaseSlot(holder.key);
    } catch {
      this.#latch("store_inconsistent");
    }
    this.#checkDrain();
  }

  // ---- execution_state (design 3.5) -----------------------------------------------------------------------------

  state(input: unknown, task: TaskLookup):ExecutionStateOutput | ExecutorUnauthorized | ExecutorInputInvalid {
    const envelope = envelopeOf(input);
    if (envelope === undefined) return EXECUTOR_UNAUTHORIZED;
    const auth = this.#authenticate(envelope, task);
    if (auth === undefined) return EXECUTOR_UNAUTHORIZED;
    if (!parseExecutionStateInput(input).ok) return EXECUTOR_INPUT_INVALID;
    if (auth.readFault) return refusal("executor_off");
    const found = auth.found;
    if (found === undefined || found.kind === "quarantine" || found.expired) return refusal("execution_not_found");
    return this.#stateOf(found.record);
  }

  /** The state answer of a retained record: the bundle while it is retained (by the clock), the statement and failure exactly as 3.5 says. */
  #stateOf(record: ExecutionRecord): ExecutionStateOutput {
    // A non-terminal state is answered only while the call runs in THIS process. Otherwise nothing can advance it
    // (recovery confirmed containment but could not yet publish the terminal state): `executor_off` until it can.
    if (!TERMINAL.has(record.state) && !this.#running.has(executionKey(record.taskId, record.seq))) return refusal("executor_off");
    const state = ((WORKER_EXECUTION_STATES as readonly string[]).includes(record.state) ? record.state : "failed") as WorkerExecutionState;
    const out: { -readonly [K in keyof ExecutionStateOk]: ExecutionStateOk[K] } = { ok: true, state, handoverSha256: record.handoverSha256, recordRetainUntilMs: record.recordRetainUntilMs };
    if (state === "bundle_ready" && this.#now() < record.bundleRetainUntilMs) {
      let bytes: Buffer | undefined;
      try {
        bytes = this.#store.readBundle(record.taskId, record.seq);
      } catch {
        this.#latch("store_unreadable");
        return refusal("executor_off");
      }
      if (bytes !== undefined) out.bundle = { sha256: sha256Hex(bytes), bytes: bytes.length, b64: bytes.toString("base64") };
    }
    if ((state === "bundle_ready" || state === "failed") && record.statement !== undefined) out.statement = { text: record.statement.text, signer: record.statement.signer, signature: record.statement.signature };
    if (state === "failed") out.failure = cleanFailure(record.failure?.stage, record.failure?.reason);
    return out;
  }

  // ---- the operator command's body ------------------------------------------------------------------------------

  /**
   * `executor-resolve <key>`: the only route to the runner's `resolveByOperator`. A quarantine record: the runner's
   * operator-authorized resolution; on `cleaned` the quarantine is durably resolved, then the slot it holds released,
   * then readiness re-evaluated (latched faults stay until a restart). An execution record with cleanup outstanding
   * (not yet a quarantine, and not running in this process): the containment check of `recover` again. An owned name
   * that is present and not a directory is never offered for removal. `unknown` for a key with neither.
   */
  resolve(key: string): Promise<"resolved" | "unconfirmed" | "unknown"> {
    const run = this.#chain.then(() => this.#resolveOne(key));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #resolveOne(key: string): Promise<"resolved" | "unconfirmed" | "unknown"> {
    if (typeof key !== "string") return "unknown";
    let quarantine: QuarantineRecord | undefined;
    try {
      quarantine = this.#store.readQuarantine(key);
    } catch {
      this.#latch("store_unreadable");
      return "unconfirmed";
    }
    const entries = this.#runner.listRunRoot();
    if (quarantine !== undefined) {
      if (entries === undefined) return "unconfirmed";
      const entryName = quarantine.origin === "execution" ? quarantine.runToken : quarantine.entryName;
      const entry = entryName === undefined ? undefined : entries.find((candidate) => candidate.name === entryName);
      if (quarantine.origin === "execution" && entry !== undefined && !entry.isDirectory) return "unconfirmed";
      let output: RecoveryOutput;
      try {
        output = await this.#runner.resolveByOperator({ record: quarantine, entryPresent: entry !== undefined, operatorConfirmed: true });
      } catch {
        output = { kind: "unconfirmed" };
      }
      if (output?.kind !== "cleaned") return "unconfirmed";
      try {
        this.#store.resolveQuarantine(key);
        if (quarantine.holdsSlot) this.#store.releaseSlot(key);
      } catch {
        this.#latch("store_write_failed");
        return "unconfirmed";
      }
      this.#reevaluate();
      return "resolved";
    }
    const at = key.lastIndexOf("-");
    const taskId = key.slice(0, at);
    const seq = Number(key.slice(at + 1));
    if (at <= 0 || !TASK_ID.test(taskId) || !/^(0|[1-9][0-9]{0,15})$/.test(key.slice(at + 1)) || this.#running.has(key)) return "unknown";
    let found: Found;
    try {
      found = this.#store.read(taskId, seq);
    } catch {
      this.#latch("store_unreadable");
      return "unconfirmed";
    }
    if (found?.kind !== "record" || found.record.cleanup === "done") return "unknown";
    if (entries === undefined) return "unconfirmed";
    const record = found.record;
    const entry = entries.find((candidate) => candidate.name === record.runToken);
    if (entry !== undefined && !entry.isDirectory) return "unconfirmed";
    let recovered: Recovered = {};
    try {
      recovered = await this.#recovered(record);
    } catch {
      recovered = {};
    }
    if ((await this.#recover({ kind: "execution", record, entryPresent: entry !== undefined })) !== "cleaned") return "unconfirmed";
    const reasons: string[] = [];
    if (!(await this.#settle(record, recovered, "done", reasons))) return "unconfirmed";
    try {
      this.#store.releaseSlot(key);
    } catch {
      this.#latch("store_write_failed");
      return "unconfirmed";
    }
    this.#reevaluate();
    return "resolved";
  }

  // ---- collector, lifecycle --------------------------------------------------------------------------------------

  /** One collector pass (design 7.1; every 60 s after startup). Physical deletion only: no answer depends on it. A failure is latched. */
  collect(): void {
    try {
      this.#store.collect();
    } catch {
      this.#latch("collector_failed");
    }
    this.#checkDrain();
  }

  /** Resolves when no admitted call of this process is still running (tests, orderly shutdown). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running.values()]);
  }

  /** Orderly shutdown: no new work, the collector stops, every held response is dropped. */
  stop(): void {
    this.#stopped = true;
    if (this.#collector !== undefined) clearInterval(this.#collector);
    this.#collector = undefined;
    this.#responses.clear();
  }
}

/**
 * The hireable worker service's core (specs/witness-design.md section 9, requirements K-1..K-8): the semantics of
 * the four MCP tools, the persisted task store, the restart rule and the `CallPort` the brain runs against.
 *
 * - `accept_task`: signs the 7.1 acceptance only under the protocol's sign conditions; a repeated identical input
 *   returns the stored acceptance, a different input for the same task id is `task_conflict`.
 * - `next_action`: the current unsupplied request (re-returned until supplied), `waiting`, or `done`.
 * - `supply_result`: identical repeat → ok; conflicting → `supply_conflict`; unknown or future seq → `seq_unknown`.
 * - `get_result`: `waiting` until done, then the persisted signed result, unchanged, every time.
 *
 * Every call after `accept_task` must carry the task secret (only its sha256 is stored). The service holds no Router
 * token, payment credential or funding key: its only capabilities are its identity key and, for a model brain, the
 * model credential the SDK finds in the environment.
 */
import { timingSafeEqual } from "node:crypto";

import {
  callOutcomeOf,
  canonicalJson,
  MAX_ANSWER_CHARS,
  MAX_CLAIMS,
  MAX_NEXT_ACTION_RETRY_MS,
  parseAcceptTaskInput,
  sha256Hex,
  suppliedEntryOf,
  suppliedTextOf,
  type AcceptTaskOutput,
  type CallOutcome,
  type CallPort,
  type NextAction,
  type SuppliedEntry,
  type TaskBody,
  type WorkerResult,
} from "../../../packages/protocol/src/witness.js";
import type { AnswerClaim } from "../../../packages/protocol/src/types.js";
import { signAcceptance, signAnswer, type IdentitySigner } from "../../../packages/identity/src/sign.js";
import { runBrainWithPort, type Brain } from "../../worker/src/agent.js";
import { MEMORY_ONLY_LABEL } from "../../worker/src/brains.js";
import type { WorkerLimits } from "./config.js";
import { WORKER_TASK_VERSION, type StoredSupply, type StoredTask, type TaskStore } from "./store.js";
import { parseDelegatedSupplyInput, type DelegatedNextAction, type DelegatedTerms } from "../../../packages/protocol/src/delegated.js";
import { signDelegatedAnswer } from "../../../packages/identity/src/delegated-sign.js";
import type { HireOutcome, HireRequest } from "../../worker/src/agent.js";
import {
  canHire,
  childTaskIdsOf,
  cleanDelegatedResult,
  DEFAULT_CHILD_WAIT_MS,
  delegatedEntriesOf,
  hasDelegatedMember,
  hireActionFor,
  hireOutcomeOf,
  isChildSupply,
  parseDelegatedAccept,
  supplyKindError,
  type StoredChildSupply,
  type StoredRequest,
} from "./delegated.js";

export const RESTART_ANSWER = "The worker restarted and could not finish the task.";
export const TIMEOUT_ANSWER = "The worker ran out of time before finishing the task.";
export const WAITING_RETRY_MS = 2000;

export type ToolAnswer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export interface WorkerServiceDeps {
  readonly store: TaskStore;
  readonly signer: IdentitySigner;
  readonly own: { readonly endpoint: string; readonly ensNames: readonly string[] };
  /** A fresh brain for one task. */
  readonly brainFor: (task: TaskBody) => Brain;
  readonly brainName: string;
  readonly limits: WorkerLimits;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /**
   * Called once when a store write fails (fail-stop). The process should exit non-zero so its supervisor restarts it:
   * a failed publication may or may not be durable and may already be visible, so the service stops answering and
   * the restart rule (`start`) recovers every task from what the store holds.
   */
  readonly onFatal?: () => void;
}

export const WORKER_UNAVAILABLE = "worker_unavailable";

function pendingRequest(task: StoredTask): StoredTask["requests"][number] | undefined {
  const supplied = new Set(task.supplied.map((entry) => entry.seq));
  return task.requests.find((request) => !supplied.has(request.seq));
}

function cleanText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : "";
  // suppliedTextOf: control characters, separators, U+FFFD and lone surrogates become spaces; never splits a pair.
  return suppliedTextOf(Buffer.from(text.slice(0, max), "utf8"));
}

/** The brain's output made signable: bounded, control-free, claims in the protocol's shape (or dropped). */
export function cleanResult(produced: { readonly answer: unknown; readonly claims: readonly unknown[] }): { answer: string; claims: AnswerClaim[] } {
  const claims: AnswerClaim[] = [];
  for (const raw of Array.isArray(produced.claims) ? produced.claims.slice(0, MAX_CLAIMS) : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const text = cleanText(entry["text"], 400);
    const quote = cleanText(entry["quote"], 200).replace(/\n/g, " ");
    const callNumber = typeof entry["callNumber"] === "number" && Number.isSafeInteger(entry["callNumber"]) && entry["callNumber"] >= 1 && entry["callNumber"] <= 1000 ? entry["callNumber"] : 1000;
    if (text.length === 0 || quote.trim().length === 0) continue;
    claims.push({ text, callNumber, quote });
  }
  return { answer: cleanText(produced.answer, MAX_ANSWER_CHARS), claims };
}

function secretMatches(secret: unknown, expectedSha256: string): boolean {
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) return false;
  return timingSafeEqual(Buffer.from(sha256Hex(secret), "hex"), Buffer.from(expectedSha256, "hex"));
}

export class WorkerService {
  private readonly deps: WorkerServiceDeps;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Waiters for the one outstanding request of each task. */
  private readonly waiters = new Map<string, { readonly seq: number; readonly resolve: (supply: StoredSupply | StoredChildSupply | undefined) => void; readonly timer: NodeJS.Timeout }>();
  /** Tasks whose brain has not stopped yet (they hold an open-task unit even after their result is signed). */
  private readonly running = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly recoveryTimers = new Map<string, NodeJS.Timeout>();
  private readonly finishing = new Map<string, Promise<void>>();
  private acceptChain: Promise<unknown> = Promise.resolve();
  private stopped = false;
  /** Set by the first failed store write: every later tool call is refused until a restart recovers the store. */
  private failed = false;

  constructor(deps: WorkerServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  /**
   * Restart rule (design 9). The brain is never resumed mid-thought: a task with an unsupplied published request
   * keeps re-publishing it, and once R supplies it the fixed restart answer is signed over the full transcript; a task
   * with nothing pending (or already closing) gets the restart answer at once.
   */
  async start(): Promise<void> {
    for (const task of this.deps.store.all()) {
      if (task.result !== undefined) continue;
      const pending = pendingRequest(task);
      if (task.closing === undefined && pending !== undefined) {
        if (task.restarted !== true) this.put({ ...task, restarted: true });
        // The same bound as a live request: the supply wait from its publication, and the task's wall time.
        const at = Math.min(pending.atMs + this.supplyWaitMsOf(pending), task.deadlineAtMs);
        const timer = setTimeout(() => {
          this.recoveryTimers.delete(task.taskId);
          this.guarded(() => {
            const current = this.deps.store.get(task.taskId);
            if (current === undefined || current.result !== undefined || current.closing !== undefined) return;
            this.put({ ...current, closing: "supply_timeout" });
            this.finish(task.taskId, { answer: this.fixed(RESTART_ANSWER), claims: [] }).catch(() => this.log("worker: a result could not be signed"));
          });
        }, Math.max(0, at - this.now()));
        timer.unref?.();
        this.recoveryTimers.set(task.taskId, timer);
      } else {
        await this.finish(task.taskId, { answer: this.fixed(RESTART_ANSWER), claims: [] });
      }
    }
  }

  /**
   * Every store write goes through here. A failed write (short write, fsync, rename or directory sync) is fail-stop:
   * the service stops at once and refuses every later call, so an answer is never given (or repeated from the store)
   * for a transition that may not be durable or whose follow-up (launching the brain, waking a waiter) never ran.
   */
  private put(task: StoredTask): void {
    if (this.failed) throw new Error("worker_store_failed");
    try {
      this.deps.store.put(task);
    } catch (error) {
      this.failStop();
      throw error;
    }
  }

  private failStop(): void {
    if (this.failed) return;
    this.failed = true;
    this.log("worker: a task store write failed; the service stops (a restart recovers every task under the restart rule)");
    this.stop();
    this.deps.onFatal?.();
  }

  /**
   * Runs a timer callback's store work: any exception there (a failed read or write) is fail-stop instead of an
   * uncaught exception that would end the process without the service's own shutdown.
   */
  private guarded(work: () => void): void {
    try {
      work();
    } catch {
      this.failStop();
    }
  }

  /** True once a store write failed (tests, the HTTP layer). */
  get unavailable(): boolean {
    return this.failed;
  }

  /**
   * The bounded wait for one supply. A hire seq (delegated mode) waits longer: the child runs inside it (DH-10), so
   * the parent's supply wait covers the child's acceptance window, wall time and R's supply margin.
   */
  private supplyWaitMsOf(request: StoredRequest): number {
    if (request.hire === undefined) return this.deps.limits.supplyTimeoutMs;
    return Math.max(this.deps.limits.supplyTimeoutMs, this.deps.limits.childWaitMs ?? DEFAULT_CHILD_WAIT_MS);
  }

  /** A fixed answer of the service; the no-call worker's answers keep their label on every path (K-8). */
  private fixed(text: string): string {
    return this.deps.brainName === "memory-only" ? `${MEMORY_ONLY_LABEL} ${text}` : text;
  }

  /**
   * Stops: outstanding brain calls resolve as `supply_timeout`, every brain is told to start no further turn, and
   * nothing new is published or accepted afterwards.
   */
  stop(): void {
    this.stopped = true;
    for (const controller of this.controllers.values()) controller.abort();
    for (const timer of this.recoveryTimers.values()) clearTimeout(timer);
    this.recoveryTimers.clear();
    for (const [key, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      this.waiters.delete(key);
      waiter.resolve(undefined);
    }
  }

  private authorized(taskId: unknown, secret: unknown): StoredTask | undefined {
    if (this.failed) return undefined;
    if (typeof taskId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(taskId)) return undefined;
    const task = this.deps.store.get(taskId);
    if (task === undefined || !secretMatches(secret, task.secretSha256)) return undefined;
    return task;
  }

  acceptTask(raw: unknown): Promise<AcceptTaskOutput> {
    // Accepts are serialized: the existence check, the open-task bound and the publication are one step.
    const run = this.acceptChain.then(() => this.acceptOne(raw));
    this.acceptChain = run.catch(() => undefined);
    return run;
  }

  private async acceptOne(raw: unknown): Promise<AcceptTaskOutput> {
    if (this.failed) return { accepted: false, reason: WORKER_UNAVAILABLE };
    // Delegated mode (DH-2): only an input with a `delegated` member takes the delegated parser; the 7.1 text is
    // built from `{hire, task, taskSecret}` exactly as on the default path.
    let terms: DelegatedTerms | undefined;
    let signable: unknown = raw;
    if (hasDelegatedMember(raw)) {
      const delegated = parseDelegatedAccept(raw);
      if (!delegated.ok) return { accepted: false, reason: delegated.reason };
      terms = delegated.value.delegated;
      signable = delegated.base;
    }
    const parsed = parseAcceptTaskInput(signable);
    if (!parsed.ok) return { accepted: false, reason: parsed.reason };
    const { hire, task, taskSecret } = parsed.value;
    const existing = this.deps.store.get(task.taskId);
    if (existing !== undefined) {
      const same = canonicalJson({ hire: existing.hire, task: existing.task, delegated: existing.delegated ?? null }) === canonicalJson({ hire, task, delegated: terms ?? null }) && secretMatches(taskSecret, existing.secretSha256);
      return same ? { accepted: true, signer: existing.acceptance.signer, signature: existing.acceptance.signature } : { accepted: false, reason: "task_conflict" };
    }
    if (this.stopped) return { accepted: false, reason: "worker_stopping" };
    const all = this.deps.store.all();
    const open = all.filter((entry) => entry.result === undefined || this.running.has(entry.taskId)).length;
    if (open >= this.deps.limits.maxOpenTasks) return { accepted: false, reason: "too_many_tasks" };
    const nowMs = this.now();
    // Global caps over every requester (accept_task is unauthenticated): counted from the persisted acceptances, so a
    // restart does not reset them. A repeated identical accept (above) never counts twice. Delegated accepts (a parent
    // with terms, or a child hired by another worker) count like any other.
    const acceptedWithin = (windowMs: number): number => all.filter((entry) => typeof entry.acceptedAtMs === "number" && entry.acceptedAtMs > nowMs - windowMs).length;
    if (acceptedWithin(60 * 60_000) >= this.deps.limits.maxAcceptsPerHour || acceptedWithin(24 * 60 * 60_000) >= this.deps.limits.maxAcceptsPerDay) {
      this.log("worker: accept refused by the global accept cap");
      return { accepted: false, reason: "accept_rate_limited" };
    }
    const signed = await signAcceptance(this.deps.signer, signable, this.deps.own, nowMs);
    if (!signed.ok) return { accepted: false, reason: signed.reason };
    const stored: StoredTask = {
      version: WORKER_TASK_VERSION,
      taskId: task.taskId,
      hire,
      task,
      secretSha256: sha256Hex(taskSecret),
      acceptance: { text: signed.text, signer: signed.signer, signature: signed.signature },
      acceptedAtMs: nowMs,
      deadlineAtMs: hire.expiresAtMs + this.deps.limits.taskWallMs,
      brain: this.deps.brainName,
      requests: [],
      supplied: [],
      ...(terms === undefined ? {} : { delegated: terms }),
    };
    this.put(stored);
    this.launch(task.taskId);
    return { accepted: true, signer: signed.signer, signature: signed.signature };
  }

  nextAction(taskId: unknown, secret: unknown): ToolAnswer<NextAction | DelegatedNextAction> {
    if (this.failed) return { ok: false, error: WORKER_UNAVAILABLE };
    const task = this.authorized(taskId, secret);
    if (task === undefined) return { ok: false, error: "unauthorized" };
    if (task.result !== undefined) return { ok: true, value: { kind: "done" } };
    const pending = pendingRequest(task);
    // A hire row exists only in delegated mode: R parses it with `parseDelegatedNextAction` (DH-3).
    if (pending !== undefined && task.closing === undefined) return { ok: true, value: pending.hire !== undefined ? pending.hire : { kind: "call", seq: pending.seq, apiId: pending.apiId } };
    return { ok: true, value: { kind: "waiting", retryAfterMs: Math.min(WAITING_RETRY_MS, MAX_NEXT_ACTION_RETRY_MS) } };
  }

  async supplyResult(raw: unknown): Promise<ToolAnswer<{ readonly ok: true; readonly seq: number }>> {
    if (this.failed) return { ok: false, error: WORKER_UNAVAILABLE };
    // Equals `parseSupplyResultInput` for every witness outcome; adds `child_result` (delegated mode, DH-8).
    const parsed = parseDelegatedSupplyInput(raw);
    if (!parsed.ok) return { ok: false, error: parsed.reason };
    const input = parsed.value;
    const task = this.authorized(input.taskId, input.taskSecret);
    if (task === undefined) return { ok: false, error: "unauthorized" };
    const { taskSecret: _secret, ...supply } = input;
    const previous = task.supplied.find((entry) => entry.seq === input.seq);
    if (previous !== undefined) return canonicalJson(previous) === canonicalJson(supply) ? { ok: true, value: { ok: true, seq: input.seq } } : { ok: false, error: "supply_conflict" };
    const pending = pendingRequest(task);
    if (pending === undefined || pending.seq !== input.seq) return { ok: false, error: "seq_unknown" };
    if (task.result !== undefined || task.closing !== undefined) return { ok: false, error: "task_closed" };
    const kindError = supplyKindError(task.delegated, pending, supply);
    if (kindError !== undefined) return { ok: false, error: kindError };
    this.put({ ...task, supplied: [...task.supplied, supply] });
    if (task.restarted === true) {
      const timer = this.recoveryTimers.get(task.taskId);
      if (timer !== undefined) clearTimeout(timer);
      this.recoveryTimers.delete(task.taskId);
      await this.finish(task.taskId, { answer: this.fixed(RESTART_ANSWER), claims: [] });
    } else {
      const waiter = this.waiters.get(task.taskId);
      if (waiter !== undefined && waiter.seq === input.seq) {
        clearTimeout(waiter.timer);
        this.waiters.delete(task.taskId);
        waiter.resolve(supply);
      }
    }
    return { ok: true, value: { ok: true, seq: input.seq } };
  }

  getResult(taskId: unknown, secret: unknown): ToolAnswer<WorkerResult | { readonly kind: "waiting"; readonly retryAfterMs: number }> {
    if (this.failed) return { ok: false, error: WORKER_UNAVAILABLE };
    const task = this.authorized(taskId, secret);
    if (task === undefined) return { ok: false, error: "unauthorized" };
    if (task.result !== undefined) return { ok: true, value: task.result };
    return { ok: true, value: { kind: "waiting", retryAfterMs: WAITING_RETRY_MS } };
  }

  /** Resolves when the task's brain has finished and its result is signed (tests, orderly shutdown). */
  async settled(taskId: string): Promise<void> {
    while (this.running.has(taskId) || this.finishing.has(taskId)) {
      await (this.finishing.get(taskId) ?? new Promise((resolve) => setTimeout(resolve, 5)));
    }
  }

  private callApi(taskId: string, apiId: string): Promise<CallOutcome> {
    const task = this.deps.store.get(taskId);
    if (task === undefined || task.result !== undefined || task.closing !== undefined || this.stopped) return Promise.resolve({ ok: false, reason: "task_closed" });
    if (!task.task.apis.some((api) => api.id === apiId)) return Promise.resolve({ ok: false, reason: "unknown_api_id" });
    // The worker's own bound; the requester enforces its own (maxCalls + 4), whatever the worker does.
    if (task.requests.length >= task.task.maxCalls + 4) return Promise.resolve({ ok: false, reason: "worker_request_limit" });
    if (pendingRequest(task) !== undefined || this.waiters.has(taskId)) return Promise.resolve({ ok: false, reason: "call_in_progress" });
    const seq = task.requests.length + 1;
    // Published (fsync) before next_action can return it.
    this.put({ ...task, requests: [...task.requests, { seq, apiId, atMs: this.now() }] });
    const waitMs = Math.max(0, Math.min(this.deps.limits.supplyTimeoutMs, task.deadlineAtMs - this.now()));
    return new Promise<CallOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(taskId);
        // No later supply can enter the transcript: the task closes and its result is signed without this seq.
        this.guarded(() => {
          const current = this.deps.store.get(taskId);
          if (current !== undefined && current.closing === undefined && current.result === undefined) this.put({ ...current, closing: "supply_timeout" });
        });
        resolve({ ok: false, reason: "supply_timeout" });
      }, waitMs);
      timer.unref?.();
      this.waiters.set(taskId, {
        seq,
        timer,
        resolve: (supply) => {
          if (supply === undefined) {
            resolve({ ok: false, reason: "supply_timeout" });
            return;
          }
          resolve(isChildSupply(supply) ? { ok: false, reason: "supply_kind_mismatch" } : callOutcomeOf({ ...supply, taskSecret: "" }, apiId));
        },
      });
    });
  }

  /**
   * Delegated mode (DH-3, DH-10): mirrors `callApi` for a hire. The action is built and checked against the terms
   * (a request outside them is answered at once and never published), published durably, and then waited for with
   * the longer hire wait; the task's wall deadline is extended (persisted) so the parent outlives its child.
   */
  private hireWorker(taskId: string, request: HireRequest): Promise<HireOutcome> {
    if (this.failed) return Promise.resolve({ ok: false, reason: "task_closed" });
    // The brain's hire port turns any throw into `hire_failed` and carries on, so a failed store read must be
    // fail-stop here (as a failed write already is in `put`), not a refusal the brain could work around.
    let task: StoredTask | undefined;
    try {
      task = this.deps.store.get(taskId);
    } catch (error) {
      this.failStop();
      throw error;
    }
    if (task === undefined || task.result !== undefined || task.closing !== undefined || this.stopped) return Promise.resolve({ ok: false, reason: "task_closed" });
    if (task.requests.length >= task.task.maxCalls + 4) return Promise.resolve({ ok: false, reason: "worker_request_limit" });
    if (pendingRequest(task) !== undefined || this.waiters.has(taskId)) return Promise.resolve({ ok: false, reason: "call_in_progress" });
    const seq = task.requests.length + 1;
    const nowMs = this.now();
    const built = hireActionFor(task.delegated, task.task.apis.map((api) => api.id), task.requests, task.supplied, request, seq, nowMs);
    if (!built.ok) return Promise.resolve({ ok: false, reason: built.reason });
    const row: StoredRequest = { seq, atMs: nowMs, hire: built.action };
    const waitMs = this.supplyWaitMsOf(row);
    // The wall deadline covers the child's wait and then one ordinary supply wait to finish after it.
    const deadlineAtMs = Math.max(task.deadlineAtMs, nowMs + waitMs + this.deps.limits.supplyTimeoutMs);
    // Published (fsync) before next_action can return it; a failed write is fail-stop like every other.
    this.put({ ...task, deadlineAtMs, requests: [...task.requests, row] });
    return new Promise<HireOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(taskId);
        this.guarded(() => {
          const current = this.deps.store.get(taskId);
          if (current !== undefined && current.closing === undefined && current.result === undefined) this.put({ ...current, closing: "supply_timeout" });
        });
        resolve({ ok: false, reason: "supply_timeout" });
      }, Math.max(0, Math.min(waitMs, deadlineAtMs - nowMs)));
      timer.unref?.();
      this.waiters.set(taskId, { seq, timer, resolve: (supply) => resolve(supply === undefined ? { ok: false, reason: "supply_timeout" } : hireOutcomeOf(supply)) });
    });
  }

  private launch(taskId: string): void {
    if (this.running.has(taskId)) return;
    const task = this.deps.store.get(taskId);
    if (task === undefined) return;
    this.running.add(taskId);
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    const port: CallPort = { callApi: (apiId) => this.callApi(taskId, apiId) };
    const brain = this.deps.brainFor(task.task);
    const note = (line: string): void => this.log(`worker task ${sha256Hex(taskId).slice(0, 12)}: ${cleanText(line, 300).replace(/\n/g, " ")}`);
    // Delegated mode: the brain gets a hire port only when the terms let this task hire (a child task never does).
    const terms = task.delegated;
    const delegation = canHire(terms) ? { childNames: terms.childNames, maxChildren: terms.maxChildren, budget: terms.budget, port: { hireWorker: (request: HireRequest) => this.hireWorker(taskId, request) } } : undefined;
    const brainRun = runBrainWithPort(brain, task.task, port, note, controller.signal, delegation);
    // The open-task unit is held until the brain itself has stopped, not only until the result is signed.
    void brainRun.finally(() => {
      this.running.delete(taskId);
      this.controllers.delete(taskId);
    });
    let wallTimer: NodeJS.Timeout | undefined;
    const wall = new Promise<{ answer: string; claims: AnswerClaim[] }>((resolve) => {
      const fire = (): void => {
        // Wall time: no further request is published, the outstanding one is released, the brain starts no new turn.
        // Delegated mode: a hire extended the persisted deadline while its child runs (DH-10); wait for the new one.
        // The store read and write stay fail-stop; after a failure the timer is not re-armed and the task is released.
        let rearmAtMs: number | undefined;
        this.guarded(() => {
          const current = this.deps.store.get(taskId);
          if (current === undefined || current.closing !== undefined || current.result !== undefined) return;
          if (current.deadlineAtMs > this.now()) {
            rearmAtMs = current.deadlineAtMs;
            return;
          }
          this.put({ ...current, closing: "wall_time" });
        });
        if (rearmAtMs !== undefined && !this.failed) {
          wallTimer = setTimeout(fire, Math.max(0, rearmAtMs - this.now()));
          wallTimer.unref?.();
          return;
        }
        controller.abort();
        const waiter = this.waiters.get(taskId);
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          this.waiters.delete(taskId);
          waiter.resolve(undefined);
        }
        resolve({ answer: this.fixed(TIMEOUT_ANSWER), claims: [] });
      };
      wallTimer = setTimeout(fire, Math.max(0, task.deadlineAtMs - this.now()));
      wallTimer.unref?.();
    });
    void Promise.race([brainRun, wall])
      .then(async (produced) => {
        clearTimeout(wallTimer);
        controller.abort();
        await this.finish(taskId, produced);
      })
      .catch(() => this.finish(taskId, { answer: this.fixed("The worker could not finish the task."), claims: [] }))
      .catch(() => this.log("worker: a result could not be signed"));
  }

  /**
   * Signs and persists the final result once. The task is closed (synchronously, before signing) so the supplied
   * transcript cannot change between the snapshot that is signed and the stored result.
   */
  private finish(taskId: string, produced: { readonly answer: unknown; readonly claims: readonly unknown[] }): Promise<void> {
    const inFlight = this.finishing.get(taskId);
    if (inFlight !== undefined) return inFlight;
    // Always a promise, never a synchronous throw (callers in timers only attach .catch); a failed store read or
    // write here is fail-stop.
    let closed: StoredTask;
    try {
      const task = this.deps.store.get(taskId);
      if (task === undefined || task.result !== undefined) return Promise.resolve();
      closed = task.closing === undefined ? { ...task, closing: "finished" } : task;
      if (closed !== task) this.put(closed);
    } catch (error) {
      this.failStop();
      return Promise.reject(error);
    }
    const pending = pendingRequest(closed);
    // Delegated mode (DH-9): the delegated supplied/claims digests (equal to the witness ones without child rows).
    const delegated = closed.delegated !== undefined;
    const entries: SuppliedEntry[] = delegated ? [] : closed.supplied.map((entry) => suppliedEntryOf({ ...(entry as StoredSupply), taskSecret: "" }));
    const sign = (body: { readonly taskId: string; readonly answer: string; readonly claims: readonly AnswerClaim[] }) =>
      delegated ? signDelegatedAnswer(this.deps.signer, closed.acceptance.text, body, delegatedEntriesOf(closed.supplied)) : signAnswer(this.deps.signer, closed.acceptance.text, body, entries);
    const run = (async () => {
      let body = { taskId, ...(delegated ? cleanDelegatedResult(produced, childTaskIdsOf(closed.supplied)) : cleanResult(produced)) };
      let signed: { readonly signature: string };
      try {
        signed = await sign(body);
      } catch {
        // A claim the protocol cannot digest is dropped rather than leaving the task unsigned.
        body = { taskId, answer: body.answer, claims: [] };
        signed = await sign(body);
      }
      const result: WorkerResult = { taskId, answer: body.answer, claims: body.claims, signer: this.deps.signer.address, signature: signed.signature };
      let latest: StoredTask;
      try {
        latest = this.deps.store.get(taskId) ?? closed;
      } catch (error) {
        this.failStop();
        throw error;
      }
      this.put({ ...latest, result });
      if (pending !== undefined) this.log(`worker task ${sha256Hex(taskId).slice(0, 12)}: closed with seq ${pending.seq} unsupplied`);
    })().finally(() => this.finishing.delete(taskId));
    this.finishing.set(taskId, run);
    return run;
  }
}

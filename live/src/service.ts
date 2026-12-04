/**
 * The live demo as a service object, without HTTP: accepts run requests, queues them one at a time, paces paid runs
 * against the Router's limits, keeps the spending caps, stores the public records and deletes each run's private
 * working files when it ends.
 *
 * What is kept where, under the data directory:
 * - `runs/<id>/record.json`, `runs/<id>/report.html` — PUBLIC: only what passed the output guard is written here,
 *   and only this is ever served;
 * - `work/<id>/` — private working files of the run in flight (keys, hand-off, the unchecked report);
 * - `recovery/<id>.json` — private: whether the run's paid step had begun (what a restart needs to know);
 * - `evidence/<id>/` — private: what is kept of a run whose payment status could not be established;
 * - `budget.json`, `paid-admission.json`, the usage file — the books.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { pacingOf } from "../../demo/preflight-live.js";
import { privateDir, writePrivate, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { rateLimitsOf, type ApiChoice, type LiveConfig } from "./config.js";
import { NO_GUARD, type OutputGuard } from "./guard.js";
import { Budget, RateLimiter, type BudgetState, type BudgetTrouble } from "./limits.js";
import { paidRunTakes, SCENARIOS, type PaymentStatus, type QueueView, type RunRecord, type Scenario } from "./model.js";
import { DEFAULT_ASKED_API, runScenario, stepsOf, type RunOutcome } from "./runner.js";
import type { AgentSteps } from "./agent-tasks.js";
import type { RunDirs, Steps } from "./steps.js";

export interface CreateInput {
  readonly scenario?: unknown;
  readonly api?: unknown;
  /** Scenario `refused` only: the API the worker asks for instead. */
  readonly askHost?: unknown;
  readonly askPath?: unknown;
}

export type CreateResult =
  | { readonly ok: true; readonly record: RunRecord; readonly queue: QueueView }
  | { readonly ok: false; readonly status: 400 | 429 | 503; readonly error: string; readonly detail: string; readonly retryAfterSeconds?: number };

export interface ServiceDeps {
  readonly config: LiveConfig;
  readonly steps: Steps;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Fixed, value-free lines for the operator's log. */
  readonly log?: (line: string) => void;
  /** Checked before anything public is stored; fed with sensitive values the tools print. Default: forbids nothing. */
  readonly guard?: OutputGuard;
  /** How often a running step notes that it is still going (default 10 s). */
  readonly progressMs?: number;
  /** Test seam: how the budget file is written. */
  readonly writeBudget?: (file: string, state: BudgetState) => void;
  /** Test seam: how the private recovery state of a run is written. */
  readonly writeRecovery?: (file: string, state: RecoveryState) => void;
  /**
   * D1-A (witness design 4.5): the witness gateway's scheduler, shared with this service so that a run's lab step
   * (the zkTLS session and its proof) and a witness execution never run at the same time on this host. Absent: the
   * lab step runs directly, as before.
   */
  readonly lab?: LabScheduler;
}

/**
 * What the service needs of the shared scheduler (`witness/src/scheduler.ts` `FifoScheduler`): the ticket contract of
 * witness design 4.5, plus a wake-up when capacity may have come back and whether it has been fenced (fatal stop).
 */
export interface LabScheduler {
  reserve(kind: "live"): { readonly ticket: string } | "full";
  /** Never refuses a ticketed job; a fenced scheduler accepts it and never runs it. */
  enqueue(ticket: string, job: () => Promise<void>): void;
  release(ticket: string): void;
  whenCapacity(): Promise<void>;
  readonly fenced: boolean;
}

/** Why a paid step did not start because the shared prover could not be had (the scheduler was fenced). */
export const LAB_UNAVAILABLE = "lab_unavailable";

/**
 * An agent task's steps with its lab step (`workCall`) run through the service's shared scheduler (`runLab`). The
 * payment-capable `planCall` is refused, before anything is asked of the Router, once the scheduler has been fenced
 * (it may have been fenced after `paceCall` took the ticket): the answer says "not signed", so nothing counts as paid.
 */
export function labGatedAgentSteps(steps: AgentSteps, service: Pick<LiveService, "runLab" | "labFenced">): AgentSteps {
  return {
    prepare: (dirs, input) => steps.prepare(dirs, input),
    planCall: async (dirs, trust, target, options) =>
      options?.offline !== true && service.labFenced() ? { ok: false, json: { signed: false, stage: "lab", reason: LAB_UNAVAILABLE } } : steps.planCall(dirs, trust, target, options),
    workCall: (dirs, call) => service.runLab(() => steps.workCall(dirs, call)),
    verify: (dirs, call) => steps.verify(dirs, call),
    ledger: (dirs) => steps.ledger(dirs),
    finish: (dirs, answer, reportFile) => steps.finish(dirs, answer, reportFile),
  };
}

/** What a restart needs to know about a run, kept apart from the public record. */
export interface RecoveryState {
  readonly id: string;
  /** The amount reserved for the run. */
  readonly cap: string;
  /** True from the moment before the step that may pay is started. */
  readonly paidStepBegun: boolean;
  readonly at: string;
}

/** Whether paid runs are admitted after ambiguous failures (a run whose payment status could not be established). */
export interface PaidAdmission {
  readonly consecutiveAmbiguous: number;
  readonly paused: boolean;
  readonly pausedAt?: string;
}

export type ResumeResult = { readonly ok: true } | { readonly ok: false; readonly reason: "write_failed" };

/** The operator's explicit step after looking at `evidence/`: paid runs are admitted again. */
export function resumePaidRuns(dataDir: string): ResumeResult {
  try {
    privateDir(dataDir);
    writePrivateJson(path.join(dataDir, "paid-admission.json"), { consecutiveAmbiguous: 0, paused: false } satisfies PaidAdmission);
    return { ok: true };
  } catch {
    return { ok: false, reason: "write_failed" };
  }
}

/** The largest proven response body that is published with a run (the lab's own limit for a response is far below). */
export const MAX_PUBLISHED_RESPONSE = 8 * 1024;

/** The usage file is rewritten without its expired lines once it has this many. */
const USAGE_COMPACT_LINES = 200;
const USAGE_LINE = /^([0-9]{9,11}) (quote|open|close)(?: ([A-Za-z0-9._:-]{1,120}))?$/;

const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const API_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const RUN_ID = /^[0-9a-f]{12}$/;
/** Rough durations for the estimate shown while waiting (measured on testnet: a paid run takes 16–25 s). */
/** How many of the latest verified paid calls the "a paid run takes about N seconds" figure is the median of. */
export const RECENT_PAID_RUNS = 5;
const PAID_SECONDS = 30;
const FREE_SECONDS = 8;

export function isRunId(value: string): boolean {
  return RUN_ID.test(value);
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export class LiveService {
  readonly #config: LiveConfig;
  readonly #steps: Steps;
  readonly #progressMs: number | undefined;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  /** The service's own, complete view of each run (never served as it is). */
  readonly #records = new Map<string, RunRecord>();
  /** What is stored and served for each run: a copy that passed the output guard, or a bare projection. */
  readonly #public = new Map<string, RunRecord>();
  /** Runs of which nothing may be shown (already said once in the log). */
  readonly #unpublishable = new Set<string>();
  /** Run ids and job ids, in the order they will be executed, one at a time. */
  readonly #queue: string[] = [];
  /** Steps of agent tasks waiting in `#queue` (see `submit`). */
  readonly #jobs = new Map<string, { readonly paid: boolean; run(): Promise<void>; cancel(reason: string): void }>();
  /** How long recent paid work took on this host, in milliseconds (a verified run; one verified call of a task). */
  readonly #paidDurations: number[] = [];
  readonly #reserved = new Map<string, bigint>();
  readonly #subscribers = new Map<string, Set<(record: RunRecord) => void>>();
  readonly #rate: RateLimiter;
  readonly #freeRate: RateLimiter;
  readonly #budget: Budget;
  readonly #guard: OutputGuard;
  readonly #writeRecovery: (file: string, state: RecoveryState) => void;
  readonly #runsDir: string;
  readonly #workDir: string;
  readonly #recoveryDir: string;
  readonly #evidenceDir: string;
  readonly #admissionFile: string;
  #admission: PaidAdmission;
  #working: Promise<void> | undefined;
  #current: string | undefined;
  /** The run in flight has reached the step that may pay (it is no longer cancellable). */
  #currentStarted = false;
  #stopping = false;
  #wakeStop: () => void = () => undefined;
  readonly #stopSignal: Promise<void>;
  readonly #lab: LabScheduler | undefined;
  /** The shared-scheduler ticket the run or job in flight holds (at most one: work here runs one at a time). */
  #labTicket: string | undefined;

  constructor(deps: ServiceDeps) {
    this.#config = deps.config;
    this.#progressMs = deps.progressMs;
    this.#lab = deps.lab;
    const steps = deps.steps;
    // Only the step that runs the lab (session and proof) goes through the shared scheduler; a skipped API runs no lab.
    this.#steps =
      deps.lab === undefined
        ? steps
        : {
            mandate: (dirs, input) => steps.mandate(dirs, input),
            task: (dirs, instruction) => steps.task(dirs, instruction),
            planCall: (dirs, trust, target, options) => steps.planCall(dirs, trust, target, options),
            work: (dirs, call, skipApi) => (skipApi ? steps.work(dirs, call, skipApi) : this.runLab(() => steps.work(dirs, call, skipApi))),
            verify: (dirs, call) => steps.verify(dirs, call),
            ledger: (dirs) => steps.ledger(dirs),
            report: (dirs, outFile) => steps.report(dirs, outFile),
          };
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = deps.log ?? (() => undefined);
    this.#guard = deps.guard ?? NO_GUARD;
    this.#writeRecovery = deps.writeRecovery ?? writePrivateJson;
    this.#stopSignal = new Promise((resolve) => {
      this.#wakeStop = resolve;
    });
    privateDir(this.#config.dataDir);
    this.#runsDir = privateDir(path.join(this.#config.dataDir, "runs"));
    this.#recoveryDir = privateDir(path.join(this.#config.dataDir, "recovery"));
    this.#evidenceDir = privateDir(path.join(this.#config.dataDir, "evidence"));
    this.#workDir = path.join(this.#config.dataDir, "work");
    this.#admissionFile = path.join(this.#config.dataDir, "paid-admission.json");
    this.#rate = new RateLimiter(this.#config);
    // Runs that cost nothing are counted on their own, more generously (see `rateLimitsOf`).
    this.#freeRate = new RateLimiter(rateLimitsOf(this.#config).free);
    this.#admission = this.#loadAdmission();
    this.#budget = new Budget(path.join(this.#config.dataDir, "budget.json"), { daily: this.#config.dailyBudget, lifetime: this.#config.lifetimeBudget }, this.#now(), deps.writeBudget);
    const trouble = this.#budget.trouble(this.#now());
    if (trouble === "missing" || trouble === "unreadable") {
      // Nothing is reconciled, rewritten or cleaned up: the budget file (if any), the old working files and the
      // recovery states stay exactly as they are, for the operator.
      this.#log(trouble === "missing" ? "live: there is no budget file; paid runs are off until it is created once with `init-budget` (see live/DEPLOY.md)" : "live: the budget file is not valid; it was left untouched and paid runs are off until an operator has repaired it (see live/DEPLOY.md)");
      this.#loadRecords(false);
      privateDir(this.#workDir);
      return;
    }
    if (trouble === "clock_behind") this.#log("live: the clock shows a day before the last day the budget has seen; paid runs are off until it catches up");
    // First the books: every reservation a previous process left open is resolved (conservatively) from the private
    // recovery states. Only then are that process's private working files removed.
    this.#loadRecords(true);
    rmSync(this.#workDir, { recursive: true, force: true });
    privateDir(this.#workDir);
  }

  #loadAdmission(): PaidAdmission {
    if (!existsSync(this.#admissionFile)) return { consecutiveAmbiguous: 0, paused: false };
    try {
      const saved = JSON.parse(readFileSync(this.#admissionFile, "utf8")) as Partial<PaidAdmission>;
      if (typeof saved.consecutiveAmbiguous !== "number" || !Number.isSafeInteger(saved.consecutiveAmbiguous) || saved.consecutiveAmbiguous < 0 || typeof saved.paused !== "boolean") throw new Error("shape");
      return { consecutiveAmbiguous: saved.consecutiveAmbiguous, paused: saved.paused, ...(typeof saved.pausedAt === "string" ? { pausedAt: saved.pausedAt } : {}) };
    } catch {
      // A file that cannot be read is not "no failures yet".
      this.#log("live: the paid-admission file is not valid; paid runs stay paused until an operator runs `resume-paid`");
      return { consecutiveAmbiguous: 0, paused: true };
    }
  }

  /** Counts a paid run's ending: an unknown payment status adds to the streak and may pause paid runs; a known one ends the streak. */
  #countAmbiguity(ambiguous: boolean): void {
    if (this.#admission.paused) return;
    if (!ambiguous && this.#admission.consecutiveAmbiguous === 0) return;
    const consecutive = ambiguous ? this.#admission.consecutiveAmbiguous + 1 : 0;
    const paused = consecutive >= this.#config.ambiguousLimit;
    this.#admission = { consecutiveAmbiguous: consecutive, paused, ...(paused ? { pausedAt: new Date(this.#now()).toISOString() } : {}) };
    if (paused) this.#log("live: paid runs are paused after repeated runs whose payment status could not be established; look at evidence/ and run `resume-paid`");
    try {
      writePrivateJson(this.#admissionFile, this.#admission);
    } catch {
      // The streak could not be recorded: do not go on spending on a count that would be lost.
      this.#admission = { ...this.#admission, paused: true };
    }
    // Runs that were accepted while paid runs were still on must not pay now.
    if (this.#admission.paused) this.#cancelQueuedPaid("paid_runs_paused");
  }

  #readRecovery(id: string): RecoveryState | undefined {
    try {
      const saved = JSON.parse(readFileSync(path.join(this.#recoveryDir, `${id}.json`), "utf8")) as Partial<RecoveryState>;
      return saved.id === id && typeof saved.cap === "string" && /^[0-9]{1,30}$/.test(saved.cap) && typeof saved.paidStepBegun === "boolean" ? { id, cap: saved.cap, paidStepBegun: saved.paidStepBegun, at: typeof saved.at === "string" ? saved.at : "" } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Keeps, privately, what is known about a run whose payment status could not be established. */
  #keepEvidence(id: string, note: Record<string, unknown>): void {
    try {
      const dir = privateDir(path.join(this.#evidenceDir, id));
      const ledger = path.join(this.#workDir, id, "requester", "ledger.jsonl");
      if (existsSync(ledger)) copyFileSync(ledger, path.join(dir, "ledger.jsonl"));
      writePrivateJson(path.join(dir, "state.json"), { id, at: new Date(this.#now()).toISOString(), ...note });
    } catch {
      this.#log("live: evidence of an unresolved run could not be kept");
    }
  }

  /**
   * Reads the stored (public) records. With `reconcile`, the runs the previous process did not finish are closed and
   * their reservations resolved from the private recovery states: released only when the paid step had certainly
   * not begun, otherwise kept counted as spent, because the truth can no longer be found out.
   */
  #loadRecords(reconcile: boolean): void {
    for (const entry of readdirSync(this.#runsDir)) {
      if (!isRunId(entry)) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.#runsDir, entry, "record.json"), "utf8")) as RunRecord;
        if (record.id !== entry) continue;
        this.#records.set(record.id, record);
        this.#public.set(record.id, clone(record));
      } catch {
        // An unreadable record is skipped, not repaired.
      }
    }
    // What verified runs took on this host before the restart (the stored records carry their own times).
    const earlier = [...this.#records.values()].filter((record) => record.result?.outcome === "verified" && record.startedAt !== undefined && record.finishedAt !== undefined).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    for (const record of earlier.slice(-15)) this.notePaidDuration(Date.parse(record.finishedAt!) - Date.parse(record.startedAt!));
    const mayHavePaid = (record: RunRecord): boolean => {
      if (record.scenario === "refused") return false;
      const recovery = this.#readRecovery(record.id);
      // No readable recovery state for a paid run: it cannot be shown that the paid step had not begun.
      return recovery === undefined ? true : recovery.paidStepBegun;
    };
    for (const record of this.#records.values()) {
      if (record.state === "done") continue;
      const paid = mayHavePaid(record);
      record.state = "done";
      delete record.wait;
      record.finishedAt = new Date(this.#now()).toISOString();
      for (const step of record.steps) if (step.state === "pending" || step.state === "running") step.state = "skipped";
      record.result = { outcome: "failed", headline: "The run did not finish", reason: "service_restarted", paid, payment: paid ? "unknown" : "none" };
      this.#save(record);
    }
    // Without a usable budget file nothing is resolved and nothing private is removed.
    if (!reconcile) return;
    for (const { id, amount } of this.#budget.unresolved()) {
      // A reservation of an agent task is resolved by `AgentTasks.recover()`, from that task's own ledger.
      if (!isRunId(id)) continue;
      const recovery = this.#readRecovery(id);
      const counted = recovery !== undefined && !recovery.paidStepBegun ? 0n : amount;
      if (counted > 0n) {
        this.#keepEvidence(id, { reason: "service_restarted", reserved: amount.toString(), countedAsSpent: counted.toString(), recovery: recovery ?? null });
        this.#countAmbiguity(true);
      }
      this.#budget.settle(id, counted, this.#now());
      this.#log("live: a reservation left by an earlier process was resolved");
    }
    // The recovery states have served their purpose (what had to be kept is under evidence/).
    rmSync(this.#recoveryDir, { recursive: true, force: true });
    privateDir(this.#recoveryDir);
    this.#prune();
  }

  /**
   * The copy of a record that may be stored and served. A record that passes the output guard is copied as it is.
   * One that does not is replaced by a projection built from fixed values only (no visitor text, no tool text, no
   * notes), which is checked again; if even that fails, a still barer one is used. The service's own record is not
   * changed by this: the run goes on, and its payment and recovery state are kept elsewhere.
   */
  #publicOf(record: RunRecord): RunRecord | undefined {
    if (this.#guard.clean(JSON.stringify(record))) return clone(record);
    if (this.#public.get(record.id)?.withheld !== true) this.#log("live: a run record was withheld by the output guard before it was stored");
    const done = record.state === "done";
    const paid = record.result?.paid ?? record.scenario !== "refused";
    const payment: PaymentStatus = record.result?.payment ?? (paid ? "unknown" : "none");
    const result = done ? { result: { outcome: "failed" as const, headline: "The result of this run was withheld", reason: "withheld_by_output_guard", paid, payment } } : {};
    const times = { ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }), ...(record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt }) };
    const configured = this.#apiOf(record.api.key);
    const bare: RunRecord = {
      id: record.id,
      scenario: record.scenario,
      api: { key: record.api.key, method: "GET", host: configured?.host ?? "withheld.invalid", path: configured?.path ?? "/" },
      createdAt: record.createdAt,
      state: record.state,
      ...times,
      steps: stepsOf(record.scenario).map((step, index) => ({ ...step, state: record.steps[index]?.state ?? "skipped" })),
      ...result,
      withheld: true,
    };
    if (this.#guard.clean(JSON.stringify(bare))) return bare;
    const last: RunRecord = { id: record.id, scenario: record.scenario, api: { key: "withheld", method: "GET", host: "withheld.invalid", path: "/" }, createdAt: record.createdAt, state: record.state, steps: [], ...result, withheld: true };
    // The last fallback is checked like the others. If even it is not clean, there is no representation of this
    // run that may be shown, and none is.
    return this.#guard.clean(JSON.stringify(last)) ? last : undefined;
  }

  /**
   * Stores the public copy of the record (and only that) and returns it. The exact text that is written is checked
   * once more. When no clean representation exists, nothing of the run is public — what was stored for it is
   * removed and it is no longer listed or served — while the run itself, its budget and its recovery state go on
   * unchanged in private.
   */
  #save(record: RunRecord): RunRecord | undefined {
    const candidate = this.#publicOf(record);
    const text = candidate === undefined ? undefined : `${JSON.stringify(candidate, null, 2)}\n`;
    const dir = path.join(this.#runsDir, record.id);
    if (candidate === undefined || text === undefined || !this.#guard.clean(text)) {
      if (this.#public.has(record.id) || !this.#unpublishable.has(record.id)) this.#log("live: no representation of a run passed the output guard; nothing of it is published");
      this.#unpublishable.add(record.id);
      this.#public.delete(record.id);
      rmSync(dir, { recursive: true, force: true });
      return undefined;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A published report belongs to a finished record that names it; a withheld record names none.
    if (candidate.withheld === true || (candidate.state === "done" && candidate.result?.reportPath === undefined)) rmSync(path.join(dir, "report.html"), { force: true });
    // The same for the published response body.
    if (candidate.withheld === true || (candidate.state === "done" && candidate.result?.responsePath === undefined)) rmSync(path.join(dir, "response.bin"), { force: true });
    writePrivate(path.join(dir, "record.json"), text);
    this.#public.set(record.id, candidate);
    return candidate;
  }

  #prune(): void {
    const done = [...this.#records.values()].filter((record) => record.state === "done").sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    for (const record of done.slice(this.#config.retainRuns)) {
      this.#records.delete(record.id);
      this.#public.delete(record.id);
      rmSync(path.join(this.#runsDir, record.id), { recursive: true, force: true });
    }
  }

  #apiOf(key: unknown): ApiChoice | undefined {
    return this.#config.apis.find((api) => api.key === key);
  }

  #queueView(id: string): QueueView {
    const index = this.#queue.indexOf(id);
    if (index === -1) return { position: 0, etaSeconds: 0 };
    // What a paid run takes is measured on this host when there is a measurement; the fixed figure is only a start.
    const measured = this.typicalPaidSeconds();
    const paidSeconds = measured ?? PAID_SECONDS;
    let eta = this.#current === undefined ? 0 : paidSeconds;
    const current = this.#current === undefined ? undefined : this.#records.get(this.#current);
    if (current?.wait !== undefined) eta += Math.max(0, Math.ceil((Date.parse(current.wait.untilAt) - this.#now()) / 1000));
    for (const ahead of this.#queue.slice(0, index)) eta += this.#records.get(ahead)?.scenario === "refused" || this.#jobs.get(ahead)?.paid === false ? FREE_SECONDS : paidSeconds;
    return { position: index + 1, etaSeconds: eta, ...(measured === undefined ? {} : { typicalPaidRunSeconds: measured }) };
  }

  /** Why paid runs are off, if they are (fixed words; nothing about amounts or files). */
  #paidOff(now: number): { readonly error: string; readonly detail: string } | undefined {
    if (this.#admission.paused) return { error: "paid_runs_paused", detail: "Paid runs are paused by the service after repeated runs whose payment status could not be established, until an operator has looked. The refused scenario costs nothing and still runs." };
    const trouble: BudgetTrouble | undefined = this.#budget.trouble(now);
    if (trouble === undefined) return undefined;
    return { error: "budget_unavailable", detail: "The service cannot account for its spending right now, so paid runs are off. The refused scenario costs nothing and still runs." };
  }

  /** Validates and queues a run. `address` is the caller's network address (for the rate limit only; not stored). */
  create(input: CreateInput, address: string): CreateResult {
    const now = this.#now();
    if (this.#config.disabled) return { ok: false, status: 503, error: "demo_paused", detail: "The operator has paused new runs. Earlier runs can still be read." };
    if (this.#stopping) return { ok: false, status: 503, error: "demo_stopping", detail: "The service is stopping and accepts no new runs. Try again in a few minutes.", retryAfterSeconds: 120 };
    if (typeof input.scenario !== "string" || !(SCENARIOS as readonly string[]).includes(input.scenario)) return { ok: false, status: 400, error: "bad_scenario", detail: `scenario must be one of: ${SCENARIOS.join(", ")}` };
    const scenario = input.scenario as Scenario;
    const api = this.#apiOf(input.api ?? this.#config.apis[0]!.key);
    if (api === undefined) return { ok: false, status: 400, error: "bad_api", detail: `api must be one of: ${this.#config.apis.map((entry) => entry.key).join(", ")}` };

    let askedApi: RunRecord["askedApi"];
    if (input.askHost !== undefined || input.askPath !== undefined) {
      if (scenario !== "refused") return { ok: false, status: 400, error: "ask_not_allowed_here", detail: "askHost and askPath are only for the refused scenario. A paid call always goes to one of the listed APIs." };
      const host = typeof input.askHost === "string" ? input.askHost.trim().toLowerCase() : "";
      const apiPath = typeof input.askPath === "string" && input.askPath !== "" ? input.askPath : "/";
      if (!HOST.test(host) || !API_PATH.test(apiPath)) return { ok: false, status: 400, error: "bad_ask", detail: "askHost must be a plain host name like api.example.org and askPath a path like /v1/price (letters, digits, . _ ~ / -)" };
      if (host === api.host && apiPath === api.path) return { ok: false, status: 400, error: "ask_is_the_allowed_api", detail: "That is the API the mandate allows, so it would not be refused. Use the verified scenario to call it." };
      askedApi = { method: "GET", host, path: apiPath };
    }
    // A refused run with no API named asks for the built-in example, and the record says which one that is.
    const askedExample = scenario === "refused" && askedApi === undefined;
    if (askedExample) askedApi = { method: "GET", host: DEFAULT_ASKED_API.host, path: DEFAULT_ASKED_API.path };

    if (this.#queue.length >= this.#config.maxQueue) return { ok: false, status: 503, error: "queue_full", detail: "Too many runs are waiting. Try again in a few minutes.", retryAfterSeconds: 120 };
    // Free runs (the refused scenario costs nothing) are counted in their own, more generous bucket.
    const limiter = scenario === "refused" ? this.#freeRate : this.#rate;
    const limits = rateLimitsOf(this.#config)[scenario === "refused" ? "free" : "paid"];
    const rate = limiter.check(address, now);
    if (!rate.ok) {
      const kind = scenario === "refused" ? "free (refused-scenario) runs" : "paid runs";
      const detail = rate.reason === "rate_limited_address" ? `This address has started the allowed number of ${kind} for now (${limits.perIpPerHour} an hour, ${limits.perIpPerDay} a day). Try again in ${rate.retryAfterSeconds} seconds.${scenario === "refused" ? "" : " The refused scenario costs nothing and is counted separately."}` : `The demo has reached its hourly number of ${kind} (${limits.globalPerHour}). Try again in ${rate.retryAfterSeconds} seconds.`;
      return { ok: false, status: 429, error: rate.reason, detail, retryAfterSeconds: rate.retryAfterSeconds };
    }

    const id = randomBytes(6).toString("hex");
    const cap = scenario === "refused" ? 0n : BigInt(api.perCallMax);
    if (cap > 0n) {
      const off = this.#paidOff(now);
      if (off !== undefined) return { ok: false, status: 503, ...off };
      // The reservation is on disk before the run exists: a crash at any later point finds it there.
      const budget = this.#budget.reserve(id, cap, now);
      if (!budget.ok) {
        const detail =
          budget.reason === "budget_exhausted_today"
            ? "Today's test-fund budget for paid runs is used up. The refused scenario costs nothing and still runs; paid runs open again at 00:00 UTC."
            : budget.reason === "budget_exhausted"
              ? "The demo's test-fund budget is used up. The refused scenario still runs."
              : "The service cannot account for its spending right now, so paid runs are off. The refused scenario costs nothing and still runs.";
        return { ok: false, status: 503, error: budget.reason, detail };
      }
      // What a restart needs: the paid step of this run has not begun.
      try {
        this.#writeRecovery(path.join(this.#recoveryDir, `${id}.json`), { id, cap: cap.toString(), paidStepBegun: false, at: new Date(now).toISOString() });
      } catch {
        this.#budget.settle(id, 0n, now);
        return { ok: false, status: 503, error: "budget_unavailable", detail: "The service cannot account for its spending right now, so paid runs are off. The refused scenario costs nothing and still runs." };
      }
    }
    limiter.record(address, now);

    const record: RunRecord = {
      id,
      scenario,
      api: { key: api.key, method: "GET", host: api.host, path: api.path },
      ...(askedApi === undefined ? {} : { askedApi }),
      ...(askedExample ? { askedApiIsExample: true } : {}),
      createdAt: new Date(now).toISOString(),
      state: "queued",
      steps: stepsOf(scenario),
    };
    this.#records.set(id, record);
    this.#reserved.set(id, cap);
    this.#queue.push(id);
    const shown = this.#save(record);
    if (shown === undefined) {
      // Nothing of this request may be shown, not even that it exists: it is not run.
      this.#queue.pop();
      this.#records.delete(id);
      this.#settle(id, 0n);
      return { ok: false, status: 400, error: "run_withheld", detail: "This request cannot be shown by the service and was not started." };
    }
    const queue = this.#queueView(id);
    this.#kick();
    return { ok: true, record: shown, queue };
  }

  #kick(): void {
    if (this.#working !== undefined) return;
    this.#working = this.#drain().finally(() => {
      this.#working = undefined;
      if (this.#queue.length > 0) this.#kick();
    });
  }

  async #drain(): Promise<void> {
    // Start on a later turn: `create` answers "queued" first, and a caller can subscribe before anything changes.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (this.#queue.length > 0) {
      const id = this.#queue[0]!;
      this.#current = id;
      this.#currentStarted = false;
      const job = this.#jobs.get(id);
      if (job !== undefined) {
        // A step of an agent task: it runs here, in the same one-at-a-time loop as the scenario runs.
        this.#jobs.delete(id);
        await job.run();
      } else {
        try {
          await this.#run(this.#records.get(id)!);
        } catch {
          // `#run` reports its own failures in the record; this only keeps the queue alive.
          this.#log("live: a run ended with an unexpected error");
        }
      }
      // A ticket taken at the paid gate whose lab step never ran (the paid step failed, the run was cancelled) goes
      // back here, so a run or job never keeps shared capacity after it has ended.
      this.#releaseLab();
      this.#queue.shift();
      this.#current = undefined;
      this.#currentStarted = false;
      this.#prune();
    }
  }

  /** Ends the books of a run: the reservation is settled durably and its recovery state removed. */
  #settle(id: string, spent: bigint): void {
    this.#budget.settle(id, spent, this.#now());
    this.#reserved.delete(id);
    rmSync(path.join(this.#recoveryDir, `${id}.json`), { force: true });
  }

  /** Ends a run that has not started anything: nothing was signed, its reservation is released durably. */
  #cancel(record: RunRecord, reason = "service_stopping", headline = "The run did not start: the service was stopping"): void {
    for (const step of record.steps) if (step.state === "pending" || step.state === "running") step.state = "skipped";
    delete record.wait;
    record.state = "done";
    record.finishedAt = new Date(this.#now()).toISOString();
    record.result = { outcome: "failed", headline, reason, paid: false, payment: "none" };
    this.#settle(record.id, 0n);
    this.#publish(record);
  }

  /** Paid runs have just been turned off: the paid runs still waiting in the queue are cancelled and their reservations released. */
  #cancelQueuedPaid(reason: string): void {
    for (const id of [...this.#queue]) {
      if (id === this.#current) continue;
      const record = this.#records.get(id);
      if (record === undefined || record.scenario === "refused" || record.state === "done") continue;
      this.#cancel(record, reason, "The run did not start: paid runs were turned off while it waited");
      this.#queue.splice(this.#queue.indexOf(id), 1);
    }
    // The same for the paid steps of agent tasks that are still waiting: they end unpaid, with the reason.
    for (const id of [...this.#queue]) {
      const job = this.#jobs.get(id);
      if (id === this.#current || job === undefined || !job.paid) continue;
      this.#jobs.delete(id);
      this.#queue.splice(this.#queue.indexOf(id), 1);
      job.cancel(reason);
    }
  }

  /**
   * Stops taking and starting runs: new runs are refused, queued runs that have not started are cancelled (their
   * reservations released on disk), and a run in flight is cancelled at the latest immediately before its paid step.
   * Only a run that has already reached that step is left to finish. `idle()` resolves when nothing is running.
   */
  stop(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    for (const id of [...this.#queue]) {
      if (id === this.#current) continue;
      const record = this.#records.get(id);
      if (record !== undefined && record.state !== "done") this.#cancel(record);
      // A queued step of an agent task has done nothing yet: it ends as cancelled, unpaid.
      const job = this.#jobs.get(id);
      if (job !== undefined) {
        this.#jobs.delete(id);
        job.cancel("service_stopping");
      }
    }
    for (let index = this.#queue.length - 1; index >= 0; index -= 1) if (this.#queue[index] !== this.#current) this.#queue.splice(index, 1);
    // The current run sees `#stopping` when it wakes from a pacing wait, or at the gate before its paid step.
    this.#wakeStop();
  }

  #usage(): string {
    try {
      return existsSync(this.#config.usageFile) ? readFileSync(this.#config.usageFile, "utf8") : "";
    } catch {
      return "";
    }
  }
  #note(line: string): void {
    try {
      mkdirSync(path.dirname(this.#config.usageFile), { recursive: true });
      appendFileSync(this.#config.usageFile, `${Math.floor(this.#now() / 1000)} ${line}\n`, { mode: 0o600 });
    } catch {
      // The pacing note is a guard for the next run; failing to write it does not change this one.
    }
  }

  /**
   * Keeps the usage file small. This service is the file's ONLY writer (see live/DEPLOY.md: the launcher must use
   * another file on the same host), so reading it, dropping what can no longer matter and replacing it cannot lose
   * someone else's line. The replacement is written with the durable helper (temporary file, fsync, rename, fsync of
   * the directory). Kept: quotes of the current and the previous clock minute, and sessions that were opened, not
   * closed, and are younger than the Router's session deadline.
   */
  #compactUsage(): void {
    try {
      const lines = this.#usage().split("\n").filter((line) => line.trim() !== "");
      if (lines.length < USAGE_COMPACT_LINES) return;
      const nowMs = this.#now();
      const minute = Math.floor(nowMs / 60_000);
      const kept: string[] = [];
      const open = new Map<string, { at: number; line: string }>();
      for (const raw of lines) {
        const line = raw.trim();
        const match = USAGE_LINE.exec(line);
        if (match === null) continue;
        const at = Number(match[1]) * 1000;
        if (match[2] === "quote") {
          if (Math.floor(at / 60_000) >= minute - 1) kept.push(line);
        } else if (match[3] !== undefined && match[2] === "open") open.set(match[3], { at, line });
        else if (match[3] !== undefined) open.delete(match[3]);
      }
      for (const { at, line } of open.values()) if (at + (this.#config.pacing.sessionSeconds + 60) * 1000 > nowMs) kept.push(line);
      kept.sort((a, b) => Number(a.split(" ")[0]) - Number(b.split(" ")[0]));
      writePrivate(this.#config.usageFile, kept.length === 0 ? "" : `${kept.join("\n")}\n`);
    } catch {
      // Compaction is housekeeping; the uncompacted file still gives the right pacing answer.
    }
  }

  #publish(record: RunRecord): void {
    const shown = this.#save(record);
    if (shown === undefined) return;
    for (const listener of this.#subscribers.get(record.id) ?? []) listener(shown);
  }

  /**
   * The report page a tool wrote into private storage: checked, and only then copied into the public directory
   * (temporary file, then rename, so a half-written page is never there). Answers the public path, or undefined.
   */
  #publishReport(id: string, privateFile: string): string | undefined {
    try {
      const html = readFileSync(privateFile, "utf8");
      if (!this.#guard.clean(html)) {
        this.#log("live: a report page was withheld by the output guard");
        return undefined;
      }
      const dir = path.join(this.#runsDir, id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writePrivate(path.join(dir, "report.html"), html);
      return `/runs/${id}/report`;
    } catch {
      return undefined;
    }
  }

  /**
   * The proven response of a verified call: the exact bytes the requester decrypted, published only when they are
   * small, hash to the digest the verdict states, and pass the output guard. Answers the public path, or undefined.
   */
  #publishResponse(id: string, privateFile: string, sha256: string): string | undefined {
    try {
      const bytes = readFileSync(privateFile);
      if (bytes.length === 0 || bytes.length > MAX_PUBLISHED_RESPONSE) return undefined;
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) return undefined;
      // The body is the API's own content: checked like every other public text (in both encodings a secret could take).
      if (!this.#guard.clean(bytes.toString("utf8")) || !this.#guard.clean(bytes.toString("latin1"))) {
        this.#log("live: a proven response body was withheld by the output guard");
        return undefined;
      }
      const dir = path.join(this.#runsDir, id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writePrivate(path.join(dir, "response.bin"), bytes);
      return `/runs/${id}/response`;
    } catch {
      return undefined;
    }
  }

  /** The published proven response body of a run: only one the stored public record names is served. */
  responseBody(id: string): Buffer | undefined {
    if (!isRunId(id) || this.#public.get(id)?.result?.responsePath === undefined) return undefined;
    try {
      return readFileSync(path.join(this.#runsDir, id, "response.bin"));
    } catch {
      return undefined;
    }
  }

  async #run(record: RunRecord): Promise<void> {
    const api = this.#apiOf(record.api.key)!;
    const reserved = this.#reserved.get(record.id) ?? 0n;
    const paidScenario = record.scenario !== "refused";

    if (this.#stopping) return this.#cancel(record);
    if (paidScenario) {
      this.#compactUsage();
      // Wait for the Router's own limits (quotes per minute, zkTLS sessions) instead of being refused mid-run.
      for (let round = 0; round < 6; round += 1) {
        const pacing = pacingOf(this.#usage(), this.#now(), 1, this.#config.pacing);
        if (pacing.waitMs <= 0) break;
        record.state = "waiting";
        record.wait = { reason: pacing.reason ?? "the Router's limits", untilAt: new Date(this.#now() + pacing.waitMs).toISOString() };
        this.#publish(record);
        // A stop request ends the wait at once: a run that is only waiting has signed nothing and is cancelled.
        await Promise.race([this.#sleep(pacing.waitMs), this.#stopSignal]);
        if (this.#stopping) return this.#cancel(record);
      }
      delete record.wait;
    }
    // D1-A: a verified run's lab step needs the shared prover. Its capacity is taken here, before anything can be paid,
    // so that a run never pays and then finds no capacity for its session; waiting here costs nothing.
    if (record.scenario === "verified" && this.#lab !== undefined) {
      const taken = await this.#takeLab();
      if (!taken.ok) return taken.reason === "service_stopping" ? this.#cancel(record) : this.#cancel(record, taken.reason, "The run did not start: the prover is not available");
    }

    const root = privateDir(path.join(this.#workDir, record.id));
    const dirs: RunDirs = { root, requesterHome: path.join(root, "requester"), workerHome: path.join(root, "worker"), handoffDir: path.join(root, "handoff") };
    // The tool writes its page here, in private storage; `#publishReport` decides whether a copy becomes public.
    const privateReport = path.join(root, "report.html");
    record.state = "running";
    record.startedAt = new Date(this.#now()).toISOString();
    this.#publish(record);

    const session = `live:${record.id}`;
    /** Whether this run noted a quote and an opened session in the usage file (only then is there something to close). */
    let sessionNoted = false;
    // If the runner itself breaks, nothing is known: the whole reservation stays counted.
    let outcome: RunOutcome = { spent: reserved, session: paidScenario ? "held" : "none", payment: paidScenario ? "unknown" : "none" };
    try {
      outcome = await runScenario(
        {
          steps: this.#steps,
          trust: this.#config.trust,
          now: this.#now,
          onChange: (changed) => this.#publish(changed),
          onQuote: () => {
            this.#note("quote");
            this.#note(`open ${session}`);
            sessionNoted = true;
          },
          sensitive: (value) => this.#guard.add(value),
          // The gate before the step that may pay: the last point at which a stop cancels the run, and the point at
          // which "the paid step has begun" is written down for a restart to find.
          beforePaidStep: () => {
            if (this.#stopping) return "service_stopping";
            // The shared prover was fenced after this run took its ticket: it could pay but never prove.
            if (record.scenario === "verified" && this.labFenced()) return LAB_UNAVAILABLE;
            // Whatever turned paid runs off since this run was accepted — the pause after ambiguous failures, a
            // budget write that failed, a clock set back — holds for it too.
            const off = this.#paidOff(this.#now());
            if (off !== undefined) return off.error;
            try {
              this.#writeRecovery(path.join(this.#recoveryDir, `${record.id}.json`), { id: record.id, cap: reserved.toString(), paidStepBegun: true, at: new Date(this.#now()).toISOString() });
            } catch {
              return "recovery_state_not_writable";
            }
            this.#currentStarted = true;
            return undefined;
          },
          publishReport: (file) => this.#publishReport(record.id, file),
          publishResponse: (file, sha256) => this.#publishResponse(record.id, file, sha256),
          ...(this.#progressMs === undefined ? {} : { progressMs: this.#progressMs }),
        },
        record,
        api,
        dirs,
        privateReport,
      );
    } finally {
      // A session that was never opened, or that ended with a proof, is free again; an unproven one is held by the Router until its deadline.
      if (sessionNoted && outcome.session !== "held") this.#note(`close ${session}`);
      if (paidScenario) {
        // A run whose payment status could not be established: keep what there is, privately, before the working files go.
        if (outcome.payment === "unknown") this.#keepEvidence(record.id, { reason: record.result?.reason ?? "unexpected_error", reserved: reserved.toString(), countedAsSpent: outcome.spent.toString(), steps: record.steps.map((step) => ({ key: step.key, state: step.state })) });
        // A run cancelled at the gate never tried to pay and says nothing about the health of the paid path.
        if (this.#currentStarted) this.#countAmbiguity(outcome.payment === "unknown");
      }
      this.#settle(record.id, outcome.spent);
      // The private working files (the requester's call keys, the hand-off with the payment credential) are not kept.
      rmSync(root, { recursive: true, force: true });
      if ((record.state as RunRecord["state"]) !== "done") {
        record.state = "done";
        record.finishedAt = new Date(this.#now()).toISOString();
        record.result = record.result ?? { outcome: "failed", headline: "The run did not finish", reason: "unexpected_error", paid: outcome.payment !== "none", payment: outcome.payment };
      }
      // A verified run is the measure of what paid work takes on this host.
      if (record.result?.outcome === "verified" && record.startedAt !== undefined && record.finishedAt !== undefined) this.notePaidDuration(Date.parse(record.finishedAt) - Date.parse(record.startedAt));
      this.#publish(record);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Agent tasks (bring-your-own-agent over MCP) spend from the same budget, count against the same rate limits and
  // pace against the same Router limits as the scenario runs. These four methods are that shared gate.
  // -------------------------------------------------------------------------------------------------------------

  isStopping(): boolean {
    return this.#stopping;
  }

  /**
   * Admits one agent task for an address and reserves its whole mandate cap under the task's id — on disk before
   * this answers, like a run's reservation. The same switches, rate limits and budget as `create`.
   */
  admitTask(address: string, id: string, cap: bigint): { readonly ok: true } | { readonly ok: false; readonly status: 429 | 503; readonly error: string; readonly detail: string } {
    const now = this.#now();
    if (this.#config.disabled) return { ok: false, status: 503, error: "demo_paused", detail: "The operator has paused new runs." };
    if (this.#stopping) return { ok: false, status: 503, error: "demo_stopping", detail: "The service is stopping and accepts no new task." };
    if (isRunId(id) || cap <= 0n) return { ok: false, status: 503, error: "budget_unavailable", detail: "The task could not be accounted for." };
    const rate = this.#rate.check(address, now);
    if (!rate.ok) return { ok: false, status: 429, error: rate.reason, detail: rate.reason === "rate_limited_address" ? "This address has started the allowed number of runs for now." : "The demo has reached its hourly number of runs." };
    const off = this.#paidOff(now);
    if (off !== undefined) return { ok: false, status: 503, ...off };
    const budget = this.#budget.reserve(id, cap, now);
    if (!budget.ok) return { ok: false, status: 503, error: budget.reason, detail: budget.reason === "budget_exhausted_today" ? "Today's test-fund budget for paid runs is used up." : budget.reason === "budget_exhausted" ? "The test-fund budget of this demo is used up." : "The service cannot account for its spending right now, so paid work is off." };
    this.#rate.record(address, now);
    return { ok: true };
  }

  /**
   * Ends the reservation of an agent task, counting `spent`. `payment` feeds the same pause as the runs: `unknown`
   * (a paid step was started and the task's ledger could not be read) adds to the streak of ambiguous endings;
   * `known` ends it; `none` (no paid step was started) says nothing about the paid path.
   *
   * Answers whether the settlement is on disk. `false`: the budget file still holds the reservation, and what
   * settles it (the task's record and working files) must be kept for the process that will.
   */
  settleTask(id: string, spent: bigint, payment: "none" | "known" | "unknown" = "none"): boolean {
    if (isRunId(id)) return true;
    if (payment !== "none") this.#countAmbiguity(payment === "unknown");
    return this.#budget.settle(id, spent, this.#now());
  }

  /** Agent-task reservations a previous process left unsettled (never a run's). */
  unresolvedTasks(): { readonly id: string; readonly amount: bigint }[] {
    return this.#budget.unresolved().filter((entry) => !isRunId(entry.id));
  }

  /**
   * Puts a step of an agent task into the one queue the scenario runs use: it starts when everything queued before
   * it has ended, and nothing else runs while it does. The same queue limit applies. A job that is still queued when
   * the service stops, or a paid one that is still queued when paid work is turned off, ends with its
   * `cancelled(reason)` answer. A paid job is not accepted while paid work is off.
   */
  submit<T>(job: { readonly paid: boolean; run(): Promise<T>; cancelled(reason: string): T }): { readonly ok: true; readonly done: Promise<T> } | { readonly ok: false; readonly error: string; readonly detail: string } {
    if (this.#stopping) return { ok: false, error: "demo_stopping", detail: "The service is stopping." };
    if (job.paid) {
      const off = this.#paidOff(this.#now());
      if (off !== undefined) return { ok: false, error: off.error, detail: "Paid work is off right now." };
    }
    if (this.#queue.length >= this.#config.maxQueue) return { ok: false, error: "queue_full", detail: "Too many runs are waiting. Try again in a few minutes." };
    const id = `job-${randomBytes(8).toString("hex")}`;
    let settle: (value: T) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    const done = new Promise<T>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    this.#jobs.set(id, {
      paid: job.paid,
      run: async () => {
        try {
          settle(await job.run());
        } catch (error) {
          fail(error);
        }
      },
      cancel: (reason) => {
        try {
          settle(job.cancelled(reason));
        } catch (error) {
          fail(error);
        }
      },
    });
    this.#queue.push(id);
    this.#kick();
    return { ok: true, done };
  }

  /**
   * Inside a job: waits until the Router's limits allow one more paid call (a stop request ends the wait), then notes
   * the quote and the opened session. Not ok: nothing was noted and the caller must not pay — the service is
   * stopping, or paid work was turned off since the task was admitted (the pause after ambiguous failures, a budget
   * that can no longer be written, a clock set back). This is the gate before an agent task's paid step, exactly
   * as `beforePaidStep` is for a run.
   */
  async paceCall(session: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    if (this.#stopping) return { ok: false, reason: "service_stopping" };
    this.#compactUsage();
    for (let round = 0; round < 6; round += 1) {
      const pacing = pacingOf(this.#usage(), this.#now(), 1, this.#config.pacing);
      if (pacing.waitMs <= 0) break;
      await Promise.race([this.#sleep(pacing.waitMs), this.#stopSignal]);
      if (this.#stopping) return { ok: false, reason: "service_stopping" };
    }
    // D1-A: the call's lab step needs the shared prover; its capacity is taken before anything is paid (see `#run`).
    if (this.#lab !== undefined && this.#labTicket === undefined) {
      const taken = await this.#takeLab();
      if (!taken.ok) return { ok: false, reason: taken.reason };
    }
    const off = this.#paidOff(this.#now());
    if (off !== undefined) {
      this.#releaseLab();
      return { ok: false, reason: off.error };
    }
    this.#currentStarted = true;
    this.#note("quote");
    this.#note(`open ${session}`);
    return { ok: true };
  }

  /**
   * D1-A shared binding (witness design 4.5): waits for a ticket of the shared scheduler. Nothing is paid while this
   * waits; it ends when a ticket is had, when the service stops, or when the scheduler has been fenced (fatal stop of
   * the witness: nothing new may start next to an executor that was not confirmed gone).
   */
  async #takeLab(): Promise<{ readonly ok: true; readonly ticket: string } | { readonly ok: false; readonly reason: string }> {
    const lab = this.#lab!;
    for (;;) {
      if (this.#stopping) return { ok: false, reason: "service_stopping" };
      if (lab.fenced) return { ok: false, reason: LAB_UNAVAILABLE };
      const taken = lab.reserve("live");
      if (taken !== "full") {
        this.#labTicket = taken.ticket;
        return { ok: true, ticket: taken.ticket };
      }
      await Promise.race([lab.whenCapacity(), this.#stopSignal]);
    }
  }

  /**
   * The paid gate of work whose orchestration runs OUTSIDE the shared scheduler (the sponsored `/hire` requester,
   * witness design 4.5 and 10): whether paid work may go on right now (the service is not stopping, paid work is not
   * paused after ambiguous endings, the budget can be accounted for). Takes no lab ticket: the witness gateway's own
   * executions take theirs, and a requester that held one while waiting for its own execution would deadlock.
   */
  paidGate(): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (this.#stopping) return { ok: false, reason: "service_stopping" };
    if (this.#config.disabled) return { ok: false, reason: "demo_paused" };
    const off = this.#paidOff(this.#now());
    return off === undefined ? { ok: true } : { ok: false, reason: off.error };
  }

  /** True when a shared scheduler is bound and has been fenced: no lab step can run, so nothing may be paid for one. */
  labFenced(): boolean {
    return this.#lab?.fenced === true;
  }

  #releaseLab(): void {
    const ticket = this.#labTicket;
    if (ticket === undefined) return;
    this.#labTicket = undefined;
    this.#lab?.release(ticket);
  }

  /**
   * Runs one lab step (a zkTLS session and its proof) as a job of the shared scheduler, so that it never runs at the
   * same time as a witness execution or re-prove; resolves with the step's own answer. The ticket is the one taken at
   * the paid gate (or one taken now), and is released when the step ends. Without a shared scheduler the step runs
   * directly. A step the scheduler can no longer run (fenced before it started) fails with `lab_unavailable`.
   */
  async runLab<T>(work: () => Promise<T>): Promise<T> {
    const lab = this.#lab;
    if (lab === undefined) return work();
    let ticket = this.#labTicket;
    if (ticket === undefined) {
      const taken = await this.#takeLab();
      if (!taken.ok) throw new Error(taken.reason);
      ticket = taken.ticket;
    }
    try {
      return await new Promise<T>((resolve, reject) => {
        if (lab.fenced) {
          reject(new Error(LAB_UNAVAILABLE));
          return;
        }
        let started = false;
        lab.enqueue(ticket, async () => {
          started = true;
          try {
            resolve(await work());
          } catch (error) {
            reject(error);
          }
        });
        // A fence drops a queued job without running it: notice that instead of waiting for ever.
        const watch = (): void => {
          if (started) return;
          if (lab.fenced) reject(new Error(LAB_UNAVAILABLE));
          else void lab.whenCapacity().then(watch);
        };
        watch();
      });
    } finally {
      if (this.#labTicket === ticket) this.#labTicket = undefined;
      lab.release(ticket);
    }
  }

  /** Notes how long one piece of verified paid work took (a verified run, or one verified call of an agent task). */
  notePaidDuration(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0 || ms > 3_600_000) return;
    this.#paidDurations.push(ms);
    // Only the most recent few: the figure must follow the host as it is now (after a move to faster or slower
    // hardware, a longer history would keep reporting the old speed).
    if (this.#paidDurations.length > RECENT_PAID_RUNS) this.#paidDurations.shift();
  }

  /**
   * How long a verified paid call takes on THIS host, in seconds: the median of the recent ones the service measured
   * itself. `undefined` until one has finished since the service started (the figure depends on the host's CPU, so
   * none is assumed).
   */
  typicalPaidSeconds(): number | undefined {
    if (this.#paidDurations.length === 0) return undefined;
    const sorted = [...this.#paidDurations].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    return Math.max(1, Math.round(median / 1000));
  }

  /** The Router session of a call ended with a proof (or was never opened). */
  closeCall(session: string): void {
    this.#note(`close ${session}`);
  }

  get(id: string): { readonly record: RunRecord; readonly queue: QueueView } | undefined {
    const record = isRunId(id) ? this.#public.get(id) : undefined;
    return record === undefined ? undefined : { record, queue: this.#queueView(id) };
  }

  list(limit: number): RunRecord[] {
    return [...this.#public.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit);
  }

  /** The published HTML report of a run: only a page the stored public record names is ever served. */
  report(id: string): string | undefined {
    if (!isRunId(id) || this.#public.get(id)?.result?.reportPath === undefined) return undefined;
    const file = path.join(this.#runsDir, id, "report.html");
    try {
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    } catch {
      return undefined;
    }
  }

  status(): {
    readonly acceptingRuns: boolean;
    readonly paidRunsPossible: boolean;
    /** Why paid runs are off when that is not the budget being used up: a fixed code. */
    readonly paidRunsOff?: string;
    readonly remainingTodayAtomic: string;
    readonly dailyCapAtomic: string;
    readonly queued: number;
    readonly running: boolean;
    /** Median duration, in seconds, of the recent verified paid runs measured on this host. Absent until one finished. */
    readonly typicalPaidRunSeconds?: number;
    /** The same in words, for a reader: the measured figure, or a range when nothing was measured yet. */
    readonly paidRunTakes: string;
    readonly apis: readonly { readonly key: string; readonly label: string; readonly url: string; readonly perCallMaxAtomic: string }[];
  } {
    const now = this.#now();
    const budget = this.#budget.view(now);
    const accepting = !this.#config.disabled && !this.#stopping;
    const off = this.#paidOff(now);
    const typical = this.typicalPaidSeconds();
    return {
      ...(typical === undefined ? {} : { typicalPaidRunSeconds: typical }),
      paidRunTakes: paidRunTakes(typical),
      acceptingRuns: accepting,
      paidRunsPossible: accepting && off === undefined && budget.paidRunsPossible,
      ...(off === undefined ? {} : { paidRunsOff: off.error }),
      remainingTodayAtomic: off === undefined ? budget.remainingToday : "0",
      dailyCapAtomic: budget.dailyCap,
      queued: this.#queue.length - (this.#current === undefined ? 0 : 1),
      running: this.#current !== undefined,
      apis: this.#config.apis.map((api) => ({ key: api.key, label: api.label, url: `https://${api.host}${api.path}`, perCallMaxAtomic: api.perCallMax })),
    };
  }

  subscribe(id: string, listener: (record: RunRecord) => void): () => void {
    const set = this.#subscribers.get(id) ?? new Set();
    set.add(listener);
    this.#subscribers.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subscribers.delete(id);
    };
  }

  /** Resolves when nothing is queued or running (tests, and a clean shutdown after `stop()`). */
  async idle(): Promise<void> {
    while (this.#working !== undefined) await this.#working;
  }
}

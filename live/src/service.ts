/**
 * The live demo as a service object, without HTTP: accepts run requests, queues them one at a time, paces paid runs
 * against the Router's limits, keeps the spending caps, stores the public records and deletes each run's private
 * working files when it ends.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { pacingOf } from "../../demo/preflight-live.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import type { ApiChoice, LiveConfig } from "./config.js";
import { NO_GUARD, type OutputGuard } from "./guard.js";
import { Budget, RateLimiter, type BudgetState } from "./limits.js";
import { SCENARIOS, type QueueView, type RunRecord, type Scenario } from "./model.js";
import { runScenario, stepsOf, type RunOutcome } from "./runner.js";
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
  /** Test seam: how the budget file is written. */
  readonly writeBudget?: (file: string, state: BudgetState) => void;
}

/** The usage file is rewritten without its expired lines once it has this many. */
const USAGE_COMPACT_LINES = 200;
const USAGE_LINE = /^([0-9]{9,11}) (quote|open|close)(?: ([A-Za-z0-9._:-]{1,120}))?$/;

const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const API_PATH = /^\/[A-Za-z0-9._~/-]{0,200}$/;
const RUN_ID = /^[0-9a-f]{12}$/;
/** Rough durations for the estimate shown while waiting (measured on testnet: a paid run takes 16–25 s). */
const PAID_SECONDS = 30;
const FREE_SECONDS = 8;

export function isRunId(value: string): boolean {
  return RUN_ID.test(value);
}

export class LiveService {
  readonly #config: LiveConfig;
  readonly #steps: Steps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  readonly #records = new Map<string, RunRecord>();
  readonly #queue: string[] = [];
  readonly #reserved = new Map<string, bigint>();
  readonly #subscribers = new Map<string, Set<(record: RunRecord) => void>>();
  readonly #rate: RateLimiter;
  readonly #budget: Budget;
  readonly #guard: OutputGuard;
  readonly #runsDir: string;
  readonly #workDir: string;
  #working: Promise<void> | undefined;
  #current: string | undefined;
  /** The run in flight has reached the point where it may pay (it is no longer cancellable). */
  #currentStarted = false;
  #stopping = false;
  #wakeStop: () => void = () => undefined;
  readonly #stopSignal: Promise<void>;

  constructor(deps: ServiceDeps) {
    this.#config = deps.config;
    this.#steps = deps.steps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = deps.log ?? (() => undefined);
    this.#guard = deps.guard ?? NO_GUARD;
    this.#stopSignal = new Promise((resolve) => {
      this.#wakeStop = resolve;
    });
    privateDir(this.#config.dataDir);
    this.#runsDir = privateDir(path.join(this.#config.dataDir, "runs"));
    this.#workDir = path.join(this.#config.dataDir, "work");
    this.#rate = new RateLimiter(this.#config);
    this.#budget = new Budget(path.join(this.#config.dataDir, "budget.json"), { daily: this.#config.dailyBudget, lifetime: this.#config.lifetimeBudget }, this.#now(), deps.writeBudget);
    // First the books: every reservation a previous process left open is resolved (conservatively) from the stored
    // records. Only then are that process's private working files removed.
    this.#load();
    rmSync(this.#workDir, { recursive: true, force: true });
    privateDir(this.#workDir);
  }

  #load(): void {
    /** Runs the previous process did not finish: whether their paid plan-call had been started. */
    const interrupted = new Map<string, boolean>();
    for (const entry of readdirSync(this.#runsDir)) {
      if (!isRunId(entry)) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.#runsDir, entry, "record.json"), "utf8")) as RunRecord;
        if (record.id !== entry) continue;
        if (record.state !== "done") {
          // The process stopped while this run was queued or running. The step states were stored before each step
          // began, so a plan step that is still "pending" was never started: nothing can have been signed.
          const mayHavePaid = record.steps.some((step) => step.key === "plan" && step.state !== "pending");
          interrupted.set(record.id, mayHavePaid);
          record.state = "done";
          delete record.wait;
          record.finishedAt = new Date(this.#now()).toISOString();
          for (const step of record.steps) if (step.state === "pending" || step.state === "running") step.state = "skipped";
          record.result = { outcome: "failed", headline: "The run did not finish", reason: "service_restarted", paid: mayHavePaid, payment: mayHavePaid ? "unknown" : "none" };
          this.#save(record);
        }
        this.#records.set(record.id, record);
      } catch {
        // An unreadable record is skipped, not repaired.
      }
    }
    // Reservations left open by the previous process. Released only when it is established that nothing was signed;
    // otherwise the reserved amount stays counted (as spent), because the truth can no longer be found out.
    for (const { id, amount } of this.#budget.unresolved()) {
      const record = this.#records.get(id);
      let spent = amount;
      if (record !== undefined && interrupted.has(id)) {
        spent = interrupted.get(id) === true ? amount : 0n;
      } else if (record?.result !== undefined) {
        // The run had finished and only the settlement was lost: take what its record says.
        const consumed = record.result.budget?.consumed;
        if (record.result.payment === "none" && (consumed === undefined || consumed === "0")) spent = 0n;
        else if (record.result.payment !== "unknown" && consumed !== undefined && /^[0-9]{1,30}$/.test(consumed)) spent = BigInt(consumed);
      }
      this.#budget.settle(id, spent, this.#now());
      this.#log("live: a reservation left by an earlier process was resolved");
    }
    this.#prune();
  }

  /** A record that would carry a forbidden value is replaced by a bare one before it is stored or sent. */
  #withheld(record: RunRecord): void {
    this.#log("live: a run record was withheld by the output guard before it was stored");
    const paid = record.result?.paid ?? record.steps.some((step) => step.key === "plan" && step.state !== "pending");
    const payment = record.result?.payment ?? (paid ? "unknown" : "none");
    for (const step of record.steps) delete step.note;
    delete record.wait;
    record.result = { outcome: "failed", headline: "The result of this run was withheld", reason: "withheld_by_output_guard", paid, payment };
    if (record.state !== "done") {
      record.state = "done";
      record.finishedAt = new Date(this.#now()).toISOString();
    }
  }

  #save(record: RunRecord): void {
    // Checked BEFORE it is written: what is stored is what will be served.
    if (!this.#guard.clean(JSON.stringify(record))) this.#withheld(record);
    const dir = path.join(this.#runsDir, record.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateJson(path.join(dir, "record.json"), record);
  }

  #prune(): void {
    const done = [...this.#records.values()].filter((record) => record.state === "done").sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    for (const record of done.slice(this.#config.retainRuns)) {
      this.#records.delete(record.id);
      rmSync(path.join(this.#runsDir, record.id), { recursive: true, force: true });
    }
  }

  #apiOf(key: unknown): ApiChoice | undefined {
    return this.#config.apis.find((api) => api.key === key);
  }

  #queueView(id: string): QueueView {
    const index = this.#queue.indexOf(id);
    if (index === -1) return { position: 0, etaSeconds: 0 };
    let eta = this.#current === undefined ? 0 : PAID_SECONDS;
    const current = this.#current === undefined ? undefined : this.#records.get(this.#current);
    if (current?.wait !== undefined) eta += Math.max(0, Math.ceil((Date.parse(current.wait.untilAt) - this.#now()) / 1000));
    for (const ahead of this.#queue.slice(0, index)) eta += this.#records.get(ahead)?.scenario === "refused" ? FREE_SECONDS : PAID_SECONDS;
    return { position: index + 1, etaSeconds: eta };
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

    if (this.#queue.length >= this.#config.maxQueue) return { ok: false, status: 503, error: "queue_full", detail: "Too many runs are waiting. Try again in a few minutes.", retryAfterSeconds: 120 };
    const rate = this.#rate.check(address, now);
    if (!rate.ok) return { ok: false, status: 429, error: rate.reason, detail: rate.reason === "rate_limited_address" ? "This address has started the allowed number of runs for now." : "The demo has reached its hourly number of runs.", retryAfterSeconds: rate.retryAfterSeconds };

    const id = randomBytes(6).toString("hex");
    const cap = scenario === "refused" ? 0n : BigInt(api.perCallMax);
    if (cap > 0n) {
      // The reservation is on disk before the run exists: a crash at any later point finds it there.
      const budget = this.#budget.reserve(id, cap, now);
      if (!budget.ok) {
        const detail =
          budget.reason === "budget_exhausted_today"
            ? "Today's test-fund budget for paid runs is used up. The refused scenario costs nothing and still runs; paid runs open again at 00:00 UTC."
            : budget.reason === "budget_exhausted"
              ? "The demo's test-fund budget is used up. The refused scenario still runs."
              : "The service cannot record its spending right now, so paid runs are off. The refused scenario still runs.";
        return { ok: false, status: 503, error: budget.reason, detail };
      }
    }
    this.#rate.record(address, now);

    const record: RunRecord = {
      id,
      scenario,
      api: { key: api.key, method: "GET", host: api.host, path: api.path },
      ...(askedApi === undefined ? {} : { askedApi }),
      createdAt: new Date(now).toISOString(),
      state: "queued",
      steps: stepsOf(scenario),
    };
    this.#records.set(id, record);
    this.#reserved.set(id, cap);
    this.#queue.push(id);
    this.#save(record);
    const queue = this.#queueView(id);
    this.#kick();
    return { ok: true, record, queue };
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
      const record = this.#records.get(id)!;
      this.#current = id;
      this.#currentStarted = false;
      try {
        await this.#run(record);
      } catch {
        // `#run` reports its own failures in the record; this only keeps the queue alive.
        this.#log("live: a run ended with an unexpected error");
      }
      this.#queue.shift();
      this.#current = undefined;
      this.#currentStarted = false;
      this.#prune();
    }
  }

  /** Ends a run that has not started anything: nothing was signed, its reservation is released durably. */
  #cancel(record: RunRecord): void {
    for (const step of record.steps) if (step.state === "pending" || step.state === "running") step.state = "skipped";
    delete record.wait;
    record.state = "done";
    record.finishedAt = new Date(this.#now()).toISOString();
    record.result = { outcome: "failed", headline: "The run did not start: the service was stopping", reason: "service_stopping", paid: false, payment: "none" };
    this.#budget.settle(record.id, 0n, this.#now());
    this.#reserved.delete(record.id);
    this.#publish(record);
  }

  /**
   * Stops taking and starting runs: new runs are refused, queued runs that have not started are cancelled (their
   * reservations released on disk), and only a run that may already have paid is left to finish. `idle()` then
   * resolves when that run is done.
   */
  stop(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    const keep = this.#current !== undefined && this.#currentStarted ? this.#current : undefined;
    for (const id of [...this.#queue]) {
      if (id === keep || id === this.#current) continue;
      const record = this.#records.get(id);
      if (record !== undefined && record.state !== "done") this.#cancel(record);
    }
    // The current run, if it is still only waiting, is cancelled by its own loop when this wakes it.
    for (let index = this.#queue.length - 1; index >= 0; index -= 1) if (this.#queue[index] !== this.#current) this.#queue.splice(index, 1);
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
      appendFileSync(this.#config.usageFile, `${Math.floor(this.#now() / 1000)} ${line}\n`);
    } catch {
      // The pacing note is a guard for the next run; failing to write it does not change this one.
    }
  }

  /**
   * Keeps the usage file small: once it is long, it is rewritten (temporary file, then rename) with only the lines
   * that can still matter — quotes of the current and the previous clock minute, and sessions that were opened, not
   * closed, and are younger than the Router's session deadline. Everything else can no longer change a pacing answer.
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
      const temp = `${this.#config.usageFile}.tmp-${process.pid}`;
      writeFileSync(temp, kept.length === 0 ? "" : `${kept.join("\n")}\n`, { mode: 0o600 });
      renameSync(temp, this.#config.usageFile);
    } catch {
      // Compaction is housekeeping; the uncompacted file still gives the right pacing answer.
    }
  }

  #publish(record: RunRecord): void {
    this.#save(record);
    for (const listener of this.#subscribers.get(record.id) ?? []) listener(record);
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
    // From here the run may pay: a stop request lets it finish.
    this.#currentStarted = true;

    const root = privateDir(path.join(this.#workDir, record.id));
    const dirs: RunDirs = { root, requesterHome: path.join(root, "requester"), workerHome: path.join(root, "worker"), handoffDir: path.join(root, "handoff") };
    const reportFile = path.join(this.#runsDir, record.id, "report.html");
    record.state = "running";
    record.startedAt = new Date(this.#now()).toISOString();
    this.#publish(record);

    const session = `live:${record.id}`;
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
          },
          sensitive: (value) => this.#guard.add(value),
        },
        record,
        api,
        dirs,
        reportFile,
      );
    } finally {
      // A session that was never opened, or that ended with a proof, is free again; an unproven one is held by the Router until its deadline.
      if (paidScenario && outcome.session !== "held") this.#note(`close ${session}`);
      this.#budget.settle(record.id, outcome.spent, this.#now());
      this.#reserved.delete(record.id);
      // The private working files (the requester's call keys, the hand-off with the payment credential) are not kept.
      rmSync(root, { recursive: true, force: true });
      if ((record.state as RunRecord["state"]) !== "done") {
        record.state = "done";
        record.finishedAt = new Date(this.#now()).toISOString();
        record.result = record.result ?? { outcome: "failed", headline: "The run did not finish", reason: "unexpected_error", paid: outcome.payment !== "none", payment: outcome.payment };
      }
      // The report page was written by the requester's tool; it is checked like every other public text.
      // A report whose record was withheld, or that the record does not name, is not kept either.
      if (existsSync(reportFile)) {
        let clean = false;
        try {
          clean = record.result?.reportPath !== undefined && this.#guard.clean(readFileSync(reportFile, "utf8"));
        } catch {
          clean = false;
        }
        if (!clean) {
          rmSync(reportFile, { force: true });
          if (record.result?.reportPath !== undefined) {
            const { reportPath: _dropped, ...rest } = record.result;
            record.result = rest;
            this.#log("live: a report page was withheld by the output guard");
          }
        }
      }
      this.#publish(record);
    }
  }

  get(id: string): { readonly record: RunRecord; readonly queue: QueueView } | undefined {
    const record = isRunId(id) ? this.#records.get(id) : undefined;
    return record === undefined ? undefined : { record, queue: this.#queueView(id) };
  }

  list(limit: number): RunRecord[] {
    return [...this.#records.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit);
  }

  /** The stored HTML report of a finished run, or undefined. */
  report(id: string): string | undefined {
    if (!isRunId(id) || !this.#records.has(id)) return undefined;
    const file = path.join(this.#runsDir, id, "report.html");
    try {
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    } catch {
      return undefined;
    }
  }

  status(): { readonly acceptingRuns: boolean; readonly paidRunsPossible: boolean; readonly remainingTodayAtomic: string; readonly dailyCapAtomic: string; readonly queued: number; readonly running: boolean; readonly apis: readonly { readonly key: string; readonly label: string; readonly url: string; readonly perCallMaxAtomic: string }[] } {
    const budget = this.#budget.view(this.#now());
    return {
      acceptingRuns: !this.#config.disabled && !this.#stopping,
      paidRunsPossible: !this.#config.disabled && !this.#stopping && budget.paidRunsPossible,
      remainingTodayAtomic: budget.remainingToday,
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

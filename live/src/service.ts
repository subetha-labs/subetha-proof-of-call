/**
 * The live demo as a service object, without HTTP: accepts run requests, queues them one at a time, paces paid runs
 * against the Router's limits, keeps the spending caps, stores the public records and deletes each run's private
 * working files when it ends.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { pacingOf } from "../../demo/preflight-live.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import type { ApiChoice, LiveConfig } from "./config.js";
import { Budget, RateLimiter } from "./limits.js";
import { SCENARIOS, type QueueView, type RunRecord, type Scenario } from "./model.js";
import { runScenario, stepsOf } from "./runner.js";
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
}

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
  readonly #runsDir: string;
  readonly #workDir: string;
  #working: Promise<void> | undefined;
  #current: string | undefined;

  constructor(deps: ServiceDeps) {
    this.#config = deps.config;
    this.#steps = deps.steps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = deps.log ?? (() => undefined);
    privateDir(this.#config.dataDir);
    this.#runsDir = privateDir(path.join(this.#config.dataDir, "runs"));
    this.#workDir = path.join(this.#config.dataDir, "work");
    // Private working files of runs a previous process did not finish are not kept.
    rmSync(this.#workDir, { recursive: true, force: true });
    privateDir(this.#workDir);
    this.#rate = new RateLimiter(this.#config);
    this.#budget = new Budget(path.join(this.#config.dataDir, "budget.json"), { daily: this.#config.dailyBudget, lifetime: this.#config.lifetimeBudget }, this.#now());
    this.#load();
  }

  #load(): void {
    for (const entry of readdirSync(this.#runsDir)) {
      if (!isRunId(entry)) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.#runsDir, entry, "record.json"), "utf8")) as RunRecord;
        if (record.id !== entry) continue;
        if (record.state !== "done") {
          // The process stopped while this run was queued or running. Its private files are gone; say so.
          record.state = "done";
          record.finishedAt = new Date(this.#now()).toISOString();
          for (const step of record.steps) if (step.state === "pending" || step.state === "running") step.state = "skipped";
          record.result = { outcome: "failed", headline: "The run did not finish", reason: "service_restarted", paid: record.steps.some((step) => step.key === "plan" && step.state === "done") };
          this.#save(record);
        }
        this.#records.set(record.id, record);
      } catch {
        // An unreadable record is skipped, not repaired.
      }
    }
    this.#prune();
  }

  #save(record: RunRecord): void {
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

    const cap = scenario === "refused" ? 0n : BigInt(api.perCallMax);
    if (cap > 0n) {
      const budget = this.#budget.reserve(cap, now);
      if (!budget.ok) return { ok: false, status: 503, error: budget.reason, detail: budget.reason === "budget_exhausted_today" ? "Today's test-fund budget for paid runs is used up. The refused scenario costs nothing and still runs; paid runs open again at 00:00 UTC." : "The demo's test-fund budget is used up. The refused scenario still runs." };
    }
    this.#rate.record(address, now);

    const id = randomBytes(6).toString("hex");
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
      try {
        await this.#run(record);
      } catch {
        // `#run` reports its own failures in the record; this only keeps the queue alive.
        this.#log("live: a run ended with an unexpected error");
      }
      this.#queue.shift();
      this.#current = undefined;
      this.#prune();
    }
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

  #publish(record: RunRecord): void {
    this.#save(record);
    for (const listener of this.#subscribers.get(record.id) ?? []) listener(record);
  }

  async #run(record: RunRecord): Promise<void> {
    const api = this.#apiOf(record.api.key)!;
    const reserved = this.#reserved.get(record.id) ?? 0n;
    const paidScenario = record.scenario !== "refused";

    if (paidScenario) {
      // Wait for the Router's own limits (quotes per minute, zkTLS sessions) instead of being refused mid-run.
      for (let round = 0; round < 6; round += 1) {
        const pacing = pacingOf(this.#usage(), this.#now(), 1, this.#config.pacing);
        if (pacing.waitMs <= 0) break;
        record.state = "waiting";
        record.wait = { reason: pacing.reason ?? "the Router's limits", untilAt: new Date(this.#now() + pacing.waitMs).toISOString() };
        this.#publish(record);
        await this.#sleep(pacing.waitMs);
      }
      delete record.wait;
    }

    const root = privateDir(path.join(this.#workDir, record.id));
    const dirs: RunDirs = { root, requesterHome: path.join(root, "requester"), workerHome: path.join(root, "worker"), handoffDir: path.join(root, "handoff") };
    const reportFile = path.join(this.#runsDir, record.id, "report.html");
    record.state = "running";
    record.startedAt = new Date(this.#now()).toISOString();
    this.#publish(record);

    const session = `live:${record.id}`;
    let outcome: { spent: bigint; session: "none" | "closed" | "held" } = { spent: reserved, session: "held" };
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
        },
        record,
        api,
        dirs,
        reportFile,
      );
    } finally {
      // A session that was never opened, or that ended with a proof, is free again; an unproven one is held by the Router until its deadline.
      if (paidScenario && outcome.session !== "held") this.#note(`close ${session}`);
      this.#budget.settle(reserved, outcome.spent, this.#now());
      this.#reserved.delete(record.id);
      // The private working files (the requester's call keys, the hand-off with the payment credential) are not kept.
      rmSync(root, { recursive: true, force: true });
      if ((record.state as RunRecord["state"]) !== "done") {
        record.state = "done";
        record.finishedAt = new Date(this.#now()).toISOString();
        record.result = record.result ?? { outcome: "failed", headline: "The run did not finish", reason: "unexpected_error", paid: outcome.spent > 0n };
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
      acceptingRuns: !this.#config.disabled,
      paidRunsPossible: !this.#config.disabled && budget.paidRunsPossible,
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

  /** Resolves when the queue is empty (tests, and a clean shutdown). */
  async idle(): Promise<void> {
    while (this.#working !== undefined) await this.#working;
  }
}

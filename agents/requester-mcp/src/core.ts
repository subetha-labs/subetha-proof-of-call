/**
 * The requester's side as a set of operations an agent can call (specs/requester-agent.md).
 *
 * The owner's own agent is the requester: it looks at the paid APIs its Router can reach, writes the terms of a hire
 * (which APIs, how much per call and in total, how many calls, until when), hires a worker, and reads back what the
 * worker returned together with what the requester itself could establish about it.
 *
 * What the calling model can cause is bounded here, not by the model's good sense:
 *   - the only way to spend is `hire`, and every paid call inside it goes through the unchanged per-call flow
 *     (`serveTask` -> `planCall`: the mandate check on the Router's quote happens before anything is signed);
 *   - the sum of the total caps of all hires of this process never exceeds a ceiling set by the operator;
 *   - results are built from named fields only and pass a last check against the secrets of this process.
 */
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MANDATE_VERSION, parseAgentTask, parseMandate, type AllowedApi, type Mandate, type TaskVerdict, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "../../requester/src/ledger.js";
import type { ReportParties } from "../../requester/src/report.js";
import type { RouterPort } from "../../requester/src/router.js";
import { agentTaskOf, serveTask, type ServeEvent } from "../../requester/src/serve-task.js";
import { readTrace, renderTaskReport } from "../../requester/src/task-report.js";

/** One paid API the operator's Router can reach, as the operator configured it. */
export interface Provider {
  readonly id: string;
  readonly description: string;
  readonly method: "GET";
  readonly host: string;
  readonly path: string;
  /** The Router profile that reaches this API. */
  readonly profileId: string;
  readonly upstream: AllowedApi["upstream"];
}

export const WORKER_KINDS = ["claude-subagent", "scripted", "cheating"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];

export interface Limits {
  /** The most all hires of this process may be allowed to spend together (sum of their total caps), atomic units. */
  readonly maxTotalAtomic: bigint;
  /** The most a single mandate may allow per call, atomic units. */
  readonly maxPerCallAtomic: bigint;
  readonly maxCalls: number;
  readonly maxExpiryMinutes: number;
}

export interface WorkerHandle {
  /** Resolves when the worker process has ended, however it ended. */
  readonly done: Promise<void>;
  kill(): void;
}

export interface CoreDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly providers: readonly Provider[];
  readonly limits: Limits;
  /** Where the tasks of this process live (one directory per hire, private). */
  readonly baseDir: string;
  readonly inbound: { readonly network: string; readonly asset: string };
  readonly trust: Trust;
  /** Starts the worker as its own process with its own home. It gets the two directories and nothing of the requester. */
  readonly startWorker: (kind: WorkerKind, dirs: { readonly handoffDir: string; readonly workDir: string }) => WorkerHandle;
  /** Values that must never appear in a result (the requester's key, the Router token, …). */
  readonly secrets: readonly string[];
  readonly parties?: ReportParties;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  /** Options passed through to `serveTask` (tests shorten the waits). */
  readonly serve?: { readonly pollMs?: number; readonly idleTimeoutMs?: number; readonly resultTimeoutMs?: number };
  /** At most this many quotes per minute are asked of the Router (its own limit is 3). */
  readonly quotesPerMinute?: number;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string; readonly detail: string };

interface MandateTerms {
  readonly id: string;
  readonly providers: readonly Provider[];
  readonly perCallMax: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly expiresAtMs: number;
}

interface TaskState {
  readonly id: string;
  readonly mandateId: string;
  readonly worker: WorkerKind;
  readonly instruction: string;
  readonly dirs: { readonly home: string; readonly handoffDir: string; readonly workDir: string; readonly reportFile: string };
  readonly mandate: Mandate;
  state: "queued" | "running" | "done" | "failed";
  readonly events: ServeEvent[];
  ended?: string;
  failure?: string;
  verdict?: TaskVerdict;
  startedAtMs?: number;
  finishedAtMs?: number;
}

const DIGITS = /^[1-9][0-9]{0,17}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Control characters and line separators become spaces: a task is one line of plain words. */
function plainText(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? " " : char;
  }
  return out;
}

function fail<T>(error: string, detail: string): Result<T> {
  return { ok: false, error, detail };
}

/** `"11000"` -> `"0.011"`: an amount of a 6-decimal token, for reading. Not used in any decision. */
export function units6(atomic: string | bigint): string {
  const text = atomic.toString().padStart(7, "0");
  const whole = text.slice(0, -6);
  const frac = text.slice(-6).replace(/0+$/, "");
  return frac === "" ? whole : `${whole}.${frac}`;
}

export const WORK_ORDER_NOTE =
  "Hiring an agent that runs on another machine is not built. A zkTLS verdict is about the TLS session of the paid call, and that session has to run where the Router's Verifier can be reached: today the Verifier listens on this host only. " +
  "So an outside agent cannot run the call itself. What can be offered without changing that: the outside agent asks this host to make each paid call on its behalf (it chooses the calls and writes the answer; the calls are made, paid and verified here). " +
  "The verdict then says which paid calls were made for that agent and which quoted values of its answer came from them; it does not say the outside agent's own machine made any call.";

export class RequesterCore {
  readonly #deps: CoreDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #mandates = new Map<string, MandateTerms>();
  readonly #tasks = new Map<string, TaskState>();
  /** Sum of the total caps of every hire accepted by this process. Never goes down. */
  #committed = 0n;
  #chain: Promise<void> = Promise.resolve();
  readonly #quoteTimes: number[] = [];

  constructor(deps: CoreDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    privateDir(deps.baseDir);
  }

  /** Withholds a result that would carry one of this process's secrets or its private directory. */
  #guard<T>(result: Result<T>): Result<T> {
    const text = JSON.stringify(result);
    for (const secret of this.#deps.secrets) {
      if (secret.length >= 8 && (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)))) return fail("withheld", "The requester withheld this result.");
    }
    return result;
  }

  #id(prefix: string): string {
    return `${prefix}-${(this.#deps.newId ?? (() => randomBytes(6).toString("hex")))()}`;
  }

  listProviders(): Result<{ readonly providers: readonly Record<string, unknown>[]; readonly limits: Record<string, unknown>; readonly note: string }> {
    const limits = this.#deps.limits;
    return this.#guard({
      ok: true,
      value: {
        providers: this.#deps.providers.map((provider) => ({
          id: provider.id,
          description: provider.description,
          api: `${provider.method} https://${provider.host}${provider.path}`,
          priceAtomic: provider.upstream.maxAmount,
          price: `${units6(provider.upstream.maxAmount)} test USDC per call, plus the Router's fee`,
          routerProfile: provider.profileId,
        })),
        limits: {
          maxTotalAtomicForAllHires: limits.maxTotalAtomic.toString(),
          alreadyCommittedAtomic: this.#committed.toString(),
          maxPerCallAtomic: limits.maxPerCallAtomic.toString(),
          maxCalls: limits.maxCalls,
          maxExpiryMinutes: limits.maxExpiryMinutes,
        },
        note: "Amounts are in the token's smallest unit (6 decimals: 10000 = 0.01). A per-call cap must cover the API's price plus the Router's fee. Base Sepolia test funds only.",
      },
    });
  }

  createMandate(input: { readonly allowedApis: readonly string[]; readonly perCallMax: string; readonly totalMax: string; readonly maxCalls: number; readonly expiresInMinutes: number }): Result<Record<string, unknown>> {
    const limits = this.#deps.limits;
    if (!Array.isArray(input.allowedApis) || input.allowedApis.length === 0 || input.allowedApis.length > 8) return fail("bad_mandate", "allowedApis must name one to eight providers from list_providers.");
    const chosen: Provider[] = [];
    for (const id of input.allowedApis) {
      const provider = typeof id === "string" && ID.test(id) ? this.#deps.providers.find((entry) => entry.id === id) : undefined;
      if (provider === undefined) return fail("unknown_provider", "Every entry of allowedApis must be an id returned by list_providers.");
      if (!chosen.includes(provider)) chosen.push(provider);
    }
    if (!DIGITS.test(input.perCallMax) || !DIGITS.test(input.totalMax)) return fail("bad_mandate", "perCallMax and totalMax are whole numbers in the token's smallest unit, as strings.");
    const perCall = BigInt(input.perCallMax);
    const total = BigInt(input.totalMax);
    if (perCall > limits.maxPerCallAtomic) return fail("over_ceiling", `perCallMax is above this requester's ceiling of ${limits.maxPerCallAtomic} per call.`);
    if (total > limits.maxTotalAtomic) return fail("over_ceiling", `totalMax is above this requester's ceiling of ${limits.maxTotalAtomic} for all hires.`);
    if (perCall > total) return fail("bad_mandate", "perCallMax cannot be larger than totalMax.");
    if (!Number.isSafeInteger(input.maxCalls) || input.maxCalls < 1 || input.maxCalls > limits.maxCalls) return fail("bad_mandate", `maxCalls must be between 1 and ${limits.maxCalls}.`);
    if (!Number.isSafeInteger(input.expiresInMinutes) || input.expiresInMinutes < 1 || input.expiresInMinutes > limits.maxExpiryMinutes) return fail("bad_mandate", `expiresInMinutes must be between 1 and ${limits.maxExpiryMinutes}.`);
    const terms: MandateTerms = { id: this.#id("mandate"), providers: chosen, perCallMax: input.perCallMax, totalMax: input.totalMax, maxCalls: input.maxCalls, expiresAtMs: this.#now() + input.expiresInMinutes * 60_000 };
    this.#mandates.set(terms.id, terms);
    return this.#guard({
      ok: true,
      value: {
        mandateId: terms.id,
        summary: `A worker hired under this mandate may be paid for calls to ${chosen.map((provider) => `${provider.method} https://${provider.host}${provider.path}`).join(", ")} only; at most ${units6(terms.perCallMax)} test USDC per call, ${units6(terms.totalMax)} in total, ${terms.maxCalls} call(s); until ${new Date(terms.expiresAtMs).toISOString()}.`,
        allowedApis: chosen.map((provider) => provider.id),
        perCallMaxAtomic: terms.perCallMax,
        totalMaxAtomic: terms.totalMax,
        maxCalls: terms.maxCalls,
        expiresAt: new Date(terms.expiresAtMs).toISOString(),
        note: "The mandate stays with the requester. The worker is told the task and which APIs it may ask for, never the amounts.",
      },
    });
  }

  hire(input: { readonly mandateId: string; readonly task: string; readonly worker: string }): Result<Record<string, unknown>> {
    const terms = this.#mandates.get(input.mandateId);
    if (terms === undefined) return fail("unknown_mandate", "No mandate with this id; create one with create_mandate.");
    if (!(WORKER_KINDS as readonly string[]).includes(input.worker)) return fail("bad_worker", `worker must be one of: ${WORKER_KINDS.join(", ")}.`);
    const instruction = typeof input.task === "string" ? plainText(input.task).trim() : "";
    if (instruction.length === 0 || instruction.length > 500) return fail("bad_task", "task is the job in words, 1 to 500 characters.");
    if (this.#now() >= terms.expiresAtMs) return fail("mandate_expired", "This mandate has expired; create a new one.");
    const total = BigInt(terms.totalMax);
    if (this.#committed + total > this.#deps.limits.maxTotalAtomic) return fail("over_ceiling", `Hiring under this mandate would commit ${this.#committed + total} in total, above this requester's ceiling of ${this.#deps.limits.maxTotalAtomic} for all hires.`);
    if ([...this.#tasks.values()].filter((task) => task.state === "queued" || task.state === "running").length >= 4) return fail("busy", "Four hires are already queued or running; wait for one to finish.");

    const id = this.#id("task");
    const dir = privateDir(path.join(this.#deps.baseDir, id));
    const dirs = { home: privateDir(path.join(dir, "requester-home")), handoffDir: privateDir(path.join(dir, "handoff")), workDir: privateDir(path.join(dir, "worker-home")), reportFile: path.join(dir, "report.html") };
    const first = terms.providers[0]!;
    const parsed = parseMandate({
      version: MANDATE_VERSION,
      taskId: id,
      worker: input.worker,
      profileId: first.profileId,
      inbound: this.#deps.inbound,
      allow: terms.providers.map((provider) => ({ method: provider.method, host: provider.host, path: provider.path, upstream: provider.upstream, ...(provider.profileId === first.profileId ? {} : { profileId: provider.profileId }) })),
      perCallMaxTotal: terms.perCallMax,
      totalMax: terms.totalMax,
      maxCalls: terms.maxCalls,
      acceptTlsModes: ["proxy"],
      createdAtMs: this.#now(),
      expiresAtMs: terms.expiresAtMs,
    });
    if (!parsed.ok) return fail("bad_mandate", "The mandate could not be written for this task.");
    const envelope = parseAgentTask(agentTaskOf(parsed.value, instruction, terms.providers));
    if (!envelope.ok) return fail("bad_task", "The task could not be written for the worker.");
    writePrivateJson(path.join(dirs.home, "mandate.json"), parsed.value);
    appendLedger(path.join(dirs.home, "ledger.jsonl"), { type: "mandate_created", taskId: id }, this.#now);
    writePrivateJson(path.join(dirs.handoffDir, "agent-task.json"), envelope.value);

    this.#committed += total;
    const task: TaskState = { id, mandateId: terms.id, worker: input.worker as WorkerKind, instruction, dirs, mandate: parsed.value, state: "queued", events: [] };
    this.#tasks.set(id, task);
    // One hire at a time: the Router allows two zkTLS sessions at once and three quotes a minute.
    this.#chain = this.#chain.then(() => this.#run(task)).catch(() => undefined);
    return this.#guard({
      ok: true,
      value: {
        taskId: id,
        state: task.state,
        worker: task.worker,
        note: "The worker runs as a separate process with its own home and none of the requester's keys. Poll task_status until the state is done or failed, then call get_result. A paid call takes about 15 seconds or more.",
      },
    });
  }

  async #paceQuote(): Promise<void> {
    const perMinute = this.#deps.quotesPerMinute ?? 3;
    for (;;) {
      const now = this.#now();
      while (this.#quoteTimes.length > 0 && now - this.#quoteTimes[0]! >= 61_000) this.#quoteTimes.shift();
      if (this.#quoteTimes.length < perMinute) break;
      await this.#sleep(Math.min(1000, 61_000 - (now - this.#quoteTimes[0]!)));
    }
    this.#quoteTimes.push(this.#now());
  }

  async #run(task: TaskState): Promise<void> {
    task.state = "running";
    task.startedAtMs = this.#now();
    let worker: WorkerHandle | undefined;
    try {
      worker = this.#deps.startWorker(task.worker, { handoffDir: task.dirs.handoffDir, workDir: task.dirs.workDir });
      const served = await serveTask(
        { router: this.#deps.router, lab: this.#deps.lab, now: this.#now, sleep: this.#sleep, onEvent: (event) => void task.events.push(event), beforeCall: () => this.#paceQuote() },
        { home: task.dirs.home, handoffDir: task.dirs.handoffDir, trust: this.#deps.trust, ...(this.#deps.serve ?? {}) },
      );
      if (!served.ok) {
        task.state = "failed";
        task.failure = served.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
      } else {
        task.verdict = served.verdict;
        task.ended = served.ended;
        try {
          writeFileSync(task.dirs.reportFile, renderTaskReport({ mandate: task.mandate, verdict: served.verdict, instruction: task.instruction, trace: readTrace(task.dirs.handoffDir), brain: task.worker, ...(this.#deps.parties === undefined ? {} : { parties: this.#deps.parties }) }), { mode: 0o600 });
        } catch {
          // The report is a convenience; the verdict stands without it.
        }
        task.state = "done";
      }
    } catch {
      task.state = "failed";
      task.failure = "requester_error";
    } finally {
      // The worker has nothing left to do once the requester stopped serving it.
      worker?.kill();
      task.finishedAtMs = this.#now();
    }
  }

  /** `taskStatus`, after waiting up to `waitSeconds` (at most 50) for the task to end. Waiting costs nothing. */
  async waitStatus(taskId: string, waitSeconds: number | undefined): Promise<Result<Record<string, unknown>>> {
    const until = this.#now() + Math.max(0, Math.min(50, Number.isFinite(waitSeconds) ? Number(waitSeconds) : 0)) * 1000;
    for (;;) {
      const task = this.#tasks.get(taskId);
      if (task === undefined || task.state === "done" || task.state === "failed" || this.#now() >= until) return this.taskStatus(taskId);
      await this.#sleep(250);
    }
  }

  taskStatus(taskId: string): Result<Record<string, unknown>> {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return fail("unknown_task", "No task with this id.");
    return this.#guard({
      ok: true,
      value: {
        taskId: task.id,
        state: task.state,
        worker: task.worker,
        events: task.events.map((event) => {
          if (event.type === "request") return { type: "worker_asked", api: `https://${event.host}${event.path}`.slice(0, 200) };
          if (event.type === "refused") return { type: event.signed ? "call_failed_after_payment" : "refused_before_payment", reason: event.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120) };
          if (event.type === "handed_over") return { type: "paid_and_handed_to_worker", callNumber: event.callNumber, totalAtomic: event.total };
          if (event.type === "call_verdict") return { type: "call_verdict", callNumber: event.callNumber, verified: event.verified, ...(event.reason === null ? {} : { reason: String(event.reason).replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120) }) };
          if (event.type === "answer_received") return { type: "worker_answered" };
          return { type: "ended", why: event.why };
        }),
        ...(task.failure === undefined ? {} : { failure: task.failure }),
        ...(task.state === "done" || task.state === "failed" ? { next: "Call get_result." } : { next: "Poll again in a few seconds." }),
      },
    });
  }

  getResult(taskId: string): Result<Record<string, unknown>> {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return fail("unknown_task", "No task with this id.");
    if (task.state === "queued" || task.state === "running") return fail("not_finished", "The task is still running; poll task_status.");
    let consumed = "0";
    let calls = 0;
    try {
      const summary = summarize(readLedger(path.join(task.dirs.home, "ledger.jsonl")));
      consumed = summary.consumed.toString();
      calls = summary.calls;
    } catch {
      return fail("books_unreadable", "The requester's ledger of this task could not be read.");
    }
    const spent = { consumedAtomic: consumed, consumed: `${units6(consumed)} test USDC`, totalMaxAtomic: task.mandate.totalMax, perCallMaxAtomic: task.mandate.perCallMaxTotal, paidCalls: calls, maxCalls: task.mandate.maxCalls };
    if (task.verdict === undefined) return this.#guard({ ok: true, value: { taskId: task.id, state: task.state, worker: task.worker, failure: task.failure ?? "no_verdict", spent, note: "No verdict could be decided for this task. Amounts come from the requester's ledger." } });
    const verdict = task.verdict;
    const tx = (hash: string | undefined): string | undefined => (typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? `https://sepolia.basescan.org/tx/${hash}` : undefined);
    return this.#guard({
      ok: true,
      value: {
        taskId: task.id,
        state: task.state,
        worker: task.worker,
        endedBecause: task.ended,
        answerFromWorker: { untrusted: true, present: verdict.answer.present, text: verdict.answer.text },
        paidCalls: verdict.calls.map((call) => ({
          callNumber: call.callNumber,
          api: `${call.api.method} https://${call.api.host}${call.api.path}`,
          zkTlsVerdict: call.verified ? "verified" : "not_verified",
          ...(call.unverifiedReason === null ? {} : { reason: call.unverifiedReason }),
          totalAtomic: call.total,
          paymentId: call.paymentId,
          ...(tx(call.inboundTxRef) === undefined ? {} : { requesterToRouterTx: tx(call.inboundTxRef) }),
          ...(tx(call.outboundTxRef) === undefined ? {} : { routerToApiTx: tx(call.outboundTxRef) }),
          ...(call.responseSha256 === undefined ? {} : { provenResponseSha256: call.responseSha256 }),
        })),
        refusedBeforePayment: verdict.refusals.map((refusal) => ({ ...(refusal.host === undefined ? {} : { api: `https://${refusal.host}${refusal.path ?? ""}`.slice(0, 200) }), reason: refusal.reason })),
        quotes: verdict.claims.map((claim) => ({ claim: claim.text, quote: claim.quote, callNumber: claim.callNumber, status: claim.status, where: claim.where })),
        summary: verdict.summary,
        uncheckedSentences: verdict.uncheckedSentences,
        notChecked: verdict.notChecked,
        nonClaims: verdict.nonClaims,
        spent,
        ...(existsSync(task.dirs.reportFile) ? { reportFile: task.dirs.reportFile } : {}),
        note: "paidCalls comes from the requester's own ledger, not from the worker. A verified call means the named API was called in a session the Router's Verifier witnessed. A matched quote means the quoted value is a whole value of the response the requester decrypted itself; it does not mean the worker's sentence is true.",
      },
    });
  }

  workOrder(): Result<Record<string, unknown>> {
    return { ok: true, value: { available: false, note: WORK_ORDER_NOTE } };
  }

  /** For tests and shutdown: resolves when every accepted hire has ended. */
  idle(): Promise<void> {
    return this.#chain;
  }

  /** Reads the providers file: a JSON array of providers. Anything that is not exactly a provider is refused. */
  static providersFrom(file: string): Result<Provider[]> {
    const raw = readJson(file, 256 * 1024);
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return fail("bad_providers_file", "The providers file must be a JSON array of 1 to 32 providers.");
    const out: Provider[] = [];
    for (const entry of raw) {
      const value = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      const upstream = (typeof value["upstream"] === "object" && value["upstream"] !== null ? value["upstream"] : {}) as Record<string, unknown>;
      const id = value["id"];
      const host = value["host"];
      const apiPath = value["path"];
      const profileId = value["profileId"];
      const description = value["description"];
      if (typeof id !== "string" || !ID.test(id) || out.some((provider) => provider.id === id)) return fail("bad_providers_file", "Every provider needs a unique id of lower-case letters, digits and dashes.");
      if (typeof host !== "string" || !/^[a-z0-9.-]{1,253}$/.test(host) || typeof apiPath !== "string" || !/^\/[A-Za-z0-9._~\/-]{0,200}$/.test(apiPath)) return fail("bad_providers_file", `Provider ${id}: host or path is not a plain https host and path.`);
      if (typeof profileId !== "string" || !ID.test(profileId)) return fail("bad_providers_file", `Provider ${id}: profileId is missing.`);
      if (upstream["protocol"] !== "x402" || typeof upstream["network"] !== "string" || typeof upstream["asset"] !== "string" || typeof upstream["payTo"] !== "string" || typeof upstream["maxAmount"] !== "string" || !DIGITS.test(upstream["maxAmount"])) return fail("bad_providers_file", `Provider ${id}: upstream terms are incomplete.`);
      out.push({ id, description: typeof description === "string" ? description.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200) : `GET https://${host}${apiPath}`, method: "GET", host, path: apiPath, profileId, upstream: { protocol: "x402", network: upstream["network"], asset: upstream["asset"], payTo: upstream["payTo"], maxAmount: upstream["maxAmount"] } });
    }
    return { ok: true, value: out };
  }
}

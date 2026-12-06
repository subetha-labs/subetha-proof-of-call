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
 *   - the sum of the total caps of all hires of a data directory never exceeds a ceiling set by the operator; it is
 *     recorded on disk before a worker starts (`budget.ts`);
 *   - results are built from named fields only, text that came from the worker is withheld when it contains a
 *     payment credential of the task, and every result passes a last check against the secrets of this process and
 *     of every call.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";

import { inboundAssetOf, MANDATE_VERSION, MAX_CHILDREN_PER_TASK, parseAgentTask, parseMandate, type AllowedApi, type Mandate, type TaskVerdict, type TaskVerdictWorker, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { blockLine, inspect, INSPECT_BUDGET_MS, type BlockedRow } from "../../../packages/runtime/src/owner-lock.js";
import { auditAnyTask } from "../../requester/src/audit-children.js";
import { isDelegatedVerdict, type TaskVerdictDelegated } from "../../requester/src/child-verdict.js";
import { BudgetTree, childHomeOf, readHireSeqs, TreeCorruptError } from "../../requester/src/budget-tree.js";
import { readTaskMode, TASK_MODE_FILE, TASK_MODE_VERSION, writeTaskModeOnce, type ExecutionMode } from "../../requester/src/child-runner.js";
import { childPortsOf, type EnsHireSeam } from "../../requester/src/hire-ens.js";
import { readHire, rootTermsOf, unfinishedHire, type EnsWorker, type HireApi, type HireDelegation } from "../../requester/src/hire.js";
import { appendLedger, readLedger, summarize } from "../../requester/src/ledger.js";
import type { ReportParties } from "../../requester/src/report.js";
import type { RouterPort } from "../../requester/src/router.js";
import { agentTaskOf, serveTask, type ServeEvent } from "../../requester/src/serve-task.js";
import { readTrace, renderTaskReport } from "../../requester/src/task-report.js";
import type { RequesterTransport } from "../../requester/src/transport-local.js";
import type { HireBudget } from "./budget.js";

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
  /** The most all hires of this data directory may be allowed to spend together (sum of their total caps). `0`: hiring is off. */
  readonly maxTotalAtomic: bigint;
  /** The most a single mandate may allow per call, atomic units. */
  readonly maxPerCallAtomic: bigint;
  readonly maxCalls: number;
  readonly maxExpiryMinutes: number;
}

export interface WorkerExit {
  readonly code: number;
  /** Whether everything the worker started is known to be gone. */
  readonly cleanupConfirmed: boolean;
}

export interface WorkerHandle {
  /** Resolves when the worker has ended by itself or was stopped. */
  readonly done: Promise<WorkerExit>;
  /** Stops the worker and everything it started; resolves when that is done (or could not be confirmed in time). */
  stop(): Promise<WorkerExit>;
}

export interface CoreDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly providers: readonly Provider[];
  readonly limits: Limits;
  /** The record of what this data directory has committed (owns the directory). */
  readonly budget: HireBudget;
  /** Where the tasks live (one directory per hire, private). The same directory the budget owns. */
  readonly baseDir: string;
  readonly inbound: { readonly network: string; readonly asset: string };
  readonly trust: Trust;
  /** Starts the worker as its own process, given the two directories and nothing of the requester's environment. */
  readonly startWorker: (kind: WorkerKind, dirs: { readonly handoffDir: string; readonly workDir: string }) => WorkerHandle;
  /**
   * Witness design 6.1: where each paid call's session runs, given the task's requester home. Default: the local
   * hand-off to the worker started here. The requester toolkit passes the witness transport.
   */
  readonly transportFor?: (home: string) => RequesterTransport;
  /**
   * Requester-executor design 7 (E-9): the execution mode of a task created now. When given, it is recorded in the
   * new task's home as `mode.json` (`{ "version": "subetha-task-mode-v1", "mode": … }`, 0600, fsynced) before the
   * mandate is written there, and never rewritten; sub-workers' homes copy it. Absent (the local requester server):
   * no record is written.
   */
  readonly modeFor?: () => TaskExecutionMode;
  /**
   * Worker-executor mode (worker-executor design 12; requirements WC-2): asked before anything is resolved, committed
   * or written for a NEW hire while `modeFor` says `worker-executor`. A refusal is answered `mode_unavailable` with its
   * detail (which modes the witness offers now, and that only an explicitly chosen other mode proceeds); nothing is run
   * in another mode. `note` is shown with a task of this mode that ended `mode_unavailable` later (the worker did not
   * commit to the mode). Absent: no such check (the local requester server; the other modes).
   */
  readonly modeAvailability?: {
    check(): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }>;
    note(): string;
  };
  /**
   * Design 12: whether a NEW hire may run in `mode`, a mode other than the configured one that the caller named
   * explicitly for that hire (`hire_worker`'s `mode`). Asked before anything is resolved, committed or written; a
   * refusal is `mode_not_allowed` with its detail. Absent: no other mode is ever allowed.
   */
  readonly modeChoice?: { check(mode: TaskExecutionMode): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> };
  /**
   * Witness design 6.2/6.4: hiring an ENS-named worker (`ensHireSeam` from agents/requester/src/hire-ens.ts: lane W's
   * resolver and pinned transport plugged into `hireWorker`). Absent when no ENS RPC is configured; `hireEns` then
   * answers `ens_worker_not_available` and nothing is committed, started or spent.
   */
  readonly hireEns?: EnsHireSeam;
  /** Values that must never appear in a result (the requester's key, the Router token). */
  readonly secrets: readonly string[];
  readonly parties?: ReportParties;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  /** Options passed through to `serveTask` (tests shorten the waits). */
  readonly serve?: { readonly pollMs?: number; readonly idleTimeoutMs?: number; readonly resultTimeoutMs?: number };
  /** At most this many quotes per minute are asked of the Router (its own limit is 3). */
  readonly quotesPerMinute?: number;
  /**
   * Delegated mode (specs/delegated-d.md DH-1, DH-5): the configured ENS names a root task's workers may have hired
   * as sub-workers. Absent or empty: a hire that asks for the delegated option is refused (nothing committed).
   */
  readonly childNames?: readonly string[];
}

/** The delegated option of one root task (DH-1): off unless given. */
export interface DelegatedOption {
  readonly maxChildren: number;
  readonly childNames: readonly string[];
}

const TASK_RECORD_VERSION = "subetha-requester-task-v1";
const API_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** The mode of a task (`<home>/mode.json`): defined with the mode record in agents/requester/src/child-runner.ts. */
export type { ExecutionMode };

/**
 * Worker-executor design 12: the third mode, in which the hired worker runs the TLS session and the proof on its own
 * host. It is not one of `ExecutionMode`'s values: that type and its record reader (`readTaskMode`) belong to
 * agents/requester/src/child-runner.ts, which this task does not edit. A task of this mode has no sub-workers
 * (requirement WN-4: a hire with the delegated option is refused), so nothing copies its record to a child. The record
 * has the same shape and the same file: `{ "version": "subetha-task-mode-v1", "mode": "worker-executor" }`.
 */
export const WORKER_EXECUTOR_MODE = "worker-executor";
/** Every mode a task can be created in. */
export type TaskExecutionMode = ExecutionMode | typeof WORKER_EXECUTOR_MODE;

export type HomeModeRead = { readonly state: "absent" } | { readonly state: "recorded"; readonly mode: TaskExecutionMode } | { readonly state: "unreadable" };

/**
 * `readTaskMode` widened by the third mode, and by nothing else: what child-runner's reader recognises is answered
 * exactly as it answers it; of what it calls `unreadable`, only a record that is EXACTLY
 * `{ "version": "subetha-task-mode-v1", "mode": "worker-executor" }` (two members) is read as that mode. Everything else
 * stays `unreadable` and is never run in any mode.
 */
export function readHomeMode(home: string): HomeModeRead {
  const read = readTaskMode(home);
  if (read.state !== "unreadable") return read;
  const file = path.join(home, TASK_MODE_FILE);
  try {
    lstatSync(file);
    const raw = readJson(file, 4096);
    if (isRecord(raw) && Object.keys(raw).length === 2 && raw["version"] === TASK_MODE_VERSION && raw["mode"] === WORKER_EXECUTOR_MODE) return { state: "recorded", mode: WORKER_EXECUTOR_MODE };
  } catch {
    // Gone or unreadable after the first look: unreadable, never absent.
  }
  return { state: "unreadable" };
}

/**
 * Records a home's mode (0600, fsynced) when the home has none; an existing file is never rewritten, whatever it holds.
 * The two modes child-runner knows are written by `writeTaskModeOnce`; the third with the same record shape. Returns
 * what the home says afterwards.
 */
export function writeHomeModeOnce(home: string, mode: TaskExecutionMode): HomeModeRead {
  if (mode !== WORKER_EXECUTOR_MODE) {
    writeTaskModeOnce(home, mode);
    return readHomeMode(home);
  }
  if (readHomeMode(home).state === "absent") writePrivateJson(path.join(home, TASK_MODE_FILE), { version: TASK_MODE_VERSION, mode });
  return readHomeMode(home);
}

/** What a `mode_unavailable` task of worker-executor mode says when no availability note was given. */
const WORKER_EXECUTOR_UNAVAILABLE_NOTE =
  "The hire could not be run in worker-executor mode (the worker did not commit to it for this witness and a published delivery binary, or the witness does not offer it). It was refused before anything was quoted, signed or paid, and nothing was run in another mode. To go on, choose another mode explicitly (poc setup --mode …) and hire again.";

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string; readonly detail: string };

interface MandateTerms {
  readonly id: string;
  readonly providers: readonly Provider[];
  readonly perCallMax: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly expiresAtMs: number;
}

/** An ENS-named worker's task: the snapshot resolved for it and the APIs it is offered. */
interface EnsTask {
  readonly snapshot: EnsWorker;
  readonly apis: readonly HireApi[];
  /** The hire's worker section of the verdict (signature checks), once the hire has ended. */
  checks?: TaskVerdictWorker;
  /** Delegated mode of this root task (DH-1); absent: the default path. */
  readonly delegated?: DelegatedOption;
}

interface TaskState {
  readonly id: string;
  readonly mandateId: string;
  /** A local worker kind, or `ens` (then `ens` holds the snapshot). */
  readonly worker: WorkerKind | "ens";
  readonly ens?: EnsTask;
  readonly instruction: string;
  readonly dirs: { readonly home: string; readonly handoffDir: string; readonly workDir: string; readonly reportFile: string };
  readonly mandate: Mandate;
  state: "queued" | "running" | "done" | "failed";
  readonly events: ServeEvent[];
  ended?: string;
  failure?: string;
  verdict?: TaskVerdict;
  workerExitCode?: number;
  /** The task's per-call secrets as last read from the requester's home (final once the task has ended). */
  secrets?: readonly string[];
  reportWritten?: boolean;
  /** Registered at a restart (DS-2) rather than hired by this process. */
  resumed?: boolean;
  /**
   * Locks in the task's homes that are held and were not eligible for a takeover at the last start (DS-5: reported,
   * never removed or taken over automatically): a live owner, an owner that cannot be confirmed gone, a lock file of
   * an older build, or a lock that was not inspected in time.
   */
  staleLocks?: readonly string[];
  /** The start report of this task's locks (requester-crash-recovery 3.7), as found by the last `resumeTasks`. */
  lockReport?: HomeLocks;
}

/** How long the locks of ONE task are inspected at a start (requester-crash-recovery 3.3). */
export const HOME_LOCKS_BUDGET_MS = 5_000;

/** One per-home lock that is not free, as an inspection found it. Nothing is changed by looking. */
export interface HomeLock {
  readonly lock: string;
  /**
   * `eligible`: its owner is dead by the lock module's table; whoever acquires it next takes it over (a forecast,
   * not a takeover). `busy`: a live owner. `blocked`: the owner cannot be confirmed gone, or the lock was not
   * inspected within the task's time (`row: "budget_exhausted"`, nothing was read).
   */
  readonly status: "eligible" | "busy" | "blocked";
  readonly row?: BlockedRow;
  readonly pid?: number;
  /** `eligible`: the forecast line. `blocked`: the block line. `busy`: none (a live owner is told as before). */
  readonly line?: string;
}

export interface HomeLocks {
  /** Dead owners: the task is resumed, and the takeover happens when the resumed work acquires the lock. */
  readonly eligible: readonly HomeLock[];
  /** Live owners and owners that cannot be confirmed gone: any of these keeps the task from being resumed. */
  readonly blocking: readonly HomeLock[];
}

/**
 * The per-home locks (hire, planner, verification) under a task's requester home and its children's homes that are
 * not free, each judged by the lock module's `inspect` — which renames nothing, creates nothing and does not wait.
 * At most `HOME_LOCKS_BUDGET_MS` on the monotonic clock for the whole task: an inspection (itself bounded by the
 * module) is started only while a whole one still fits, and every lock left over counts as blocked. Synchronous
 * file-system calls cannot be interrupted and are not bounded by this (specification CR-13).
 */
export function homeLocksOf(home: string, options: { readonly inspect?: typeof inspect; readonly monotonicMs?: () => number } = {}): HomeLocks {
  const look = options.inspect ?? inspect;
  const monotonic = options.monotonicMs ?? ((): number => performance.now());
  const began = monotonic();
  const eligible: HomeLock[] = [];
  const blocking: HomeLock[] = [];
  const judge = (lock: string): void => {
    if (!existsSync(lock)) return;
    if (monotonic() - began + INSPECT_BUDGET_MS > HOME_LOCKS_BUDGET_MS) {
      blocking.push({ lock, status: "blocked", row: "budget_exhausted", line: blockLine(lock, "budget_exhausted", undefined, undefined) });
      return;
    }
    let found: ReturnType<typeof inspect>;
    try {
      // The module marks a block it was given a log for as reported by this process, so that a later acquisition of
      // the same entry does not report it a second time. The line itself is taken from the answer.
      found = look(lock, { log: () => undefined });
    } catch {
      blocking.push({ lock, status: "blocked", row: "lock_io_error", line: blockLine(lock, "lock_io_error", undefined, undefined) });
      return;
    }
    if (found.status === "free") return;
    if (found.status === "eligible") eligible.push({ lock, status: "eligible", pid: found.pid, line: found.message });
    else if (found.status === "busy") blocking.push({ lock, status: "busy", ...(found.pid === undefined ? {} : { pid: found.pid }) });
    else blocking.push({ lock, status: "blocked", row: found.row, ...(found.pid === undefined ? {} : { pid: found.pid }), line: found.message });
  };
  const scan = (dir: string): void => {
    for (const name of ["hire.lock", "plan.lock"]) judge(path.join(dir, name));
    let calls: string[] = [];
    try {
      calls = readdirSync(path.join(dir, "calls"));
    } catch {
      calls = [];
    }
    for (const call of calls.slice(0, 64)) judge(path.join(dir, "calls", call, "verify.lock"));
  };
  scan(home);
  let children: string[] = [];
  try {
    children = readdirSync(path.join(home, "children")).filter((name) => /^c-[0-9a-f]{32}$/.test(name));
  } catch {
    children = [];
  }
  for (const child of children.slice(0, 16)) scan(path.join(home, "children", child));
  return { eligible, blocking };
}

const DIGITS = /^[1-9][0-9]{0,17}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const WITHHELD_TEXT = "[withheld by the requester: this text contained a payment credential of the task]";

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

/**
 * The name of the token a mandate's amounts are in, for reading: "test USDC" or "test zUSDC" (from the protocol's
 * `inboundAssetOf`). An inbound the protocol does not know keeps the earlier wording, "test USDC".
 */
export function inboundSymbol(inbound: { readonly network: string; readonly asset: string }): string {
  return inboundAssetOf(inbound)?.symbol ?? "test USDC";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The ENS snapshot a hire records, as shown to the client (the worker's own agent-context text is left out). */
function snapshotView(worker: EnsWorker): Record<string, unknown> {
  return { ensName: worker.ensName, chainId: worker.chainId, blockNumber: worker.blockNumber, blockHash: worker.blockHash, address: worker.address, endpoint: worker.endpoints.mcp, pinnedAddress: worker.pinnedAddress };
}

/** The values under names that mean a private key (`sk`, `secret…`, `private…`), at any depth of a key file. */
function privateKeysOf(value: unknown, found: (value: string) => void, depth = 0): void {
  if (depth > 4 || !isRecord(value)) return;
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry === "string" && /^(sk|secret.*|private.*)$/i.test(name)) found(entry);
    else privateKeysOf(entry, found, depth + 1);
  }
}

/**
 * What the requester treats as secret for the calls of one task, read from its own home:
 * the payment header handed to the worker (the whole value, and the signature and nonce inside it), the owner key
 * of each purchase, the private part of each order id, and the requester's decryption keys of each call.
 * Public things (addresses, amounts, hosts, order ids, transaction hashes) are not in this list.
 */
export function callSecretsOf(home: string): string[] {
  const out = new Set<string>(ownCallSecretsOf(home));
  // Delegated mode: the children's homes (one level) hold their own task secrets and call secrets.
  let children: string[] = [];
  try {
    children = readdirSync(path.join(home, "children")).filter((name) => /^c-[0-9a-f]{32}$/.test(name));
  } catch {
    children = [];
  }
  for (const name of children.slice(0, 16)) for (const secret of ownCallSecretsOf(path.join(home, "children", name))) out.add(secret);
  return [...out];
}

function ownCallSecretsOf(home: string): string[] {
  const out = new Set<string>();
  const add = (value: unknown, min: number): void => {
    if (typeof value === "string" && value.length >= min) out.add(value);
  };
  // An ENS hire's task secret (what authenticates the requester to the worker for this task).
  const hireInput = readJson(path.join(home, "hire-input.json"), 256 * 1024);
  if (isRecord(hireInput)) add(hireInput["taskSecret"], 16);
  let calls: string[] = [];
  try {
    calls = readdirSync(path.join(home, "calls"));
  } catch {
    return [...out];
  }
  for (const name of calls.slice(0, 64)) {
    const dir = path.join(home, "calls", name);
    const header = readJson(path.join(dir, "payment_header.json"), 64 * 1024);
    if (isRecord(header)) {
      add(header["value"], 16);
      if (typeof header["value"] === "string") {
        try {
          const inner = JSON.parse(Buffer.from(header["value"], "base64").toString("utf8")) as unknown;
          const payload = isRecord(inner) && isRecord(inner["payload"]) ? inner["payload"] : undefined;
          if (payload !== undefined) {
            add(payload["signature"], 16);
            if (isRecord(payload["authorization"])) add(payload["authorization"]["nonce"], 16);
          }
        } catch {
          // Not a base64 JSON header: the whole value is registered above.
        }
      }
    }
    const owner = readJson(path.join(dir, "owner.json"), 16 * 1024);
    if (isRecord(owner)) add(owner["ownerKey"], 8);
    const call = readJson(path.join(dir, "call.json"), 64 * 1024);
    if (isRecord(call)) add(call["random16Hex"], 16);
    // The key directory also holds public things (the order with the API's host, the decrypted response): only the
    // private key of the requester's key pair is a secret.
    privateKeysOf(readJson(path.join(dir, "keys", "secret.json"), 64 * 1024), (value) => add(value, 16));
  }
  return [...out];
}

function escapedForms(secret: string): string[] {
  const lower = secret.toLowerCase();
  const json = JSON.stringify(lower).slice(1, -1);
  const html = lower.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  return [...new Set([lower, json, html])];
}

/** Whether `text` contains one of the secrets, as it is, JSON-escaped or HTML-escaped; letter case is ignored. */
export function containsSecret(text: string, secrets: readonly string[]): boolean {
  const lower = text.toLowerCase();
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    for (const form of escapedForms(secret)) if (lower.includes(form)) return true;
  }
  return false;
}

/**
 * The child section of a delegated root's verdict as `get_result` shows it (DH-11): every child's identity,
 * attribution, its own claims checked against the calls R verified, its calls and its budget, plus the tree's usage
 * per node (the root node is charged every call of the tree) and the refused hires. Worker prose goes through `text`.
 */
export function delegatedResultView(section: TaskVerdictDelegated, text: (value: string) => string): Record<string, unknown> {
  return {
    rootTaskId: section.rootTaskId,
    note: section.note,
    tree: section.tree,
    children: section.children.map((child) => ({
      childTaskId: child.childTaskId,
      parentSeq: child.parentSeq,
      ensName: child.ensName,
      snapshot: child.snapshot,
      status: child.status,
      reason: child.reason,
      attribution: child.attribution,
      answerFromSubWorker: { untrusted: true, present: child.answer.present, text: text(child.answer.text) },
      quotes: child.claims.map((claim) => ({ claim: text(claim.text), quote: text(claim.quote), childTaskId: child.childTaskId, callNumber: claim.callNumber, status: claim.status, where: claim.where })),
      reservedCalls: child.calls.map((call) => ({ callNumber: call.callNumber, zkTlsVerdict: call.verified ? "verified" : "not_verified", ...(call.unverifiedReason === null ? {} : { reason: call.unverifiedReason }), totalAtomic: call.total, paymentId: call.paymentId, ...(call.responseSha256 === undefined ? {} : { provenResponseSha256: call.responseSha256 }) })),
      summary: child.summary,
      budget: child.budget,
      problems: child.problems,
    })),
    refusedHires: section.refusedHires,
    problems: section.problems,
  };
}

export const WORK_ORDER_NOTE =
  "Hiring an agent that runs on another machine is not built. A zkTLS verdict is about the TLS session of the paid call, and that session has to run where the Router's Verifier can be reached: today the Verifier listens on this host only. " +
  "So an outside agent cannot run the call itself. What can be offered without changing that: the outside agent asks this host to make each paid call on its behalf (it chooses the calls and writes the answer; the calls are made, paid and verified here). " +
  "The verdict then says which paid calls were made for that agent and which submitted claim quotes match whole values in those verified responses (not how the answer was produced); it does not say the outside agent's own machine made any call.";

export class RequesterCore {
  readonly #deps: CoreDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #mandates = new Map<string, MandateTerms>();
  readonly #tasks = new Map<string, TaskState>();
  #chain: Promise<void> = Promise.resolve();
  readonly #quoteTimes: number[] = [];
  #current: WorkerHandle | undefined;
  #stopping = false;
  /** Set when a worker's processes could not be confirmed gone: nothing more is started next to them. */
  #halted = false;

  constructor(deps: CoreDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    privateDir(deps.baseDir);
  }

  /** The secrets of this process and of every call of every task (a task's are read again while it is not finished). */
  #allSecrets(): string[] {
    const out = [...this.#deps.secrets];
    for (const task of this.#tasks.values()) out.push(...this.#secretsOf(task));
    return out;
  }

  #secretsOf(task: TaskState): readonly string[] {
    if (task.secrets !== undefined && (task.state === "done" || task.state === "failed")) return task.secrets;
    const read = callSecretsOf(task.dirs.home);
    if (task.state === "done" || task.state === "failed") task.secrets = read;
    return read;
  }

  /** The last check of every result: one that would carry a secret of this process or of any call is not sent. */
  #guard<T>(result: Result<T>): Result<T> {
    if (containsSecret(JSON.stringify(result), this.#allSecrets())) return fail("withheld", "The requester withheld this result.");
    return result;
  }

  /** The same last check for a result built outside the core (`resolve_worker`: the ENS records are untrusted text). */
  guarded<T>(result: Result<T>): Result<T> {
    return this.#guard(result);
  }

  #id(prefix: string): string {
    return `${prefix}-${(this.#deps.newId ?? (() => randomBytes(6).toString("hex")))()}`;
  }

  /**
   * Records the new task's execution mode in its home (E-9), before the mandate exists there: a home that has a
   * mandate has its mode. Throws when the record cannot be written or is not the mode asked for (the task is then
   * not created). Without a `modeFor` dependency nothing is written.
   */
  #recordMode(home: string, chosen?: TaskExecutionMode): void {
    const modeFor = this.#deps.modeFor;
    if (modeFor === undefined) return;
    const mode = chosen ?? modeFor();
    const recorded = writeHomeModeOnce(home, mode);
    if (recorded.state !== "recorded" || recorded.mode !== mode) throw new Error("the task's execution mode could not be recorded");
  }

  /**
   * A task of worker-executor mode that ended `mode_unavailable` (its home records that mode): what it means and the
   * only way on. Nothing for any other task.
   */
  #modeNoteOf(task: TaskState): { readonly modeNote?: string } {
    if (task.failure !== "mode_unavailable" || task.ens === undefined) return {};
    const home = readHomeMode(task.dirs.home);
    if (home.state !== "recorded" || home.mode !== WORKER_EXECUTOR_MODE) return {};
    let note = WORKER_EXECUTOR_UNAVAILABLE_NOTE;
    try {
      note = this.#deps.modeAvailability?.note() ?? note;
    } catch {
      // The fixed note.
    }
    return { modeNote: note };
  }

  /**
   * The mode of one new ENS hire (design 12: "a new hire with an explicitly named other mode"). Absent: the configured
   * mode (or none, for a requester without modes). Named: the configured mode itself, or another mode that
   * `modeChoice` allows for this configuration now; refused `mode_not_allowed` otherwise (an unknown value
   * `bad_mode`). Nothing is resolved, committed or written before this answer.
   */
  async #hireMode(named: unknown): Promise<Result<TaskExecutionMode | undefined>> {
    const configured = this.#deps.modeFor?.();
    if (named === undefined) return { ok: true, value: configured };
    if (named !== "witness-executor" && named !== "requester-executor" && named !== WORKER_EXECUTOR_MODE) return fail("bad_mode", "mode must be requester-executor, witness-executor or worker-executor.");
    if (configured === undefined) return fail("mode_not_allowed", "This requester has no execution modes to choose from. Nothing was committed, contacted or spent.");
    if (named === configured) return { ok: true, value: configured };
    const choice = this.#deps.modeChoice;
    let allowed: { readonly ok: true } | { readonly ok: false; readonly detail: string } = { ok: false, detail: `This requester runs ${configured} mode and cannot run ${named} mode for one hire.` };
    if (choice !== undefined) {
      try {
        allowed = await choice.check(named);
      } catch {
        allowed = { ok: false, detail: `Whether ${named} mode can be used now could not be read.` };
      }
    }
    if (!allowed.ok) return fail("mode_not_allowed", `${allowed.detail} Nothing was committed, contacted or spent; the hire is not run in any other mode.`);
    return { ok: true, value: named };
  }

  /** Whether new tasks are created in worker-executor mode (the configured mode of the toolkit). */
  #workerExecutorMode(): boolean {
    return this.#deps.modeFor?.() === WORKER_EXECUTOR_MODE;
  }

  /** Why nothing can be hired right now, if so. */
  #hiringOff(): { readonly ok: false; readonly error: string; readonly detail: string } | undefined {
    const off = (error: string, detail: string): { readonly ok: false; readonly error: string; readonly detail: string } => ({ ok: false, error, detail });
    if (this.#stopping) return off("stopping", "This requester is shutting down.");
    if (this.#halted) return off("worker_cleanup_failed", "A worker's processes could not be confirmed stopped. Restart the requester before hiring again.");
    if (this.#deps.limits.maxTotalAtomic === 0n) return off("hiring_disabled", "This requester's ceiling is 0: hiring is turned off.");
    const trouble = this.#deps.budget.trouble;
    if (trouble !== undefined) return off("budget_unavailable", `The record of what this requester has committed is ${trouble}; hiring is off until the operator has looked at the data directory.`);
    return undefined;
  }

  listProviders(): Result<{ readonly providers: readonly Record<string, unknown>[]; readonly limits: Record<string, unknown>; readonly note: string }> {
    const limits = this.#deps.limits;
    const off = this.#hiringOff();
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
          alreadyCommittedAtomic: this.#deps.budget.committed.toString(),
          maxPerCallAtomic: limits.maxPerCallAtomic.toString(),
          maxCalls: limits.maxCalls,
          maxExpiryMinutes: limits.maxExpiryMinutes,
          ...(off === undefined ? {} : { hiringOff: off.error }),
        },
        note: "Amounts are in the token's smallest unit (6 decimals: 10000 = 0.01). A per-call cap must cover the API's price plus the Router's fee. The ceiling counts every hire this data directory has ever accepted and is kept on disk. Base Sepolia test funds only.",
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
        summary: `A worker hired under this mandate may be paid for calls to ${chosen.map((provider) => `${provider.method} https://${provider.host}${provider.path}`).join(", ")} only; at most ${units6(terms.perCallMax)} ${inboundSymbol(this.#deps.inbound)} per call, ${units6(terms.totalMax)} in total, ${terms.maxCalls} call(s); until ${new Date(terms.expiresAtMs).toISOString()}.`,
        allowedApis: chosen.map((provider) => provider.id),
        perCallMaxAtomic: terms.perCallMax,
        totalMaxAtomic: terms.totalMax,
        maxCalls: terms.maxCalls,
        expiresAt: new Date(terms.expiresAtMs).toISOString(),
        note: "The mandate stays with the requester. The task given to the worker names the APIs it may ask for, not the amounts.",
      },
    });
  }

  hire(input: { readonly mandateId: string; readonly task: string; readonly worker: string }): Result<Record<string, unknown>> {
    const off = this.#hiringOff();
    if (off !== undefined) return off;
    const terms = this.#mandates.get(input.mandateId);
    if (terms === undefined) return fail("unknown_mandate", "No mandate with this id; create one with create_mandate.");
    if (!(WORKER_KINDS as readonly string[]).includes(input.worker)) return fail("bad_worker", `worker must be one of: ${WORKER_KINDS.join(", ")}.`);
    // Worker-executor mode runs the call on a hired worker's own host, named by ENS: a local worker is not such a
    // worker, and its task is never created in another mode instead.
    if (this.#workerExecutorMode()) return fail("mode_unavailable", "New tasks of this requester are created in worker-executor mode, which hires a worker by ENS name (hire_worker with an ENS name). A local worker cannot run it, and nothing is run in another mode. Nothing was committed, started or spent.");
    const instruction = typeof input.task === "string" ? plainText(input.task).trim() : "";
    if (instruction.length === 0 || instruction.length > 500) return fail("bad_task", "task is the job in words, 1 to 500 characters.");
    if (this.#now() >= terms.expiresAtMs) return fail("mandate_expired", "This mandate has expired; create a new one.");
    const total = BigInt(terms.totalMax);
    const committed = this.#deps.budget.committed;
    if (committed + total > this.#deps.limits.maxTotalAtomic) return fail("over_ceiling", `Hiring under this mandate would commit ${committed + total} in total, above this requester's ceiling of ${this.#deps.limits.maxTotalAtomic} for all hires.`);
    if ([...this.#tasks.values()].filter((task) => task.state === "queued" || task.state === "running").length >= 4) return fail("busy", "Four hires are already queued or running; wait for one to finish.");

    const id = this.#id("task");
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

    // The hire's total cap is on disk before anything of the task exists and before any worker starts.
    if (!this.#deps.budget.commit(id, total)) return fail("budget_unavailable", "The hire could not be recorded; nothing was started.");
    let dirs: TaskState["dirs"];
    try {
      const dir = privateDir(path.join(this.#deps.baseDir, id));
      dirs = { home: privateDir(path.join(dir, "requester-home")), handoffDir: privateDir(path.join(dir, "handoff")), workDir: privateDir(path.join(dir, "worker-home")), reportFile: path.join(dir, "report.html") };
      this.#recordMode(dirs.home);
      writePrivateJson(path.join(dirs.home, "mandate.json"), parsed.value);
      appendLedger(path.join(dirs.home, "ledger.jsonl"), { type: "mandate_created", taskId: id }, this.#now);
      writePrivateJson(path.join(dirs.handoffDir, "agent-task.json"), envelope.value);
    } catch {
      // The committed amount stays committed: the ceiling errs towards less spending.
      return fail("task_not_created", "The task's files could not be written; nothing was started.");
    }

    const task: TaskState = { id, mandateId: terms.id, worker: input.worker as WorkerKind, instruction, dirs, mandate: parsed.value, state: "queued", events: [] };
    this.#tasks.set(id, task);
    // One hire at a time: the Router allows two zkTLS sessions at once and three quotes a minute, and a worker's
    // processes are gone before the next worker starts.
    this.#chain = this.#chain.then(() => this.#run(task)).catch(() => undefined);
    return this.#guard({
      ok: true,
      value: {
        taskId: id,
        state: task.state,
        worker: task.worker,
        note: "The worker runs as a separate process whose environment holds none of the requester's keys. Wait with task_status (waitSeconds) until the state is done or failed, then call get_result. A paid call takes about 15 seconds or more.",
      },
    });
  }

  /** The ceiling and the queue, checked again right before anything is committed. */
  #roomFor(terms: MandateTerms): { readonly ok: false; readonly error: string; readonly detail: string } | undefined {
    const committed = this.#deps.budget.committed;
    const total = BigInt(terms.totalMax);
    if (committed + total > this.#deps.limits.maxTotalAtomic) return { ok: false, error: "over_ceiling", detail: `Hiring under this mandate would commit ${committed + total} in total, above this requester's ceiling of ${this.#deps.limits.maxTotalAtomic} for all hires.` };
    if ([...this.#tasks.values()].filter((task) => task.state === "queued" || task.state === "running").length >= 4) return { ok: false, error: "busy", detail: "Four hires are already queued or running; wait for one to finish." };
    return undefined;
  }

  /**
   * Witness design 6.4: `hire_worker` with `worker: { kind: "ens", name }`. The mandate and the task are checked as for
   * a local worker; the name is then resolved afresh and its endpoint pinned (a refusal commits nothing). Only then is
   * the total cap committed and the task created; the hire runs in the background like a local one (one hire at a
   * time) and the task id is returned at once.
   */
  async hireEns(input: { readonly mandateId: string; readonly task: string; readonly name: string; readonly delegated?: DelegatedOption; readonly mode?: TaskExecutionMode }): Promise<Result<Record<string, unknown>>> {
    const off = this.#hiringOff();
    if (off !== undefined) return off;
    const terms = this.#mandates.get(input.mandateId);
    if (terms === undefined) return fail("unknown_mandate", "No mandate with this id; create one with create_mandate.");
    // Design 12 (WC-2): the mode of THIS hire. Absent: the configured mode. Named: an explicit choice for this one hire,
    // accepted only when it is the configured mode or one `modeChoice` allows now; anything else is refused here, before
    // anything is resolved or committed — never replaced by another mode.
    const chosen = await this.#hireMode(input.mode);
    if (!chosen.ok) return this.#guard(chosen);
    const mode = chosen.value;
    const workerExecutor = mode === WORKER_EXECUTOR_MODE;
    // Delegated mode (DH-1): checked before anything is resolved or committed.
    let delegated: DelegatedOption | undefined;
    if (input.delegated !== undefined) {
      const configured = this.#deps.childNames ?? [];
      const option = input.delegated;
      if (configured.length === 0) return fail("delegation_not_configured", "This requester has no configured sub-worker names (poc setup --child-names). Nothing was committed, started or spent.");
      if (!Number.isSafeInteger(option.maxChildren) || option.maxChildren < 1 || option.maxChildren > MAX_CHILDREN_PER_TASK) return fail("bad_delegation", `delegated.maxChildren must be between 1 and ${MAX_CHILDREN_PER_TASK}.`);
      if (!Array.isArray(option.childNames) || option.childNames.length === 0 || option.childNames.length > 16 || new Set(option.childNames).size !== option.childNames.length || !option.childNames.every((name) => configured.includes(name))) {
        return fail("bad_delegation", `delegated.childNames must be one or more of the configured sub-worker names: ${configured.join(", ")}.`);
      }
      if (!terms.providers.every((provider) => API_ID.test(provider.id))) return fail("bad_delegation", "A provider id of this mandate cannot be offered to a sub-worker (ids must start with a letter, at most 32 characters).");
      delegated = { maxChildren: option.maxChildren, childNames: [...option.childNames] };
    }
    // Worker-executor mode (requirement WN-4): no sub-hire exists in this mode, so the delegated option is refused
    // before anything is resolved, committed or written; the hire is never run in another mode instead.
    if (delegated !== undefined && workerExecutor) return fail("hire_not_allowed", "Sub-workers (the delegated option) are not available in worker-executor mode. Hire without the delegated option, or choose another mode explicitly (poc setup --mode …). Nothing was committed, started or spent.");
    if (typeof input.name !== "string" || !/^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63}){1,8}$/.test(input.name)) return fail("bad_worker", "worker.name must be an ENS name such as research.subetha-agents.eth.");
    const instruction = typeof input.task === "string" ? plainText(input.task).trim() : "";
    if (instruction.length === 0 || instruction.length > 500) return fail("bad_task", "task is the job in words, 1 to 500 characters.");
    if (this.#now() >= terms.expiresAtMs) return fail("mandate_expired", "This mandate has expired; create a new one.");
    const seam = this.#deps.hireEns;
    if (seam === undefined) return fail("ens_worker_not_available", "Hiring a worker by ENS name needs an ENS RPC (poc setup --ens-rpc-url, or ENS_RPC_URL). Nothing was committed, started or spent.");
    const room = this.#roomFor(terms);
    if (room !== undefined) return room;
    // Worker-executor mode (design 12, WC-2): the witness must offer the mode to this requester now; otherwise
    // `mode_unavailable` with the modes it does offer, before the name is resolved or anything is committed.
    if (workerExecutor && this.#deps.modeAvailability !== undefined) {
      let available: { readonly ok: true } | { readonly ok: false; readonly detail: string };
      try {
        available = await this.#deps.modeAvailability.check();
      } catch {
        available = { ok: false, detail: "Whether the witness offers worker-executor mode could not be read." };
      }
      if (!available.ok) return this.#guard(fail("mode_unavailable", `${available.detail} Nothing was committed, contacted or spent, and nothing is run in another mode.`));
    }

    let resolved: Awaited<ReturnType<EnsHireSeam["resolve"]>>;
    try {
      resolved = await seam.resolve(input.name);
    } catch {
      resolved = { ok: false, reason: "ens_unreachable" };
    }
    if (!resolved.ok) return this.#guard(fail(resolved.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120), "The worker could not be resolved and pinned for this hire. Nothing was committed, contacted or spent."));
    // The resolution took time: everything that may have changed meanwhile is checked again, then the rest runs
    // without a pause until the hire is queued.
    const offNow = this.#hiringOff();
    if (offNow !== undefined) return offNow;
    if (this.#now() >= terms.expiresAtMs) return fail("mandate_expired", "This mandate has expired; create a new one.");
    const roomNow = this.#roomFor(terms);
    if (roomNow !== undefined) return roomNow;

    const id = this.#id("task");
    const first = terms.providers[0]!;
    const parsed = parseMandate({
      version: MANDATE_VERSION,
      taskId: id,
      worker: "ens-worker",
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
    // The hire's total cap is on disk before anything of the task exists and before the worker is contacted.
    if (!this.#deps.budget.commit(id, BigInt(terms.totalMax))) return fail("budget_unavailable", "The hire could not be recorded; nothing was started.");
    let dirs: TaskState["dirs"];
    try {
      const dir = privateDir(path.join(this.#deps.baseDir, id));
      // No worker runs here: `workDir` is never created for an ENS hire.
      dirs = { home: privateDir(path.join(dir, "requester-home")), handoffDir: privateDir(path.join(dir, "handoff")), workDir: path.join(dir, "worker-home"), reportFile: path.join(dir, "report.html") };
      this.#recordMode(dirs.home, mode);
      writePrivateJson(path.join(dirs.home, "mandate.json"), parsed.value);
      appendLedger(path.join(dirs.home, "ledger.jsonl"), { type: "mandate_created", taskId: id }, this.#now);
    } catch {
      return fail("task_not_created", "The task's files could not be written; nothing was started.");
    }
    const apis: HireApi[] = terms.providers.map((provider) => ({ id: provider.id, description: provider.description, target: { method: "GET", host: provider.host, path: provider.path } }));
    // What a restarted requester needs to resume this task (DS-2): written before the task is queued.
    try {
      writePrivateJson(path.join(path.dirname(dirs.home), "task.json"), { version: TASK_RECORD_VERSION, taskId: id, instruction, apis, snapshot: resolved.worker, ...(delegated === undefined ? {} : { delegated }) });
    } catch {
      return fail("task_not_created", "The task's files could not be written; nothing was started.");
    }
    const task: TaskState = { id, mandateId: terms.id, worker: "ens", ens: { snapshot: resolved.worker, apis, ...(delegated === undefined ? {} : { delegated }) }, instruction, dirs, mandate: parsed.value, state: "queued", events: [] };
    this.#tasks.set(id, task);
    this.#chain = this.#chain.then(() => this.#runEns(task, seam)).catch(() => undefined);
    return this.#guard({
      ok: true,
      value: {
        taskId: id,
        state: task.state,
        worker: { kind: "ens", name: resolved.worker.ensName },
        ...(delegated === undefined ? {} : { delegated: { maxChildren: delegated.maxChildren, childNames: delegated.childNames, note: "The worker may ask this requester to hire sub-workers from childNames. The requester resolves each by ENS, runs and pays its calls with its own key, and checks every payment against the child's budget and every ancestor's before signing." } }),
        ensSnapshot: snapshotView(resolved.worker),
        note: "The name was resolved for this hire at one pinned block and its endpoint pinned; the hire records this snapshot and every request to the worker goes to the pinned address. The worker must sign its acceptance with the snapshot's address before anything is paid. Wait with task_status (waitSeconds) until the state is done or failed, then call get_result. A paid call takes about 15 seconds or more.",
      },
    });
  }

  async #runEns(task: TaskState, seam: EnsHireSeam): Promise<void> {
    const ens = task.ens!;
    // A resumed task is reconciled even after its mandate expired (paid calls are finished and verified, results
    // supplied); the hire itself refuses every new spending after expiry.
    if (this.#stopping || this.#halted || (task.resumed !== true && this.#now() >= task.mandate.expiresAtMs)) {
      task.state = "failed";
      task.failure = this.#stopping ? "requester_stopping" : this.#halted ? "worker_cleanup_failed" : "mandate_expired_before_start";
      return;
    }
    task.state = "running";
    try {
      // Shutdown stops the hire at its next safe point (a reserved call is finished first); quotes share the pacing
      // of local hires.
      // Delegated mode: the root's journal, its terms, and its children run inline through the same seam (DH-10:
      // a child never waits in this queue behind its parent).
      let delegation: HireDelegation | undefined;
      if (ens.delegated !== undefined) {
        delegation = { terms: rootTermsOf(task.mandate, ens.delegated), tree: BudgetTree.open(task.dirs.home, this.#now), allowedNames: ens.delegated.childNames, children: childPortsOf(seam, this.#deps.trust) };
      }
      const result = await seam.run({ home: task.dirs.home, handoffDir: task.dirs.handoffDir, trust: this.#deps.trust, worker: ens.snapshot, instruction: task.instruction, apis: ens.apis, shouldStop: () => this.#stopping, beforeCall: () => this.#paceQuote(), ...(delegation === undefined ? {} : { delegation }) });
      if (!result.ok) {
        task.state = "failed";
        task.failure = result.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
        return;
      }
      task.ended = result.ended;
      if (result.verdict !== undefined) {
        const { worker, ...verdict } = result.verdict;
        ens.checks = worker;
        task.verdict = verdict;
        this.#writeReport(task, verdict);
      }
      if (result.ended === "done") task.state = "done";
      else {
        // Paid calls (if any) are in the verdict as always.
        task.state = "failed";
        task.failure = result.ended;
      }
    } catch (error) {
      task.state = "failed";
      // A journal that cannot be trusted stops this tree (DB-1); a restart refuses it again until the operator looked.
      task.failure = error instanceof TreeCorruptError ? `budget_tree_stopped:${error.code.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 80)}` : "requester_error";
    }
  }

  /**
   * DS-2: registers every task of the data directory that has a task record, and queues each unfinished one for
   * resumption (in creation order, one at a time, through the same queue as new hires). A resumed hire continues from
   * its records: never a second purchase, reservation or child. Finished tasks are registered for task_status and
   * get_result. Returns the ids queued.
   */
  resumeTasks(): string[] {
    const seam = this.#deps.hireEns;
    const queued: string[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(this.#deps.baseDir).filter((name) => /^task-[a-z0-9-]{1,64}$/.test(name)).sort();
    } catch {
      return queued;
    }
    const records = names
      .map((name) => ({ name, record: readJson(path.join(this.#deps.baseDir, name, "task.json"), 256 * 1024) }))
      .filter((entry): entry is { name: string; record: Record<string, unknown> } => isRecord(entry.record) && entry.record["version"] === TASK_RECORD_VERSION && entry.record["taskId"] === entry.name);
    for (const { name, record } of records) {
      if (this.#tasks.has(name)) continue;
      const dir = path.join(this.#deps.baseDir, name);
      const dirs = { home: path.join(dir, "requester-home"), handoffDir: path.join(dir, "handoff"), workDir: path.join(dir, "worker-home"), reportFile: path.join(dir, "report.html") };
      const mandate = parseMandate(readJson(path.join(dirs.home, "mandate.json")));
      const hire = readHire(dirs.home);
      const snapshot = hire !== undefined && hire.worker.kind === "ens" ? hire.worker : (record["snapshot"] as EnsWorker | undefined);
      if (!mandate.ok || snapshot === undefined || !isRecord(snapshot) || typeof record["instruction"] !== "string" || !Array.isArray(record["apis"])) continue;
      const delegatedRaw = record["delegated"];
      const delegated = isRecord(delegatedRaw) && typeof delegatedRaw["maxChildren"] === "number" && Array.isArray(delegatedRaw["childNames"]) ? { maxChildren: delegatedRaw["maxChildren"], childNames: delegatedRaw["childNames"] as string[] } : undefined;
      const task: TaskState = { id: name, mandateId: "resumed", worker: "ens", ens: { snapshot, apis: record["apis"] as HireApi[], ...(delegated === undefined ? {} : { delegated }) }, instruction: record["instruction"], dirs, mandate: mandate.value, state: "queued", events: [], resumed: true };
      this.#tasks.set(name, task);
      const verdictMissing = hire?.result !== undefined && !existsSync(path.join(dirs.home, "task-verdict.json"));
      if (unfinishedHire(dirs.home) || hire === undefined || verdictMissing) {
        // The per-home locks, each judged by the lock module (requester-crash-recovery 3.3). A lock whose owner is
        // confirmed dead is ELIGIBLE: nothing is taken over here; the task is queued, and the takeover happens when
        // the resumed hire acquires that lock. Any other lock that is held — a live owner (holding the data
        // directory does not exclude a requester command run directly on a home), an owner that cannot be confirmed
        // gone, a lock file of an older build — is reported, never removed or taken over (DS-5), and the task waits
        // for the operator.
        const locks = homeLocksOf(dirs.home);
        if (locks.eligible.length > 0 || locks.blocking.length > 0) task.lockReport = locks;
        if (locks.blocking.length > 0) {
          task.state = "failed";
          task.failure = "stale_lock";
          task.staleLocks = locks.blocking.map((entry) => entry.lock);
          continue;
        }
        if (seam === undefined) {
          task.state = "failed";
          task.failure = "ens_worker_not_available";
          continue;
        }
        queued.push(name);
        this.#chain = this.#chain.then(() => this.#runEns(task, seam)).catch(() => undefined);
        continue;
      }
      // Ended before this start: its saved verdict (if any) is shown as it was decided.
      const saved = readJson(path.join(dirs.home, "task-verdict.json"), 4 * 1024 * 1024);
      const input = readJson(path.join(dirs.home, "hire-input.json"), 256 * 1024);
      const ended = isRecord(input) && typeof input["ended"] === "string" ? input["ended"] : undefined;
      if (ended !== undefined) task.ended = ended;
      if (isRecord(saved) && isRecord(saved["worker"])) {
        const { worker, ...verdict } = saved as unknown as TaskVerdict & { worker: TaskVerdictWorker };
        task.ens!.checks = worker;
        task.verdict = verdict as TaskVerdict;
      }
      task.state = ended === "done" ? "done" : "failed";
      if (task.state === "failed") task.failure = ended ?? "no_verdict";
    }
    return queued;
  }

  /** The per-home locks that kept a task from being resumed at the last `resumeTasks`, by task (DS-5). */
  staleLocks(): { readonly taskId: string; readonly locks: readonly string[] }[] {
    return [...this.#tasks.values()].filter((task) => task.staleLocks !== undefined).map((task) => ({ taskId: task.id, locks: task.staleLocks! }));
  }

  /**
   * The start report (requester-crash-recovery 3.7): for every unfinished task whose homes hold a lock that is not
   * free, the locks that are eligible for a takeover (a forecast: nothing was taken over by looking) and the ones
   * that keep the task from being resumed.
   */
  lockReport(): { readonly taskId: string; readonly eligible: readonly HomeLock[]; readonly blocking: readonly HomeLock[] }[] {
    return [...this.#tasks.values()].filter((task) => task.lockReport !== undefined).map((task) => ({ taskId: task.id, eligible: task.lockReport!.eligible, blocking: task.lockReport!.blocking }));
  }

  /** The delegated part of an ENS task's view: its children (from R's own records). */
  #delegationView(task: TaskState): Record<string, unknown> | undefined {
    const option = task.ens?.delegated;
    if (option === undefined) return undefined;
    const clean = (value: string): string => value.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
    let records: ReturnType<typeof readHireSeqs>;
    try {
      records = readHireSeqs(task.dirs.home, task.id);
    } catch {
      return { maxChildren: option.maxChildren, childNames: option.childNames, error: "hire_seqs_unreadable" };
    }
    return {
      maxChildren: option.maxChildren,
      childNames: option.childNames,
      hires: records.seqs.slice(0, 16).map((entry) => {
        const last = entry.history[entry.history.length - 1]!;
        const bound = entry.history.find((state) => state.state === "bound");
        const refused = entry.history.find((state) => state.state === "refused");
        const childTaskId = bound !== undefined && bound.state === "bound" ? bound.childTaskId : undefined;
        let child: Record<string, unknown> | undefined;
        if (childTaskId !== undefined) {
          const home = childHomeOf(task.dirs.home, childTaskId);
          const ledger = (() => {
            try {
              return readLedger(path.join(home, "ledger.jsonl"));
            } catch {
              return [];
            }
          })();
          const result = readJson(path.join(home, "child-result.json"), 64 * 1024);
          child = {
            childTaskId,
            paidCalls: ledger.filter((line) => line.type === "call_reserved").length,
            verifiedCalls: ledger.filter((line) => line.type === "call_verdict" && line.verified).length,
            ...(isRecord(result) ? { status: result["status"], ...(typeof result["reason"] === "string" ? { reason: clean(result["reason"]) } : {}), answerSignatureValid: result["answerSignatureValid"] === true } : { status: "running" }),
          };
        }
        return { seq: entry.seq, ensName: entry.action.ensName, state: last.state, ...(refused !== undefined && refused.state === "refused" ? { refusedBecause: clean(refused.reason) } : {}), ...(child === undefined ? {} : { child }) };
      }),
    };
  }

  /** What the hire record of an ENS task says so far: snapshot, signature checks, and each request's last state. */
  #hireView(task: TaskState): Record<string, unknown> | undefined {
    const ens = task.ens;
    if (ens === undefined) return undefined;
    const record = readHire(task.dirs.home);
    const worker = record !== undefined && record.worker.kind === "ens" ? record.worker : ens.snapshot;
    const clean = (value: string): string => value.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
    const check = (entry: { readonly valid: boolean } | undefined): string => (entry === undefined ? "pending" : entry.valid ? "valid" : "invalid");
    const delegation = this.#delegationView(task);
    return {
      ensSnapshot: snapshotView(worker),
      ...(delegation === undefined ? {} : { delegation }),
      signatureChecks: {
        acceptance: check(record?.acceptance),
        answer: check(record?.result),
        ...(record?.result?.reason === undefined ? {} : { answerReason: clean(record.result.reason) }),
        ...(ens.checks?.reason === undefined ? {} : { reason: clean(ens.checks.reason) }),
        signer: worker.address,
        note: "Both texts are rebuilt from the requester's own values and must be signed by the address resolved from ENS for this hire.",
      },
      requests: (record?.seqs ?? []).slice(0, 64).map((entry) => {
        const last = entry.history[entry.history.length - 1];
        return {
          seq: entry.seq,
          apiId: clean(entry.apiId),
          state: last?.state ?? "received",
          ...(last !== undefined && "callNumber" in last && typeof last.callNumber === "number" ? { callNumber: last.callNumber } : {}),
          ...(last?.state === "call_ended" ? { verified: last.verified } : {}),
          ...(last?.state === "refused" ? { reason: clean(last.reason) } : {}),
          ...(last?.state === "supplied" ? { suppliedOutcome: clean(last.outcome) } : {}),
        };
      }),
    };
  }

  /** The progress of an ENS task as events, derived from its hire record. */
  #ensEvents(task: TaskState): Record<string, unknown>[] {
    const record = readHire(task.dirs.home);
    if (record === undefined) return [];
    const clean = (value: string): string => value.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
    const events: Record<string, unknown>[] = [];
    if (record.acceptance !== undefined) events.push({ type: "worker_accepted", signatureValid: record.acceptance.valid });
    for (const entry of record.seqs.slice(0, 64)) {
      for (const state of entry.history) {
        if (state.state === "received") events.push({ type: "worker_asked", seq: entry.seq, apiId: clean(entry.apiId) });
        else if (state.state === "refused") events.push(state.reason.startsWith("failed:") ? { type: "failed_before_payment", seq: entry.seq, reason: clean(state.reason.slice("failed:".length)) } : { type: "refused_before_payment", seq: entry.seq, reason: clean(state.reason) });
        else if (state.state === "call_ended") events.push({ type: "call_verdict", seq: entry.seq, callNumber: state.callNumber, verified: state.verified });
        else if (state.state === "supplied") events.push({ type: "result_supplied_to_worker", seq: entry.seq, outcome: clean(state.outcome) });
      }
    }
    if (record.result !== undefined) events.push({ type: "worker_answered", signatureValid: record.result.valid });
    if (task.ended !== undefined) events.push({ type: "ended", why: task.ended });
    return events;
  }

  #workerShown(task: TaskState): unknown {
    return task.ens === undefined ? task.worker : { kind: "ens", name: task.ens.snapshot.ensName };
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

  /** The verdict as it may be shown: text that came from the worker is replaced when it contains a credential. */
  #shown(verdict: TaskVerdict, secrets: readonly string[]): { readonly verdict: TaskVerdict; readonly withheld: number } {
    let withheld = 0;
    const text = (value: string): string => {
      if (!containsSecret(value, secrets)) return value;
      withheld += 1;
      return WITHHELD_TEXT;
    };
    const shown: TaskVerdict = {
      ...verdict,
      answer: { present: verdict.answer.present, text: text(verdict.answer.text) },
      claims: verdict.claims.map((claim) => ({ ...claim, text: text(claim.text), quote: text(claim.quote) })),
      uncheckedSentences: verdict.uncheckedSentences.map(text),
      unbackedNumbers: verdict.unbackedNumbers.map(text),
      refusals: verdict.refusals.map((refusal) => ({ reason: refusal.reason, ...(refusal.host === undefined ? {} : { host: text(refusal.host) }), ...(refusal.path === undefined ? {} : { path: text(refusal.path) }) })),
    };
    return { verdict: shown, withheld };
  }

  async #run(task: TaskState): Promise<void> {
    // A hire that waited in the queue past its mandate's end does not start a worker at all.
    if (this.#stopping || this.#halted || this.#now() >= task.mandate.expiresAtMs) {
      task.state = "failed";
      task.failure = this.#stopping ? "requester_stopping" : this.#halted ? "worker_cleanup_failed" : "mandate_expired_before_start";
      return;
    }
    if (task.worker === "ens") {
      task.state = "failed";
      task.failure = "requester_error";
      return;
    }
    const kind = task.worker;
    task.state = "running";
    let worker: WorkerHandle | undefined;
    let gone = false;
    try {
      worker = this.#deps.startWorker(kind, { handoffDir: task.dirs.handoffDir, workDir: task.dirs.workDir });
      this.#current = worker;
      void worker.done.then((exit) => {
        gone = true;
        task.workerExitCode = exit.code;
      });
      const served = await serveTask(
        { router: this.#deps.router, lab: this.#deps.lab, ...(this.#deps.transportFor === undefined ? {} : { transport: this.#deps.transportFor(task.dirs.home) }), now: this.#now, sleep: this.#sleep, onEvent: (event) => void task.events.push(event), beforeCall: () => this.#paceQuote(), workerGone: () => gone },
        { home: task.dirs.home, handoffDir: task.dirs.handoffDir, trust: this.#deps.trust, ...(this.#deps.serve ?? {}) },
      );
      // Everything the worker started is gone before its result is published or the next hire begins.
      const exit = await worker.stop();
      task.workerExitCode = task.workerExitCode ?? exit.code;
      if (!exit.cleanupConfirmed) this.#halted = true;
      if (!served.ok) {
        task.state = "failed";
        task.failure = served.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
        return;
      }
      task.verdict = served.verdict;
      task.ended = served.ended;
      this.#writeReport(task, served.verdict);
      if (served.ended === "worker_gone") {
        // The worker ended without handing in an answer. Paid calls are in the verdict as always.
        task.state = "failed";
        task.failure = `worker_exited_without_answer${task.workerExitCode === undefined ? "" : `:${task.workerExitCode}`}`;
      } else {
        task.state = "done";
      }
    } catch {
      task.state = "failed";
      task.failure = "requester_error";
      if (worker !== undefined) {
        const exit = await worker.stop().catch(() => ({ code: 1, cleanupConfirmed: false }));
        if (!exit.cleanupConfirmed) this.#halted = true;
      }
    } finally {
      this.#current = undefined;
    }
  }

  #writeReport(task: TaskState, verdict: TaskVerdict): void {
    try {
      const secrets = [...this.#deps.secrets, ...callSecretsOf(task.dirs.home)];
      const shown = this.#shown(verdict, secrets).verdict;
      const trace = readTrace(task.dirs.handoffDir).map((line) => (containsSecret(line, secrets) ? WITHHELD_TEXT : line));
      const html = renderTaskReport({ mandate: task.mandate, verdict: shown, instruction: task.instruction, trace, brain: task.ens === undefined ? task.worker : `ens:${task.ens.snapshot.ensName}`, ...(this.#deps.parties === undefined ? {} : { parties: this.#deps.parties }) });
      // The page is checked as a whole before it exists as a file: a report that would carry a secret is not written.
      if (containsSecret(html, secrets)) return;
      writePrivate(task.dirs.reportFile, html);
      task.reportWritten = true;
    } catch {
      // The report is a convenience; the verdict stands without it.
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
        worker: this.#workerShown(task),
        ...(task.ens === undefined ? {} : { hire: this.#hireView(task) }),
        events: task.ens !== undefined ? this.#ensEvents(task) : task.events.map((event) => {
          if (event.type === "request") return { type: "worker_asked", api: `https://${event.host}${event.path}`.slice(0, 200) };
          if (event.type === "refused") return { type: event.signed ? "call_failed_after_payment" : "refused_before_payment", reason: event.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120) };
          if (event.type === "handed_over") return { type: "paid_and_handed_to_worker", callNumber: event.callNumber, totalAtomic: event.total };
          if (event.type === "call_verdict") return { type: "call_verdict", callNumber: event.callNumber, verified: event.verified, ...(event.reason === null ? {} : { reason: String(event.reason).replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120) }) };
          if (event.type === "answer_received") return { type: "worker_answered" };
          return { type: "ended", why: event.why };
        }),
        ...(task.failure === undefined ? {} : { failure: task.failure }),
        ...this.#modeNoteOf(task),
        ...(task.staleLocks === undefined ? {} : { staleLocks: task.staleLocks, staleLockNote: "These locks are held and their owners could not be confirmed gone (a requester that is still running, an owner whose identity could not be checked, or a lock file of an older version), so nothing was taken over and the task was not resumed. Make sure no requester runs on this data directory, remove them by hand, and restart: the task then resumes from its records." }),
        ...(task.state === "done" || task.state === "failed" ? { next: "Call get_result." } : { next: "Wait again with waitSeconds." }),
      },
    });
  }

  /**
   * Witness design 6.5: the read-only evidence audit of a finished task. It re-derives every check from the saved
   * evidence (bypassing saved verdicts), asks no network service, appends nothing to the ledger, and writes only
   * `audit.json` in the task's requester home.
   */
  async auditTask(taskId: string): Promise<Result<Record<string, unknown>>> {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return fail("unknown_task", "No task with this id.");
    if (task.state === "queued" || task.state === "running") return fail("not_finished", "The task is still running; wait with task_status.");
    // A delegated root is audited with its child graph (auditDelegated); every other task as before (auditTask).
    const audited = await auditAnyTask({ lab: this.#deps.lab }, { home: task.dirs.home, handoffDir: task.dirs.handoffDir });
    if (!audited.ok) return fail("audit_failed", audited.reason);
    return this.#guard({ ok: true, value: { taskId: task.id, ...audited.view, note: "Re-derived from the requester's saved evidence only; nothing was asked of the Router or the worker, and nothing was added to the ledger." } });
  }

  getResult(taskId: string): Result<Record<string, unknown>> {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return fail("unknown_task", "No task with this id.");
    if (task.state === "queued" || task.state === "running") return fail("not_finished", "The task is still running; wait with task_status.");
    let consumed = "0";
    let calls = 0;
    try {
      const summary = summarize(readLedger(path.join(task.dirs.home, "ledger.jsonl")));
      consumed = summary.consumed.toString();
      calls = summary.calls;
    } catch {
      return fail("books_unreadable", "The requester's ledger of this task could not be read.");
    }
    const spent = {
      consumedAtomic: consumed,
      consumed: `${units6(consumed)} ${inboundSymbol(task.mandate.inbound)}`,
      totalMaxAtomic: task.mandate.totalMax,
      perCallMaxAtomic: task.mandate.perCallMaxTotal,
      reservedCalls: calls,
      maxCalls: task.mandate.maxCalls,
      // Delegated root: these figures are the root's own ledger; `delegated.tree` charges every call of the tree
      // (the children's included) to the root node too.
      ...(task.ens?.delegated === undefined ? {} : { scope: "root_ledger_only" }),
    };
    const hire = task.ens === undefined ? {} : { hire: this.#hireView(task) };
    if (task.verdict === undefined) return this.#guard({ ok: true, value: { taskId: task.id, state: task.state, worker: this.#workerShown(task), failure: task.failure ?? "no_verdict", ...hire, spent, note: "No verdict could be decided for this task. Amounts come from the requester's ledger." } });
    const secrets = [...this.#deps.secrets, ...this.#secretsOf(task)];
    const { verdict, withheld } = this.#shown(task.verdict, secrets);
    const delegatedView = isDelegatedVerdict(task.verdict) ? delegatedResultView(task.verdict.delegated, (value) => (containsSecret(value, secrets) ? WITHHELD_TEXT : value)) : undefined;
    const tx =(hash: string | undefined): string | undefined => (typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? `https://sepolia.basescan.org/tx/${hash}` : undefined);
    const report = task.reportWritten === true && existsSync(task.dirs.reportFile) ? { reportFile: path.relative(this.#deps.baseDir, task.dirs.reportFile), reportFileAbsolute: task.dirs.reportFile } : {};
    return this.#guard({
      ok: true,
      value: {
        taskId: task.id,
        state: task.state,
        worker: this.#workerShown(task),
        endedBecause: task.ended,
        ...(task.failure === undefined ? {} : { failure: task.failure }),
        ...hire,
        answerFromWorker: { untrusted: true, present: verdict.answer.present, text: verdict.answer.text },
        reservedCalls: verdict.calls.map((call) => ({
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
        // A claim citing a sub-worker's call keeps its composite identity (childTaskId, callNumber): call 1 of a child
        // is not the root's call 1.
        quotes: verdict.claims.map((claim) => {
          const childTaskId = (claim as { readonly childTaskId?: unknown }).childTaskId;
          return { claim: claim.text, quote: claim.quote, ...(typeof childTaskId === "string" ? { childTaskId } : {}), callNumber: claim.callNumber, status: claim.status, where: claim.where };
        }),
        ...(delegatedView === undefined ? {} : { delegated: delegatedView }),
        summary: verdict.summary,
        uncheckedSentences: verdict.uncheckedSentences,
        notChecked: verdict.notChecked,
        nonClaims: verdict.nonClaims,
        spent,
        ...(withheld === 0 ? {} : { withheldTexts: withheld, withheldNote: "Text handed in by the worker contained a payment credential of this task and was replaced. The verdict was decided on the original text." }),
        ...report,
        note: "reservedCalls lists every call the requester reserved budget for, from its own ledger, not from the worker; a reserved call may not have been signed or paid (the Router's payment state is not shown here), and summary.paidCalls counts the same reservations. consumed is conservative: it is the sum of the reserved totals, and a reservation is never returned. A verified call means the named API was called in a session the Router's Verifier witnessed. A matched quote means the quoted value is a whole value of the response the requester decrypted itself; it does not mean the worker's sentence is true. reportFile is relative to the requester's data directory.",
      },
    });
  }

  workOrder(): Result<Record<string, unknown>> {
    return { ok: true, value: { available: false, note: WORK_ORDER_NOTE } };
  }

  /** Resolves when every accepted hire has ended. */
  idle(): Promise<void> {
    return this.#chain;
  }

  /**
   * Stops for good: no further hire is accepted or started, the running worker and everything it started is
   * stopped, and the data directory is given back. Queued hires end as failed without a worker. A paid call that
   * is in flight is decided by `serveTask` as always once its worker is gone.
   */
  async shutdown(): Promise<void> {
    if (!this.#stopping) {
      this.#stopping = true;
      const current = this.#current;
      if (current !== undefined) {
        const exit = await current.stop().catch(() => ({ code: 1, cleanupConfirmed: false }));
        if (!exit.cleanupConfirmed) this.#halted = true;
      }
    }
    await this.#chain;
    this.#deps.budget.close();
  }

  /** Reads the providers file: a JSON array of providers. Anything that is not exactly a provider is refused. */
  static providersFrom(file: string): Result<Provider[]> {
    return RequesterCore.providersOf(readJson(file, 256 * 1024));
  }

  /** The same rule for an already parsed array (the operator file, or the profiles of the witness's catalogue). */
  static providersOf(raw: unknown): Result<Provider[]> {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return fail("bad_providers_file", "The providers file must be a JSON array of 1 to 32 providers.");
    const out: Provider[] = [];
    for (const entry of raw) {
      const value = (isRecord(entry) ? entry : {}) as Record<string, unknown>;
      const upstream = (isRecord(value["upstream"]) ? value["upstream"] : {}) as Record<string, unknown>;
      const id = value["id"];
      const host = value["host"];
      const apiPath = value["path"];
      const profileId = value["profileId"];
      const description = value["description"];
      if (typeof id !== "string" || !ID.test(id) || out.some((provider) => provider.id === id)) return fail("bad_providers_file", "Every provider needs a unique id of lower-case letters, digits and dashes.");
      if (typeof host !== "string" || !/^[a-z0-9.-]{1,253}$/.test(host) || typeof apiPath !== "string" || !/^\/[A-Za-z0-9._~\/-]{0,200}$/.test(apiPath)) return fail("bad_providers_file", `Provider ${id}: host or path is not a plain https host and path.`);
      if (typeof profileId !== "string" || !ID.test(profileId)) return fail("bad_providers_file", `Provider ${id}: profileId is missing.`);
      if (upstream["protocol"] !== "x402" || typeof upstream["network"] !== "string" || typeof upstream["asset"] !== "string" || typeof upstream["payTo"] !== "string" || typeof upstream["maxAmount"] !== "string" || !DIGITS.test(upstream["maxAmount"])) return fail("bad_providers_file", `Provider ${id}: upstream terms are incomplete.`);
      out.push({ id, description: typeof description === "string" ? plainText(description).slice(0, 200) : `GET https://${host}${apiPath}`, method: "GET", host, path: apiPath, profileId, upstream: { protocol: "x402", network: upstream["network"], asset: upstream["asset"], payTo: upstream["payTo"], maxAmount: upstream["maxAmount"] } });
    }
    return { ok: true, value: out };
  }
}

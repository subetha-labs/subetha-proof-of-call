import { randomBytes as nodeRandomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { pinnedFetch, type PinnedFetchOptions, type PinnedHost } from "../../../packages/identity/src/safe-fetch.js";
import { verifyDelegatedAnswer } from "../../../packages/identity/src/delegated-sign.js";
import { recoverTextSigner, recoverTextSignerSync, verifyAcceptance, verifyAnswer } from "../../../packages/identity/src/sign.js";
import {
  acceptanceExecutorOf,
  acceptanceSha256V2,
  acceptanceText,
  acceptanceTextV2,
  acceptedTargetOf,
  answerTextV2,
  isChecksumAddress,
  isWitnessOrigin,
  MAX_ACCEPTANCE_AHEAD_MS,
  parseSupplyResultInputV2,
  responseSha256,
  SHA256_HEX_PATTERN,
  suppliedRowsSha256V2,
  TASK_BODY_V2_VERSION,
  type AcceptTaskInputV2,
  type TaskBodyV2,
  delegatedClaimsSha256,
  DELEGATED_TERMS_VERSION,
  parseDelegatedNextAction,
  parseDelegatedTerms,
  parseDelegatedWorkerResult,
  reservationOf as treeReservationOf,
  type DelegatedTerms,
  type DelegatedWorkerResult,
  type TreeNode,
  AGENT_ANSWER_VERSION,
  answerSha256,
  claimsSha256,
  ENS_CHAIN_ID,
  HIRE_PROTOCOL,
  HIRE_RECORD_VERSION,
  mandateSha256,
  parseAcceptTaskOutput,
  parseNextAction,
  parseSupplyResultInput,
  parseWorkerResult,
  sha256Hex,
  suppliedEntryOf,
  suppliedTextOf,
  type AcceptTaskInput,
  type HireBinding,
  type HireRecord,
  type SeqRecord,
  type SeqState,
  type SupplyResultInput,
  type TaskBody,
  type TaskVerdict,
  type TaskVerdictWorker,
  type Trust,
  type WorkerResult,
} from "../../../packages/protocol/src/index.js";
import { privateDir, readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { acquire, type HeldLock } from "../../../packages/runtime/src/owner-lock.js";
import { childHomeOf, TreeCorruptError, type BudgetTree } from "./budget-tree.js";
import { delegatedSuppliedOf, HireSeqs, TASK_MODE_FILE, type ChildPorts, type HireSeqEnd } from "./child-runner.js";
import { workerExecutionPortOf, type HireTransportFactory } from "./hire-transport.js";
import { appendLedger, readLedger } from "./ledger.js";
import { callDirOf, callKindOf, callModeConsistent, inboundPaymentOf, loadMandate, planCall, resumeCall, type CallRecord } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import { decideDelegatedTaskVerdict } from "./child-verdict.js";
import { decideTaskVerdict, recordedCalls } from "./task-verdict.js";
import type { RequesterTransport } from "./transport-local.js";
import { recordUnverified, recordUnverifiedThenCleanUp, verifyCall } from "./verify.js";

/**
 * Witness design 6.2: the hire orchestrator for a remote (ENS-named) worker. It replaces `serve-task`'s file loop for
 * such workers; local workers keep `serve-task`. Calls run strictly one at a time. Every step that matters is
 * persisted (fsync) BEFORE the network call it guards, so a crash resumes from the record and never buys twice:
 * a seq is `received` before anything else, `planning` before `planCall` can reserve or sign, `supplying` (with the
 * whole payload) before `supply_result`.
 *
 * Worker-executor mode (specs/worker-executor-design.md 3.5, 3.6, 9, 12; tasks section 4A, task WR3) — a hire is in
 * this mode exactly when `HireDeps.workerExecutor` is given, and the mode is fixed when the hire is created:
 *  - the task body sent is v2: each API with the target of the hire's own `HireApi.target`, the same value each call
 *    of that API is later planned with. In every other mode the body is v1 and no target is ever sent to the worker;
 *  - the acceptance must be v2: R rebuilds the text from its own binding, its own v2 body, its own witness origin and
 *    one of the published binary pins, and the signature must recover the address pinned at hire. So the first line,
 *    the mode, the witness origin, the pin, `task sha256` and `targets sha256` are all R's own or the acceptance does
 *    not verify. Anything else — a v1 acceptance, a refusal, a tool error, another witness, an unpinned binary — is
 *    classified HERE as `mode_unavailable`, before anything is quoted, signed or paid. Nothing is then run in another
 *    mode: a new hire with an explicitly chosen other mode is the only way on;
 *  - the transport of the hire is built once per run, after the hire record was written or loaded, by
 *    `transportForHire`, and is the transport of every `planCall`, `resumeCall` and `verifyCall` of that hire;
 *  - each call carries its seq (`workerSeq`); `supply_result` and the final answer are v2 (outcomes and the digest of
 *    the response R decrypted — no text);
 *  - a sub-hire is refused (requirement WN-4): a `hire` action is answered at its seq with a refusal recorded as
 *    `hire_not_allowed`, before anything is resolved, quoted or paid, and a hire created with the delegated option
 *    is refused `hire_not_allowed` before anything is written or sent.
 */

/** The worker's MCP tools (design 9). Lane W's service implements them; `mcpWorkerClient` speaks to it. */
export interface WorkerClient {
  acceptTask(input: AcceptTaskInput): Promise<unknown>;
  nextAction(input: { readonly taskId: string; readonly taskSecret: string }): Promise<unknown>;
  supplyResult(input: SupplyResultInput): Promise<unknown>;
  getResult(input: { readonly taskId: string; readonly taskSecret: string }): Promise<unknown>;
  /**
   * Worker-executor mode only: one tool call answered with the RAW text of its result (never a parsed value), for the
   * three execution tools, whose answers are read with the protocol's bounded readers (`workerExecutionPortOf`).
   * Absent on a client that cannot give the raw text: the execution tools then fail and nothing is handed over.
   */
  callRaw?(tool: string, args: Readonly<Record<string, unknown>>): Promise<string>;
}

/** The resolved worker (design 8): the snapshot lane W's resolver returns, with the pinned address of the endpoint. */
export type EnsWorker = Extract<HireRecord["worker"], { kind: "ens" }>;

/** An API the hire may use: the id the worker sees, and the mandate target R maps it to (never sent to W). */
export interface HireApi {
  readonly id: string;
  readonly description: string;
  readonly target: { readonly method: "GET"; readonly host: string; readonly path: string };
}

export interface HireDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly transport: RequesterTransport;
  readonly worker: WorkerClient;
  /**
   * The signature checks (7.1, 7.2): lane W's `verifyAcceptance` / `verifyAnswer`, which rebuild the texts from R's
   * own values and require the RESOLVED address as signer. Replaceable only to observe them in tests.
   */
  readonly signatures?: { readonly acceptance: typeof verifyAcceptance; readonly answer: typeof verifyAnswer; readonly delegatedAnswer?: typeof verifyDelegatedAnswer };
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
  /**
   * Asked before the worker is first contacted, before each new request is taken and while waiting for the answer:
   * `true` stops the hire there (`requester_stopping`) without marking it ended, so it can be resumed from its record.
   * A call already reserved is finished and verified first (it is never cut off half way by this).
   */
  readonly shouldStop?: () => boolean;
  /** Awaited before a NEW call is planned (never for a resumed one): the requester's shared quote pacing. */
  readonly beforeCall?: () => Promise<void>;
  /**
   * `true` where one operator runs the witness, this requester and the worker (the walletless `/hire` page): the task
   * verdict's `nonClaims` then also state that the parties are not independent.
   */
  readonly commonOperator?: boolean;
  /** Called once a newly received acceptance was judged and persisted (the child runner's `child_started`). */
  readonly onAccepted?: (valid: boolean) => void;
  /**
   * Tasks section 4A (WR3): when present, the transport of this hire is built by it — once per run, after the hire
   * record was written or loaded — and used INSTEAD of `transport` for every call of the hire (`planCall`,
   * `resumeCall`, `verifyCall`). Absent: `transport`, exactly as before.
   */
  readonly transportForHire?: HireTransportFactory;
  /**
   * Worker-executor mode: present exactly for a hire in this mode. `witnessOrigin`: the witness the worker must
   * commit to in its v2 acceptance (and the one `transportForHire`'s transport registers at). `deliveryPins`: the
   * published sha256 digests of the `delivery` binaries a worker may commit to. With it, `transportForHire` and
   * `workerLarge` are required and the hire refuses `mode_unavailable` without them — it never uses `transport`.
   */
  readonly workerExecutor?: { readonly deliveryPins: readonly string[]; readonly witnessOrigin: string };
  /**
   * Worker-executor mode: a second client to the SAME worker (the hire's recorded endpoint and pin) whose response
   * limit is `MAX_WORKER_EXECUTION_RESPONSE_BYTES` (512 KiB). Only `execute_call` and `execution_state` are ever sent
   * through it; every other tool of the hire goes through `worker` with the default 256 KiB.
   */
  readonly workerLarge?: WorkerClient;
}

/**
 * Delegated mode of one task (specs/delegated-d.md, off by default). Absent: the default path, unchanged (no
 * `delegated` member in `accept_task`, witness.ts's `next_action` parser, no tree check).
 */
export interface HireDelegation {
  /** Sent to W as the `delegated` member of `accept_task` (DH-2). A root has depth 0 and its own task id as root. */
  readonly terms: DelegatedTerms;
  /** The root's journal (`tree.jsonl` in the root home), shared by the root and its children. */
  readonly tree: BudgetTree;
  /** Configured ENS names this task's children may have (`checkHire`'s `allowedNames`); empty for a child. */
  readonly allowedNames: readonly string[];
  /** How children are resolved and run; absent for a node that may not hire. */
  readonly children?: ChildPorts;
}

/** The root node of a delegated root task, from its terms and its APIs. */
export function rootNodeOf(terms: DelegatedTerms, apiIds: readonly string[]): TreeNode {
  return { taskId: terms.rootTaskId, parentTaskId: null, depth: 0, maxDepth: terms.maxDepth, maxChildren: terms.maxChildren, apiIds: [...apiIds], budget: { ...terms.budget } };
}

/** The delegated terms of a root task (DH-1): its own mandate's budget, one child level. */
export function rootTermsOf(mandate: { readonly taskId: string; readonly totalMax: string; readonly perCallMaxTotal: string; readonly maxCalls: number; readonly expiresAtMs: number }, option: { readonly maxChildren: number; readonly childNames: readonly string[] }): DelegatedTerms {
  const terms = { version: DELEGATED_TERMS_VERSION, rootTaskId: mandate.taskId, depth: 0, maxDepth: 1, maxChildren: option.maxChildren, budget: { total: mandate.totalMax, perCall: mandate.perCallMaxTotal, maxCalls: mandate.maxCalls, expiresAtMs: mandate.expiresAtMs }, childNames: [...option.childNames] };
  const parsed = parseDelegatedTerms(terms);
  if (!parsed.ok) throw new TreeCorruptError(parsed.reason);
  return parsed.value;
}

export interface HireOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly trust: Trust;
  readonly worker: EnsWorker;
  /** R's payer address (EIP-55), or `sponsored:<live origin>`. */
  readonly requester: string;
  readonly instruction: string;
  readonly apis: readonly HireApi[];
  readonly idleTimeoutMs?: number;
  readonly acceptanceTtlMs?: number;
  readonly delegation?: HireDelegation;
}

export type HireEnd =
  | "done"
  | "worker_not_authenticated"
  | "worker_gone"
  | "internal_mismatch"
  | "mandate_expired"
  | "request_limit"
  | "idle_timeout"
  | "seq_conflict"
  | "supply_conflict"
  /**
   * Worker-executor mode only (requirements WW-1, WC-2, WC-3): the worker did not give a valid v2 acceptance for this
   * hire's witness and a published binary. Decided before anything was quoted, signed or paid; final for the hire.
   */
  | "mode_unavailable";

export type HireResult =
  | { readonly ok: true; readonly ended: HireEnd; readonly record: HireRecord; readonly verdict?: TaskVerdict & { readonly worker: TaskVerdictWorker } }
  | { readonly ok: false; readonly reason: string };

/** R's private hire state beyond `HireRecord`: the exact binding, task body and secret it sent (0600). */
interface HireInput {
  readonly version: "subetha-hire-input-v1";
  readonly hire: HireBinding;
  /** The task body exactly as sent: v1 (no target), or — in worker-executor mode only — v2 with the accepted targets. */
  readonly task: TaskBody | TaskBodyV2;
  readonly taskSecret: string;
  readonly apis: readonly HireApi[];
  /** Requests that consumed the counter (new seqs and out-of-order ones). */
  readonly requests: number;
  readonly ended?: HireEnd;
  /** Delegated mode: the terms sent with `accept_task` (fixed for the hire). */
  readonly delegated?: DelegatedTerms;
  /** Worker-executor mode: the `executor` member sent with `accept_task` (fixed for the hire). Absent in every other mode. */
  readonly executor?: { readonly mode: "worker-executor"; readonly witnessOrigin: string };
}

/** The requester is stopping: the hire stops at a safe point and stays resumable (not marked ended). */
const STOPPING: HireResult = { ok: false, reason: "requester_stopping" };

/** Worker-executor mode cannot be used for this hire (design 12): refused before anything is quoted, signed or paid. */
const MODE_UNAVAILABLE = "mode_unavailable";
/** Requirement WN-4: the refusal of a sub-hire in worker-executor mode. */
const HIRE_NOT_ALLOWED = "hire_not_allowed";
/**
 * The `apiId` of a seq at which the worker asked for a sub-hire in worker-executor mode. Not an API id (those match
 * `[a-z][a-z0-9-]*`), so such a seq can never be taken for a call, and a later `call` action at it is a seq conflict.
 */
const HIRE_SEQ_API = "(hire)";
/** Stands where a worker client is missing: it cannot give raw tool text, so every execution tool sent to it fails. */
const NO_RAW_CLIENT: WorkerClient = {
  acceptTask: async () => Promise.reject(new Error("no worker client")),
  nextAction: async () => Promise.reject(new Error("no worker client")),
  supplyResult: async () => Promise.reject(new Error("no worker client")),
  getResult: async () => Promise.reject(new Error("no worker client")),
};

const HIRE_FILE = "hire.json";
/** DB-7 (b) marker in a call directory: the journaled call was never reserved in the home and is never signed. */
const INTERRUPTED_FILE = "reservation-interrupted.json";
const HIRE_INPUT_FILE = "hire-input.json";
const REASON_SAFE = /[^A-Za-z0-9_:.-]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reasonCode(reason: string): string {
  const cleaned = reason.replace(REASON_SAFE, "_").slice(0, 120);
  return cleaned === "" ? "unknown" : cleaned;
}

export function hireFile(home: string): string {
  return path.join(home, HIRE_FILE);
}

export function readHire(home: string): HireRecord | undefined {
  const raw = readJson(hireFile(home), 4 * 1024 * 1024);
  return isRecord(raw) && raw["version"] === HIRE_RECORD_VERSION ? (raw as unknown as HireRecord) : undefined;
}

function readHireInput(home: string): HireInput | undefined {
  const raw = readJson(path.join(home, HIRE_INPUT_FILE), 256 * 1024);
  return isRecord(raw) && raw["version"] === "subetha-hire-input-v1" ? (raw as unknown as HireInput) : undefined;
}

/** The fixed line W receives for anything but a verified call (6.2). */
function fixedLine(outcome: "not_verified" | "refused" | "failed", reason: string, callNumber?: number): string {
  if (outcome === "not_verified") return `Call ${callNumber ?? "?"} was paid but not verified: ${reason}`;
  if (outcome === "refused") return `Request refused before any payment: ${reason}`;
  return `Request failed before any payment: ${reason}`;
}

function supplyPayload(base: { taskId: string; taskSecret: string; seq: number }, outcome: SupplyResultInput["outcome"], fields: { callNumber?: number; reason?: string; text: string }): SupplyResultInput {
  return {
    ...base,
    outcome,
    ...(fields.callNumber === undefined ? {} : { callNumber: fields.callNumber }),
    text: fields.text,
    textSha256: sha256Hex(fields.text),
    ...(fields.reason === undefined ? {} : { reason: fields.reason }),
  };
}

/**
 * `supply_result` v2 (worker-executor design 3.5, requirement WR-5): the outcome, the call number and — exactly for a
 * verified call — the sha256 of the response body bytes R decrypted. No text and no reason: the reason of a refusal
 * stays in R's own seq history. Stored and re-sent like every supply payload (the record's type is the v1 one).
 */
function supplyPayloadV2(base: { taskId: string; taskSecret: string; seq: number }, outcome: SupplyResultInput["outcome"], fields: { callNumber?: number; responseSha256?: string } = {}): SupplyResultInput {
  const payload = { ...base, outcome, ...(fields.callNumber === undefined ? {} : { callNumber: fields.callNumber }), ...(fields.responseSha256 === undefined ? {} : { responseSha256: fields.responseSha256 }) };
  return payload as unknown as SupplyResultInput;
}

/** The v2 task body of a hire (design 3.6): the v1 members plus, per API, the target of the hire's own `HireApi.target`. */
function taskBodyV2Of(taskId: string, instruction: string, apis: readonly HireApi[], maxCalls: number): TaskBodyV2 {
  return {
    version: TASK_BODY_V2_VERSION,
    taskId,
    instruction,
    apis: apis.map((api) => ({ id: api.id, description: api.description, target: { scheme: "https" as const, host: api.target.host, port: 443 as const, path: api.target.path, method: api.target.method } })),
    maxCalls,
  };
}

/**
 * What a home's mode record (`<home>/mode.json`) says, read here only to refuse a mismatch: `absent` when there is no
 * such file, the recorded mode's name when one can be read, `unreadable` for anything else at that name.
 */
function recordedHomeMode(home: string): { readonly state: "absent" } | { readonly state: "unreadable" } | { readonly state: "recorded"; readonly mode: string } {
  const file = path.join(home, TASK_MODE_FILE);
  if (!existsSync(file)) return { state: "absent" };
  let raw: unknown;
  try {
    raw = readJson(file, 4096);
  } catch {
    return { state: "unreadable" };
  }
  return isRecord(raw) && typeof raw["mode"] === "string" ? { state: "recorded", mode: raw["mode"] } : { state: "unreadable" };
}

export class Hire {
  readonly #deps: HireDeps;
  readonly #options: HireOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: (size: number) => Uint8Array;
  readonly #log: (line: string) => void;
  /**
   * The caller's log as a dependency member, absent when the caller gave none: the lock module then writes its
   * takeover and block lines to standard error instead of losing them in the no-op `#log` falls back to.
   */
  readonly #logDep: { readonly log?: (line: string) => void };
  readonly #signatures: { readonly acceptance: typeof verifyAcceptance; readonly answer: typeof verifyAnswer; readonly delegatedAnswer: typeof verifyDelegatedAnswer };
  #record!: HireRecord;
  #input!: HireInput;
  /** Delegated mode: this task's hire seqs (`hire-seqs.json`) and its node of the tree. */
  #hireSeqs: HireSeqs | undefined;
  /**
   * The transport of every call of this hire: `deps.transport`, or — once the hire record was written or loaded — the
   * one `deps.transportForHire` built for this hire.
   */
  #transport: RequesterTransport;
  /**
   * Worker-executor mode: whether the saved acceptance is, read again from the record in this run, the v2 text R
   * builds from its own inputs for this hire's witness origin and a binary that is still published. A call that has
   * no reservation yet is planned only while this holds.
   */
  #acceptanceCurrent = false;
  /** Set when a run stops because an ending could not be recorded (`#notRecorded`): the reason this run returns. */
  #stopReason: string | undefined;

  constructor(deps: HireDeps, options: HireOptions) {
    this.#deps = deps;
    this.#options = options;
    this.#transport = deps.transport;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
    this.#log = deps.log ?? (() => undefined);
    this.#logDep = deps.log === undefined ? {} : { log: deps.log };
    this.#signatures = { acceptance: deps.signatures?.acceptance ?? verifyAcceptance, answer: deps.signatures?.answer ?? verifyAnswer, delegatedAnswer: deps.signatures?.delegatedAnswer ?? verifyDelegatedAnswer };
  }

  #save(): void {
    writePrivateJson(hireFile(this.#options.home), this.#record);
  }
  #saveInput(patch: Partial<HireInput>): void {
    this.#input = { ...this.#input, ...patch };
    writePrivateJson(path.join(this.#options.home, HIRE_INPUT_FILE), this.#input);
  }
  #at(): string {
    return new Date(this.#now()).toISOString();
  }

  /** Appends one state to a seq's history and persists the record (fsync) before returning. */
  #push(seq: number, state: SeqState): SeqRecord {
    const seqs = this.#record.seqs.map((entry) => (entry.seq === seq ? { ...entry, history: [...entry.history, { ...state, at: this.#at() }] } : entry));
    this.#record = { ...this.#record, seqs };
    this.#save();
    return seqs.find((entry) => entry.seq === seq)!;
  }

  #stopping(): boolean {
    return this.#deps.shouldStop?.() === true;
  }

  #lastState(entry: SeqRecord): SeqState {
    return entry.history[entry.history.length - 1]!;
  }

  /** The highest seq used by this task, call or hire (one namespace). */
  #lastSeq(): number {
    return Math.max(this.#record.seqs.reduce((max, entry) => Math.max(max, entry.seq), 0), ...(this.#hireSeqs?.seqs() ?? []));
  }

  #parentPort(): { taskId: string; taskSecret: string; supply: (payload: Parameters<WorkerClient["supplyResult"]>[0] | object) => Promise<unknown> } {
    return { taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret, supply: (payload) => this.#deps.worker.supplyResult(payload as SupplyResultInput) };
  }

  /**
   * Delegated mode: the task's node of the tree (a root writes its `tree_root` line before anything is sent; a child
   * must already be bound) and its hire seqs. Throws `TreeCorruptError` on a journal that cannot be trusted.
   */
  #openTree(mandate: NonNullable<ReturnType<typeof loadMandate>>, delegation: HireDelegation): void {
    const terms = this.#input.delegated!;
    if (JSON.stringify(terms) !== JSON.stringify(delegation.terms)) throw new TreeCorruptError("delegated_terms_differ");
    const tree = delegation.tree;
    if (terms.depth === 0) tree.ensureRoot(rootNodeOf(terms, this.#input.apis.map((api) => api.id)));
    const node = tree.nodeOf(mandate.taskId);
    if (node.budget.maxCalls !== mandate.maxCalls || node.budget.total !== mandate.totalMax || node.budget.perCall !== mandate.perCallMaxTotal || node.budget.expiresAtMs !== mandate.expiresAtMs) throw new TreeCorruptError("tree_node_differs_from_mandate");
    this.#hireSeqs = new HireSeqs({
      home: this.#options.home,
      taskId: mandate.taskId,
      taskSecret: this.#input.taskSecret,
      tree,
      allowedNames: delegation.allowedNames,
      apis: this.#input.apis,
      mandate,
      ...(delegation.children === undefined ? {} : { children: delegation.children }),
      now: this.#now,
      log: this.#log,
      ...(this.#deps.shouldStop === undefined ? {} : { shouldStop: this.#deps.shouldStop }),
      ...(this.#deps.beforeCall === undefined ? {} : { beforeCall: this.#deps.beforeCall }),
    });
    // A root reconciles its own home and EVERY child home (finished children included, whose hires never run again)
    // before anything is resumed or sent: no per-home reservation may be missing from the ancestors' accounting.
    reconcileNode(tree, mandate.taskId, this.#options.home, this.#record);
    if (terms.depth === 0) {
      for (const node of tree.state.nodes.values()) {
        if (node.parentTaskId === null) continue;
        const home = childHomeOf(tree.rootHome, node.taskId);
        reconcileNode(tree, node.taskId, home, readHire(home));
      }
    }
  }

  /**
   * DB-7 resume reconciliation of one call seq of a delegated task, before anything is planned for it. Returns
   * `plan` (no reservation anywhere: plan normally), `resume` (both lines agree: resume that call only) or
   * `interrupted` (journaled but never reserved in the home: nothing was signed). Any disagreement stops R.
   */
  #reconcileTree(seq: number, callNumber: number, reserved: Extract<ReturnType<typeof readLedger>[number], { type: "call_reserved" }> | undefined): "plan" | "resume" | "interrupted" {
    const tree = this.#options.delegation!.tree;
    const taskId = this.#input.task.taskId;
    const journaled = treeReservationOf(tree.state, taskId, seq);
    if (journaled === undefined) {
      if (reserved !== undefined) throw new TreeCorruptError("call_reserved_without_tree_line");
      return "plan";
    }
    if (journaled.callNumber !== callNumber) throw new TreeCorruptError("tree_reservation_differs");
    if (reserved === undefined) return "interrupted";
    const same = reserved.orderId === journaled.orderId && reserved.quoteId === journaled.quoteId && reserved.paymentId === journaled.paymentId && reserved.intentSha256 === journaled.intentSha256 && reserved.total === journaled.total;
    if (!same) throw new TreeCorruptError("tree_reservation_differs");
    return "resume";
  }

  /**
   * DB-7 (b): `tree_reserved` exists, `call_reserved` does not, so nothing was signed (signing follows both appends).
   * The home's ledger is completed with the reservation exactly as journaled (from the call record written before
   * the tree line, checked against it) and `not_signed (reservation_interrupted)`, so the amount stays charged in both
   * books and the call number is never reused; the call gets a not-verified verdict and the seq ends `failed` with
   * reason `reservation_interrupted`. Never planned, quoted or signed again.
   */
  async #interrupted(entry: SeqRecord, callNumber: number): Promise<SeqRecord | "stopping"> {
    const home = this.#options.home;
    const journaled = treeReservationOf(this.#options.delegation!.tree.state, this.#input.task.taskId, entry.seq)!;
    const call = readJson(path.join(callDirOf(home, callNumber), "call.json")) as CallRecord | undefined;
    if (!isRecord(call) || call.version !== "subetha-call-v1" || call.callNumber !== callNumber || call.orderId !== journaled.orderId || call.quoteId !== journaled.quoteId || call.paymentId !== journaled.paymentId || call.intentSha256 !== journaled.intentSha256 || call.amounts.total !== journaled.total) {
      throw new TreeCorruptError("tree_reservation_without_call_record");
    }
    // The call's payment record (a call paid in zUSDC), validated before the marker or any ledger line is written: a
    // member that is not a payment record is not repaired around as if the call had none. This repair stops here,
    // resumable, with nothing written; the same answer the recorder below would give for such a record.
    if (!inboundPaymentOf(call).ok) return this.#notRecorded(callNumber, "call_record_inconsistent");
    const ledgerFile = path.join(home, "ledger.jsonl");
    // The marker first: a crash anywhere in this repair is completed the same way on the next resume (idempotent).
    const marker = path.join(callDirOf(home, callNumber), INTERRUPTED_FILE);
    if (!existsSync(marker)) writePrivateJson(marker, { version: "subetha-reservation-interrupted-v1", seq: entry.seq, callNumber, orderId: call.orderId });
    const lines = readLedger(ledgerFile).filter((line) => "callNumber" in line && line.callNumber === callNumber);
    // The mode a call was planned in is in its record before the tree line (worker-executor only, `CallRecord.planned`):
    // the reservation line written here says the same, as the planner's own line would have — a line without it
    // would make the call's records disagree (`callModeConsistent`). A `planned` member that is not exactly its shape
    // is not repaired around. Records of the three other kinds have no such member, and their line is unchanged.
    if (!callModeConsistent(call, undefined)) throw new TreeCorruptError("interrupted_call_record_inconsistent");
    const planned = call.planned === undefined ? {} : { planned: "worker-executor" as const };
    if (!lines.some((line) => line.type === "call_reserved")) appendLedger(ledgerFile, { type: "call_reserved", callNumber, orderId: call.orderId, intentSha256: call.intentSha256, quoteId: call.quoteId, paymentId: call.paymentId, total: call.amounts.total, upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, ...planned }, this.#now);
    if (lines.some((line) => line.type === "call_signed")) throw new TreeCorruptError("interrupted_call_was_signed");
    if (!lines.some((line) => line.type === "call_purchase")) appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed", reason: "reservation_interrupted" }, this.#now);
    // The ending is claimed only once it is durable (see `#afterRecording`): otherwise this run stops, resumable —
    // the marker makes the next run complete this very repair.
    let fresh = false;
    if (!lines.some((line) => line.type === "call_verdict")) {
      const recorded = recordUnverified({ home, callNumber }, "reservation_interrupted", this.#now, this.#deps.log);
      if (!recorded.ok && recorded.reason !== "already_decided") return this.#notRecorded(callNumber, recorded.reason);
      fresh = recorded.ok;
    }
    if (!fresh) {
      // A verdict that already existed (an earlier attempt of this repair, or another recorder) is taken only through
      // the one validated reader — and a call that was never signed cannot have a verified one.
      const decision = await this.#savedDecision(callNumber);
      if (!decision.ok) return this.#decisionUnusable(callNumber, decision.reason);
      if (decision.verified) return this.#decisionUnusable(callNumber, "interrupted_call_has_verified_verdict");
    }
    this.#log(`requester: call ${callNumber} was journaled but never reserved: not signed, stays charged (reservation_interrupted)`);
    return this.#push(entry.seq, { state: "refused", reason: "failed:reservation_interrupted" });
  }

  /** Runs (or resumes) the hire to its end. */
  async run(): Promise<HireResult> {
    const mandate = loadMandate(this.#options.home);
    if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
    privateDir(this.#options.home);
    // `<home>/hire.lock`, through the lock module (specs/requester-crash-recovery.md 3.3): one acquisition, no
    // waiting. Held — also when it was taken over from an owner that is confirmed dead, which the module logs once —
    // means this run continues from the hire's records exactly as it would behind a lock it took free. A live owner
    // (`busy`) and an owner that cannot be confirmed gone (`blocked`, logged once per process by the module) both
    // answer `hire_in_progress`, as before.
    let held: HeldLock;
    try {
      const acquired = acquire(path.join(this.#options.home, "hire.lock"), this.#logDep);
      if (acquired.status !== "held") return { ok: false, reason: "hire_in_progress" };
      held = acquired.lock;
    } catch {
      return { ok: false, reason: "hire_in_progress" };
    }
    try {
      return await this.#run(mandate);
    } finally {
      // A lock this run lost meanwhile is logged by the module (`lock_lost`) and never repaired.
      held.release();
    }
  }

  /**
   * Worker-executor mode, decided before anything is read, written or sent (design 12, requirements WC-2, WN-4):
   * a fixed refusal code, or undefined. Nothing here chooses another mode.
   *  - a home whose mode record says `worker-executor`, run without this mode's dependencies, is refused: it is never
   *    run through `transport`;
   *  - with this mode's dependencies: a home recorded in another mode, or whose record cannot be read, is refused;
   *    the per-hire factory and both worker clients (each able to give raw tool text) are required, and a witness
   *    origin and at least one well-formed binary pin;
   *  - a hire with the delegated option is refused `hire_not_allowed`: no sub-hire exists in this mode.
   */
  #modeRefusal(): string | undefined {
    const mode = this.#deps.workerExecutor;
    const recorded = recordedHomeMode(this.#options.home);
    if (mode === undefined) return recorded.state === "recorded" && recorded.mode === "worker-executor" ? MODE_UNAVAILABLE : undefined;
    if (recorded.state === "unreadable" || (recorded.state === "recorded" && recorded.mode !== "worker-executor")) return MODE_UNAVAILABLE;
    if (this.#deps.transportForHire === undefined || this.#deps.workerLarge === undefined || this.#deps.worker.callRaw === undefined || this.#deps.workerLarge.callRaw === undefined) return MODE_UNAVAILABLE;
    if (!isWitnessOrigin(mode.witnessOrigin) || mode.deliveryPins.length === 0 || !mode.deliveryPins.every((pin) => typeof pin === "string" && SHA256_HEX_PATTERN.test(pin))) return MODE_UNAVAILABLE;
    if (this.#options.delegation !== undefined) return HIRE_NOT_ALLOWED;
    return undefined;
  }

  /**
   * Worker-executor mode: the v2 acceptance text this hire accepts for one published binary pin, built from R's own
   * binding, R's own v2 task body and R's own witness origin (never from anything the worker returned).
   */
  #acceptanceV2(pin: string): string {
    return acceptanceTextV2(this.#input.hire, this.#input.task as TaskBodyV2, { deliverySha256: pin, witnessOrigin: this.#input.executor!.witnessOrigin });
  }

  /**
   * Worker-executor mode: whether the SAVED acceptance still stands, judged from the record in this run — it is marked
   * valid, it is the canonical v2 text for this hire's witness origin and for a binary that is one of the pins given
   * to this run, and it is byte for byte the text R builds from its own saved inputs (so its `task sha256` and
   * `targets sha256` are R's own). The signature was checked when it was received and is checked again by every
   * verification (`hireEvidenceOf`).
   */
  #savedAcceptanceCurrent(): boolean {
    const mode = this.#deps.workerExecutor;
    const saved = this.#record.acceptance;
    if (mode === undefined || this.#input.executor === undefined || saved === undefined || saved.valid !== true) return false;
    const commitment = acceptanceExecutorOf(saved.text);
    if (!commitment.ok || commitment.value.witnessOrigin !== mode.witnessOrigin || !mode.deliveryPins.includes(commitment.value.deliverySha256)) return false;
    // The saved `valid` flag is not trusted: the saved signature must recover the address pinned in the hire record
    // over the saved text, in this run, before any NEW call is reserved, quoted or bought.
    const worker = this.#record.worker;
    if (worker.kind !== "ens" || !isChecksumAddress(worker.address) || recoverTextSignerSync(saved.text, saved.signature) !== worker.address) return false;
    try {
      return this.#acceptanceV2(commitment.value.deliverySha256) === saved.text;
    } catch {
      return false;
    }
  }

  /**
   * The transport of this hire, from the hire record (tasks 4A, WR3). With `transportForHire` it is built for the
   * recorded worker — the address pinned in the record and the worker's execution tools over the hire's two clients —
   * and replaces `transport` for every call. Returns a refusal code, or undefined:
   *  - in worker-executor mode the transport must be of that kind and of this hire's witness origin;
   *  - in every other mode a worker-executor transport is refused: without the v2 acceptance nothing may run in it.
   */
  #buildTransport(): string | undefined {
    const factory = this.#deps.transportForHire;
    const mode = this.#deps.workerExecutor;
    const worker = this.#record.worker;
    if (factory !== undefined && worker.kind === "ens") {
      // Without the 512 KiB client the two bundle-returning tools fail; the 256 KiB client never stands in for it.
      const port = workerExecutionPortOf({ standard: this.#deps.worker, large: this.#deps.workerLarge ?? NO_RAW_CLIENT }, { taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret });
      try {
        this.#transport = factory({ home: this.#options.home, taskId: this.#input.task.taskId, worker: { address: worker.address, port } });
      } catch {
        return MODE_UNAVAILABLE;
      }
    }
    const kind = this.#transport.kind;
    if (mode !== undefined) return kind === "worker-executor" && this.#transport.witnessOrigin === mode.witnessOrigin ? undefined : MODE_UNAVAILABLE;
    return kind === "worker-executor" ? MODE_UNAVAILABLE : undefined;
  }

  /**
   * Worker-executor mode, the acceptance (design 3.5, 3.6; requirements WW-1, WC-3). Sends `AcceptTaskInputV2` — the
   * binding, the v2 body with the accepted targets, the secret and the `executor` member — and judges the answer
   * LOCALLY: the acceptance is valid only when the worker answered `accepted` with a signature that recovers the
   * address pinned at hire over the v2 text R builds itself for one of the published pins, while the binding has not
   * expired. `accept_task` answers no text, so nothing the worker returned is compared: the first line, the mode,
   * the witness origin, the binary pin, `task sha256` and `targets sha256` are R's own values or no text verifies.
   * Everything else — a refusal, a v1 acceptance, a tool error, an unreadable answer, another witness, an unpinned
   * binary, another task or target digest — leaves the acceptance not valid. The judgement is persisted before
   * returning; nothing is retried.
   */
  async #acceptV2(workerAddress: string, pins: readonly string[]): Promise<void> {
    const input: AcceptTaskInputV2 = { hire: this.#input.hire, task: this.#input.task as TaskBodyV2, taskSecret: this.#input.taskSecret, executor: this.#input.executor! };
    let output: unknown;
    try {
      output = await this.#deps.worker.acceptTask(input as unknown as AcceptTaskInput);
    } catch {
      // An old worker's schema error and a lost answer look the same here: no valid acceptance, nothing quoted.
      output = undefined;
    }
    const parsed = parseAcceptTaskOutput(output);
    const signature = parsed.ok && parsed.value.accepted ? parsed.value.signature : "";
    const nowMs = this.#now();
    const fresh = this.#input.hire.expiresAtMs > nowMs && this.#input.hire.expiresAtMs - nowMs <= MAX_ACCEPTANCE_AHEAD_MS;
    // The text R expects (for the first pin) is recorded with the judgement, also when no acceptance is valid.
    let text = "";
    let valid = false;
    try {
      text = this.#acceptanceV2(pins[0]!);
      if (signature !== "" && fresh && isChecksumAddress(workerAddress)) {
        for (const pin of pins) {
          const candidate = this.#acceptanceV2(pin);
          if ((await recoverTextSigner(candidate, signature)) === workerAddress) {
            text = candidate;
            valid = true;
            break;
          }
        }
      }
    } catch {
      // The saved inputs no longer give a v2 text (they were valid when the hire was created): nothing is accepted.
      valid = false;
    }
    this.#record = { ...this.#record, acceptance: { text, signature, valid } };
    this.#save();
    if (!valid) this.#log("requester: hire: the worker gave no valid worker-executor acceptance for this witness and a published binary: mode_unavailable; nothing was quoted, signed or paid, and nothing is run in another mode");
    this.#deps.onAccepted?.(valid);
  }

  async #run(mandate: NonNullable<ReturnType<typeof loadMandate>>): Promise<HireResult> {
    const home = this.#options.home;
    const mode = this.#deps.workerExecutor;
    const modeRefusal = this.#modeRefusal();
    if (modeRefusal !== undefined) return { ok: false, reason: modeRefusal };
    const existing = readHire(home);
    const existingInput = readHireInput(home);
    if (existing !== undefined && existingInput !== undefined) {
      this.#record = existing;
      this.#input = existingInput;
    } else if (mode !== undefined) {
      // Worker-executor mode. 1. The binding and the v2 task body — each API with the target of the hire's own
      // `HireApi.target`, the one source of the target a call of that API is planned with (design 3.6).
      // The requester of this mode's binding is the payer's address itself (the signer of the grants).
      if (!isChecksumAddress(this.#options.requester)) return { ok: false, reason: MODE_UNAVAILABLE };
      const mandateBytes = readFileSync(path.join(home, "mandate.json"));
      const hire: HireBinding = {
        protocol: HIRE_PROTOCOL,
        ensChainId: ENS_CHAIN_ID,
        ensName: this.#options.worker.ensName,
        ensBlock: this.#options.worker.blockNumber,
        endpoint: this.#options.worker.endpoints.mcp,
        requester: this.#options.requester,
        taskId: mandate.taskId,
        mandateSha256: mandateSha256(mandateBytes),
        nonce: Buffer.from(this.#random(16)).toString("hex"),
        expiresAtMs: this.#now() + Math.min(this.#options.acceptanceTtlMs ?? 10 * 60_000, 15 * 60_000),
      };
      const task = taskBodyV2Of(mandate.taskId, this.#options.instruction, this.#options.apis, mandate.maxCalls);
      // Validates both (throws a fixed code on an invalid binding or task: nothing has been sent).
      acceptanceTextV2(hire, task, { deliverySha256: mode.deliveryPins[0]!, witnessOrigin: mode.witnessOrigin });
      this.#input = { version: "subetha-hire-input-v1", hire, task, taskSecret: Buffer.from(this.#random(32)).toString("hex"), apis: this.#options.apis, requests: 0, executor: { mode: "worker-executor", witnessOrigin: mode.witnessOrigin } };
      this.#saveInput({});
      this.#record = { version: HIRE_RECORD_VERSION, taskId: mandate.taskId, worker: this.#options.worker, seqs: [], supplied: [] };
      this.#save();
    } else {
      // 1. Build the binding and the task body; generate nonce and secret; write the hire record first.
      const mandateBytes = readFileSync(path.join(home, "mandate.json"));
      const hire: HireBinding = {
        protocol: HIRE_PROTOCOL,
        ensChainId: ENS_CHAIN_ID,
        ensName: this.#options.worker.ensName,
        ensBlock: this.#options.worker.blockNumber,
        endpoint: this.#options.worker.endpoints.mcp,
        requester: this.#options.requester,
        taskId: mandate.taskId,
        mandateSha256: mandateSha256(mandateBytes),
        nonce: Buffer.from(this.#random(16)).toString("hex"),
        expiresAtMs: this.#now() + Math.min(this.#options.acceptanceTtlMs ?? 10 * 60_000, 15 * 60_000),
      };
      const task: TaskBody = { taskId: mandate.taskId, instruction: this.#options.instruction, apis: this.#options.apis.map((api) => ({ id: api.id, description: api.description })), maxCalls: mandate.maxCalls };
      // Validates both (throws a fixed code on an invalid binding or task: nothing has been sent).
      acceptanceText(hire, task);
      const delegation = this.#options.delegation;
      if (delegation !== undefined) {
        // The terms must describe this very task (checked before anything is written or sent).
        const terms = parseDelegatedTerms(delegation.terms);
        if (!terms.ok || (terms.value.depth === 0) !== (terms.value.rootTaskId === mandate.taskId) || terms.value.budget.maxCalls !== mandate.maxCalls) return { ok: false, reason: "delegated_terms_invalid" };
      }
      this.#input = { version: "subetha-hire-input-v1", hire, task, taskSecret: Buffer.from(this.#random(32)).toString("hex"), apis: this.#options.apis, requests: 0, ...(delegation === undefined ? {} : { delegated: delegation.terms }) };
      this.#saveInput({});
      this.#record = { version: HIRE_RECORD_VERSION, taskId: mandate.taskId, worker: this.#options.worker, seqs: [], supplied: [] };
      this.#save();
    }
    // Worker-executor mode is fixed at creation, with its witness origin: a hire created in it is never run without
    // it (so never through `transport`), and a hire created in another mode is never run in it. Nothing is marked
    // ended by this refusal: a run with the right dependencies resumes the hire from its record.
    if ((this.#input.executor === undefined) !== (mode === undefined) || (mode !== undefined && this.#input.executor?.witnessOrigin !== mode.witnessOrigin)) return { ok: false, reason: MODE_UNAVAILABLE };
    // The saved task body is v2 (it holds targets) exactly in this mode: a body with targets is never sent in another.
    if (((this.#input.task as { readonly version?: unknown }).version === TASK_BODY_V2_VERSION) !== (mode !== undefined)) return { ok: false, reason: MODE_UNAVAILABLE };
    // Delegated mode is fixed at creation: a resumed hire keeps the mode (and terms) it was created with.
    if ((this.#input.delegated === undefined) !== (this.#options.delegation === undefined)) return { ok: false, reason: "delegated_mode_differs" };
    // Delegated mode: the tree is opened and every home reconciled (DB-7) before anything else, ended hires included.
    if (this.#options.delegation !== undefined) this.#openTree(mandate, this.#options.delegation);
    // The transport of this hire (tasks 4A, WR3): built here, once per run, from the hire record just written or
    // loaded — a resumed hire gets it the same way, before any call is resumed. The worker's execution tools go over
    // the hire's own clients; the address is the one pinned in the record.
    const built = this.#buildTransport();
    if (built !== undefined) return { ok: false, reason: built };
    this.#acceptanceCurrent = this.#savedAcceptanceCurrent();
    // An ended hire is final, with or without a worker result (e.g. `idle_timeout`, `mandate_expired`): a later run
    // only re-decides its verdict from the records and never re-enters the request loop (no new call is planned).
    // The one exception is `worker_gone` without a result: W may only have been unreachable, so a later run resumes
    // the seq state machine (a persisted supply is re-sent byte for byte; design 6.2 resume table), still under the
    // mandate's caps and expiry.
    if (this.#input.ended !== undefined && (this.#record.result !== undefined || this.#input.ended !== "worker_gone")) return this.#finish(this.#input.ended);
    const worker = this.#record.worker;
    if (worker.kind !== "ens") return { ok: false, reason: "not_an_ens_worker" };

    // 2. Acceptance, verified against the RESOLVED address (never a signer field sent by W).
    if (mode !== undefined) {
      // Worker-executor mode: the v2 acceptance, required and checked before any quote (design 3.5, 12).
      if (this.#record.acceptance === undefined) {
        if (this.#stopping()) return STOPPING;
        await this.#acceptV2(worker.address, mode.deliveryPins);
        this.#acceptanceCurrent = this.#savedAcceptanceCurrent();
      }
      // A worker that does not commit to this mode for this witness and a published binary cannot execute: decided
      // here, locally, with nothing quoted or paid — and nothing run in another mode.
      if (!this.#record.acceptance!.valid) return this.#end("mode_unavailable");
    } else if (this.#record.acceptance === undefined) {
      if (this.#stopping()) return STOPPING;
      let output: unknown;
      try {
        // DH-2: the delegated terms only in delegated mode; the default input is byte-for-byte today's.
        output = await this.#deps.worker.acceptTask({ hire: this.#input.hire, task: this.#input.task, taskSecret: this.#input.taskSecret, ...(this.#input.delegated === undefined ? {} : { delegated: this.#input.delegated }) } as AcceptTaskInput);
      } catch {
        return this.#end("worker_gone");
      }
      const parsed = parseAcceptTaskOutput(output);
      const text = acceptanceText(this.#input.hire, this.#input.task as TaskBody);
      // 7.1 / K-3: the text is rebuilt from R's own binding and task, the signer must be the address resolved from
      // ENS (recorded in the hire record), and an acceptance received after its binding expired authenticates
      // nothing: nothing is planned or paid. (Only a newly received acceptance is judged here; a persisted valid one
      // keeps paid calls recoverable.)
      const signature = parsed.ok && parsed.value.accepted ? parsed.value.signature : "";
      const check = parsed.ok && parsed.value.accepted ? await this.#signatures.acceptance(this.#input.hire, this.#input.task as TaskBody, signature, worker.address, this.#now()) : undefined;
      const valid = check?.valid === true && check.text === text;
      this.#record = { ...this.#record, acceptance: { text, signature, valid } };
      this.#save();
      this.#deps.onAccepted?.(valid);
    }
    if (!this.#record.acceptance!.valid) return this.#end("worker_not_authenticated");

    // 3a. Reconcile first: every recorded seq that has not reached `supplied` is resumed from its persisted state
    // before W is asked for anything new (a paid call is finished and verified from R's records whatever W says next;
    // a persisted payload is re-sent byte for byte and W's idempotency answers it).
    // In delegated mode the task's hire seqs are reconciled in the same seq order.
    const pendingSeqs = [...this.#record.seqs.filter((entry) => this.#lastState(entry).state !== "supplied").map((entry) => ({ seq: entry.seq, hire: false })), ...(this.#hireSeqs?.pending() ?? []).map((seq) => ({ seq, hire: true }))].sort((a, b) => a.seq - b.seq);
    for (const pending of pendingSeqs) {
      const continued = pending.hire ? await this.#hireSeqs!.handle(pending.seq, undefined, this.#parentPort()) : await this.#continueSeq(this.#record.seqs.find((entry) => entry.seq === pending.seq)!);
      if (continued === "stopping") return this.#stopped();
      if (continued === "task_closed") return this.#collectResult();
      if (continued !== undefined) return this.#end(continued);
    }

    // 3. The request loop.
    const delegated = this.#hireSeqs !== undefined;
    const maxRequests = mandate.maxCalls + 4 + (delegated ? (this.#input.delegated?.maxChildren ?? 0) : 0);
    const idleTimeoutMs = this.#options.idleTimeoutMs ?? 180_000;
    let lastActivity = this.#now();
    for (;;) {
      if (this.#stopping()) return STOPPING;
      if (this.#now() >= mandate.expiresAtMs) return this.#end("mandate_expired");
      let raw: unknown;
      try {
        raw = await this.#deps.worker.nextAction({ taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret });
      } catch {
        return this.#end("worker_gone");
      }
      // Worker-executor mode reads the action with the parser that knows `hire`, only to refuse it by name (WN-4).
      const action = delegated || mode !== undefined ? parseDelegatedNextAction(raw) : parseNextAction(raw);
      if (!action.ok) return this.#end("worker_gone");
      if (action.value.kind === "done") break;
      if (action.value.kind === "waiting") {
        if (this.#now() - lastActivity >= idleTimeoutMs) return this.#end("idle_timeout");
        await this.#sleep(Math.max(250, Math.min(action.value.retryAfterMs, idleTimeoutMs)));
        continue;
      }
      lastActivity = this.#now();
      if (action.value.kind === "hire" && mode !== undefined) {
        // Requirement WN-4 (design 14.2): no sub-hire exists in worker-executor mode. The request is answered at its
        // seq with a refusal recorded as `hire_not_allowed` — BEFORE anything is resolved, quoted or paid: no name is
        // resolved, no child home or tree is created, the Router is not asked and the ledger gets no line. The seq is
        // recorded like any other (one seq namespace), so it is answered once and never becomes a call.
        const hireSeq = action.value.seq;
        const knownSeq = this.#record.seqs.find((entry) => entry.seq === hireSeq);
        if (knownSeq !== undefined && knownSeq.apiId !== HIRE_SEQ_API) return this.#end("seq_conflict");
        if (knownSeq === undefined) {
          if (this.#input.requests >= maxRequests) return this.#end("request_limit");
          this.#saveInput({ requests: this.#input.requests + 1 });
          const lastSeq = this.#lastSeq();
          if (hireSeq !== lastSeq + 1) {
            this.#log(`requester: hire: seq ${hireSeq} out of order (expected ${lastSeq + 1}); not recorded`);
            continue;
          }
          this.#record = { ...this.#record, seqs: [...this.#record.seqs, { seq: hireSeq, apiId: HIRE_SEQ_API, history: [{ state: "received", at: this.#at() }] }] };
          this.#save();
          this.#log(`requester: hire: seq ${hireSeq}: the worker asked to hire a sub-worker; refused before anything was resolved or paid (${HIRE_NOT_ALLOWED}: no sub-hire in worker-executor mode)`);
        }
        const continued = await this.#continueSeq(this.#record.seqs.find((entry) => entry.seq === hireSeq)!);
        if (continued === "stopping") return this.#stopped();
        if (continued === "task_closed") break;
        if (continued !== undefined) return this.#end(continued);
        continue;
      }
      if (action.value.kind === "hire") {
        // Delegated mode only (the default parser has no `hire`). One seq namespace per task (DB-3): a seq used by a
        // call is never a hire seq and vice versa.
        const hireAction = action.value;
        if (this.#record.seqs.some((entry) => entry.seq === hireAction.seq)) return this.#end("seq_conflict");
        if (!this.#hireSeqs!.has(hireAction.seq)) {
          if (this.#input.requests >= maxRequests) return this.#end("request_limit");
          this.#saveInput({ requests: this.#input.requests + 1 });
          const lastSeq = this.#lastSeq();
          if (hireAction.seq !== lastSeq + 1) {
            this.#log(`requester: hire: seq ${hireAction.seq} out of order (expected ${lastSeq + 1}); not recorded`);
            continue;
          }
        }
        const continued = await this.#hireSeqs!.handle(hireAction.seq, hireAction, this.#parentPort());
        if (continued === "stopping") return this.#stopped();
        if (continued === "task_closed") break;
        // DH-4 (`hire_seq_conflict`): another action at a used hire seq. Nothing is journaled, written or supplied
        // for it: the seq's persisted decision is the only payload ever supplied at that seq (W already holds it, or
        // gets it byte for byte on resume), and a second, different payload at one seq would contradict it. W asking
        // again at an answered seq is a broken or hostile worker, so the hire ends `seq_conflict`.
        if (continued === "seq_conflict") this.#log(`requester: hire seq ${hireAction.seq}: hire_seq_conflict (the persisted decision stands; nothing supplied)`);
        if (continued !== undefined) return this.#end(continued);
        lastActivity = this.#now();
        continue;
      }
      const { seq, apiId } = action.value;
      if (this.#hireSeqs?.has(seq) === true) return this.#end("seq_conflict");
      const known = this.#record.seqs.find((entry) => entry.seq === seq);
      if (known !== undefined) {
        // Known seq first: neither case consumes the request counter.
        if (known.apiId !== apiId) return this.#end("seq_conflict");
        const continued = await this.#continueSeq(known);
        if (continued === "stopping") return this.#stopped();
        if (continued === "task_closed") break;
        if (continued !== undefined) return this.#end(continued);
        continue;
      }
      if (this.#input.requests >= maxRequests) return this.#end("request_limit");
      this.#saveInput({ requests: this.#input.requests + 1 });
      const last = this.#lastSeq();
      if (seq !== last + 1) {
        this.#log(`requester: hire: seq ${seq} out of order (expected ${last + 1}); not recorded`);
        continue;
      }
      // New seq: persist `received` with the immutable apiId before anything else.
      this.#record = { ...this.#record, seqs: [...this.#record.seqs, { seq, apiId, history: [{ state: "received", at: this.#at() }] }] };
      this.#save();
      const continued = await this.#continueSeq(this.#record.seqs.find((entry) => entry.seq === seq)!);
      if (continued === "stopping") return this.#stopped();
      if (continued === "task_closed") break;
      if (continued !== undefined) return this.#end(continued);
    }

    // 4. The signed result.
    return this.#collectResult();
  }

  /**
   * The seq state machine (design 6.2 steps 3–6 and its resume rules). Returns an end reason, `stopping` (the
   * requester is stopping and nothing was reserved for this seq), or undefined.
   */
  async #continueSeq(entryIn: SeqRecord): Promise<HireEnd | "task_closed" | "stopping" | undefined> {
    let entry = entryIn;
    const base = { taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret, seq: entry.seq };
    for (let step = 0; step < 8; step += 1) {
      const state = this.#lastState(entry);
      switch (state.state) {
        case "received": {
          if (entry.apiId === HIRE_SEQ_API) {
            // A sub-hire request in worker-executor mode (WN-4): refused; nothing is looked up, planned or reserved.
            entry = this.#push(entry.seq, { state: "refused", reason: HIRE_NOT_ALLOWED });
            break;
          }
          const api = this.#input.apis.find((candidate) => candidate.id === entry.apiId);
          if (api === undefined) {
            entry = this.#push(entry.seq, { state: "refused", reason: "api_not_allowed" });
            break;
          }
          const callNumber = readLedger(path.join(this.#options.home, "ledger.jsonl")).filter((line) => line.type === "call_reserved").length + 1;
          entry = this.#push(entry.seq, { state: "planning", callNumber });
          break;
        }
        case "planning": {
          const ended = await this.#plan(entry, state.callNumber);
          if (typeof ended === "string") return ended;
          entry = ended;
          break;
        }
        case "refused": {
          const failed = state.reason.startsWith("failed:");
          const reason = reasonCode(failed ? state.reason.slice("failed:".length) : state.reason);
          const outcome = failed ? "failed" : "refused";
          // Supply v2 (worker-executor) carries the outcome only; the reason stays in this seq's own history.
          entry = this.#push(entry.seq, { state: "supplying", payload: this.#input.executor !== undefined ? supplyPayloadV2(base, outcome) : supplyPayload(base, outcome, { reason, text: fixedLine(outcome, reason) }) });
          break;
        }
        case "call_ended": {
          const payload = await this.#endedPayload(base, state.callNumber, state.verified);
          if (payload === undefined) return "stopping";
          entry = this.#push(entry.seq, { state: "supplying", payload });
          break;
        }
        case "supplying": {
          // A resend always sends the persisted payload byte for byte.
          let ack: unknown;
          try {
            ack = await this.#deps.worker.supplyResult(state.payload);
          } catch {
            return "worker_gone";
          }
          if (isRecord(ack) && (ack["error"] === "supply_conflict" || ack["reason"] === "supply_conflict")) return "supply_conflict";
          // The worker closed the task (it finished or restarted): it takes no more results; go to its signed result.
          if (isRecord(ack) && ack["error"] === "task_closed") return "task_closed";
          if (!isRecord(ack) || ack["ok"] !== true) return "worker_gone";
          const payload = state.payload;
          // Supply v2 only (worker-executor): the digest of the response R decrypted, kept with the row.
          const suppliedDigest = (payload as { readonly responseSha256?: unknown }).responseSha256;
          this.#record = {
            ...this.#record,
            supplied: [
              ...this.#record.supplied.filter((item) => item.seq !== payload.seq),
              { seq: payload.seq, outcome: payload.outcome, ...(payload.callNumber === undefined ? {} : { callNumber: payload.callNumber }), ...(payload.text === undefined ? {} : { text: payload.text }), ...(payload.textSha256 === undefined ? {} : { textSha256: payload.textSha256 }), ...(typeof suppliedDigest === "string" ? { responseSha256: suppliedDigest } : {}) },
            ].sort((a, b) => a.seq - b.seq),
          };
          entry = this.#push(entry.seq, { state: "supplied", outcome: payload.outcome, ...(payload.callNumber === undefined ? {} : { callNumber: payload.callNumber }), ...(payload.textSha256 === undefined ? {} : { textSha256: payload.textSha256 }) });
          break;
        }
        case "supplied":
          return undefined;
      }
    }
    return "internal_mismatch";
  }

  /** `planning`: plan the call if nothing was reserved for it yet; otherwise resume that call only (never a new purchase). */
  async #plan(entry: SeqRecord, callNumber: number): Promise<SeqRecord | HireEnd | "stopping"> {
    const home = this.#options.home;
    const ledger = readLedger(path.join(home, "ledger.jsonl"));
    const reservedLine = ledger.find((line): line is Extract<(typeof ledger)[number], { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === callNumber);
    const reserved = reservedLine !== undefined;
    const api = this.#input.apis.find((candidate) => candidate.id === entry.apiId)!;
    // The hire's transport (`transportForHire`'s when given), never another one for any call of this hire.
    const deps = { router: this.#deps.router, lab: this.#deps.lab, transport: this.#transport, now: this.#now, ...this.#logDep };
    const executorMode = this.#input.executor !== undefined;
    // Delegated mode: DB-7 before anything is planned or resumed for this seq.
    const delegation = this.#options.delegation;
    if (delegation !== undefined) {
      const reconciled = this.#reconcileTree(entry.seq, callNumber, reservedLine);
      // DB-7 (b), or a resume of an interrupted repair (its marker is written before the repair's first line).
      if (reconciled === "interrupted" || existsSync(path.join(callDirOf(home, callNumber), INTERRUPTED_FILE))) return this.#interrupted(entry, callNumber);
    }
    const treeReserve =
      delegation === undefined
        ? undefined
        : (call: { readonly callNumber: number; readonly orderId: string; readonly intentSha256: string; readonly quoteId: string; readonly paymentId: string; readonly total: string }) =>
            delegation.tree.reserve(this.#input.task.taskId, { seq: entry.seq, apiId: entry.apiId, ...call }, this.#now());
    if (!reserved) {
      const reservations = ledger.filter((line) => line.type === "call_reserved").length;
      if (reservations + 1 !== callNumber) return "internal_mismatch";
      // The requester's shared quote pacing (nothing is reserved or signed yet). A stop asked before or during the
      // wait leaves the seq in `planning` with no ledger line: a resume plans it then.
      if (this.#stopping()) return "stopping";
      let target: HireApi["target"] = api.target;
      if (executorMode) {
        // Worker-executor mode, before any quote: a new call is planned only under an acceptance that stands in this
        // run (`#savedAcceptanceCurrent`), and for the target the worker ACCEPTED for this API id — read from the v2
        // body R sent, which was built from `HireApi.target`, and required to be that same target still.
        if (!this.#acceptanceCurrent) return this.#push(entry.seq, { state: "refused", reason: `failed:${MODE_UNAVAILABLE}` });
        const accepted = acceptedTargetOf(this.#input.task as TaskBodyV2, entry.apiId);
        if (accepted === undefined || accepted.host !== api.target.host || accepted.path !== api.target.path || accepted.method !== api.target.method) return "internal_mismatch";
        target = { method: accepted.method, host: accepted.host, path: accepted.path };
      }
      if (this.#deps.beforeCall !== undefined) await this.#deps.beforeCall();
      if (this.#stopping()) return "stopping";
      // The planner asserts the number under its own lock, before reserving or signing anything.
      // Worker-executor mode: the call carries its seq, which the transport reserves the worker's executor for.
      const planned = await planCall({ ...deps, randomBytes: this.#random }, { home, handoffDir: this.#options.handoffDir, target, trust: this.#options.trust, expectCallNumber: callNumber, ...(treeReserve === undefined ? {} : { treeReserve }), ...(executorMode ? { workerSeq: entry.seq } : {}) });
      if (!planned.ok && planned.stage === "internal") return "internal_mismatch";
      if (planned.ok && planned.callNumber !== callNumber) return "internal_mismatch";
      if (!planned.ok && planned.callNumber === undefined) {
        // Nothing reserved: a refusal (policy) or a failure before any payment.
        const refusal = planned.stage === "policy" || planned.stage === "mandate";
        return this.#push(entry.seq, { state: "refused", reason: refusal ? planned.reason : `failed:${planned.stage}:${planned.reason}` });
      }
      if (!planned.ok) {
        if (planned.callNumber !== callNumber) return "internal_mismatch";
        // Reserved (and maybe paid) but no execution: a not-verified verdict with the reason; never retried.
        if (planned.stage === "execution") return this.#verified(entry, callNumber);
        return this.#afterRecording(entry, callNumber, await recordUnverifiedThenCleanUp(this.#transport, { home, callNumber }, reasonCode(`${planned.stage}:${planned.reason}`), this.#now, this.#deps.log));
      }
      return this.#verified(entry, callNumber);
    }
    // A ledger line exists for this call: resume that call only (6.1 table), then verify.
    const resumed = await resumeCall({ ...deps, randomBytes: this.#random }, { home, handoffDir: this.#options.handoffDir, callNumber });
    if (resumed.action === "error") return "internal_mismatch";
    if (resumed.action === "ended") return this.#afterRecording(entry, callNumber, await recordUnverifiedThenCleanUp(this.#transport, { home, callNumber }, reasonCode(resumed.reason), this.#now, this.#deps.log));
    if (resumed.action === "verify") return this.#verified(entry, callNumber);
    // `decided`: a verdict line exists. The hire takes that decision only as the one validated reader gives it.
    return this.#takeDecision(entry, callNumber);
  }

  /**
   * THE reader of an existing decision of a call — the only way this hire turns a saved verdict into a seq state or
   * a supply (after `already_decided`, after `resumeCall` said `decided`, in the interrupted-reservation repair, and
   * when the supply payload of an ended call is built). It never trusts a file or a ledger line alone:
   *  - the ledger must hold the call's reservation and at least one verdict line, all of the reservation's order;
   *  - a call that was handed over (it has deadlines) and is of a decided-once kind (requester-executor,
   *    worker-executor), or that the ledger says is VERIFIED (any kind): `verifyCall` is ASKED. It validates the
   *    saved verdict as it does for every caller (identity, the ledger line, and for the decided-once kinds the saved
   *    evidence, attribution and response) and returns it without deciding anything new; its verdict is the result,
   *    and it must say what the ledger says. `ok: false` — invalid, missing or inconsistent records, or busy — is
   *    this reader's failure, with `verifyCall`'s reason;
   *  - every other case — a call that was never handed over (no deadlines: not signed, purchase failed, interrupted
   *    reservation), or a local or witness call the ledger says is NOT verified — cannot be put to `verifyCall`: it
   *    refuses a call without deadlines before looking at any verdict, and for those two kinds it would collect and
   *    decide a not-verified call again. Only a NOT-verified result can come out here, and only if the saved verdict
   *    is this call's (task, call number, order, payment), says not verified with a reason, and a ledger verdict
   *    line of the call says the same reason. A missing or different verdict file is a failure, never an ending.
   * A verified result carries the response digest of the validated verdict; no other digest is ever supplied.
   */
  async #savedDecision(callNumber: number): Promise<{ readonly ok: true; readonly verified: boolean; readonly reason: string; readonly responseSha256?: string } | { readonly ok: false; readonly reason: string }> {
    const home = this.#options.home;
    const fail = (reason: string): { readonly ok: false; readonly reason: string } => ({ ok: false, reason });
    const ledger = readLedger(path.join(home, "ledger.jsonl"));
    const reserved = ledger.find((line): line is Extract<(typeof ledger)[number], { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === callNumber);
    const lines = ledger.filter((line): line is Extract<(typeof ledger)[number], { type: "call_verdict" }> => line.type === "call_verdict" && line.callNumber === callNumber);
    if (reserved === undefined || lines.length === 0) return fail("call_not_decided");
    if (lines.some((line) => line.orderId !== reserved.orderId)) return fail("verdict_record_missing_or_modified");
    const call = readJson(path.join(callDirOf(home, callNumber), "call.json")) as CallRecord | undefined;
    if (!isRecord(call) || call.version !== "subetha-call-v1" || call.callNumber !== callNumber || call.orderId !== reserved.orderId) return fail("call_record_missing_or_modified");
    const ledgerVerified = lines.some((line) => line.verified === true);
    const kind = callKindOf(call);
    if (call.deadlines !== undefined && (kind === "requester-executor" || kind === "worker-executor" || ledgerVerified)) {
      const asked = await verifyCall({ router: this.#deps.router, lab: this.#deps.lab, transport: this.#transport, now: this.#now, sleep: this.#sleep, ...this.#logDep }, { home, handoffDir: this.#options.handoffDir, callNumber });
      if (!asked.ok) return fail(asked.reason);
      const verdict = asked.verdict;
      if (verdict.callNumber !== callNumber || verdict.orderId !== reserved.orderId || verdict.verified !== ledgerVerified) return fail("verdict_record_missing_or_modified");
      const digest = verdict.local?.responseSha256;
      return { ok: true, verified: verdict.verified, reason: verdict.unverifiedReason ?? "not_verified", ...(verdict.verified && typeof digest === "string" ? { responseSha256: digest } : {}) };
    }
    // A verified call always has deadlines: a verified line without them is not a record this reader accepts.
    if (ledgerVerified) return fail("verified_verdict_record_missing_or_modified");
    const saved = readJson(path.join(callDirOf(home, callNumber), "verdict.json"));
    if (!isRecord(saved) || saved["taskId"] !== call.taskId || saved["callNumber"] !== callNumber || saved["orderId"] !== call.orderId || saved["paymentId"] !== call.paymentId) return fail("verdict_record_missing_or_modified");
    const reason = saved["unverifiedReason"];
    if (saved["verified"] !== false || typeof reason !== "string" || reason === "") return fail("verdict_record_missing_or_modified");
    if (!lines.some((line) => line.verified === false && line.unverifiedReason === reason)) return fail("verdict_record_missing_or_modified");
    return { ok: true, verified: false, reason };
  }

  /** An existing decision becomes the seq's `call_ended` only through `#savedDecision`; otherwise this run stops. */
  async #takeDecision(entry: SeqRecord, callNumber: number): Promise<SeqRecord | "stopping"> {
    const decision = await this.#savedDecision(callNumber);
    if (!decision.ok) return this.#decisionUnusable(callNumber, decision.reason);
    return this.#push(entry.seq, { state: "call_ended", callNumber, verified: decision.verified });
  }

  /** The saved decision of this call cannot be validated: nothing is supplied, this run stops, resumable, and says why. */
  #decisionUnusable(callNumber: number, answer: string): "stopping" {
    this.#stopReason = `call_decision_not_usable:${reasonCode(answer)}`;
    this.#log(`requester: call ${callNumber}: its saved decision could not be validated (${reasonCode(answer)}); nothing is supplied for it and the hire stops here, resumable`);
    return "stopping";
  }

  async #verified(entry: SeqRecord, callNumber: number): Promise<SeqRecord | "stopping"> {
    const verified = await verifyCall({ router: this.#deps.router, lab: this.#deps.lab, transport: this.#transport, now: this.#now, sleep: this.#sleep, ...this.#logDep }, { home: this.#options.home, handoffDir: this.#options.handoffDir, callNumber });
    // Worker-executor: `execution_not_requested` is not an ending (the call's execution was never requested, and only
    // `planCall` / `resumeCall` know how such a call ended). Nothing is recorded for it here; the seq stays in
    // `planning` and this run of the hire stops, resumable: the next run resumes that call from its own records.
    if (!verified.ok && verified.reason === "execution_not_requested") {
      this.#log(`requester: call ${callNumber}: its execution was not requested; nothing recorded here, the hire stops and resumes this call from its records`);
      return "stopping";
    }
    if (!verified.ok) return this.#afterRecording(entry, callNumber, await recordUnverifiedThenCleanUp(this.#transport, { home: this.#options.home, callNumber }, reasonCode(verified.reason), this.#now, this.#deps.log));
    return this.#push(entry.seq, { state: "call_ended", callNumber, verified: verified.verdict.verified });
  }

  /**
   * What the seq does after the hire asked for a not-verified ending to be recorded. An ending is claimed (the seq
   * moves to `call_ended`, the worker is supplied) only once it is DURABLE — a verdict file with its ledger line:
   *  - recorded now                      -> `call_ended`, not verified;
   *  - `already_decided`                 -> the existing decision, taken only through `#savedDecision` (validated as
   *                                         `verifyCall` validates it; it may be verified); if that reader fails,
   *                                         the run stops with `call_decision_not_usable:<reason>`;
   *  - anything else — `verification_in_progress` (another verification holds the call's decision lock),
   *    `call_not_reserved`, `call_still_being_planned`, `verdict_ledger_line_missing`, `call_record_inconsistent`,
   *    `call_record_missing_or_modified`, a saved verdict that does not validate — nothing was recorded: the seq
   *    stays `planning`, the worker is supplied nothing, the hire is NOT marked ended, and this run stops with
   *    `call_ending_not_recorded:<answer>`. A later run resumes that call from its records; an answer that cannot heal
   *    by itself is reported again by every run, never passed off as an ending.
   */
  async #afterRecording(entry: SeqRecord, callNumber: number, recorded: { readonly ok: true } | { readonly ok: false; readonly reason: string }): Promise<SeqRecord | "stopping"> {
    if (recorded.ok) return this.#push(entry.seq, { state: "call_ended", callNumber, verified: false });
    if (recorded.reason !== "already_decided") return this.#notRecorded(callNumber, recorded.reason);
    return this.#takeDecision(entry, callNumber);
  }

  /** No ending of this call is durable: this run of the hire stops, resumable, and says why. */
  #notRecorded(callNumber: number, answer: string): "stopping" {
    this.#stopReason = `call_ending_not_recorded:${reasonCode(answer)}`;
    this.#log(`requester: call ${callNumber}: its ending could not be recorded (${reasonCode(answer)}); nothing is supplied for it and the hire stops here, resumable`);
    return "stopping";
  }

  /** The result of a run that stopped at a safe point: the requester is stopping, or an ending could not be recorded. */
  #stopped(): HireResult {
    return this.#stopReason === undefined ? STOPPING : { ok: false, reason: this.#stopReason };
  }

  /**
   * The supply payload of an ended call: the exact sanitized response for a verified call, a fixed line otherwise.
   * Built from the VALIDATED decision of the call (`#savedDecision`) and from nothing else; `undefined` when that
   * decision cannot be validated, or when the response on disk is not the one the validated verdict names — the run
   * then stops (`#stopReason` is set) and nothing is supplied.
   */
  async #endedPayload(base: { taskId: string; taskSecret: string; seq: number }, callNumber: number, verified: boolean): Promise<SupplyResultInput | undefined> {
    const verdict = await this.#savedDecision(callNumber);
    if (!verdict.ok) {
      this.#decisionUnusable(callNumber, verdict.reason);
      return undefined;
    }
    const response = verified && verdict.verified ? readBounded(path.join(callDirOf(this.#options.home, callNumber), "response.bin"), 64 * 1024) : undefined;
    // The bytes supplied (v1: as text; v2: as their digest) are the ones the validated verdict names, or nothing is.
    if (response !== undefined && verdict.responseSha256 !== responseSha256(response)) {
      this.#decisionUnusable(callNumber, "response_differs_from_verdict");
      return undefined;
    }
    if (this.#input.executor !== undefined) {
      // Supply v2 (worker-executor design 3.5, WR-5): the outcome and, for a verified call, the sha256 of the exact
      // bytes of `response.bin` as R's own decryption wrote them — the digest of the validated verdict. No text. The
      // worker gives its model its OWN copy of the response only when that copy has this digest.
      if (response !== undefined && verdict.responseSha256 !== undefined) {
        const payload = supplyPayloadV2(base, "verified", { callNumber, responseSha256: verdict.responseSha256 });
        if (parseSupplyResultInputV2(payload).ok) return payload;
      }
      return supplyPayloadV2(base, "not_verified", { callNumber });
    }
    if (response !== undefined) {
      const payload = supplyPayload(base, "verified", { callNumber, text: suppliedTextOf(response) });
      if (parseSupplyResultInput(payload).ok) return payload;
    }
    const reason = reasonCode(verified ? "response_missing" : verdict.reason);
    return supplyPayload(base, "not_verified", { callNumber, reason, text: fixedLine("not_verified", reason, callNumber) });
  }

  async #collectResult(): Promise<HireResult> {
    if (this.#hireSeqs !== undefined) return this.#collectDelegatedResult();
    const worker = this.#record.worker as EnsWorker;
    let result: WorkerResult | undefined;
    const until = this.#now() + (this.#options.idleTimeoutMs ?? 180_000);
    while (result === undefined) {
      if (this.#stopping()) return STOPPING;
      let raw: unknown;
      try {
        raw = await this.#deps.worker.getResult({ taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret });
      } catch {
        return this.#end("worker_gone");
      }
      const parsed = parseWorkerResult(raw);
      if (parsed.ok) {
        result = parsed.value;
        break;
      }
      // `{ kind: "waiting", retryAfterMs }` until the worker is done (lane W); anything else is not a result.
      if (!isRecord(raw) || raw["kind"] !== "waiting" || this.#now() >= until) return this.#end(this.#now() >= until ? "idle_timeout" : "worker_gone");
      const retry = typeof raw["retryAfterMs"] === "number" && Number.isFinite(raw["retryAfterMs"]) ? raw["retryAfterMs"] : 1_000;
      await this.#sleep(Math.max(250, Math.min(retry, 5_000)));
    }
    // 7.2: recompute every digest from R's own hire record; never trust W's `signer` field.
    let valid = false;
    let reason: string | undefined;
    if (result.taskId !== this.#input.task.taskId) reason = "answer_signature_invalid";
    else if (this.#input.executor !== undefined) {
      // Worker-executor mode, the v2 answer (design 3.5, WR-5): text 7.2 with the v2 first line over the digest of
      // the v2 acceptance R verified, the answer, the claims and R's OWN supplied rows
      // `[seq, outcome, callNumber|null, responseSha256|null]`, signed by the resolved address. The digest of a
      // verified row is recomputed from the bytes R decrypted for that call, never copied from the record.
      try {
        let consistent = true;
        const rows = [...this.#record.supplied]
          .sort((a, b) => a.seq - b.seq)
          .map((item) => {
            const stored = (item as { readonly responseSha256?: unknown }).responseSha256;
            let digest: string | null = null;
            if (item.outcome === "verified") {
              const response = item.callNumber === undefined ? undefined : readBounded(path.join(callDirOf(this.#options.home, item.callNumber), "response.bin"), 64 * 1024);
              if (response === undefined || stored !== responseSha256(response)) consistent = false;
              else digest = stored;
            } else if (stored !== undefined) consistent = false;
            return [item.seq, item.outcome, item.callNumber ?? null, digest] as const;
          });
        if (!consistent) reason = "supplied_results_differ";
        else {
          const text = answerTextV2({ acceptanceSha256: acceptanceSha256V2(this.#record.acceptance!.text), taskId: result.taskId, answerSha256: answerSha256(result.answer), claimsSha256: claimsSha256(result.claims), suppliedSha256: suppliedRowsSha256V2(rows) });
          valid = isChecksumAddress(worker.address) && (await recoverTextSigner(text, result.signature)) === worker.address;
          if (!valid) reason = "answer_signature_invalid";
        }
      } catch {
        valid = false;
        reason = "answer_signature_invalid";
      }
    } else {
      try {
        // The transcript is rebuilt from the stored TEXTS: each digest is recomputed, never copied.
        let consistent = true;
        const supplied = this.#record.supplied.map((item) => {
          if (item.text === undefined || item.textSha256 !== sha256Hex(item.text)) consistent = false;
          return suppliedEntryOf({ taskId: result.taskId, taskSecret: "", seq: item.seq, outcome: item.outcome as SupplyResultInput["outcome"], ...(item.callNumber === undefined ? {} : { callNumber: item.callNumber }), ...(item.text === undefined ? {} : { text: item.text, textSha256: sha256Hex(item.text) }) });
        });
        // 7.2 / K-6: rebuilt over the acceptance text R verified, R's own transcript, and the resolved address.
        const check = await this.#signatures.answer(acceptanceText(this.#input.hire, this.#input.task as TaskBody), result, supplied, worker.address);
        valid = consistent && check.valid;
        if (!consistent) reason = "supplied_results_differ";
        else if (!valid) reason = "answer_signature_invalid";
      } catch {
        reason = "answer_signature_invalid";
      }
    }
    this.#record = {
      ...this.#record,
      result: { answerSha256: answerSha256(result.answer), claimsSha256: claimsSha256(result.claims), signature: result.signature, valid, ...(reason === undefined ? {} : { reason }) },
    };
    this.#save();
    writePrivateJson(path.join(this.#options.home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: result.taskId, answer: result.answer, claims: result.claims });
    return this.#end("done");
  }

  /**
   * The signed result in delegated mode (DH-9): the 7.2 text with the delegated claims and supplied digests (equal to
   * witness.ts's when there are no child rows), rebuilt from R's own records (call seqs from the hire record, hire
   * seqs from `hire-seqs.json`), signed by the resolved address. `worker-answer.json` and `delegated-answer.json`
   * both keep the whole answer with every claim (a claim citing a child call keeps its `childTaskId`); the delegated
   * task verdict and the delegated audit read `worker-answer.json`.
   */
  async #collectDelegatedResult(): Promise<HireResult> {
    const worker = this.#record.worker as EnsWorker;
    let result: DelegatedWorkerResult | undefined;
    const until = this.#now() + (this.#options.idleTimeoutMs ?? 180_000);
    while (result === undefined) {
      if (this.#stopping()) return STOPPING;
      let raw: unknown;
      try {
        raw = await this.#deps.worker.getResult({ taskId: this.#input.task.taskId, taskSecret: this.#input.taskSecret });
      } catch {
        return this.#end("worker_gone");
      }
      const parsed = parseDelegatedWorkerResult(raw);
      if (parsed.ok) {
        result = parsed.value;
        break;
      }
      if (!isRecord(raw) || raw["kind"] !== "waiting" || this.#now() >= until) return this.#end(this.#now() >= until ? "idle_timeout" : "worker_gone");
      const retry = typeof raw["retryAfterMs"] === "number" && Number.isFinite(raw["retryAfterMs"]) ? raw["retryAfterMs"] : 1_000;
      await this.#sleep(Math.max(250, Math.min(retry, 5_000)));
    }
    let valid = false;
    let reason: string | undefined;
    let claimsDigest = "";
    try {
      claimsDigest = delegatedClaimsSha256(result.claims);
    } catch {
      reason = "answer_signature_invalid";
    }
    if (reason === undefined && result.taskId !== this.#input.task.taskId) reason = "answer_signature_invalid";
    // A claim may cite only a child of THIS task (a child, which may not hire, cites none).
    const ownChildren = new Set(this.#hireSeqs!.records.seqs.flatMap((entry) => entry.history.flatMap((state) => (state.state === "bound" ? [state.childTaskId] : []))));
    if (reason === undefined && result.claims.some((claim) => claim.childTaskId !== undefined && !ownChildren.has(claim.childTaskId))) reason = "claim_child_unknown";
    if (reason === undefined) {
      try {
        const supplied = delegatedSuppliedOf(this.#record, this.#hireSeqs!.records);
        // Lane W's verifier (packages/identity/src/delegated-sign.ts): the delegated 7.2 text rebuilt from the
        // acceptance text R verified, the result's answer and claims and R's OWN supplied rows; the signer must be
        // the resolved address.
        const check = await this.#signatures.delegatedAnswer(acceptanceText(this.#input.hire, this.#input.task as TaskBody), result, supplied.entries, worker.address);
        valid = supplied.consistent && check.valid;
        if (!supplied.consistent) reason = "supplied_results_differ";
        else if (!valid) reason = "answer_signature_invalid";
      } catch {
        reason = "answer_signature_invalid";
      }
    }
    this.#record = {
      ...this.#record,
      result: { answerSha256: answerSha256(result.answer), claimsSha256: claimsDigest === "" ? claimsSha256([]) : claimsDigest, signature: result.signature, valid, ...(reason === undefined ? {} : { reason }) },
    };
    this.#save();
    // The whole answer, with every claim (a claim citing a child call keeps its `childTaskId`): the delegated task
    // verdict (`decideDelegatedTaskVerdict`) checks such a claim against R's own record of that child call, and the
    // delegated audit recomputes the claims digest from this file. `delegated-answer.json` keeps the same claims.
    const claims = result.claims.map((claim) => ({ text: claim.text, callNumber: claim.callNumber, quote: claim.quote, ...(claim.childTaskId === undefined ? {} : { childTaskId: claim.childTaskId }) }));
    writePrivateJson(path.join(this.#options.home, "delegated-answer.json"), { version: "subetha-delegated-answer-v1", taskId: result.taskId, answer: result.answer, claims });
    writePrivateJson(path.join(this.#options.home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: result.taskId, answer: result.answer, claims });
    return this.#end("done");
  }

  #end(why: HireEnd): HireResult {
    if (this.#input !== undefined) this.#saveInput({ ended: why });
    return this.#finish(why);
  }

  /** 5. The task verdict (unchanged rules) plus the worker section; saved as `task-verdict.json`. */
  #finish(why: HireEnd): HireResult {
    const home = this.#options.home;
    const mandate = loadMandate(home);
    if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
    const ledger = readLedger(path.join(home, "ledger.jsonl"));
    const answerRaw = readJson(path.join(home, "worker-answer.json"), 64 * 1024);
    const answer = isRecord(answerRaw) && answerRaw["version"] === AGENT_ANSWER_VERSION ? (answerRaw as unknown as Parameters<typeof decideTaskVerdict>[0]["answer"]) : undefined;
    const record = this.#record;
    // The task's mode decides which lines the task verdict's `nonClaims` add: the witness lines, or the lines of the
    // requester-executor or worker-executor mode — those two worded for the release's body-privacy state by
    // `decideTaskVerdict` itself (WM-7, WD-7). The mode is the hire's own: fixed at creation for worker-executor,
    // else the kind of the hire's transport.
    const kind = this.#input?.executor !== undefined ? "worker-executor" : this.#transport.kind;
    const witness =
      kind === "local"
        ? undefined
        : { ensWorker: record.worker.kind === "ens", ...(this.#deps.commonOperator === true ? { commonOperator: true } : {}), ...(kind === "requester-executor" || kind === "worker-executor" ? { mode: kind } : {}) };
    const input = { mandate, ledger, calls: recordedCalls(home, ledger), ...(answer === undefined ? {} : { answer }), ...(witness === undefined ? {} : { witness }) };
    // A delegated root (depth 0): the unchanged rules over every claim (one citing `(childTaskId, callNumber)` is
    // checked against R's own record of that child call) plus the child section (DH-11). A child, and the default
    // path, keep today's verdict.
    const base = this.#input?.delegated?.depth === 0 ? decideDelegatedTaskVerdict({ ...input, rootHome: home }) : decideTaskVerdict(input);
    const worker: TaskVerdictWorker =
      record.worker.kind === "ens"
        ? {
            ensName: record.worker.ensName,
            address: record.worker.address,
            block: record.worker.blockNumber,
            acceptanceValid: record.acceptance?.valid === true,
            answerSignatureValid: record.result?.valid === true,
            ...(why !== "done" ? { reason: why } : record.result?.reason === undefined ? {} : { reason: record.result.reason }),
          }
        : { ensName: "", address: "", block: "0", acceptanceValid: false, answerSignatureValid: false, reason: "not_an_ens_worker" };
    const verdict = { ...base, worker };
    writePrivateJson(path.join(home, "task-verdict.json"), verdict);
    return { ok: true, ended: why, record, verdict };
  }
}

/**
 * DB-1 / DB-7 at open, before anything is resumed or sent: every per-home reservation of a node has its tree line with
 * the same identity (and a seq that planned that call number), and every tree reservation of the node has its
 * per-home line, except one whose seq is still `planning` that call number (DB-7 b, decided when that seq is resumed).
 * Anything else stops R.
 */
export function reconcileNode(tree: BudgetTree, taskId: string, home: string, record: HireRecord | undefined): void {
  const ledger = readLedger(path.join(home, "ledger.jsonl"));
  const mine = [...tree.state.reservations.values()].filter((reservation) => reservation.path[reservation.path.length - 1] === taskId);
  const seqs = record?.seqs ?? [];
  for (const line of ledger) {
    if (line.type !== "call_reserved") continue;
    const journaled = mine.find((reservation) => reservation.callNumber === line.callNumber);
    if (journaled === undefined) throw new TreeCorruptError("call_reserved_without_tree_line");
    if (journaled.orderId !== line.orderId || journaled.quoteId !== line.quoteId || journaled.paymentId !== line.paymentId || journaled.intentSha256 !== line.intentSha256 || journaled.total !== line.total) throw new TreeCorruptError("tree_reservation_differs");
    const seq = seqs.find((entry) => entry.seq === journaled.seq);
    if (seq === undefined || !seq.history.some((state) => state.state === "planning" && state.callNumber === line.callNumber)) throw new TreeCorruptError("tree_reservation_seq_differs");
  }
  for (const journaled of mine) {
    if (ledger.some((line) => line.type === "call_reserved" && line.callNumber === journaled.callNumber)) continue;
    const seq = seqs.find((entry) => entry.seq === journaled.seq);
    const state = seq === undefined ? undefined : seq.history[seq.history.length - 1]!;
    if (state === undefined || state.state !== "planning" || state.callNumber !== journaled.callNumber) throw new TreeCorruptError("tree_reservation_without_call_reserved");
  }
}

/** Runs or resumes the hire in `options.home` (one data directory per hire). */
export async function hireWorker(deps: HireDeps, options: HireOptions): Promise<HireResult> {
  return new Hire(deps, options).run();
}

/**
 * The worker service's MCP tools over Streamable HTTP (lane W, `agents/worker-service/src/mcp.ts`): results are JSON
 * in `content[0].text`; errors are `{ error }` with `isError` and are returned as data (the orchestrator reads the
 * code). The MCP SDK transport's `fetch` is lane W's pinned transport (`pinnedFetch(pin)` from
 * `packages/identity/src/safe-fetch.ts`): initialization and every later exchange connect only to the pinned address
 * recorded in the hire record (no re-resolution, no redirects, bounded bodies, TLS validated for the hostname).
 * `fetchOptions` is the pinned transport's options (tests only: a loopback port and a throwaway trust anchor).
 */
export async function mcpWorkerClient(endpoint: string, pin: PinnedHost, fetchOptions: PinnedFetchOptions = {}): Promise<WorkerClient & { close(): Promise<void> }> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const url = new URL(endpoint);
  // The pinned transport refuses any other port than its allowed one (443 unless a test sets it).
  if (fetchOptions.port !== undefined && fetchOptions.port !== 443) url.port = String(fetchOptions.port);
  const client = new Client({ name: "subetha-proof-of-call-requester", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { fetch: pinnedFetch(pin, fetchOptions) as typeof fetch }));
  /** The RAW text of a tool's result: what the worker sent, before any parsing. */
  const raw = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[] };
    const text = result.content?.[0]?.type === "text" ? result.content[0].text : undefined;
    if (text === undefined) throw new Error("worker answered without a text result");
    return text;
  };
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => JSON.parse(await raw(name, args)) as unknown;
  return {
    // The `delegated` member only when R set it (delegated mode, DH-2), the `executor` member only when R set it
    // (worker-executor mode, whose task body is v2); the default arguments are unchanged.
    acceptTask: (input) => {
      const delegated = (input as AcceptTaskInput & { readonly delegated?: DelegatedTerms }).delegated;
      const executor = (input as AcceptTaskInput & { readonly executor?: AcceptTaskInputV2["executor"] }).executor;
      return call("accept_task", { hire: input.hire, task: input.task, taskSecret: input.taskSecret, ...(delegated === undefined ? {} : { delegated }), ...(executor === undefined ? {} : { executor }) });
    },
    nextAction: (input) => call("next_action", { taskId: input.taskId, taskSecret: input.taskSecret }),
    supplyResult: (input) => call("supply_result", { ...input }),
    getResult: (input) => call("get_result", { taskId: input.taskId, taskSecret: input.taskSecret }),
    // Worker-executor mode: the three execution tools, whose answers the protocol's bounded readers parse.
    callRaw: (tool, args) => raw(tool, { ...args }),
    close: () => client.close(),
  };
}

/**
 * Whether a home holds a hire that a later run would continue (`poc serve` resumes these at start, DS-2): one that has
 * not ended, or one that ended `worker_gone` without a worker result (the same exception as `Hire.#run`: W may only
 * have been unreachable).
 */
export function unfinishedHire(home: string): boolean {
  if (!existsSync(hireFile(home))) return false;
  const input = readHireInput(home);
  if (input === undefined) return false;
  if (input.ended === undefined) return true;
  return input.ended === "worker_gone" && readHire(home)?.result === undefined;
}

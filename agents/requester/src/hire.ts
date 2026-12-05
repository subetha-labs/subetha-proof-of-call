import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";

import { pinnedFetch, type PinnedFetchOptions, type PinnedHost } from "../../../packages/identity/src/safe-fetch.js";
import { verifyDelegatedAnswer } from "../../../packages/identity/src/delegated-sign.js";
import { verifyAcceptance, verifyAnswer } from "../../../packages/identity/src/sign.js";
import {
  acceptanceText,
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
  taskNonClaims,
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
import { childHomeOf, TreeCorruptError, type BudgetTree } from "./budget-tree.js";
import { delegatedSuppliedOf, HireSeqs, type ChildPorts, type HireSeqEnd } from "./child-runner.js";
import { appendLedger, readLedger } from "./ledger.js";
import { callDirOf, loadMandate, planCall, resumeCall, type CallRecord } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import { decideDelegatedTaskVerdict } from "./child-verdict.js";
import { decideTaskVerdict, recordedCalls } from "./task-verdict.js";
import type { RequesterTransport } from "./transport-local.js";
import { modeNonClaims } from "./verdict.js";
import { recordUnverified, recordUnverifiedThenCleanUp, verifyCall } from "./verify.js";

/**
 * Witness design 6.2: the hire orchestrator for a remote (ENS-named) worker. It replaces `serve-task`'s file loop for
 * such workers; local workers keep `serve-task`. Calls run strictly one at a time. Every step that matters is
 * persisted (fsync) BEFORE the network call it guards, so a crash resumes from the record and never buys twice:
 * a seq is `received` before anything else, `planning` before `planCall` can reserve or sign, `supplying` (with the
 * whole payload) before `supply_result`.
 */

/** The worker's MCP tools (design 9). Lane W's service implements them; `mcpWorkerClient` speaks to it. */
export interface WorkerClient {
  acceptTask(input: AcceptTaskInput): Promise<unknown>;
  nextAction(input: { readonly taskId: string; readonly taskSecret: string }): Promise<unknown>;
  supplyResult(input: SupplyResultInput): Promise<unknown>;
  getResult(input: { readonly taskId: string; readonly taskSecret: string }): Promise<unknown>;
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
  | "supply_conflict";

export type HireResult =
  | { readonly ok: true; readonly ended: HireEnd; readonly record: HireRecord; readonly verdict?: TaskVerdict & { readonly worker: TaskVerdictWorker } }
  | { readonly ok: false; readonly reason: string };

/** R's private hire state beyond `HireRecord`: the exact binding, task body and secret it sent (0600). */
interface HireInput {
  readonly version: "subetha-hire-input-v1";
  readonly hire: HireBinding;
  readonly task: TaskBody;
  readonly taskSecret: string;
  readonly apis: readonly HireApi[];
  /** Requests that consumed the counter (new seqs and out-of-order ones). */
  readonly requests: number;
  readonly ended?: HireEnd;
  /** Delegated mode: the terms sent with `accept_task` (fixed for the hire). */
  readonly delegated?: DelegatedTerms;
}

/** The requester is stopping: the hire stops at a safe point and stays resumable (not marked ended). */
const STOPPING: HireResult = { ok: false, reason: "requester_stopping" };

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

export class Hire {
  readonly #deps: HireDeps;
  readonly #options: HireOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: (size: number) => Uint8Array;
  readonly #log: (line: string) => void;
  readonly #signatures: { readonly acceptance: typeof verifyAcceptance; readonly answer: typeof verifyAnswer; readonly delegatedAnswer: typeof verifyDelegatedAnswer };
  #record!: HireRecord;
  #input!: HireInput;
  /** Delegated mode: this task's hire seqs (`hire-seqs.json`) and its node of the tree. */
  #hireSeqs: HireSeqs | undefined;

  constructor(deps: HireDeps, options: HireOptions) {
    this.#deps = deps;
    this.#options = options;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
    this.#log = deps.log ?? (() => undefined);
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
  #interrupted(entry: SeqRecord, callNumber: number): SeqRecord {
    const home = this.#options.home;
    const journaled = treeReservationOf(this.#options.delegation!.tree.state, this.#input.task.taskId, entry.seq)!;
    const call = readJson(path.join(callDirOf(home, callNumber), "call.json")) as CallRecord | undefined;
    if (!isRecord(call) || call.version !== "subetha-call-v1" || call.callNumber !== callNumber || call.orderId !== journaled.orderId || call.quoteId !== journaled.quoteId || call.paymentId !== journaled.paymentId || call.intentSha256 !== journaled.intentSha256 || call.amounts.total !== journaled.total) {
      throw new TreeCorruptError("tree_reservation_without_call_record");
    }
    const ledgerFile = path.join(home, "ledger.jsonl");
    // The marker first: a crash anywhere in this repair is completed the same way on the next resume (idempotent).
    const marker = path.join(callDirOf(home, callNumber), INTERRUPTED_FILE);
    if (!existsSync(marker)) writePrivateJson(marker, { version: "subetha-reservation-interrupted-v1", seq: entry.seq, callNumber, orderId: call.orderId });
    const lines = readLedger(ledgerFile).filter((line) => "callNumber" in line && line.callNumber === callNumber);
    if (!lines.some((line) => line.type === "call_reserved")) appendLedger(ledgerFile, { type: "call_reserved", callNumber, orderId: call.orderId, intentSha256: call.intentSha256, quoteId: call.quoteId, paymentId: call.paymentId, total: call.amounts.total, upstream: call.amounts.upstream, routerFee: call.amounts.routerFee }, this.#now);
    if (lines.some((line) => line.type === "call_signed")) throw new TreeCorruptError("interrupted_call_was_signed");
    if (!lines.some((line) => line.type === "call_purchase")) appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed", reason: "reservation_interrupted" }, this.#now);
    if (!lines.some((line) => line.type === "call_verdict")) recordUnverified({ home, callNumber }, "reservation_interrupted", this.#now);
    this.#log(`requester: call ${callNumber} was journaled but never reserved: not signed, stays charged (reservation_interrupted)`);
    return this.#push(entry.seq, { state: "refused", reason: "failed:reservation_interrupted" });
  }

  /** Runs (or resumes) the hire to its end. */
  async run(): Promise<HireResult> {
    const mandate = loadMandate(this.#options.home);
    if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
    privateDir(this.#options.home);
    const lockFile = path.join(this.#options.home, "hire.lock");
    let lockFd: number;
    try {
      lockFd = openSync(lockFile, "wx", 0o600);
    } catch {
      return { ok: false, reason: "hire_in_progress" };
    }
    try {
      return await this.#run(mandate);
    } finally {
      closeSync(lockFd);
      try {
        unlinkSync(lockFile);
      } catch {
        // Reported by the next run.
      }
    }
  }

  async #run(mandate: NonNullable<ReturnType<typeof loadMandate>>): Promise<HireResult> {
    const home = this.#options.home;
    const existing = readHire(home);
    const existingInput = readHireInput(home);
    if (existing !== undefined && existingInput !== undefined) {
      this.#record = existing;
      this.#input = existingInput;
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
    // Delegated mode is fixed at creation: a resumed hire keeps the mode (and terms) it was created with.
    if ((this.#input.delegated === undefined) !== (this.#options.delegation === undefined)) return { ok: false, reason: "delegated_mode_differs" };
    // Delegated mode: the tree is opened and every home reconciled (DB-7) before anything else, ended hires included.
    if (this.#options.delegation !== undefined) this.#openTree(mandate, this.#options.delegation);
    // An ended hire is final, with or without a worker result (e.g. `idle_timeout`, `mandate_expired`): a later run
    // only re-decides its verdict from the records and never re-enters the request loop (no new call is planned).
    // The one exception is `worker_gone` without a result: W may only have been unreachable, so a later run resumes
    // the seq state machine (a persisted supply is re-sent byte for byte; design 6.2 resume table), still under the
    // mandate's caps and expiry.
    if (this.#input.ended !== undefined && (this.#record.result !== undefined || this.#input.ended !== "worker_gone")) return this.#finish(this.#input.ended);
    const worker = this.#record.worker;
    if (worker.kind !== "ens") return { ok: false, reason: "not_an_ens_worker" };

    // 2. Acceptance, verified against the RESOLVED address (never a signer field sent by W).
    if (this.#record.acceptance === undefined) {
      if (this.#stopping()) return STOPPING;
      let output: unknown;
      try {
        // DH-2: the delegated terms only in delegated mode; the default input is byte-for-byte today's.
        output = await this.#deps.worker.acceptTask({ hire: this.#input.hire, task: this.#input.task, taskSecret: this.#input.taskSecret, ...(this.#input.delegated === undefined ? {} : { delegated: this.#input.delegated }) } as AcceptTaskInput);
      } catch {
        return this.#end("worker_gone");
      }
      const parsed = parseAcceptTaskOutput(output);
      const text = acceptanceText(this.#input.hire, this.#input.task);
      // 7.1 / K-3: the text is rebuilt from R's own binding and task, the signer must be the address resolved from
      // ENS (recorded in the hire record), and an acceptance received after its binding expired authenticates
      // nothing: nothing is planned or paid. (Only a newly received acceptance is judged here; a persisted valid one
      // keeps paid calls recoverable.)
      const signature = parsed.ok && parsed.value.accepted ? parsed.value.signature : "";
      const check = parsed.ok && parsed.value.accepted ? await this.#signatures.acceptance(this.#input.hire, this.#input.task, signature, worker.address, this.#now()) : undefined;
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
      if (continued === "stopping") return STOPPING;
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
      const action = delegated ? parseDelegatedNextAction(raw) : parseNextAction(raw);
      if (!action.ok) return this.#end("worker_gone");
      if (action.value.kind === "done") break;
      if (action.value.kind === "waiting") {
        if (this.#now() - lastActivity >= idleTimeoutMs) return this.#end("idle_timeout");
        await this.#sleep(Math.max(250, Math.min(action.value.retryAfterMs, idleTimeoutMs)));
        continue;
      }
      lastActivity = this.#now();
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
        if (continued === "stopping") return STOPPING;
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
        if (continued === "stopping") return STOPPING;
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
      if (continued === "stopping") return STOPPING;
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
          entry = this.#push(entry.seq, { state: "supplying", payload: supplyPayload(base, outcome, { reason, text: fixedLine(outcome, reason) }) });
          break;
        }
        case "call_ended": {
          entry = this.#push(entry.seq, { state: "supplying", payload: this.#endedPayload(base, state.callNumber, state.verified) });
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
          this.#record = {
            ...this.#record,
            supplied: [...this.#record.supplied.filter((item) => item.seq !== payload.seq), { seq: payload.seq, outcome: payload.outcome, ...(payload.callNumber === undefined ? {} : { callNumber: payload.callNumber }), ...(payload.text === undefined ? {} : { text: payload.text }), ...(payload.textSha256 === undefined ? {} : { textSha256: payload.textSha256 }) }].sort((a, b) => a.seq - b.seq),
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
    const deps = { router: this.#deps.router, lab: this.#deps.lab, transport: this.#deps.transport, now: this.#now, log: this.#log };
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
      if (this.#deps.beforeCall !== undefined) await this.#deps.beforeCall();
      if (this.#stopping()) return "stopping";
      // The planner asserts the number under its own lock, before reserving or signing anything.
      const planned = await planCall({ ...deps, randomBytes: this.#random }, { home, handoffDir: this.#options.handoffDir, target: api.target, trust: this.#options.trust, expectCallNumber: callNumber, ...(treeReserve === undefined ? {} : { treeReserve }) });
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
        await recordUnverifiedThenCleanUp(this.#deps.transport, { home, callNumber }, reasonCode(`${planned.stage}:${planned.reason}`), this.#now);
        return this.#push(entry.seq, { state: "call_ended", callNumber, verified: false });
      }
      return this.#verified(entry, callNumber);
    }
    // A ledger line exists for this call: resume that call only (6.1 table), then verify.
    const resumed = await resumeCall({ ...deps, randomBytes: this.#random }, { home, handoffDir: this.#options.handoffDir, callNumber });
    if (resumed.action === "error") return "internal_mismatch";
    if (resumed.action === "ended") await recordUnverifiedThenCleanUp(this.#deps.transport, { home, callNumber }, reasonCode(resumed.reason), this.#now);
    if (resumed.action === "verify") return this.#verified(entry, callNumber);
    return this.#push(entry.seq, { state: "call_ended", callNumber, verified: this.#verdictOf(callNumber).verified });
  }

  async #verified(entry: SeqRecord, callNumber: number): Promise<SeqRecord> {
    const verified = await verifyCall({ router: this.#deps.router, lab: this.#deps.lab, transport: this.#deps.transport, now: this.#now, sleep: this.#sleep, log: this.#log }, { home: this.#options.home, handoffDir: this.#options.handoffDir, callNumber });
    if (!verified.ok) await recordUnverifiedThenCleanUp(this.#deps.transport, { home: this.#options.home, callNumber }, reasonCode(verified.reason), this.#now);
    return this.#push(entry.seq, { state: "call_ended", callNumber, verified: verified.ok && verified.verdict.verified });
  }

  #verdictOf(callNumber: number): { verified: boolean; reason: string } {
    const verdict = readJson(path.join(callDirOf(this.#options.home, callNumber), "verdict.json"));
    if (!isRecord(verdict) || verdict["callNumber"] !== callNumber) return { verified: false, reason: "no_verdict" };
    return { verified: verdict["verified"] === true && verdict["unverifiedReason"] === null, reason: typeof verdict["unverifiedReason"] === "string" ? verdict["unverifiedReason"] : "not_verified" };
  }

  /** The supply payload of an ended call: the exact sanitized response for a verified call, a fixed line otherwise. */
  #endedPayload(base: { taskId: string; taskSecret: string; seq: number }, callNumber: number, verified: boolean): SupplyResultInput {
    const verdict = this.#verdictOf(callNumber);
    const response = verified && verdict.verified ? readBounded(path.join(callDirOf(this.#options.home, callNumber), "response.bin"), 64 * 1024) : undefined;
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
    else {
      try {
        // The transcript is rebuilt from the stored TEXTS: each digest is recomputed, never copied.
        let consistent = true;
        const supplied = this.#record.supplied.map((item) => {
          if (item.text === undefined || item.textSha256 !== sha256Hex(item.text)) consistent = false;
          return suppliedEntryOf({ taskId: result.taskId, taskSecret: "", seq: item.seq, outcome: item.outcome as SupplyResultInput["outcome"], ...(item.callNumber === undefined ? {} : { callNumber: item.callNumber }), ...(item.text === undefined ? {} : { text: item.text, textSha256: sha256Hex(item.text) }) });
        });
        // 7.2 / K-6: rebuilt over the acceptance text R verified, R's own transcript, and the resolved address.
        const check = await this.#signatures.answer(acceptanceText(this.#input.hire, this.#input.task), result, supplied, worker.address);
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
        const check = await this.#signatures.delegatedAnswer(acceptanceText(this.#input.hire, this.#input.task), result, supplied.entries, worker.address);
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
    // The task's mode decides which lines `taskNonClaims` adds: the witness lines, or the requester-executor lines.
    const kind = this.#deps.transport.kind;
    const witness = kind === "local" ? undefined : { ensWorker: record.worker.kind === "ens", ...(this.#deps.commonOperator === true ? { commonOperator: true } : {}), ...(kind === "requester-executor" ? { mode: "requester-executor" as const } : {}) };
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
    // The two modes whose non-claims speak of body privacy (WM-7, WD-7): the task verdict states the lines of the
    // task's mode worded for the release's body-privacy state (`modeNonClaims`), with the same ENS and
    // common-operator lines — for requester-executor in place of the unconditional line the call above added, for
    // worker-executor (design 11.2) in place of the witness lines it added for a mode it does not know.
    const modeLines = modeNonClaims(kind);
    const nonClaims = witness !== undefined && modeLines !== undefined && (kind === "worker-executor" || kind === "requester-executor") ? { nonClaims: taskNonClaims({ ...witness, mode: kind, modeLines }) } : {};
    const verdict = { ...base, ...nonClaims, worker };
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
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const result = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[] };
    const text = result.content?.[0]?.type === "text" ? result.content[0].text : undefined;
    if (text === undefined) throw new Error("worker answered without a text result");
    return JSON.parse(text) as unknown;
  };
  return {
    // The `delegated` member only when R set it (delegated mode, DH-2); the default arguments are unchanged.
    acceptTask: (input) => {
      const delegated = (input as AcceptTaskInput & { readonly delegated?: DelegatedTerms }).delegated;
      return call("accept_task", { hire: input.hire, task: input.task, taskSecret: input.taskSecret, ...(delegated === undefined ? {} : { delegated }) });
    },
    nextAction: (input) => call("next_action", { taskId: input.taskId, taskSecret: input.taskSecret }),
    supplyResult: (input) => call("supply_result", { ...input }),
    getResult: (input) => call("get_result", { taskId: input.taskId, taskSecret: input.taskSecret }),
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

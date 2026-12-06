/**
 * Nested hire (specs/delegated-d.md DH-3..DH-11, lane R1): what R does with a worker's `hire` action.
 *
 * One `HireSeqs` per task home handles that task's hire seqs (`hire-seqs.json`). Each state is persisted before the
 * step it names (spec 3.4): `received` → `refused` | `bound` → `child_started` → `child_ended` → `supplying` (the
 * whole payload) → `supplied`. The journal decision (`child_bound` / `child_refused`) is appended before any network
 * call for that seq, ENS resolution included (DH-4).
 *
 * Children run depth-first INSIDE the parent's hire (the parent's request loop awaits its child): there is no queue
 * between them, so a child can never wait behind its parent (DH-10). At most one child runs at a time per root.
 *
 * Every paid call of a child goes through the unchanged `planCall` + transport + verification under the child task id
 * in the child's own home (`<root home>/children/<childTaskId>/`), with the child's mandate and the tree check of
 * `[root, child]` (DH-7, DB-2).
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  canonicalJson,
  childMandateOf,
  childMandateSha256,
  childResultSha256,
  DELEGATED_TERMS_VERSION,
  delegatedSuppliedSha256,
  hireActionSha256,
  MANDATE_VERSION,
  parseChildMandate,
  parseChildResult,
  parseDelegatedSupplyInput,
  sha256Hex,
  suppliedTextOf,
  type AllowedApi,
  type ChildCallSummary,
  type ChildMandate,
  type ChildResult,
  type DelegatedSuppliedEntry,
  type DelegatedSupplyInput,
  type DelegatedTerms,
  type HireAction,
  type HireRecord,
  type HireSeqHistoryState,
  type HireSeqRecords,
  type Mandate,
  type SupplyResultInput,
  type TreeNode,
} from "../../../packages/protocol/src/index.js";
import { privateDir, readBounded, readJson, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { testPausePoint } from "../../../packages/runtime/src/test-pause.js";
import { childHomeOf, readHireSeqs, TreeCorruptError, writeHireSeqs, type BudgetTree } from "./budget-tree.js";
import type { EnsWorker, HireApi, HireDelegation, HireResult } from "./hire.js";
import { appendLedger, readLedger } from "./ledger.js";
import { callDirOf, loadMandate } from "./plan-call.js";

// ---------------------------------------------------------------------------------------------------------------
// The execution mode of a task home (`<home>/mode.json`; requester-executor design 7, requirement E-9)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Who runs the TLS session and the proof of a task's paid calls: SubEtha's executor on the witness host, or the
 * requester's own machine. What the user chooses; not the transport kind a call record stores (`witness-executor` is
 * kind `witness`, `requester-executor` is kind `requester-executor`).
 */
export type ExecutionMode = "witness-executor" | "requester-executor";
export const EXECUTION_MODES: readonly ExecutionMode[] = Object.freeze(["witness-executor", "requester-executor"]);
export const TASK_MODE_VERSION = "subetha-task-mode-v1";
export const TASK_MODE_FILE = "mode.json";

/**
 * What a home says about its mode. `absent`: no such file (a home created before the mode was recorded, or by a
 * requester that has no mode: it is `witness-executor` for the toolkit). `unreadable`: something is at that name that
 * is not exactly a mode record; it is never read as either mode.
 */
export type TaskModeRead = { readonly state: "absent" } | { readonly state: "recorded"; readonly mode: ExecutionMode } | { readonly state: "unreadable" };

export function readTaskMode(home: string, afterFound?: () => void): TaskModeRead {
  const file = path.join(home, TASK_MODE_FILE);
  // `absent` only when the first look says so (ENOENT). Once something was found at that name, every failure to read
  // it (no permission, gone again, not a file) is `unreadable`: it never throws and never turns into `absent`.
  try {
    lstatSync(file);
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
  let raw: unknown;
  try {
    // `afterFound` is for tests (called between the first look and the read).
    afterFound?.();
    raw = readJson(file, 4096);
  } catch {
    return { state: "unreadable" };
  }
  if (!isRecord(raw) || Object.keys(raw).length !== 2 || raw["version"] !== TASK_MODE_VERSION) return { state: "unreadable" };
  const mode = raw["mode"];
  return mode === "witness-executor" || mode === "requester-executor" ? { state: "recorded", mode } : { state: "unreadable" };
}

/**
 * Records a home's mode (0600, fsynced) when the home has none. An existing file is never rewritten, whatever it
 * holds: the mode of a task is fixed when the task is created. Returns what the home says afterwards.
 */
export function writeTaskModeOnce(home: string, mode: ExecutionMode): TaskModeRead {
  if (readTaskMode(home).state === "absent") writePrivateJson(path.join(home, TASK_MODE_FILE), { version: TASK_MODE_VERSION, mode });
  return readTaskMode(home);
}

/** How R runs a child: the ENS resolution and the child's hire (hire-ens's seam in production, doubles in tests). */
export interface ChildPorts {
  /** Resolves the child's name afresh and pins its endpoint (nothing written, nothing but DNS contacted). */
  resolve(name: string): Promise<{ readonly ok: true; readonly worker: EnsWorker } | { readonly ok: false; readonly reason: string }>;
  /** Runs (or resumes) the child's hire in `run.home` with the snapshot resolved for it, to its end. */
  run(run: ChildRun): Promise<HireResult>;
}

export interface ChildRun {
  readonly home: string;
  readonly handoffDir: string;
  readonly worker: EnsWorker;
  readonly instruction: string;
  readonly apis: readonly HireApi[];
  readonly delegation: HireDelegation;
  readonly shouldStop?: () => boolean;
  readonly beforeCall?: () => Promise<void>;
  /** Called once the child's acceptance was received and judged (persisted in its hire record). */
  readonly onAccepted?: (valid: boolean) => void;
}

/** The parent's side of one hire seq: who to supply the result to. */
export interface ParentPort {
  readonly taskId: string;
  readonly taskSecret: string;
  supply(payload: DelegatedSupplyInput): Promise<unknown>;
}

export type HireSeqEnd = "stopping" | "task_closed" | "seq_conflict" | "supply_conflict" | "worker_gone" | "internal_mismatch";

export interface HireSeqsContext {
  /** The task's own home (where `hire-seqs.json` lives). */
  readonly home: string;
  readonly taskId: string;
  /** The task secret R sent this task's worker (every persisted payload must carry exactly it). */
  readonly taskSecret?: string;
  readonly tree: BudgetTree;
  /** Configured child names (DH-5): `checkHire`'s `allowedNames`. */
  readonly allowedNames: readonly string[];
  /** The task's own APIs (the child's are a subset, in the action's order). */
  readonly apis: readonly HireApi[];
  readonly mandate: Mandate;
  /** Absent for a node that may not hire (a child): `checkHire` refuses before anything is bound. */
  readonly children?: ChildPorts;
  readonly now: () => number;
  readonly log: (line: string) => void;
  readonly shouldStop?: () => boolean;
  readonly beforeCall?: () => Promise<void>;
}

type SeqEntry = HireSeqRecords["seqs"][number];
type Stamped = HireSeqHistoryState & { readonly at: string };

const REASON_SAFE = /[^A-Za-z0-9_:.-]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reasonCode(reason: string): string {
  const cleaned = reason.replace(REASON_SAFE, "_").slice(0, 120);
  return cleaned === "" ? "unknown" : cleaned;
}

/** The fixed line W receives for a refused hire (no value of W's is echoed). */
export function hireRefusedText(reason: string): string {
  return `Hire refused before anything was resolved or paid: ${reason}`;
}

/** The child's mandate.json: the parent's mandate narrowed to the child's APIs and budget (deterministic). */
export function childMandateFile(child: ChildMandate, parent: Mandate, parentApis: readonly HireApi[]): Mandate {
  const effective = (entry: AllowedApi): string => entry.profileId ?? parent.profileId;
  const allow: AllowedApi[] = child.apiIds.map((id) => {
    const api = parentApis.find((candidate) => candidate.id === id);
    const entry = api === undefined ? undefined : parent.allow.find((candidate) => candidate.host === api.target.host && candidate.path === api.target.path);
    if (entry === undefined) throw new TreeCorruptError("child_api_unknown");
    return entry;
  });
  const profileId = effective(allow[0]!);
  return {
    version: MANDATE_VERSION,
    taskId: child.childTaskId,
    worker: "ens-worker",
    profileId,
    inbound: { ...parent.inbound },
    allow: allow.map((entry) => {
      const { profileId: _own, ...rest } = entry;
      return effective(entry) === profileId ? rest : { ...rest, profileId: effective(entry) };
    }),
    perCallMaxTotal: child.budget.perCall,
    totalMax: child.budget.total,
    maxCalls: child.budget.maxCalls,
    acceptTlsModes: [...parent.acceptTlsModes],
    // The parent's creation time: deterministic on resume, and before the child's expiry (checkHire required it).
    createdAtMs: parent.createdAtMs,
    expiresAtMs: child.budget.expiresAtMs,
  };
}

/** The tree node of a bound child (one level: a child may not hire). */
export function childNodeOf(child: ChildMandate): TreeNode {
  return { taskId: child.childTaskId, parentTaskId: child.parentTaskId, depth: child.depth, maxDepth: child.maxDepth, maxChildren: 0, apiIds: [...child.apiIds], budget: { ...child.budget } };
}

/** The delegated terms R sends a child with `accept_task` (DH-2). */
export function childTermsOf(child: ChildMandate): DelegatedTerms {
  return { version: DELEGATED_TERMS_VERSION, rootTaskId: child.rootTaskId, depth: child.depth, maxDepth: child.maxDepth, maxChildren: 0, budget: { ...child.budget }, childNames: [], parent: { taskId: child.parentTaskId, seq: child.parentSeq, actionSha256: child.actionSha256 } };
}

/**
 * The supplied transcript of a task in delegated mode (DH-9): its call seqs from the hire record (each digest
 * recomputed from the stored text) and its hire seqs from `hire-seqs.json` (each digest recomputed from the persisted
 * payload), in seq order. `consistent` is false when a stored digest does not match its text or payload.
 */
export function delegatedSuppliedOf(record: HireRecord, hireSeqs: HireSeqRecords): { readonly entries: DelegatedSuppliedEntry[]; readonly consistent: boolean } {
  let consistent = true;
  const entries: DelegatedSuppliedEntry[] = record.supplied.map((item) => {
    if (item.text === undefined || item.textSha256 !== sha256Hex(item.text)) consistent = false;
    return { seq: item.seq, outcome: item.outcome as DelegatedSuppliedEntry["outcome"], ...(item.callNumber === undefined ? {} : { callNumber: item.callNumber }), ...(item.text === undefined ? {} : { textSha256: sha256Hex(item.text) }) };
  });
  for (const entry of hireSeqs.seqs) {
    const last = entry.history[entry.history.length - 1]!;
    if (last.state !== "supplied") continue;
    const supplying = [...entry.history].reverse().find((state): state is Extract<Stamped, { state: "supplying" }> => state.state === "supplying");
    const payload = supplying?.payload;
    if (payload === undefined) {
      consistent = false;
      continue;
    }
    if (payload.outcome === "child_result") {
      let digest: string | undefined;
      try {
        digest = childResultSha256(payload.child);
      } catch {
        digest = undefined;
      }
      if (digest === undefined || digest !== payload.childSha256) consistent = false;
      entries.push({ seq: entry.seq, outcome: "child_result", textSha256: digest ?? payload.childSha256 });
    } else {
      if (payload.text === undefined || payload.textSha256 !== sha256Hex(payload.text)) consistent = false;
      entries.push({ seq: entry.seq, outcome: payload.outcome, ...(payload.callNumber === undefined ? {} : { callNumber: payload.callNumber }), ...(payload.text === undefined ? {} : { textSha256: sha256Hex(payload.text) }) });
    }
  }
  entries.sort((a, b) => a.seq - b.seq);
  for (let index = 1; index < entries.length; index += 1) if (entries[index]!.seq === entries[index - 1]!.seq) consistent = false;
  return { entries, consistent };
}

/** The per-call rows of a child's result, from R's own records of the child's home (never from the child). */
export function childCallsOf(home: string, record: HireRecord | undefined): ChildCallSummary[] {
  const ledger = readLedger(path.join(home, "ledger.jsonl"));
  const rows: ChildCallSummary[] = [];
  for (const line of ledger) {
    if (line.type !== "call_reserved") continue;
    const dir = callDirOf(home, line.callNumber);
    const verdict = readJson(path.join(dir, "verdict.json"));
    const verified = isRecord(verdict) && verdict["callNumber"] === line.callNumber && verdict["verified"] === true && verdict["unverifiedReason"] === null;
    const proof = isRecord(verdict) && isRecord(verdict["proofCheck"]) ? verdict["proofCheck"]["by"] : undefined;
    const proofBy = proof === "requester" || proof === "router" ? proof : "requester";
    const supplied = record?.supplied.find((item) => item.callNumber === line.callNumber && item.text !== undefined);
    let textSha256: string | null = supplied?.text === undefined ? null : sha256Hex(supplied.text);
    const bundle = readBounded(path.join(dir, "bundle.json"), 16 * 1024 * 1024);
    if (verified && textSha256 === null) {
      const response = readBounded(path.join(dir, "response.bin"), 64 * 1024);
      if (response !== undefined) textSha256 = sha256Hex(suppliedTextOf(response));
    }
    const asVerified = verified && bundle !== undefined && textSha256 !== null;
    rows.push({
      callNumber: line.callNumber,
      outcome: asVerified ? "verified" : "not_verified",
      proofBy: asVerified ? proofBy : null,
      paymentId: line.paymentId,
      bundleSha256: bundle === undefined ? null : sha256Hex(bundle),
      textSha256,
    });
  }
  return rows.sort((a, b) => a.callNumber - b.callNumber);
}

/** Allowed successor states of a hire seq (spec 3.4). */
const NEXT: Readonly<Record<HireSeqHistoryState["state"], readonly HireSeqHistoryState["state"][]>> = {
  received: ["refused", "bound"],
  refused: ["supplying"],
  bound: ["child_started", "child_ended"],
  child_started: ["child_ended"],
  child_ended: ["supplying"],
  supplying: ["supplied"],
  supplied: [],
};

/**
 * Strict check of a task's hire-seq records against themselves and the journal, before anything is resumed or sent
 * (DB-1: a record R could not have written stops R): unique seqs in order, the history starts `received` with the
 * action's digest and follows the allowed transitions with exactly the frozen fields, `bound` / `refused` / `child_ended`
 * agree with the journal's decision of that seq, and a persisted payload is exactly what R would rebuild from them.
 */
export function validateHireSeqs(records: HireSeqRecords, taskId: string, tree: BudgetTree, taskSecret?: string): void {
  const bad = (code: string): never => {
    throw new TreeCorruptError(code);
  };
  let last = 0;
  const keys: Record<string, readonly string[]> = {
    received: ["state", "actionSha256", "at"],
    refused: ["state", "reason", "at"],
    bound: ["state", "childTaskId", "childMandateSha256", "at"],
    child_started: ["state", "resolved", "at"],
    child_ended: ["state", "childResultSha256", "at"],
    supplying: ["state", "payload", "at"],
    supplied: ["state", "outcome", "textSha256", "at"],
  };
  for (const entry of records.seqs) {
    if (!Number.isSafeInteger(entry.seq) || entry.seq <= last) bad("hire_seqs_order");
    last = entry.seq;
    const actionSha256 = hireActionSha256(entry.action);
    const decided = tree.state.hireSeqs.get(`${taskId}\n${entry.seq}`);
    let previous: HireSeqHistoryState["state"] | undefined;
    let refusedReason: string | undefined;
    let boundChild: string | undefined;
    let endedDigest: string | undefined;
    for (const state of entry.history as readonly Stamped[]) {
      if (!isRecord(state) || typeof state.at !== "string" || !(state.state in keys)) bad("hire_seqs_state");
      const allowed = keys[state.state]!;
      if (!Object.keys(state).every((key) => allowed.includes(key)) || !allowed.filter((key) => key !== "textSha256").every((key) => Object.hasOwn(state, key))) bad("hire_seqs_state");
      if (previous === undefined ? state.state !== "received" : !NEXT[previous].includes(state.state)) bad("hire_seqs_transition");
      switch (state.state) {
        case "received":
          if (state.actionSha256 !== actionSha256) bad("hire_seqs_action");
          break;
        case "refused":
          if (decided === undefined || decided.state !== "refused" || decided.actionSha256 !== actionSha256 || decided.reason !== state.reason) bad("hire_seqs_journal");
          refusedReason = state.reason;
          break;
        case "bound": {
          if (decided === undefined || decided.state !== "bound" || decided.actionSha256 !== actionSha256 || decided.childTaskId !== state.childTaskId) bad("hire_seqs_journal");
          const node = tree.nodeOf(taskId);
          const mandate = childMandateOf(entry.action, { rootTaskId: tree.state.rootTaskId, taskId, depth: node.depth });
          if (mandate.childTaskId !== state.childTaskId || childMandateSha256(mandate) !== state.childMandateSha256) bad("hire_seqs_mandate");
          boundChild = state.childTaskId;
          break;
        }
        case "child_started":
          if (typeof state.resolved !== "boolean") bad("hire_seqs_state");
          break;
        case "child_ended": {
          const journaled = tree.events.find((event) => event.type === "child_ended" && event.childTaskId === boundChild);
          if (journaled === undefined || journaled.type !== "child_ended" || journaled.childResultSha256 !== state.childResultSha256) bad("hire_seqs_journal");
          endedDigest = state.childResultSha256;
          break;
        }
        case "supplying": {
          const payload = state.payload as DelegatedSupplyInput;
          const parsed = parseDelegatedSupplyInput(payload);
          if (!parsed.ok || canonicalJson(parsed.value) !== canonicalJson(payload) || payload.taskId !== taskId || payload.seq !== entry.seq) bad("hire_seqs_payload");
          if (taskSecret !== undefined && payload.taskSecret !== taskSecret) bad("hire_seqs_payload");
          if (payload.outcome === "child_result") {
            if (endedDigest === undefined || payload.childSha256 !== endedDigest || payload.child.childTaskId !== boundChild) bad("hire_seqs_payload");
          } else {
            // A refusal payload is rebuilt exactly as R writes it.
            if (payload.outcome !== "refused" || refusedReason === undefined) bad("hire_seqs_payload");
            const text = hireRefusedText(refusedReason!);
            const expected = { taskId, taskSecret: payload.taskSecret, seq: entry.seq, outcome: "refused", text, textSha256: sha256Hex(text), reason: refusedReason };
            if (canonicalJson(expected) !== canonicalJson(payload)) bad("hire_seqs_payload");
          }
          break;
        }
        case "supplied": {
          const supplying = [...entry.history].reverse().find((candidate) => candidate.state === "supplying") as Extract<Stamped, { state: "supplying" }>;
          const payload = supplying.payload;
          const expected = payload.outcome === "child_result" ? payload.childSha256 : payload.textSha256;
          if (state.outcome !== payload.outcome || state.textSha256 !== expected) bad("hire_seqs_supplied");
          break;
        }
      }
      previous = state.state;
    }
    if (previous === undefined) bad("hire_seqs_state");
    // The journal must not hold a decision the record lost (a record rolled back): only `received` may lag it.
    if (decided !== undefined && previous === "received" && decided.actionSha256 !== actionSha256) bad("hire_seqs_journal");
  }
  // Every journaled decision of this task belongs to a recorded hire seq (the record is written first).
  for (const [key, decided] of tree.state.hireSeqs) {
    const [parent, seq] = key.split("\n");
    if (parent !== taskId) continue;
    const entry = records.seqs.find((candidate) => candidate.seq === Number(seq));
    if (entry === undefined || hireActionSha256(entry.action) !== decided.actionSha256) bad("hire_seqs_missing");
  }
}

export class HireSeqs {
  readonly #ctx: HireSeqsContext;
  #records: HireSeqRecords;

  constructor(ctx: HireSeqsContext) {
    this.#ctx = ctx;
    this.#records = readHireSeqs(ctx.home, ctx.taskId);
    validateHireSeqs(this.#records, ctx.taskId, ctx.tree, ctx.taskSecret);
  }

  get records(): HireSeqRecords {
    return this.#records;
  }

  seqs(): number[] {
    return this.#records.seqs.map((entry) => entry.seq);
  }

  has(seq: number): boolean {
    return this.#records.seqs.some((entry) => entry.seq === seq);
  }

  /** Hire seqs not yet supplied (resumed before W is asked for anything new). */
  pending(): number[] {
    return this.#records.seqs.filter((entry) => entry.history[entry.history.length - 1]!.state !== "supplied").map((entry) => entry.seq);
  }

  #at(): string {
    return new Date(this.#ctx.now()).toISOString();
  }

  #push(seq: number, state: HireSeqHistoryState): SeqEntry {
    const seqs = this.#records.seqs.map((entry) => (entry.seq === seq ? { ...entry, history: [...entry.history, { ...state, at: this.#at() } as Stamped] } : entry));
    this.#records = { ...this.#records, seqs };
    writeHireSeqs(this.#ctx.home, this.#records);
    return seqs.find((entry) => entry.seq === seq)!;
  }

  /**
   * Handles one hire action (new or repeated) or resumes a recorded hire seq (`action` undefined). Returns an end
   * reason for the parent's hire, or undefined once the seq is supplied.
   */
  async handle(seq: number, action: HireAction | undefined, parent: ParentPort): Promise<HireSeqEnd | undefined> {
    let entry = this.#records.seqs.find((candidate) => candidate.seq === seq);
    if (entry !== undefined) {
      // A repeated action must be the same action (digest); anything else is a conflict and writes nothing (DH-4).
      if (action !== undefined && hireActionSha256(action) !== hireActionSha256(entry.action)) return "seq_conflict";
    } else {
      if (action === undefined) return "internal_mismatch";
      const actionSha256 = hireActionSha256(action);
      this.#records = { ...this.#records, seqs: [...this.#records.seqs, { seq, action, history: [{ state: "received" as const, actionSha256, at: this.#at() }] }].sort((a, b) => a.seq - b.seq) };
      writeHireSeqs(this.#ctx.home, this.#records);
      entry = this.#records.seqs.find((candidate) => candidate.seq === seq)!;
    }
    const base = { taskId: parent.taskId, taskSecret: parent.taskSecret, seq };
    for (let step = 0; step < 10; step += 1) {
      const state = entry.history[entry.history.length - 1]!;
      switch (state.state) {
        case "received": {
          const next = this.#decide(entry);
          if (typeof next === "string") return next;
          entry = next;
          break;
        }
        case "refused": {
          const text = hireRefusedText(state.reason);
          const payload: SupplyResultInput = { ...base, outcome: "refused", text, textSha256: sha256Hex(text), reason: state.reason };
          entry = this.#push(seq, { state: "supplying", payload });
          break;
        }
        case "bound":
        case "child_started": {
          const next = await this.#runChild(entry);
          if (typeof next === "string") return next;
          entry = next;
          break;
        }
        case "child_ended": {
          const childTaskId = this.#boundChild(entry);
          const child = this.#readChildResult(childTaskId);
          if (child === undefined || childResultSha256(child) !== state.childResultSha256) throw new TreeCorruptError("child_result_differs");
          entry = this.#push(seq, { state: "supplying", payload: { ...base, outcome: "child_result", child, childSha256: state.childResultSha256 } });
          break;
        }
        case "supplying": {
          let ack: unknown;
          if (state.payload.outcome === "child_result") testPausePoint("before_child_supply");
          try {
            ack = await parent.supply(state.payload);
          } catch {
            return "worker_gone";
          }
          if (isRecord(ack) && (ack["error"] === "supply_conflict" || ack["reason"] === "supply_conflict")) return "supply_conflict";
          if (isRecord(ack) && ack["error"] === "task_closed") return "task_closed";
          if (!isRecord(ack) || ack["ok"] !== true) return "worker_gone";
          const payload = state.payload;
          entry = this.#push(seq, payload.outcome === "child_result" ? { state: "supplied", outcome: "child_result", textSha256: payload.childSha256 } : { state: "supplied", outcome: "refused", ...(payload.textSha256 === undefined ? {} : { textSha256: payload.textSha256 }) });
          break;
        }
        case "supplied":
          return undefined;
      }
    }
    return "internal_mismatch";
  }

  /** `received`: the journal decision (checkHire), appended before anything else happens for this seq. */
  #decide(entry: SeqEntry): SeqEntry | HireSeqEnd {
    const { tree, taskId } = this.#ctx;
    const decision = tree.decideHire(taskId, entry.action, this.#ctx.allowedNames, this.#ctx.now());
    if (decision.kind === "bind") {
      const node = tree.nodeOf(taskId);
      const mandate = childMandateOf(entry.action, { rootTaskId: tree.state.rootTaskId, taskId, depth: node.depth });
      const mandateSha256 = childMandateSha256(mandate);
      tree.bind(taskId, entry.seq, decision.actionSha256, mandateSha256, childNodeOf(mandate));
      testPausePoint("after_child_bound");
      this.#ctx.log(`requester: hire seq ${entry.seq}: child ${mandate.childTaskId} bound`);
      return this.#push(entry.seq, { state: "bound", childTaskId: mandate.childTaskId, childMandateSha256: mandateSha256 });
    }
    if (decision.kind === "resume") {
      // `child_bound` is in the journal but this record stopped at `received` (a crash between the two writes).
      const node = tree.nodeOf(taskId);
      const mandate = childMandateOf(entry.action, { rootTaskId: tree.state.rootTaskId, taskId, depth: node.depth });
      if (mandate.childTaskId !== decision.childTaskId) throw new TreeCorruptError("tree_child_id");
      return this.#push(entry.seq, { state: "bound", childTaskId: mandate.childTaskId, childMandateSha256: childMandateSha256(mandate) });
    }
    if (decision.journal) {
      tree.refuse(taskId, entry.seq, hireActionSha256(entry.action), decision.reason);
      this.#ctx.log(`requester: hire seq ${entry.seq} refused: ${decision.reason}`);
      return this.#push(entry.seq, { state: "refused", reason: decision.reason });
    }
    // Nothing to append: a replay of the persisted refusal (its original reason), or a conflict at this seq.
    const seen = tree.state.hireSeqs.get(`${taskId}\n${entry.seq}`);
    if (seen !== undefined && seen.state === "refused" && seen.actionSha256 === hireActionSha256(entry.action) && seen.reason === decision.reason) return this.#push(entry.seq, { state: "refused", reason: decision.reason });
    return "seq_conflict";
  }

  #boundChild(entry: SeqEntry): string {
    const bound = entry.history.find((state): state is Extract<Stamped, { state: "bound" }> => state.state === "bound");
    if (bound === undefined) throw new TreeCorruptError("hire_seq_not_bound");
    return bound.childTaskId;
  }

  #childResultFile(childTaskId: string): string {
    return path.join(childHomeOf(this.#ctx.tree.rootHome, childTaskId), "child-result.json");
  }

  #readChildResult(childTaskId: string): ChildResult | undefined {
    const file = this.#childResultFile(childTaskId);
    if (!existsSync(file)) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new TreeCorruptError("child_result_unreadable");
    }
    const parsed = parseChildResult(raw);
    if (!parsed.ok) throw new TreeCorruptError("child_result_unreadable");
    return parsed.value;
  }

  /** The child's home with its canonical child mandate and its derived mandate.json (idempotent). */
  #ensureChildHome(mandate: ChildMandate): string {
    const home = privateDir(childHomeOf(this.#ctx.tree.rootHome, mandate.childTaskId));
    const mandateFile = path.join(home, "child-mandate.json");
    // The child inherits its root's execution mode (requester-executor design 7, E-9): the root's record is copied
    // before anything else of the child exists, so no call of the child can run under another mode. A root without a
    // record has children without one. Anything else is a record R could not have written.
    const rootMode = readTaskMode(this.#ctx.tree.rootHome);
    const childMode = readTaskMode(home);
    if (rootMode.state === "unreadable") throw new TreeCorruptError("root_mode_unreadable");
    if (rootMode.state === "absent") {
      if (childMode.state !== "absent") throw new TreeCorruptError("child_mode_differs");
    } else if (childMode.state === "absent") {
      if (existsSync(mandateFile) || existsSync(path.join(home, "mandate.json"))) throw new TreeCorruptError("child_mode_missing");
      writeTaskModeOnce(home, rootMode.mode);
    } else if (childMode.state !== "recorded" || childMode.mode !== rootMode.mode) {
      throw new TreeCorruptError("child_mode_differs");
    }
    const canonical = canonicalJson(mandate);
    if (existsSync(mandateFile)) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(mandateFile, "utf8"));
      } catch {
        raw = undefined;
      }
      const parsed = parseChildMandate(raw);
      if (!parsed.ok || canonicalJson(parsed.value) !== canonical) throw new TreeCorruptError("child_mandate_differs");
    } else {
      writePrivate(mandateFile, canonical);
    }
    const derived = childMandateFile(mandate, this.#ctx.mandate, this.#ctx.apis);
    const existing = loadMandate(home);
    if (existing === undefined) {
      if (existsSync(path.join(home, "mandate.json"))) throw new TreeCorruptError("child_mandate_file_invalid");
      writePrivateJson(path.join(home, "mandate.json"), derived);
    } else if (canonicalJson(existing) !== canonicalJson(derived)) {
      throw new TreeCorruptError("child_mandate_file_differs");
    }
    if (!existsSync(path.join(home, "ledger.jsonl"))) appendLedger(path.join(home, "ledger.jsonl"), { type: "mandate_created", taskId: mandate.childTaskId }, this.#ctx.now);
    privateDir(path.join(home, "handoff"));
    return home;
  }

  /** `bound` / `child_started`: resolve (once), run or resume the child to its end, persist its result, end it. */
  async #runChild(entryIn: SeqEntry): Promise<SeqEntry | HireSeqEnd> {
    let entry = entryIn;
    const { tree, taskId } = this.#ctx;
    const childTaskId = this.#boundChild(entry);
    const node = tree.nodeOf(taskId);
    const mandate = childMandateOf(entry.action, { rootTaskId: tree.state.rootTaskId, taskId, depth: node.depth });
    if (mandate.childTaskId !== childTaskId) throw new TreeCorruptError("tree_child_id");
    const mandateSha256 = childMandateSha256(mandate);
    const home = this.#ensureChildHome(mandate);

    // A result already persisted (crash before or after child_ended): never run the child again.
    let result = this.#readChildResult(childTaskId);
    if (result === undefined) {
      if (tree.state.ended.has(childTaskId)) throw new TreeCorruptError("child_result_missing");
      const ports = this.#ctx.children;
      if (ports === undefined) return "internal_mismatch";
      if (this.#ctx.shouldStop?.() === true) return "stopping";
      const base = { rootTaskId: mandate.rootTaskId, parentTaskId: mandate.parentTaskId, parentSeq: mandate.parentSeq, actionSha256: mandate.actionSha256, childTaskId, childMandateSha256: mandateSha256 };
      const recorded = readJson(path.join(home, "hire.json"), 4 * 1024 * 1024);
      let worker: EnsWorker | undefined = isRecord(recorded) && isRecord(recorded["worker"]) && recorded["worker"]["kind"] === "ens" ? (recorded["worker"] as unknown as EnsWorker) : undefined;
      if (worker === undefined) {
        let resolved: Awaited<ReturnType<ChildPorts["resolve"]>>;
        try {
          resolved = await ports.resolve(mandate.ensName);
        } catch {
          resolved = { ok: false, reason: "ens_unreachable" };
        }
        if (resolved.ok && resolved.worker.ensName !== mandate.ensName) resolved = { ok: false, reason: "ens_name_differs" };
        if (!resolved.ok) {
          this.#ctx.log(`requester: hire seq ${entry.seq}: child ${childTaskId} unresolved (${reasonCode(resolved.reason)})`);
          entry = this.#pushStarted(entry, false);
          result = unresolvedResult(base, mandate.ensName);
        } else {
          worker = resolved.worker;
        }
      }
      if (result === undefined && worker !== undefined) {
        const apis = mandate.apiIds.map((id) => this.#ctx.apis.find((api) => api.id === id)!);
        const delegation: HireDelegation = { terms: childTermsOf(mandate), tree, allowedNames: [] };
        let ran: HireResult;
        const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
        const endedBefore = isRecord(input) && typeof input["ended"] === "string" ? input["ended"] : undefined;
        const recordBefore = readJson(path.join(home, "hire.json"), 4 * 1024 * 1024);
        if (endedBefore !== undefined && isRecord(recordBefore)) {
          // The child's hire already ended (a crash before its result was written): never contact it again.
          ran = { ok: true, ended: endedBefore as Extract<HireResult, { ok: true }>["ended"], record: recordBefore as unknown as HireRecord };
        } else {
          // A throw (a crash, a journal or disk failure) is never turned into a child outcome: it propagates, R stops
          // for this tree, and a restart resumes the child from its records.
          ran = await ports.run({
            home,
            handoffDir: path.join(home, "handoff"),
            worker,
            instruction: mandate.instruction,
            apis,
            delegation,
            ...(this.#ctx.shouldStop === undefined ? {} : { shouldStop: this.#ctx.shouldStop }),
            ...(this.#ctx.beforeCall === undefined ? {} : { beforeCall: this.#ctx.beforeCall }),
            onAccepted: () => {
              entry = this.#pushStarted(entry, true);
            },
          });
        }
        if (!ran.ok && ran.reason === "requester_stopping") return "stopping";
        // The child's `hire.lock` is held: `run` acquires it through the lock module and has already taken it over if
        // its owner was confirmed dead, so this answer means a live owner, an owner that cannot be confirmed gone, a
        // lock file of an older build, or an acquisition that threw. Never a child outcome; R stops for this tree. Such a lock is never removed
        // or taken over automatically: a person resolves it (stops the live owner, or removes the lock by hand while
        // no requester runs).
        if (!ran.ok && ran.reason === "hire_in_progress") throw new TreeCorruptError("child_hire_lock_held");
        entry = this.#pushStarted(entry, true);
        result = answeredOrNot(base, home, worker, ran);
      }
      // The whole result first (canonical JSON), then the journal line, then the record (DH-8).
      writePrivate(this.#childResultFile(childTaskId), canonicalJson(result));
    }
    const digest = childResultSha256(result!);
    if (!tree.state.ended.has(childTaskId)) {
      tree.ended(childTaskId, result!.status, digest);
      testPausePoint("after_child_ended");
    } else {
      const journaled = tree.events.find((event) => event.type === "child_ended" && event.childTaskId === childTaskId);
      if (journaled === undefined || journaled.type !== "child_ended" || journaled.childResultSha256 !== digest) throw new TreeCorruptError("child_result_differs");
    }
    this.#ctx.log(`requester: hire seq ${entry.seq}: child ${childTaskId} ended (${result!.status})`);
    return this.#push(entry.seq, { state: "child_ended", childResultSha256: digest });
  }

  #pushStarted(entry: SeqEntry, resolved: boolean): SeqEntry {
    const current = this.#records.seqs.find((candidate) => candidate.seq === entry.seq)!;
    if (current.history.some((state) => state.state === "child_started")) return current;
    return this.#push(entry.seq, { state: "child_started", resolved });
  }
}

type ResultBase = Pick<ChildResult, "rootTaskId" | "parentTaskId" | "parentSeq" | "actionSha256" | "childTaskId" | "childMandateSha256">;

const EMPTY_SUPPLIED = delegatedSuppliedSha256([]);

function suppliedDigest(entries: readonly DelegatedSuppliedEntry[]): string {
  try {
    return delegatedSuppliedSha256(entries);
  } catch {
    return EMPTY_SUPPLIED;
  }
}

/** A child that could not be resolved or hired after `child_bound` (DH-8): no identity is invented. */
function unresolvedResult(base: ResultBase, ensName: string): ChildResult {
  return {
    version: "subetha-child-result-v1",
    ...base,
    worker: { ensName, address: null, block: null },
    status: "no_answer",
    acceptanceSha256: null,
    acceptanceValid: false,
    answer: null,
    claims: [],
    answerSignature: null,
    answerSignatureValid: false,
    suppliedSha256: EMPTY_SUPPLIED,
    calls: [],
    reason: "child_unresolved",
  };
}

/** The child's result from R's own records of its hire (the answer and signature are the child's, checked by R). */
function answeredOrNot(base: ResultBase, home: string, worker: EnsWorker, ran: HireResult): ChildResult {
  const recordRaw = readJson(path.join(home, "hire.json"), 4 * 1024 * 1024);
  const record = isRecord(recordRaw) && Array.isArray(recordRaw["seqs"]) ? (recordRaw as unknown as HireRecord) : undefined;
  if (record === undefined) return unresolvedResult(base, worker.ensName);
  const hireSeqs = readHireSeqs(home, base.childTaskId);
  const supplied = delegatedSuppliedOf(record, hireSeqs);
  const answerRaw = readJson(path.join(home, "worker-answer.json"), 64 * 1024);
  const answer = isRecord(answerRaw) && typeof answerRaw["answer"] === "string" && Array.isArray(answerRaw["claims"]) ? { answer: answerRaw["answer"], claims: answerRaw["claims"] as ChildResult["claims"] } : undefined;
  const answered = record.result !== undefined && answer !== undefined;
  const ended = ran.ok ? ran.ended : ran.reason;
  const noAnswerReason = ended === "idle_timeout" || ended === "mandate_expired" ? "child_timeout" : reasonCode(ended === "done" ? "no_answer" : ended);
  const result: ChildResult = {
    version: "subetha-child-result-v1",
    ...base,
    worker: { ensName: worker.ensName, address: worker.address, block: worker.blockNumber },
    status: answered ? "answered" : "no_answer",
    acceptanceSha256: record.acceptance === undefined ? null : sha256Hex(record.acceptance.text),
    acceptanceValid: record.acceptance?.valid === true,
    answer: answered ? answer.answer : null,
    claims: answered ? answer.claims.map((claim) => ({ text: claim.text, callNumber: claim.callNumber, quote: claim.quote })) : [],
    answerSignature: answered ? record.result!.signature : null,
    answerSignatureValid: answered && record.result!.valid,
    // R's own transcript of the child, every digest recomputed from the stored texts and payloads.
    suppliedSha256: suppliedDigest(supplied.entries),
    calls: childCallsOf(home, record),
    reason: answered ? (record.result!.reason === undefined ? null : reasonCode(record.result!.reason)) : noAnswerReason,
  };
  const parsed = parseChildResult(result);
  if (parsed.ok) return parsed.value;
  // A result that does not fit the payload (e.g. an over-long answer) is supplied without the child's prose.
  const fallback: ChildResult = { ...result, status: "no_answer", answer: null, claims: [], answerSignature: null, answerSignatureValid: false, reason: reasonCode(`child_result_${parsed.reason}`) };
  const again = parseChildResult(fallback);
  if (again.ok) return again.value;
  return { ...unresolvedResult(base, worker.ensName), worker: { ensName: worker.ensName, address: worker.address, block: worker.blockNumber }, reason: "child_result_invalid" };
}

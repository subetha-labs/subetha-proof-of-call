import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  AGENT_ANSWER_VERSION,
  childMandateSha256,
  childResultSha256,
  delegatedClaimsSha256,
  parseAgentAnswer,
  parseChildMandate,
  parseChildResult,
  parseTreeEvent,
  treeStateOf,
  type AgentAnswer,
  type Budget,
  type ChildMandate,
  type ChildResult,
  type HireRecord,
  type TaskVerdict,
  type TaskVerdictCall,
  type TreeEvent,
  type TreeState,
} from "../../../packages/protocol/src/index.js";
import { readJson } from "../../../packages/runtime/src/fsutil.js";
import { readHire } from "./hire.js";
import { readLedger, summarize, type LedgerLine } from "./ledger.js";
import { claimStatusOf, decideTaskVerdict, recordedCalls, verdictCallOf, type DelegatedAnswerClaim, type RecordedCall, type TaskVerdictInput } from "./task-verdict.js";

/**
 * The child section of a delegated task verdict (specs/delegated-d.md DH-11, lane R2). Everything is read from the
 * requester's own files of the root task: the budget journal `tree.jsonl`, each child's home
 * (`children/<childTaskId>/`: its ledger, call records, verdicts and decrypted responses, `child-mandate.json`,
 * `child-result.json`, `hire.json`). A child's signed answer is attribution (whose key wrote it), never verification:
 * only the calls the requester itself verified back a claim, the child's own claims included. Nothing here writes.
 */

export const DELEGATED_VERDICT_VERSION = "subetha-task-verdict-delegated-v1";

/** Shown with every child section. */
export const CHILD_ATTRIBUTION_NOTE =
  "A sub-worker's signed answer is attribution, not verification: its signature says only that the key its ENS name resolved to when hired wrote that answer. Only calls the requester paid for and verified itself back a claim.";

const CHILD_TASK_ID = /^c-[0-9a-f]{32}$/;
const MAX_TREE_BYTES = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface TaskVerdictChild {
  readonly childTaskId: string;
  readonly parentTaskId: string;
  readonly parentSeq: number;
  readonly ensName: string;
  /** The ENS resolution R recorded when it hired the child; null when the child was never resolved (or not yet). */
  readonly snapshot: { readonly address: string; readonly block: string; readonly blockHash?: string } | null;
  /** `running`: bound and not ended in the journal. */
  readonly status: "answered" | "no_answer" | "running";
  readonly reason: string | null;
  /** R's signature checks against the pinned address (attribution only). */
  readonly attribution: { readonly acceptanceValid: boolean; readonly answerSignatureValid: boolean };
  /** The child's answer (its own words) and its own claims, each checked against the child's calls R verified. */
  readonly answer: { readonly present: boolean; readonly text: string };
  readonly claims: readonly (TaskVerdict["claims"][number])[];
  /** Every call R reserved budget for under this child, from the child home's ledger. Nothing comes from a worker. */
  readonly calls: readonly TaskVerdictCall[];
  readonly summary: { readonly paidCalls: number; readonly verifiedCalls: number; readonly consumed: string };
  /** The child's caps (its mandate) and what the journal charged it (calls reserved, total reserved). */
  readonly budget: { readonly caps: Budget; readonly used: { readonly consumed: string; readonly calls: number } };
  /** Disagreements found while reading this child's records (fixed codes). */
  readonly problems: readonly string[];
}

export interface TaskVerdictTreeNode {
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly depth: number;
  readonly caps: Budget;
  readonly used: { readonly consumed: string; readonly calls: number; readonly children: number };
}

export interface TaskVerdictDelegated {
  readonly version: typeof DELEGATED_VERDICT_VERSION;
  readonly rootTaskId: string;
  /** Usage against caps for every node, from the journal (null when the journal is unreadable or inconsistent). */
  readonly tree: { readonly nodes: readonly TaskVerdictTreeNode[] } | null;
  readonly children: readonly TaskVerdictChild[];
  readonly refusedHires: readonly { readonly parentTaskId: string; readonly seq: number; readonly reason: string }[];
  readonly problems: readonly string[];
  readonly note: string;
}

export type DelegatedTaskVerdict = TaskVerdict & { readonly delegated: TaskVerdictDelegated };

export type TreeJournal = { readonly ok: true; readonly events: readonly TreeEvent[]; readonly state: TreeState } | { readonly ok: false; readonly reason: string };

/** Reads and strictly checks `tree.jsonl` (R1's lines carry an `at` timestamp on top of the frozen event). */
export function readTreeJournal(rootHome: string): TreeJournal {
  const file = path.join(rootHome, "tree.jsonl");
  let raw: string;
  try {
    if (statSync(file).size > MAX_TREE_BYTES) return { ok: false, reason: "tree_journal_too_large" };
    raw = readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "tree_journal_missing" };
  }
  const events: TreeEvent[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === "" && index === lines.length - 1) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { ok: false, reason: `tree_journal_line_${index + 1}` };
    }
    if (!isRecord(value) || typeof value["at"] !== "string") return { ok: false, reason: `tree_journal_line_${index + 1}` };
    const { at: _at, ...event } = value;
    const parsed = parseTreeEvent(event);
    if (!parsed.ok) return { ok: false, reason: `tree_journal_line_${index + 1}` };
    events.push(parsed.value);
  }
  try {
    return { ok: true, events, state: treeStateOf(events) };
  } catch (error) {
    const code = error instanceof Error && /^[a-z_]{1,40}$/.test(error.message) ? error.message : "invalid";
    return { ok: false, reason: `tree_journal_inconsistent:${code}` };
  }
}

/** `<root home>/children/<childTaskId>`; throws for anything that is not a child task id (never a path). */
export function childHomeOf(rootHome: string, childTaskId: string): string {
  if (!CHILD_TASK_ID.test(childTaskId)) throw new Error("not a child task id");
  return path.join(rootHome, "children", childTaskId);
}

export function readChildMandate(childHome: string): ChildMandate | undefined {
  const parsed = parseChildMandate(readJson(path.join(childHome, "child-mandate.json"), 64 * 1024));
  return parsed.ok ? parsed.value : undefined;
}

export function readChildResult(childHome: string): ChildResult | undefined {
  const parsed = parseChildResult(readJson(path.join(childHome, "child-result.json"), 256 * 1024));
  return parsed.ok ? parsed.value : undefined;
}

function readChildLedger(childHome: string): LedgerLine[] | undefined {
  try {
    return readLedger(path.join(childHome, "ledger.jsonl"));
  } catch {
    return undefined;
  }
}

/**
 * A delegated worker answer (`worker-answer.json`): an `AgentAnswer` whose claims may carry `childTaskId`. Strict:
 * the claims must pass the frozen delegated claims parser, and without `childTaskId` they must pass `parseAgentAnswer`.
 */
export function parseDelegatedAgentAnswer(value: unknown): { ok: true; value: AgentAnswer & { readonly claims: readonly DelegatedAnswerClaim[] } } | { ok: false; reason: string } {
  if (!isRecord(value) || !Array.isArray(value["claims"])) return parseAgentAnswer(value) as { ok: false; reason: string };
  const rawClaims = value["claims"] as unknown[];
  const childIds = rawClaims.map((claim) => (isRecord(claim) ? claim["childTaskId"] : undefined));
  const stripped = rawClaims.map((claim) => {
    if (!isRecord(claim) || !Object.hasOwn(claim, "childTaskId")) return claim;
    const { childTaskId: _child, ...rest } = claim;
    return rest;
  });
  const base = parseAgentAnswer({ ...value, claims: stripped });
  if (!base.ok) return base;
  const claims: DelegatedAnswerClaim[] = base.value.claims.map((claim, index) => {
    const id = childIds[index];
    return id === undefined ? claim : { ...claim, childTaskId: id as string };
  });
  try {
    delegatedClaimsSha256(claims);
  } catch {
    return { ok: false, reason: "claim_child_task_id" };
  }
  return { ok: true, value: { version: AGENT_ANSWER_VERSION, taskId: base.value.taskId, answer: base.value.answer, claims } };
}

/** The requester's own records of every bound child's calls (verified ones carry the bytes R decrypted). */
export function childRecordedCalls(rootHome: string, state: TreeState): Map<string, RecordedCall[]> {
  const out = new Map<string, RecordedCall[]>();
  for (const node of state.nodes.values()) {
    if (node.depth === 0) continue;
    const home = childHomeOf(rootHome, node.taskId);
    const ledger = readChildLedger(home);
    out.set(node.taskId, ledger === undefined ? [] : recordedCalls(home, ledger));
  }
  return out;
}

function childSection(rootHome: string, state: TreeState, events: readonly TreeEvent[], childTaskId: string, calls: readonly RecordedCall[]): TaskVerdictChild {
  const problems: string[] = [];
  const node = state.nodes.get(childTaskId)!;
  const bound = events.find((event): event is Extract<TreeEvent, { type: "child_bound" }> => event.type === "child_bound" && event.node.taskId === childTaskId)!;
  const ended = events.find((event): event is Extract<TreeEvent, { type: "child_ended" }> => event.type === "child_ended" && event.childTaskId === childTaskId);
  const home = childHomeOf(rootHome, childTaskId);
  const mandate = readChildMandate(home);
  if (mandate === undefined) problems.push("child_mandate_missing_or_invalid");
  else if (childMandateSha256(mandate) !== bound.childMandateSha256) problems.push("child_mandate_differs_from_journal");
  const result = readChildResult(home);
  if (ended !== undefined) {
    if (result === undefined) problems.push("child_result_missing_or_invalid");
    else if (childResultSha256(result) !== ended.childResultSha256) problems.push("child_result_differs_from_journal");
  }
  if (result !== undefined && (result.childTaskId !== childTaskId || result.childMandateSha256 !== bound.childMandateSha256)) problems.push("child_result_identity_differs");
  const ledger = readChildLedger(home);
  if (ledger === undefined) problems.push("child_ledger_unreadable");
  const hire: HireRecord | undefined = readHire(home);
  let snapshot: TaskVerdictChild["snapshot"] = null;
  if (result !== undefined && result.worker.address !== null && result.worker.block !== null) {
    snapshot = { address: result.worker.address, block: result.worker.block };
    if (hire !== undefined && isRecord(hire.worker) && hire.worker.kind === "ens") {
      if (hire.worker.address !== result.worker.address || hire.worker.blockNumber !== result.worker.block || hire.worker.ensName !== result.worker.ensName) problems.push("child_snapshot_differs_from_hire_record");
      else snapshot = { ...snapshot, blockHash: hire.worker.blockHash };
    }
  } else if (result === undefined && hire !== undefined && isRecord(hire.worker) && hire.worker.kind === "ens") {
    snapshot = { address: hire.worker.address, block: hire.worker.blockNumber, blockHash: hire.worker.blockHash };
  }
  // The child's own result rows must describe R's own calls (same payment, verified only if R verified it).
  if (result !== undefined) {
    const byNumber = new Map(calls.map((call) => [call.callNumber, call]));
    for (const row of result.calls) {
      const own = byNumber.get(row.callNumber);
      if (own === undefined) problems.push(`child_result_call_unknown:${row.callNumber}`);
      else if ((row.paymentId !== null && row.paymentId !== own.paymentId) || (row.outcome === "verified") !== own.verified) problems.push(`child_result_call_differs:${row.callNumber}`);
    }
  }
  const byNumber = new Map(calls.map((call) => [call.callNumber, call]));
  const answered = result?.status === "answered" && result.answer !== null;
  const claims = answered ? result!.claims.map((claim) => ({ ...claim, ...claimStatusOf(claim, byNumber) })) : [];
  const used = state.usage.get(childTaskId)!;
  return {
    childTaskId,
    parentTaskId: bound.parentTaskId,
    parentSeq: bound.seq,
    ensName: mandate?.ensName ?? result?.worker.ensName ?? "",
    snapshot,
    status: ended === undefined ? "running" : ended.status,
    reason: result?.reason ?? null,
    attribution: { acceptanceValid: result?.acceptanceValid === true, answerSignatureValid: result?.answerSignatureValid === true },
    answer: { present: answered, text: answered ? result!.answer! : "" },
    claims,
    calls: calls.map(verdictCallOf),
    summary: { paidCalls: calls.length, verifiedCalls: calls.filter((call) => call.verified).length, consumed: ledger === undefined ? "0" : summarize(ledger).consumed.toString() },
    budget: { caps: node.budget, used: { consumed: used.consumed.toString(), calls: used.calls } },
    problems,
  };
}

/**
 * The child section of the root task in `rootHome`. `childCalls` (from `childRecordedCalls`) may be passed so the
 * audit can supply freshly decrypted calls; by default the saved records are read.
 */
export function delegatedSectionOf(rootHome: string, rootTaskId: string, journal: TreeJournal = readTreeJournal(rootHome), childCalls?: ReadonlyMap<string, readonly RecordedCall[]>): TaskVerdictDelegated {
  const base = { version: DELEGATED_VERDICT_VERSION, rootTaskId, note: CHILD_ATTRIBUTION_NOTE } as const;
  if (!journal.ok) return { ...base, tree: null, children: [], refusedHires: [], problems: [journal.reason] };
  const problems: string[] = [];
  if (journal.state.rootTaskId !== rootTaskId) problems.push("tree_root_differs_from_task");
  const calls = childCalls ?? childRecordedCalls(rootHome, journal.state);
  const nodes: TaskVerdictTreeNode[] = [...journal.state.nodes.values()].map((node) => {
    const u = journal.state.usage.get(node.taskId)!;
    return { taskId: node.taskId, parentTaskId: node.parentTaskId, depth: node.depth, caps: node.budget, used: { consumed: u.consumed.toString(), calls: u.calls, children: u.children } };
  });
  const children = [...journal.state.nodes.values()].filter((node) => node.depth > 0).map((node) => childSection(rootHome, journal.state, journal.events, node.taskId, calls.get(node.taskId) ?? []));
  const refusedHires = [...journal.state.hireSeqs.entries()]
    .filter((entry): entry is [string, Extract<(typeof entry)[1], { state: "refused" }>] => entry[1].state === "refused")
    .map(([key, value]) => {
      const [parentTaskId, seq] = key.split("\n");
      return { parentTaskId: parentTaskId!, seq: Number(seq), reason: value.reason };
    });
  return { ...base, tree: { nodes }, children, refusedHires, problems };
}

/**
 * The task verdict of a delegated root task: the unchanged rules (a claim citing `(childTaskId, callNumber)` is checked
 * against R's decrypted response of that child call, like an own call) plus the child section.
 */
export function decideDelegatedTaskVerdict(input: TaskVerdictInput & { readonly rootHome: string }): DelegatedTaskVerdict {
  const journal = readTreeJournal(input.rootHome);
  const childCalls = input.childCalls ?? (journal.ok ? childRecordedCalls(input.rootHome, journal.state) : new Map<string, RecordedCall[]>());
  const { rootHome, ...rest } = input;
  const base = decideTaskVerdict({ ...rest, childCalls });
  return { ...base, delegated: delegatedSectionOf(rootHome, input.mandate.taskId, journal, childCalls) };
}

/** Whether a verdict carries the child section. */
export function isDelegatedVerdict(verdict: TaskVerdict): verdict is DelegatedTaskVerdict {
  return isRecord((verdict as { delegated?: unknown }).delegated);
}

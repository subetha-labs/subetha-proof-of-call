/**
 * Delegated task budgets, variant D (specs/delegated-d.md v1): frozen formats shared by every lane.
 *
 * Frozen in lane A on 2026-12-05. Every digest here has a frozen test vector in tests/delegated-protocol.test.ts;
 * changing any byte of their output is a protocol change, not a refactor.
 *
 * Contents (requirement ids of specs/delegated-d.md in brackets):
 * - delegated terms R sends with `accept_task` (DH-2)
 * - worker `hire` action and the delegated `next_action` parser (DH-3)
 * - child mandate and child task id (DH-4, DH-7)
 * - child-result payload, its supply input and the delegated supplied/claims digests (DH-8, DH-9)
 * - budget-tree journal events, the ancestor accounting rule and the hire check (DB-1..DB-6, DH-5)
 * - R's per-seq records of delegated hires (spec 3.4)
 * - optional ENS `subetha.delegation` record (spec 7, cut first)
 *
 * Owner decision 2026-12-05: the worker-generated per-order key, the sealed envelope and the holder-scoped read are
 * NOT built (spec section 9, "Future (not built)"). R generates every order key as today (`deriveOrderId` with the
 * child task id), so no order-id adapter and no G-1 exception exist.
 *
 * Pure code: no network, no file system, no clock (callers pass `nowMs`), no randomness. Parsers are strict (exact
 * keys, bounded sizes) and fail closed with a fixed reason code that never echoes the offending value. Builders throw
 * `WitnessFormatError`. Signature recovery (viem) and file/journal I/O belong to lanes R1, R2 and W.
 */

import { ORDER_ID_PATTERN } from "./order-id.js";
import type { AnswerClaim } from "./types.js";
import type { Parsed } from "./validate.js";
import {
  canonicalJson,
  canonicalJsonSha256,
  isChecksumAddress,
  isEnsName,
  isPlainText,
  isSignatureHex,
  MAX_ANSWER_CHARS,
  MAX_CLAIMS,
  MAX_INSTRUCTION_CHARS,
  MAX_NEXT_ACTION_RETRY_MS,
  MAX_SEQ,
  MAX_TASK_APIS,
  MAX_TASK_CALLS,
  parseAcceptTaskInput,
  parseSupplyResultInput,
  sha256Hex,
  WitnessFormatError,
  type AcceptTaskInput,
  type SupplyOutcome,
  type SupplyResultInput,
} from "./witness.js";

// ---------------------------------------------------------------------------------------------------------------
// Versions, limits and fixed values
// ---------------------------------------------------------------------------------------------------------------

export const DELEGATED_TERMS_VERSION = "subetha-delegated-terms-v1";
export const CHILD_MANDATE_VERSION = "subetha-child-mandate-v1";
export const CHILD_RESULT_VERSION = "subetha-child-result-v1";
export const TREE_EVENT_VERSION = "subetha-tree-v1";

/** One child level (owner decision, freeze scope). The root has depth 0; a child depth 1. */
export const MAX_TREE_DEPTH = 1;
/** Child hires per task (not per tree), counted when bound, whatever the child's outcome. */
export const MAX_CHILDREN_PER_TASK = 4;
/** Child-result payload as canonical JSON (answer, claims, at most MAX_TASK_CALLS call rows). */
export const MAX_CHILD_RESULT_BYTES = 32 * 1024;

/** Refusal codes of this file that callers record (R's journal, hire records). Fixed words, never a caller's value. */
export const DELEGATED_ERRORS = [
  "hire_not_allowed",
  "hire_depth",
  "hire_children",
  "hire_api_not_subset",
  "hire_budget_exceeds_parent",
  "hire_expiry_after_parent",
  "hire_seq_conflict",
  "hire_worker_not_allowed",
  "hire_action_invalid",
  "child_unresolved",
  "child_timeout",
  "reservation_interrupted",
  "order_id_reused",
  "tree_seq_reserved",
  "tree_child_ended",
  "tree_total",
  "tree_per_call",
  "tree_max_calls",
  "tree_expired",
  "tree_api",
  "tree_path",
] as const;
export type DelegatedError = (typeof DELEGATED_ERRORS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Primitive checks (same rules as witness.ts)
// ---------------------------------------------------------------------------------------------------------------

const ID = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * A Router quote id: the Router issues `0x` + 64 hex characters (66 characters, longer than `ID`); short ids of the
 * `ID` shape stay accepted (doubles, older Routers). Found by the real nested hire of 2026-12-05.
 */
const QUOTE_ID = /^(?:[A-Za-z0-9._-]{1,64}|0x[0-9a-fA-F]{64})$/;
const API_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,29})$/;
const DECIMAL_BLOCK = /^(0|[1-9][0-9]{0,19})$/;
const REASON = /^[A-Za-z0-9_:.-]{1,120}$/;
const CHILD_TASK_ID = /^c-[0-9a-f]{32}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}
function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function isCount(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function str(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function lp(bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([head, Buffer.from(bytes)]);
}

// ---------------------------------------------------------------------------------------------------------------
// Budgets and delegated terms (DH-2)
// ---------------------------------------------------------------------------------------------------------------

/** Decimal atomic units of the mandate's inbound asset. `perCall <= total`, both >= 1. */
export interface Budget {
  readonly total: string;
  readonly perCall: string;
  readonly maxCalls: number;
  readonly expiresAtMs: number;
}

export function parseBudget(value: unknown): Parsed<Budget> {
  if (!isRecord(value) || !exactKeys(value, ["total", "perCall", "maxCalls", "expiresAtMs"])) return fail("budget_shape");
  if (!str(value["total"], AMOUNT) || value["total"] === "0") return fail("budget_total");
  if (!str(value["perCall"], AMOUNT) || value["perCall"] === "0") return fail("budget_per_call");
  if (BigInt(value["perCall"]) > BigInt(value["total"])) return fail("budget_per_call");
  if (!isCount(value["maxCalls"], 1, MAX_TASK_CALLS)) return fail("budget_max_calls");
  if (!isTime(value["expiresAtMs"])) return fail("budget_expires");
  return { ok: true, value: { total: value["total"], perCall: value["perCall"], maxCalls: value["maxCalls"], expiresAtMs: value["expiresAtMs"] } };
}

/**
 * Sent by R as the `delegated` member of `accept_task`, only when the delegated option is on. The default path sends
 * no such member, and witness.ts's strict `parseAcceptTaskInput` is unchanged.
 *
 * - W may emit `hire` actions iff `depth < maxDepth`, at most `maxChildren` of them.
 * - `parent` exactly when `depth > 0`; a root's `rootTaskId` is its own task id, a child's is not.
 * - Advisory to W (what it may ask for); R enforces everything from its own journal (DB-1..DB-6).
 */
export interface DelegatedTerms {
  readonly version: typeof DELEGATED_TERMS_VERSION;
  readonly rootTaskId: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly maxChildren: number;
  /** The task's own budget as R enforces it (W1 uses it to size a child budget). */
  readonly budget: Budget;
  /** ENS names R will hire as children of this task (configuration; empty when hiring is not allowed). */
  readonly childNames: readonly string[];
  readonly parent?: { readonly taskId: string; readonly seq: number; readonly actionSha256: string };
}

function parseNames(raw: unknown): Parsed<string[]> {
  if (!Array.isArray(raw) || raw.length > 16) return fail("terms_child_names");
  const out: string[] = [];
  for (const name of raw) {
    if (!isEnsName(name) || out.includes(name)) return fail("terms_child_names");
    out.push(name);
  }
  return { ok: true, value: out };
}

export function parseDelegatedTerms(value: unknown): Parsed<DelegatedTerms> {
  if (!isRecord(value) || !exactKeys(value, ["version", "rootTaskId", "depth", "maxDepth", "maxChildren", "budget", "childNames"], ["parent"])) return fail("terms_shape");
  if (value["version"] !== DELEGATED_TERMS_VERSION) return fail("terms_version");
  if (!str(value["rootTaskId"], ID)) return fail("task_id");
  if (!isCount(value["maxDepth"], 0, MAX_TREE_DEPTH)) return fail("terms_depth");
  if (!isCount(value["depth"], 0, value["maxDepth"])) return fail("terms_depth");
  if (!isCount(value["maxChildren"], 0, MAX_CHILDREN_PER_TASK)) return fail("terms_children");
  const budget = parseBudget(value["budget"]);
  if (!budget.ok) return budget;
  const names = parseNames(value["childNames"]);
  if (!names.ok) return names;
  const canHire = value["depth"] < value["maxDepth"];
  if (!canHire && (value["maxChildren"] !== 0 || names.value.length !== 0)) return fail("terms_children");
  if (canHire && (value["maxChildren"] === 0 || names.value.length === 0)) return fail("terms_children");
  const parent = value["parent"];
  if ((value["depth"] > 0) !== (parent !== undefined)) return fail("terms_parent");
  let parsedParent: DelegatedTerms["parent"];
  if (parent !== undefined) {
    if (!isRecord(parent) || !exactKeys(parent, ["taskId", "seq", "actionSha256"])) return fail("terms_parent");
    if (!str(parent["taskId"], ID) || !isCount(parent["seq"], 1, MAX_SEQ) || !str(parent["actionSha256"], SHA256_HEX)) return fail("terms_parent");
    parsedParent = { taskId: parent["taskId"], seq: parent["seq"], actionSha256: parent["actionSha256"] };
  }
  return {
    ok: true,
    value: {
      version: DELEGATED_TERMS_VERSION,
      rootTaskId: value["rootTaskId"],
      depth: value["depth"],
      maxDepth: value["maxDepth"],
      maxChildren: value["maxChildren"],
      budget: budget.value,
      childNames: names.value,
      ...(parsedParent === undefined ? {} : { parent: parsedParent }),
    },
  };
}

/** "terms sha256": canonical JSON of the parsed terms. */
export function termsSha256(terms: DelegatedTerms): string {
  const parsed = parseDelegatedTerms(terms);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

export interface DelegatedAcceptInput extends AcceptTaskInput {
  readonly delegated: DelegatedTerms;
}

/** `accept_task` input with the `delegated` member (W's parser in delegated mode). */
export function parseDelegatedAcceptInput(value: unknown): Parsed<DelegatedAcceptInput> {
  if (!isRecord(value) || !exactKeys(value, ["hire", "task", "taskSecret", "delegated"])) return fail("accept_shape");
  const base = parseAcceptTaskInput({ hire: value["hire"], task: value["task"], taskSecret: value["taskSecret"] });
  if (!base.ok) return base;
  const terms = parseDelegatedTerms(value["delegated"]);
  if (!terms.ok) return terms;
  const own = base.value.task.taskId;
  if ((terms.value.depth === 0) !== (terms.value.rootTaskId === own)) return fail("terms_root");
  if (terms.value.budget.maxCalls !== base.value.task.maxCalls) return fail("terms_budget");
  return { ok: true, value: { ...base.value, delegated: terms.value } };
}

// ---------------------------------------------------------------------------------------------------------------
// Worker actions (DH-3)
// ---------------------------------------------------------------------------------------------------------------

/** W1 asks R to hire a sub-worker. A request, never an authorization: R's checks decide (DH-5, DB-2). */
export interface HireAction {
  readonly kind: "hire";
  readonly seq: number;
  /** One of the terms' `childNames`. */
  readonly ensName: string;
  readonly instruction: string;
  /** Subset of the parent's task API ids, no duplicates, in W's order (order is part of the digest). */
  readonly apiIds: readonly string[];
  readonly budget: Budget;
  /** Hire depth the child may itself use. v1: only 0 is accepted by R (one child level). */
  readonly maxDepth: number;
}

export type DelegatedNextAction =
  | { readonly kind: "call"; readonly seq: number; readonly apiId: string }
  | HireAction
  | { readonly kind: "waiting"; readonly retryAfterMs: number }
  | { readonly kind: "done" };

function parseApiIds(raw: unknown): Parsed<string[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TASK_APIS) return fail("api_ids");
  const out: string[] = [];
  for (const id of raw) {
    if (!str(id, API_ID) || out.includes(id)) return fail("api_ids");
    out.push(id);
  }
  return { ok: true, value: out };
}

export function parseHireAction(value: unknown): Parsed<HireAction> {
  if (!isRecord(value) || !exactKeys(value, ["kind", "seq", "ensName", "instruction", "apiIds", "budget", "maxDepth"])) return fail("hire_action_shape");
  if (value["kind"] !== "hire") return fail("hire_action_shape");
  if (!isCount(value["seq"], 1, MAX_SEQ)) return fail("seq");
  if (!isEnsName(value["ensName"])) return fail("ens_name_invalid");
  if (!isPlainText(value["instruction"], MAX_INSTRUCTION_CHARS) || value["instruction"].trim().length === 0) return fail("instruction");
  const apiIds = parseApiIds(value["apiIds"]);
  if (!apiIds.ok) return apiIds;
  const budget = parseBudget(value["budget"]);
  if (!budget.ok) return budget;
  if (!isCount(value["maxDepth"], 0, MAX_TREE_DEPTH)) return fail("hire_depth");
  return { ok: true, value: { kind: "hire", seq: value["seq"], ensName: value["ensName"], instruction: value["instruction"], apiIds: apiIds.value, budget: budget.value, maxDepth: value["maxDepth"] } };
}

/** "action sha256": canonical JSON of the parsed hire action (kind and seq included). R persists it before anything else. */
export function hireActionSha256(action: HireAction): string {
  const parsed = parseHireAction(action);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

/** `next_action` in delegated mode: witness.ts's three forms plus `hire`. */
export function parseDelegatedNextAction(value: unknown): Parsed<DelegatedNextAction> {
  if (!isRecord(value)) return fail("next_action_shape");
  switch (value["kind"]) {
    case "call":
      if (!exactKeys(value, ["kind", "seq", "apiId"])) return fail("next_action_shape");
      if (!isCount(value["seq"], 1, MAX_SEQ)) return fail("seq");
      if (!str(value["apiId"], API_ID)) return fail("api_id");
      return { ok: true, value: { kind: "call", seq: value["seq"], apiId: value["apiId"] } };
    case "hire":
      return parseHireAction(value);
    case "waiting":
      if (!exactKeys(value, ["kind", "retryAfterMs"])) return fail("next_action_shape");
      if (!isCount(value["retryAfterMs"], 0, MAX_NEXT_ACTION_RETRY_MS)) return fail("retry_after");
      return { ok: true, value: { kind: "waiting", retryAfterMs: value["retryAfterMs"] } };
    case "done":
      if (!exactKeys(value, ["kind"])) return fail("next_action_shape");
      return { ok: true, value: { kind: "done" } };
    default:
      return fail("next_action_kind");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Child mandate (DH-4, DH-7)
// ---------------------------------------------------------------------------------------------------------------

/** R's binding record of one child hire; persisted (with `child_bound`) before R resolves or contacts the child. */
export interface ChildMandate {
  readonly version: typeof CHILD_MANDATE_VERSION;
  readonly rootTaskId: string;
  readonly parentTaskId: string;
  readonly parentSeq: number;
  readonly actionSha256: string;
  readonly childTaskId: string;
  readonly ensName: string;
  readonly instruction: string;
  readonly apiIds: readonly string[];
  readonly budget: Budget;
  readonly depth: number;
  readonly maxDepth: number;
}

const CHILD_TASK_DOMAIN = "subetha-child-task-v1";

/**
 * Deterministic, so a resumed hire seq maps to the same child:
 * `c-` + hex of the first 16 bytes of sha256(lp(domain) ‖ lp(root) ‖ lp(parent) ‖ lp(decimal seq) ‖ lp(action digest bytes)),
 * lp = 4-byte big-endian length prefix. 34 characters, a valid task id; today's `deriveOrderId(childTaskId, n, r16)`
 * binds the child's order ids to it unchanged.
 */
export function childTaskIdOf(rootTaskId: string, parentTaskId: string, parentSeq: number, actionSha256: string): string {
  if (!str(rootTaskId, ID) || !str(parentTaskId, ID)) throw new WitnessFormatError("task_id");
  if (!isCount(parentSeq, 1, MAX_SEQ)) throw new WitnessFormatError("seq");
  if (!str(actionSha256, SHA256_HEX)) throw new WitnessFormatError("action_sha256");
  const digest = sha256Hex(Buffer.concat([lp(Buffer.from(CHILD_TASK_DOMAIN)), lp(Buffer.from(rootTaskId)), lp(Buffer.from(parentTaskId)), lp(Buffer.from(String(parentSeq))), lp(Buffer.from(actionSha256, "hex"))]));
  return `c-${digest.slice(0, 32)}`;
}

export function parseChildMandate(value: unknown): Parsed<ChildMandate> {
  const keys = ["version", "rootTaskId", "parentTaskId", "parentSeq", "actionSha256", "childTaskId", "ensName", "instruction", "apiIds", "budget", "depth", "maxDepth"];
  if (!isRecord(value) || !exactKeys(value, keys)) return fail("child_mandate_shape");
  if (value["version"] !== CHILD_MANDATE_VERSION) return fail("child_mandate_version");
  if (!str(value["rootTaskId"], ID) || !str(value["parentTaskId"], ID)) return fail("task_id");
  if (!isCount(value["parentSeq"], 1, MAX_SEQ)) return fail("seq");
  if (!str(value["actionSha256"], SHA256_HEX)) return fail("action_sha256");
  if (!str(value["childTaskId"], CHILD_TASK_ID)) return fail("child_task_id");
  if (childTaskIdOf(value["rootTaskId"], value["parentTaskId"], value["parentSeq"], value["actionSha256"]) !== value["childTaskId"]) return fail("child_task_id");
  if (!isEnsName(value["ensName"])) return fail("ens_name_invalid");
  if (!isPlainText(value["instruction"], MAX_INSTRUCTION_CHARS) || value["instruction"].trim().length === 0) return fail("instruction");
  const apiIds = parseApiIds(value["apiIds"]);
  if (!apiIds.ok) return apiIds;
  const budget = parseBudget(value["budget"]);
  if (!budget.ok) return budget;
  if (!isCount(value["depth"], 1, MAX_TREE_DEPTH) || !isCount(value["maxDepth"], value["depth"], MAX_TREE_DEPTH)) return fail("hire_depth");
  // One level (v1): a child's parent is the root.
  if (value["depth"] !== 1 || value["rootTaskId"] !== value["parentTaskId"]) return fail("hire_depth");
  // The mandate must be exactly the bound action: rebuild the action and compare digests.
  const rebuilt = { kind: "hire", seq: value["parentSeq"], ensName: value["ensName"], instruction: value["instruction"], apiIds: apiIds.value, budget: budget.value, maxDepth: value["maxDepth"] - value["depth"] };
  if (canonicalJsonSha256(rebuilt) !== value["actionSha256"]) return fail("child_mandate_action");
  return {
    ok: true,
    value: {
      version: CHILD_MANDATE_VERSION,
      rootTaskId: value["rootTaskId"],
      parentTaskId: value["parentTaskId"],
      parentSeq: value["parentSeq"],
      actionSha256: value["actionSha256"],
      childTaskId: value["childTaskId"],
      ensName: value["ensName"],
      instruction: value["instruction"],
      apiIds: apiIds.value,
      budget: budget.value,
      depth: value["depth"],
      maxDepth: value["maxDepth"],
    },
  };
}

/** Builds the child mandate of a (parsed) hire action. Policy checks are separate (`checkHire`). */
export function childMandateOf(action: HireAction, parent: { readonly rootTaskId: string; readonly taskId: string; readonly depth: number }): ChildMandate {
  const actionSha256 = hireActionSha256(action);
  const depth = parent.depth + 1;
  const parsed = parseChildMandate({
    version: CHILD_MANDATE_VERSION,
    rootTaskId: parent.rootTaskId,
    parentTaskId: parent.taskId,
    parentSeq: action.seq,
    actionSha256,
    childTaskId: childTaskIdOf(parent.rootTaskId, parent.taskId, action.seq, actionSha256),
    ensName: action.ensName,
    instruction: action.instruction,
    apiIds: [...action.apiIds],
    budget: { ...action.budget },
    depth,
    maxDepth: depth + action.maxDepth,
  });
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return parsed.value;
}

/** "child mandate sha256": canonical JSON of the parsed child mandate. */
export function childMandateSha256(mandate: ChildMandate): string {
  const parsed = parseChildMandate(mandate);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

// ---------------------------------------------------------------------------------------------------------------
// Budget tree (DB-1..DB-7): nodes, journal events, the ancestor accounting rule and the hire check
// ---------------------------------------------------------------------------------------------------------------

/** One node's limits, as R knows them from its own mandate (root) or child mandate (child). */
export interface TreeNode {
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly depth: number;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly apiIds: readonly string[];
  readonly budget: Budget;
}

/**
 * Lines of R's one root journal (`tree.jsonl` in the root task home; R1 owns the file and adds an `at` timestamp,
 * append + fsync as `ledger.ts`). `tree_reserved` is the single fsynced append that charges one quoted call against
 * EVERY node of `path` (root first, leaf last), written BEFORE signing. It is never removed; an uncertain call stays
 * charged. R also keeps writing the existing per-home `ledger.jsonl` events for each call (unchanged verdicts).
 */
export type TreeEvent =
  | { readonly type: "tree_root"; readonly v: typeof TREE_EVENT_VERSION; readonly node: TreeNode }
  | { readonly type: "child_bound"; readonly v: typeof TREE_EVENT_VERSION; readonly parentTaskId: string; readonly seq: number; readonly actionSha256: string; readonly childMandateSha256: string; readonly node: TreeNode }
  | { readonly type: "child_refused"; readonly v: typeof TREE_EVENT_VERSION; readonly parentTaskId: string; readonly seq: number; readonly actionSha256: string; readonly reason: string }
  | {
      readonly type: "tree_reserved";
      readonly v: typeof TREE_EVENT_VERSION;
      readonly path: readonly string[];
      readonly seq: number;
      readonly callNumber: number;
      readonly apiId: string;
      readonly orderId: string;
      readonly intentSha256: string;
      readonly quoteId: string;
      readonly paymentId: string;
      readonly total: string;
    }
  | { readonly type: "child_ended"; readonly v: typeof TREE_EVENT_VERSION; readonly childTaskId: string; readonly status: "answered" | "no_answer"; readonly childResultSha256: string };

function parseTreeNode(value: unknown): Parsed<TreeNode> {
  if (!isRecord(value) || !exactKeys(value, ["taskId", "parentTaskId", "depth", "maxDepth", "maxChildren", "apiIds", "budget"])) return fail("tree_node");
  if (!str(value["taskId"], ID)) return fail("tree_node");
  if (value["parentTaskId"] !== null && !str(value["parentTaskId"], ID)) return fail("tree_node");
  if (!isCount(value["maxDepth"], 0, MAX_TREE_DEPTH) || !isCount(value["depth"], 0, value["maxDepth"])) return fail("tree_node");
  if ((value["depth"] === 0) !== (value["parentTaskId"] === null)) return fail("tree_node");
  if (!isCount(value["maxChildren"], 0, MAX_CHILDREN_PER_TASK)) return fail("tree_node");
  const apiIds = parseApiIds(value["apiIds"]);
  if (!apiIds.ok) return fail("tree_node");
  const budget = parseBudget(value["budget"]);
  if (!budget.ok) return fail("tree_node");
  return { ok: true, value: { taskId: value["taskId"], parentTaskId: value["parentTaskId"] as string | null, depth: value["depth"], maxDepth: value["maxDepth"], maxChildren: value["maxChildren"], apiIds: apiIds.value, budget: budget.value } };
}

/** Strict parse of one journal line (without R1's `at`). A line that fails stops R: the budget is then untrustworthy. */
export function parseTreeEvent(value: unknown): Parsed<TreeEvent> {
  if (!isRecord(value) || value["v"] !== TREE_EVENT_VERSION) return fail("tree_event");
  const v = TREE_EVENT_VERSION;
  switch (value["type"]) {
    case "tree_root": {
      if (!exactKeys(value, ["type", "v", "node"])) return fail("tree_event");
      const node = parseTreeNode(value["node"]);
      if (!node.ok || node.value.depth !== 0) return fail("tree_event");
      return { ok: true, value: { type: "tree_root", v, node: node.value } };
    }
    case "child_bound": {
      if (!exactKeys(value, ["type", "v", "parentTaskId", "seq", "actionSha256", "childMandateSha256", "node"])) return fail("tree_event");
      const node = parseTreeNode(value["node"]);
      if (!node.ok || node.value.depth === 0 || node.value.parentTaskId !== value["parentTaskId"] || !str(node.value.taskId, CHILD_TASK_ID)) return fail("tree_event");
      if (!str(value["parentTaskId"], ID) || !isCount(value["seq"], 1, MAX_SEQ) || !str(value["actionSha256"], SHA256_HEX) || !str(value["childMandateSha256"], SHA256_HEX)) return fail("tree_event");
      return { ok: true, value: { type: "child_bound", v, parentTaskId: value["parentTaskId"], seq: value["seq"], actionSha256: value["actionSha256"], childMandateSha256: value["childMandateSha256"], node: node.value } };
    }
    case "child_refused":
      if (!exactKeys(value, ["type", "v", "parentTaskId", "seq", "actionSha256", "reason"])) return fail("tree_event");
      if (!str(value["parentTaskId"], ID) || !isCount(value["seq"], 1, MAX_SEQ) || !str(value["actionSha256"], SHA256_HEX) || !str(value["reason"], REASON)) return fail("tree_event");
      return { ok: true, value: { type: "child_refused", v, parentTaskId: value["parentTaskId"], seq: value["seq"], actionSha256: value["actionSha256"], reason: value["reason"] } };
    case "tree_reserved": {
      if (!exactKeys(value, ["type", "v", "path", "seq", "callNumber", "apiId", "orderId", "intentSha256", "quoteId", "paymentId", "total"])) return fail("tree_event");
      const path = value["path"];
      if (!Array.isArray(path) || path.length < 1 || path.length > MAX_TREE_DEPTH + 1 || !path.every((id) => str(id, ID)) || new Set(path).size !== path.length) return fail("tree_event");
      if (!isCount(value["seq"], 1, MAX_SEQ) || !isCount(value["callNumber"], 1, 1000) || !str(value["apiId"], API_ID)) return fail("tree_event");
      if (!str(value["orderId"], ORDER_ID_PATTERN) || !str(value["intentSha256"], SHA256_HEX) || !str(value["quoteId"], QUOTE_ID) || !str(value["paymentId"], ID)) return fail("tree_event");
      if (!str(value["total"], AMOUNT)) return fail("tree_event");
      return {
        ok: true,
        value: {
          type: "tree_reserved",
          v,
          path: [...(path as string[])],
          seq: value["seq"],
          callNumber: value["callNumber"],
          apiId: value["apiId"],
          orderId: value["orderId"],
          intentSha256: value["intentSha256"],
          quoteId: value["quoteId"],
          paymentId: value["paymentId"],
          total: value["total"],
        },
      };
    }
    case "child_ended":
      if (!exactKeys(value, ["type", "v", "childTaskId", "status", "childResultSha256"])) return fail("tree_event");
      if (!str(value["childTaskId"], CHILD_TASK_ID) || (value["status"] !== "answered" && value["status"] !== "no_answer") || !str(value["childResultSha256"], SHA256_HEX)) return fail("tree_event");
      return { ok: true, value: { type: "child_ended", v, childTaskId: value["childTaskId"], status: value["status"], childResultSha256: value["childResultSha256"] } };
    default:
      return fail("tree_event");
  }
}

export interface NodeUsage {
  readonly consumed: bigint;
  readonly calls: number;
  readonly children: number;
}
export type HireSeqState =
  | { readonly state: "bound"; readonly actionSha256: string; readonly childTaskId: string }
  | { readonly state: "refused"; readonly actionSha256: string; readonly reason: string };

export interface TreeReservation {
  readonly path: readonly string[];
  readonly seq: number;
  readonly callNumber: number;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly paymentId: string;
  readonly quoteId: string;
  readonly total: string;
}

export interface TreeState {
  readonly rootTaskId: string;
  readonly nodes: ReadonlyMap<string, TreeNode>;
  readonly usage: ReadonlyMap<string, NodeUsage>;
  /** Every order id charged anywhere in the tree. */
  readonly usedOrderIds: ReadonlySet<string>;
  /** `${parentTaskId}\n${seq}` → the terminal decision for a hire seq (bound or refused, never both). */
  readonly hireSeqs: ReadonlyMap<string, HireSeqState>;
  /** `${leafTaskId}\n${seq}` → the reservation of that worker request (at most one per seq). */
  readonly reservations: ReadonlyMap<string, TreeReservation>;
  /** Children with `child_ended`. */
  readonly ended: ReadonlySet<string>;
}

function isChainPath(nodes: ReadonlyMap<string, TreeNode>, path: readonly string[]): boolean {
  if (path.length === 0) return false;
  for (let index = 0; index < path.length; index += 1) {
    const node = nodes.get(path[index]!);
    if (node === undefined || node.depth !== index) return false;
    if (index === 0 ? node.parentTaskId !== null : node.parentTaskId !== path[index - 1]) return false;
  }
  return true;
}

/**
 * Projection of the journal (DB-1 counting rule): every `tree_reserved` adds its total and one call to EVERY node of
 * its path; every `child_bound` adds one child to its parent. Throws on any history the writer could not have
 * produced, so R stops instead of guessing: root not first or repeated; unknown parent; a child id that is not
 * `childTaskIdOf(...)`; a child node wider than its parent (APIs, per-call, total, calls, expiry); a second decision
 * at a hire seq (bound after refused, refused after bound, or a refusal with another digest or reason — an identical
 * refusal line is idempotent); a path that is not a root-to-node chain; a second reservation for the same
 * (node, seq) or (node, callNumber); a reused order id; any node over a limit after a reservation; `child_ended` for
 * an unknown or already ended child.
 */
export function treeStateOf(events: readonly TreeEvent[]): TreeState {
  const nodes = new Map<string, TreeNode>();
  const usage = new Map<string, { consumed: bigint; calls: number; children: number }>();
  const usedOrderIds = new Set<string>();
  const hireSeqs = new Map<string, HireSeqState>();
  const reservations = new Map<string, TreeReservation>();
  const callNumbers = new Set<string>();
  const ended = new Set<string>();
  let rootTaskId = "";
  const bad = (code: string): never => {
    throw new WitnessFormatError(code);
  };
  const add = (node: TreeNode): void => {
    if (nodes.has(node.taskId)) bad("tree_duplicate_node");
    nodes.set(node.taskId, node);
    usage.set(node.taskId, { consumed: 0n, calls: 0, children: 0 });
  };
  events.forEach((event, index) => {
    if ((index === 0) !== (event.type === "tree_root")) bad("tree_root");
    if (event.type === "tree_root") {
      rootTaskId = event.node.taskId;
      add(event.node);
    } else if (event.type === "child_bound") {
      const parent = nodes.get(event.parentTaskId) ?? bad("tree_path");
      const child = event.node;
      if (child.depth !== parent.depth + 1 || child.depth > parent.maxDepth || child.maxDepth > parent.maxDepth) bad("tree_path");
      if (child.taskId !== childTaskIdOf(rootTaskId, event.parentTaskId, event.seq, event.actionSha256)) bad("tree_child_id");
      if (!child.apiIds.every((id) => parent.apiIds.includes(id))) bad("tree_child_wider");
      if (BigInt(child.budget.perCall) > BigInt(parent.budget.perCall) || BigInt(child.budget.total) > BigInt(parent.budget.total)) bad("tree_child_wider");
      if (child.budget.maxCalls > parent.budget.maxCalls || child.budget.expiresAtMs > parent.budget.expiresAtMs) bad("tree_child_wider");
      if (child.depth === child.maxDepth && child.maxChildren !== 0) bad("tree_child_wider");
      // Remaining capacity of every ancestor at binding time (what checkHire required).
      for (let id: string | null = parent.taskId; id !== null; id = nodes.get(id)!.parentTaskId) {
        const node = nodes.get(id)!;
        const u = usage.get(id)!;
        if (BigInt(child.budget.total) > BigInt(node.budget.total) - u.consumed || child.budget.maxCalls > node.budget.maxCalls - u.calls) bad("tree_child_wider");
      }
      if (ended.has(parent.taskId)) bad("tree_child_ended");
      const key = `${event.parentTaskId}\n${event.seq}`;
      if (hireSeqs.has(key) || reservations.has(key)) bad("tree_rebound");
      if (usage.get(parent.taskId)!.children + 1 > parent.maxChildren) bad("tree_over_limit");
      hireSeqs.set(key, { state: "bound", actionSha256: event.actionSha256, childTaskId: child.taskId });
      add(child);
      usage.get(parent.taskId)!.children += 1;
    } else if (event.type === "child_refused") {
      if (!nodes.has(event.parentTaskId)) bad("tree_path");
      const key = `${event.parentTaskId}\n${event.seq}`;
      const seen = hireSeqs.get(key);
      if (reservations.has(key)) bad("tree_rebound");
      if (seen === undefined) hireSeqs.set(key, { state: "refused", actionSha256: event.actionSha256, reason: event.reason });
      else if (seen.state !== "refused" || seen.actionSha256 !== event.actionSha256 || seen.reason !== event.reason) bad("tree_rebound");
    } else if (event.type === "tree_reserved") {
      if (!isChainPath(nodes, event.path)) bad("tree_path");
      const leaf = event.path[event.path.length - 1]!;
      const seqKey = `${leaf}\n${event.seq}`;
      const callKey = `${leaf}\n#${event.callNumber}`;
      if (reservations.has(seqKey) || callNumbers.has(callKey) || hireSeqs.has(seqKey)) bad("tree_rereserved");
      if (event.path.some((id) => ended.has(id))) bad("tree_child_ended");
      if (usedOrderIds.has(event.orderId)) bad("tree_order_reused");
      usedOrderIds.add(event.orderId);
      callNumbers.add(callKey);
      reservations.set(seqKey, { path: event.path, seq: event.seq, callNumber: event.callNumber, orderId: event.orderId, intentSha256: event.intentSha256, paymentId: event.paymentId, quoteId: event.quoteId, total: event.total });
      const total = BigInt(event.total);
      for (const id of event.path) {
        const node = nodes.get(id)!;
        const u = usage.get(id)!;
        u.consumed += total;
        u.calls += 1;
        if (!node.apiIds.includes(event.apiId) || total > BigInt(node.budget.perCall) || u.consumed > BigInt(node.budget.total) || u.calls > node.budget.maxCalls) bad("tree_over_limit");
      }
    } else {
      const child = nodes.get(event.childTaskId);
      if (child === undefined || child.depth === 0 || ended.has(event.childTaskId)) bad("tree_child_ended");
      ended.add(event.childTaskId);
    }
  });
  return { rootTaskId, nodes, usage, usedOrderIds, hireSeqs, reservations, ended };
}

/**
 * Resume reconciliation (DB-7): the reservation already journaled for this worker request, if any. R calls it for
 * every resumed (node, seq) BEFORE planning; a hit is never planned again (see the spec for the per-home cases).
 */
export function reservationOf(state: TreeState, taskId: string, seq: number): TreeReservation | undefined {
  return state.reservations.get(`${taskId}\n${seq}`);
}

/** Root-first path of a node. Throws if the node is unknown. */
export function treePathOf(state: TreeState, taskId: string): string[] {
  const out: string[] = [];
  let current = state.nodes.get(taskId);
  while (current !== undefined) {
    out.unshift(current.taskId);
    if (out.length > MAX_TREE_DEPTH + 1) throw new WitnessFormatError("tree_path");
    current = current.parentTaskId === null ? undefined : state.nodes.get(current.parentTaskId);
  }
  if (!isChainPath(state.nodes, out)) throw new WitnessFormatError("tree_path");
  return out;
}

/**
 * The ancestor check of one quoted call (DB-2, DB-3), run inside R's single-writer section immediately before
 * appending `tree_reserved` (same section, no await in between): no reservation yet for this (node, seq) or
 * (node, callNumber), the order id is unused in the whole tree, and for EVERY node of the path the API is allowed,
 * the node has not expired, total <= perCall, consumed + total <= total and calls + 1 <= maxCalls. Returns the path
 * to write.
 */
export function checkTreeReservation(
  state: TreeState,
  leafTaskId: string,
  call: { readonly seq: number; readonly callNumber: number; readonly apiId: string; readonly total: string; readonly orderId: string },
  nowMs: number,
): Parsed<{ readonly path: readonly string[] }> {
  let path: string[];
  try {
    path = treePathOf(state, leafTaskId);
  } catch {
    return fail("tree_path");
  }
  if (!isCount(call.seq, 1, MAX_SEQ) || !isCount(call.callNumber, 1, 1000)) return fail("tree_seq_reserved");
  const seqKey = `${leafTaskId}\n${call.seq}`;
  if (state.reservations.has(seqKey) || state.hireSeqs.has(seqKey) || [...state.reservations.values()].some((r) => r.path[r.path.length - 1] === leafTaskId && r.callNumber === call.callNumber)) return fail("tree_seq_reserved");
  if (path.some((id) => state.ended.has(id))) return fail("tree_child_ended");
  if (!str(call.total, AMOUNT)) return fail("tree_total");
  if (!str(call.orderId, ORDER_ID_PATTERN) || state.usedOrderIds.has(call.orderId)) return fail("order_id_reused");
  const total = BigInt(call.total);
  for (const id of path) {
    const node = state.nodes.get(id)!;
    const u = state.usage.get(id)!;
    if (!node.apiIds.includes(call.apiId)) return fail("tree_api");
    if (!(nowMs < node.budget.expiresAtMs)) return fail("tree_expired");
    if (total > BigInt(node.budget.perCall)) return fail("tree_per_call");
    if (u.consumed + total > BigInt(node.budget.total)) return fail("tree_total");
    if (u.calls + 1 > node.budget.maxCalls) return fail("tree_max_calls");
  }
  return { ok: true, value: { path } };
}

/**
 * What R does with one hire action (DH-4, DH-5):
 * - `bind`: append `child_bound` (with `childMandateOf(action, ...)`), then resolve and hire.
 * - `resume`: the same action was bound before; continue that child (same `childTaskId`), never hire again.
 * - `refuse` with `journal: true`: a new refusal; append `child_refused`, then supply `refused` with `reason`.
 * - `refuse` with `journal: false`: nothing to append — either a replay of the persisted refusal (supply its original
 *   `reason` again) or a conflicting/invalid action at that seq (`hire_seq_conflict` / `hire_action_invalid`; the
 *   persisted decision of the seq stands).
 */
export type HireDecision =
  | { readonly kind: "bind"; readonly actionSha256: string }
  | { readonly kind: "resume"; readonly actionSha256: string; readonly childTaskId: string }
  | { readonly kind: "refuse"; readonly reason: string; readonly journal: boolean };

/**
 * The hire check, before `child_bound` and before any network call: replay rules first (above); then the parent may
 * hire (depth, children), the name is one of `allowedNames` (configuration), the APIs are a subset of the parent's,
 * the child expires no later than the parent, and the child's budget fits every ancestor's per-call cap and
 * REMAINING total and calls. Binding reserves nothing: the parent, its siblings and the child share the ancestors'
 * remaining budget, and every call is checked again by `checkTreeReservation`.
 */
export function checkHire(state: TreeState, parentTaskId: string, action: HireAction, allowedNames: readonly string[], nowMs: number): HireDecision {
  const refuse = (reason: DelegatedError, journal = true): HireDecision => ({ kind: "refuse", reason, journal });
  const parsed = parseHireAction(action);
  if (!parsed.ok) return refuse("hire_action_invalid", false);
  const parent = state.nodes.get(parentTaskId);
  if (parent === undefined) return refuse("tree_path", false);
  const actionSha256 = canonicalJsonSha256(parsed.value);
  if (state.reservations.has(`${parentTaskId}\n${action.seq}`)) return refuse("hire_seq_conflict", false);
  const seen = state.hireSeqs.get(`${parentTaskId}\n${action.seq}`);
  if (seen !== undefined) {
    if (seen.actionSha256 !== actionSha256) return refuse("hire_seq_conflict", false);
    return seen.state === "bound" ? { kind: "resume", actionSha256, childTaskId: seen.childTaskId } : { kind: "refuse", reason: seen.reason, journal: false };
  }
  if (!(parent.depth < parent.maxDepth)) return refuse("hire_not_allowed");
  if (parent.depth + 1 + action.maxDepth > parent.maxDepth) return refuse("hire_depth");
  if (state.usage.get(parentTaskId)!.children + 1 > parent.maxChildren) return refuse("hire_children");
  if (!allowedNames.includes(action.ensName)) return refuse("hire_worker_not_allowed");
  if (!action.apiIds.every((id) => parent.apiIds.includes(id))) return refuse("hire_api_not_subset");
  if (!(nowMs < action.budget.expiresAtMs) || action.budget.expiresAtMs > parent.budget.expiresAtMs) return refuse("hire_expiry_after_parent");
  for (const id of treePathOf(state, parentTaskId)) {
    const node = state.nodes.get(id)!;
    const u = state.usage.get(id)!;
    if (!(nowMs < node.budget.expiresAtMs)) return refuse("hire_expiry_after_parent");
    if (BigInt(action.budget.total) > BigInt(node.budget.total) - u.consumed) return refuse("hire_budget_exceeds_parent");
    if (BigInt(action.budget.perCall) > BigInt(node.budget.perCall)) return refuse("hire_budget_exceeds_parent");
    if (action.budget.maxCalls > node.budget.maxCalls - u.calls) return refuse("hire_budget_exceeds_parent");
  }
  return { kind: "bind", actionSha256 };
}

// ---------------------------------------------------------------------------------------------------------------
// Child result (DH-8, DH-9)
// ---------------------------------------------------------------------------------------------------------------

export interface ChildCallSummary {
  readonly callNumber: number;
  readonly outcome: SupplyOutcome;
  /** Which party verified the proof (witness Q-4); non-null exactly when verified. */
  readonly proofBy: "requester" | "router" | null;
  readonly paymentId: string | null;
  readonly bundleSha256: string | null;
  /** sha256 of the exact text R supplied to the child for this call. */
  readonly textSha256: string | null;
}

/**
 * What R supplies to W1 for a hire seq, once the child ended. Persisted whole before sending; idempotent on resume.
 * `answer`, `claims` and `answerSignature` are W2's: untrusted prose whose signature (checked by R against W2's pinned
 * address, `answerSignatureValid`) authenticates authorship only. W1's own final signature commits to this payload's
 * digest through the supplied transcript (DH-9).
 *
 * Unresolved child (ENS resolution or hire failed after `child_bound`): `worker.address` and `worker.block` are null,
 * status `no_answer`, no acceptance, no signature, no calls, and a fixed `reason`.
 */
export interface ChildResult {
  readonly version: typeof CHILD_RESULT_VERSION;
  readonly rootTaskId: string;
  readonly parentTaskId: string;
  readonly parentSeq: number;
  readonly actionSha256: string;
  readonly childTaskId: string;
  readonly childMandateSha256: string;
  /** `address` and `block` are both null exactly when the child was never resolved (then status is `no_answer`). */
  readonly worker: { readonly ensName: string; readonly address: string | null; readonly block: string | null };
  readonly status: "answered" | "no_answer";
  readonly acceptanceSha256: string | null;
  readonly acceptanceValid: boolean;
  readonly answer: string | null;
  readonly claims: readonly AnswerClaim[];
  readonly answerSignature: string | null;
  readonly answerSignatureValid: boolean;
  /** The child's "supplied sha256" (witness 7.2) from R's own record. */
  readonly suppliedSha256: string;
  readonly calls: readonly ChildCallSummary[];
  readonly reason: string | null;
}

/** W1's claim may cite a child's call: `childTaskId` + the child's `callNumber`. Without it, W1's own call. */
export interface DelegatedClaim extends AnswerClaim {
  readonly childTaskId?: string;
}

function parseAnswerClaims(raw: unknown, allowChild: boolean): Parsed<DelegatedClaim[]> {
  if (!Array.isArray(raw) || raw.length > MAX_CLAIMS) return fail("claims_too_many");
  const out: DelegatedClaim[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !exactKeys(entry, ["text", "callNumber", "quote"], allowChild ? ["childTaskId"] : [])) return fail("claim_shape");
    if (!isPlainText(entry["text"], 400) || entry["text"].length === 0) return fail("claim_text");
    if (!isCount(entry["callNumber"], 1, 1000)) return fail("claim_call_number");
    if (!isPlainText(entry["quote"], 200) || entry["quote"].trim().length === 0 || entry["quote"].includes("\n")) return fail("claim_quote");
    if (entry["childTaskId"] !== undefined && !str(entry["childTaskId"], CHILD_TASK_ID)) return fail("claim_child_task_id");
    out.push({ text: entry["text"], callNumber: entry["callNumber"], quote: entry["quote"], ...(entry["childTaskId"] === undefined ? {} : { childTaskId: entry["childTaskId"] as string }) });
  }
  return { ok: true, value: out };
}

export function parseChildResult(value: unknown): Parsed<ChildResult> {
  const keys = ["version", "rootTaskId", "parentTaskId", "parentSeq", "actionSha256", "childTaskId", "childMandateSha256", "worker", "status", "acceptanceSha256", "acceptanceValid", "answer", "claims", "answerSignature", "answerSignatureValid", "suppliedSha256", "calls", "reason"];
  if (!isRecord(value) || !exactKeys(value, keys)) return fail("child_result_shape");
  if (value["version"] !== CHILD_RESULT_VERSION) return fail("child_result_version");
  if (!str(value["rootTaskId"], ID) || !str(value["parentTaskId"], ID)) return fail("task_id");
  if (!isCount(value["parentSeq"], 1, MAX_SEQ)) return fail("seq");
  if (!str(value["actionSha256"], SHA256_HEX) || !str(value["childMandateSha256"], SHA256_HEX) || !str(value["suppliedSha256"], SHA256_HEX)) return fail("child_result_digest");
  if (!str(value["childTaskId"], CHILD_TASK_ID) || childTaskIdOf(value["rootTaskId"], value["parentTaskId"], value["parentSeq"], value["actionSha256"]) !== value["childTaskId"]) return fail("child_task_id");
  const worker = value["worker"];
  if (!isRecord(worker) || !exactKeys(worker, ["ensName", "address", "block"]) || !isEnsName(worker["ensName"])) return fail("child_result_worker");
  const unresolved = worker["address"] === null && worker["block"] === null;
  if (!unresolved && (!isChecksumAddress(worker["address"]) || !str(worker["block"], DECIMAL_BLOCK))) return fail("child_result_worker");
  const status = value["status"];
  if (status !== "answered" && status !== "no_answer") return fail("child_result_status");
  if (unresolved && (status !== "no_answer" || value["reason"] !== "child_unresolved" || value["acceptanceSha256"] !== null || !Array.isArray(value["calls"]) || value["calls"].length !== 0)) return fail("child_result_unresolved");
  const acceptance = value["acceptanceSha256"];
  if (acceptance !== null && !str(acceptance, SHA256_HEX)) return fail("child_result_acceptance");
  if (typeof value["acceptanceValid"] !== "boolean" || (value["acceptanceValid"] && acceptance === null)) return fail("child_result_acceptance");
  const answer = value["answer"];
  const signature = value["answerSignature"];
  if (answer !== null && !isPlainText(answer, MAX_ANSWER_CHARS)) return fail("answer_text");
  if (signature !== null && !isSignatureHex(signature)) return fail("signature");
  if (typeof value["answerSignatureValid"] !== "boolean" || (value["answerSignatureValid"] && signature === null)) return fail("child_result_signature");
  const claims = parseAnswerClaims(value["claims"], false);
  if (!claims.ok) return claims;
  if (status === "answered" ? answer === null || signature === null : answer !== null || signature !== null || claims.value.length > 0) return fail("child_result_status");
  const reason = value["reason"];
  if (reason !== null && !str(reason, REASON)) return fail("reason");
  if (status === "no_answer" && reason === null) return fail("reason_required");
  const rawCalls = value["calls"];
  if (!Array.isArray(rawCalls) || rawCalls.length > MAX_TASK_CALLS) return fail("child_result_calls");
  const calls: ChildCallSummary[] = [];
  let last = 0;
  for (const row of rawCalls) {
    if (!isRecord(row) || !exactKeys(row, ["callNumber", "outcome", "proofBy", "paymentId", "bundleSha256", "textSha256"])) return fail("child_result_calls");
    if (!isCount(row["callNumber"], 1, 1000) || row["callNumber"] <= last) return fail("child_result_calls");
    last = row["callNumber"];
    const outcome = row["outcome"];
    if (outcome !== "verified" && outcome !== "not_verified" && outcome !== "refused" && outcome !== "failed") return fail("child_result_calls");
    const proofBy = row["proofBy"];
    if (proofBy !== null && proofBy !== "requester" && proofBy !== "router") return fail("child_result_calls");
    if ((outcome === "verified") !== (proofBy !== null)) return fail("child_result_calls");
    if (row["paymentId"] !== null && !str(row["paymentId"], ID)) return fail("child_result_calls");
    if (row["bundleSha256"] !== null && !str(row["bundleSha256"], SHA256_HEX)) return fail("child_result_calls");
    if (row["textSha256"] !== null && !str(row["textSha256"], SHA256_HEX)) return fail("child_result_calls");
    if (outcome === "verified" && (row["paymentId"] === null || row["bundleSha256"] === null || row["textSha256"] === null)) return fail("child_result_calls");
    calls.push({ callNumber: row["callNumber"], outcome, proofBy, paymentId: row["paymentId"] as string | null, bundleSha256: row["bundleSha256"] as string | null, textSha256: row["textSha256"] as string | null });
  }
  const parsed: ChildResult = {
    version: CHILD_RESULT_VERSION,
    rootTaskId: value["rootTaskId"],
    parentTaskId: value["parentTaskId"],
    parentSeq: value["parentSeq"],
    actionSha256: value["actionSha256"],
    childTaskId: value["childTaskId"],
    childMandateSha256: value["childMandateSha256"],
    worker: { ensName: worker["ensName"], address: worker["address"] as string | null, block: worker["block"] as string | null },
    status,
    acceptanceSha256: acceptance as string | null,
    acceptanceValid: value["acceptanceValid"],
    answer: answer as string | null,
    claims: claims.value.map((c) => ({ text: c.text, callNumber: c.callNumber, quote: c.quote })),
    answerSignature: signature as string | null,
    answerSignatureValid: value["answerSignatureValid"],
    suppliedSha256: value["suppliedSha256"],
    calls,
    reason: reason as string | null,
  };
  if (Buffer.byteLength(canonicalJson(parsed), "utf8") > MAX_CHILD_RESULT_BYTES) return fail("child_result_too_large");
  return { ok: true, value: parsed };
}

/** "child result sha256": canonical JSON of the parsed payload; the digest column of the hire seq's supplied entry. */
export function childResultSha256(result: ChildResult): string {
  const parsed = parseChildResult(result);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

export interface ChildSupplyInput {
  readonly taskId: string;
  readonly taskSecret: string;
  readonly seq: number;
  readonly outcome: "child_result";
  readonly child: ChildResult;
  readonly childSha256: string;
}
export type DelegatedSupplyInput = SupplyResultInput | ChildSupplyInput;

/**
 * `supply_result` in delegated mode: witness.ts's forms (a refused hire uses `refused` with a DELEGATED_ERRORS reason)
 * plus `child_result` for a hire seq whose child was bound.
 */
export function parseDelegatedSupplyInput(value: unknown): Parsed<DelegatedSupplyInput> {
  if (!isRecord(value)) return fail("supply_shape");
  if (value["outcome"] !== "child_result") return parseSupplyResultInput(value);
  if (!exactKeys(value, ["taskId", "taskSecret", "seq", "outcome", "child", "childSha256"])) return fail("supply_shape");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!str(value["taskSecret"], HEX64)) return fail("task_secret");
  if (!isCount(value["seq"], 1, MAX_SEQ)) return fail("seq");
  const child = parseChildResult(value["child"]);
  if (!child.ok) return child;
  if (child.value.parentTaskId !== value["taskId"] || child.value.parentSeq !== value["seq"]) return fail("child_result_mismatch");
  if (!str(value["childSha256"], SHA256_HEX) || canonicalJsonSha256(child.value) !== value["childSha256"]) return fail("child_sha256_mismatch");
  return { ok: true, value: { taskId: value["taskId"], taskSecret: value["taskSecret"], seq: value["seq"], outcome: "child_result", child: child.value, childSha256: value["childSha256"] } };
}

export interface DelegatedSuppliedEntry {
  readonly seq: number;
  readonly outcome: SupplyOutcome | "child_result";
  readonly callNumber?: number;
  /** For `child_result`: the child result sha256. */
  readonly textSha256?: string;
}

export function delegatedSuppliedEntryOf(input: DelegatedSupplyInput): DelegatedSuppliedEntry {
  if (input.outcome === "child_result") return { seq: input.seq, outcome: "child_result", textSha256: input.childSha256 };
  return {
    seq: input.seq,
    outcome: input.outcome,
    ...(input.callNumber === undefined ? {} : { callNumber: input.callNumber }),
    ...(input.textSha256 === undefined ? {} : { textSha256: input.textSha256 }),
  };
}

/**
 * "supplied sha256" in delegated mode: witness 7.2's rows `[seq, outcome, callNumber|null, textSha256|null]` in
 * strictly increasing seq, with `child_result` as a further outcome (callNumber column null, digest column = child
 * result sha256). With no child rows it equals witness.ts `suppliedSha256`, so the 7.2 answer text is reused as is.
 */
export function delegatedSuppliedSha256(entries: readonly DelegatedSuppliedEntry[]): string {
  if (!Array.isArray(entries) || entries.length > MAX_SEQ) throw new WitnessFormatError("supplied_entries");
  let last = 0;
  const rows = entries.map((entry) => {
    if (!isRecord(entry) || !exactKeys(entry, ["seq", "outcome"], ["callNumber", "textSha256"])) throw new WitnessFormatError("supplied_shape");
    if (!isCount(entry.seq, 1, MAX_SEQ) || entry.seq <= last) throw new WitnessFormatError("supplied_order");
    last = entry.seq;
    if (!(["verified", "not_verified", "refused", "failed", "child_result"] as unknown[]).includes(entry.outcome)) throw new WitnessFormatError("supplied_outcome");
    if (entry.callNumber !== undefined && !isCount(entry.callNumber, 1, 1000)) throw new WitnessFormatError("supplied_call_number");
    if (entry.textSha256 !== undefined && !str(entry.textSha256, SHA256_HEX)) throw new WitnessFormatError("supplied_text_sha256");
    if (entry.outcome === "child_result" && (entry.callNumber !== undefined || entry.textSha256 === undefined)) throw new WitnessFormatError("supplied_child");
    return [entry.seq, entry.outcome, entry.callNumber ?? null, entry.textSha256 ?? null];
  });
  return canonicalJsonSha256(rows);
}

/** "claims sha256" in delegated mode; equals witness.ts `claimsSha256` when no claim cites a child. */
export function delegatedClaimsSha256(claims: readonly DelegatedClaim[]): string {
  const parsed = parseAnswerClaims(claims, true);
  if (!parsed.ok) throw new WitnessFormatError(parsed.reason);
  return canonicalJsonSha256(parsed.value);
}

export interface DelegatedWorkerResult {
  readonly taskId: string;
  readonly answer: string;
  readonly claims: readonly DelegatedClaim[];
  readonly signer: string;
  readonly signature: string;
}

/** W's final result in delegated mode (claims may cite a child's call). Untrusted; the signer is never trusted. */
export function parseDelegatedWorkerResult(value: unknown): Parsed<DelegatedWorkerResult> {
  if (!isRecord(value) || !exactKeys(value, ["taskId", "answer", "claims", "signer", "signature"])) return fail("result_shape");
  if (!str(value["taskId"], ID)) return fail("task_id");
  if (!isPlainText(value["answer"], MAX_ANSWER_CHARS)) return fail("answer_text");
  const claims = parseAnswerClaims(value["claims"], true);
  if (!claims.ok) return claims;
  if (!isChecksumAddress(value["signer"])) return fail("signer");
  if (!isSignatureHex(value["signature"])) return fail("signature");
  return { ok: true, value: { taskId: value["taskId"], answer: value["answer"], claims: claims.value, signer: value["signer"], signature: value["signature"] } };
}

// ---------------------------------------------------------------------------------------------------------------
// R's records of delegated hires (spec 3.4). Types only: R1 writes them, R2 (audit, verdict) reads them.
// witness.ts `HireRecord`/`SeqRecord` stay unchanged for call seqs; hire seqs live in a separate file per parent.
// ---------------------------------------------------------------------------------------------------------------

export const HIRE_SEQ_RECORD_VERSION = "subetha-hire-seqs-v1";

/** States of one hire seq, appended in this order (each persisted before the step it names). */
export type HireSeqHistoryState =
  /** Action received and parsed; before `checkHire`. */
  | { readonly state: "received"; readonly actionSha256: string }
  /** After `child_refused` (or a replayed refusal); then the `refused` supply. */
  | { readonly state: "refused"; readonly reason: string }
  /** After `child_bound`; before ENS resolution. */
  | { readonly state: "bound"; readonly childTaskId: string; readonly childMandateSha256: string }
  /** After the child's acceptance was verified (or the hire failed: `resolved: false`). */
  | { readonly state: "child_started"; readonly resolved: boolean }
  /** After `child-result.json` was written and `child_ended` appended. */
  | { readonly state: "child_ended"; readonly childResultSha256: string }
  /** The whole supply payload, persisted before sending (idempotent resend on resume). */
  | { readonly state: "supplying"; readonly payload: DelegatedSupplyInput }
  | { readonly state: "supplied"; readonly outcome: "child_result" | "refused"; readonly textSha256?: string };

/**
 * `<parent home>/hire-seqs.json` (0600, written whole with fsync+rename). The child's own home is
 * `<root home>/children/<childTaskId>/` with the same layout as a root home (`mandate.json` derived from
 * `child-mandate.json`, `hire.json`, `ledger.jsonl`, `calls/<n>/`), plus `child-mandate.json` (canonical JSON of the
 * `ChildMandate`) and `child-result.json` (canonical JSON of the `ChildResult`). `tree.jsonl` is only in the root home.
 */
export interface HireSeqRecords {
  readonly version: typeof HIRE_SEQ_RECORD_VERSION;
  readonly taskId: string;
  readonly seqs: readonly { readonly seq: number; readonly action: HireAction; readonly history: readonly (HireSeqHistoryState & { readonly at: string })[] }[];
}

// ---------------------------------------------------------------------------------------------------------------
// ENS `subetha.delegation` text record (spec 7, cut first): advertises policy, grants nothing
// ---------------------------------------------------------------------------------------------------------------

export const ENS_DELEGATION_KEY = "subetha.delegation";

export function parseEnsDelegationRecord(text: unknown): Parsed<{ readonly version: 1; readonly maxDepth: number }> {
  if (typeof text !== "string" || text.length > 200) return fail("ens_delegation");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("ens_delegation");
  }
  if (!isRecord(value) || !exactKeys(value, ["version", "maxDepth"]) || value["version"] !== 1 || !isCount(value["maxDepth"], 0, MAX_TREE_DEPTH)) return fail("ens_delegation");
  return { ok: true, value: { version: 1, maxDepth: value["maxDepth"] } };
}

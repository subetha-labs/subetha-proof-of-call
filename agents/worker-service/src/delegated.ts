/**
 * The worker service's side of delegated task budgets, variant D (specs/delegated-d.md, lane W). Pure helpers the
 * service calls; nothing here does I/O or reads a clock.
 *
 * - `accept_task` with a `delegated` member: parsed by `parseDelegatedAcceptInput`; the 7.1 acceptance text is the
 *   witness text of `{hire, task, taskSecret}` unchanged (the terms are advisory to W; R enforces from its journal).
 * - The `hire` next action (DH-3): built here from a brain's `HireRequest`, checked against the terms W was given
 *   (names only from `childNames`, APIs a subset, budget inside the terms, depth, children). A request outside them is
 *   answered to the brain at once and never published. R decides again from its own records (DH-5).
 * - `supply_result` for a hire seq: `child_result` (bound to the published action's digest), or `refused`/`failed`.
 * - The final answer in delegated mode signs `delegatedSuppliedSha256` and `delegatedClaimsSha256` (DH-9); a claim may
 *   cite a child call only for a child this task actually received.
 *
 * The default path (no `delegated` member) never reaches any of this.
 */
import {
  delegatedSuppliedEntryOf,
  hireActionSha256,
  parseBudget,
  parseDelegatedAcceptInput,
  parseHireAction,
  type Budget,
  type ChildSupplyInput,
  type DelegatedAcceptInput,
  type DelegatedClaim,
  type DelegatedSuppliedEntry,
  type DelegatedSupplyInput,
  type DelegatedTerms,
  type HireAction,
} from "../../../packages/protocol/src/delegated.js";
import { MAX_ANSWER_CHARS, MAX_CLAIMS, suppliedTextOf, type SupplyResultInput } from "../../../packages/protocol/src/witness.js";
import type { HireOutcome, HireRequest } from "../../worker/src/agent.js";

/** A stored `child_result` supply (without the task secret). */
export type StoredChildSupply = Omit<ChildSupplyInput, "taskSecret">;
/** A stored call supply (without the task secret): the witness shape. */
export type StoredCallSupply = Omit<SupplyResultInput, "taskSecret">;

/** A published request of the worker: a call (witness), or a hire (delegated mode). */
export type StoredRequest =
  | { readonly seq: number; readonly apiId: string; readonly atMs: number; readonly hire?: undefined }
  | { readonly seq: number; readonly atMs: number; readonly hire: HireAction; readonly apiId?: undefined };

/** Default extra wait for a hire seq: the child's acceptance window, its wall time and R's own supply margin. */
export const DEFAULT_CHILD_WAIT_MS = 15 * 60_000 + 45 * 60_000 + 15 * 60_000;

export function isChildSupply(supply: StoredCallSupply | StoredChildSupply): supply is StoredChildSupply {
  return supply.outcome === "child_result";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the raw `accept_task` input carries a `delegated` member (then only the delegated parser applies). */
export function hasDelegatedMember(raw: unknown): boolean {
  return isRecord(raw) && Object.hasOwn(raw, "delegated");
}

/**
 * Parses a delegated accept input and returns, besides the parsed value, the base input to sign with the unchanged
 * 7.1 builder (which is strict and knows no `delegated` member).
 */
export function parseDelegatedAccept(raw: unknown): { readonly ok: true; readonly value: DelegatedAcceptInput; readonly base: { hire: unknown; task: unknown; taskSecret: unknown } } | { readonly ok: false; readonly reason: string } {
  const parsed = parseDelegatedAcceptInput(raw);
  if (!parsed.ok) return parsed;
  const record = raw as Record<string, unknown>;
  return { ok: true, value: parsed.value, base: { hire: record["hire"], task: record["task"], taskSecret: record["taskSecret"] } };
}

/** The terms allow this task to publish hire actions at all. */
export function canHire(terms: DelegatedTerms | undefined): terms is DelegatedTerms {
  return terms !== undefined && terms.depth < terms.maxDepth && terms.maxChildren > 0 && terms.childNames.length > 0;
}

/**
 * Upper bound of what this task's node has used so far, from W's own records: every published call counts as one
 * call at the task's per-call cap (W never sees quote totals); a refused hire counts nothing; a child that ended
 * counts its call rows at its per-call cap; any other hire seq (pending, failed) counts its whole budget.
 */
export function usedUpperBound(terms: DelegatedTerms, requests: readonly StoredRequest[], supplied: readonly (StoredCallSupply | StoredChildSupply)[]): { readonly consumed: bigint; readonly calls: number } {
  let consumed = 0n;
  let calls = 0;
  for (const request of requests) {
    if (request.hire === undefined) {
      consumed += BigInt(terms.budget.perCall);
      calls += 1;
      continue;
    }
    const supply = supplied.find((entry) => entry.seq === request.seq);
    if (supply !== undefined && supply.outcome === "refused") continue;
    if (supply !== undefined && isChildSupply(supply)) {
      consumed += BigInt(request.hire.budget.perCall) * BigInt(supply.child.calls.length);
      calls += supply.child.calls.length;
      continue;
    }
    consumed += BigInt(request.hire.budget.total);
    calls += request.hire.budget.maxCalls;
  }
  return { consumed, calls };
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * The hire action for a brain's request, or a local refusal (never published). Checks the terms W was given:
 * hiring allowed, children left, the name one of `childNames`, APIs a non-empty subset of the task's, and a budget
 * inside the terms' per-call cap, remaining total and calls and expiry. Without an explicit budget the child gets
 * `maxCalls` (default 1) calls at the task's per-call cap, cut to what remains, expiring with the task's budget.
 */
export function hireActionFor(
  terms: DelegatedTerms | undefined,
  taskApiIds: readonly string[],
  requests: readonly StoredRequest[],
  supplied: readonly (StoredCallSupply | StoredChildSupply)[],
  request: HireRequest,
  seq: number,
  nowMs: number,
): { readonly ok: true; readonly action: HireAction } | { readonly ok: false; readonly reason: string } {
  if (!canHire(terms)) return { ok: false, reason: "hire_not_allowed" };
  if (!isRecord(request)) return { ok: false, reason: "hire_action_invalid" };
  if (requests.filter((entry) => entry.hire !== undefined).length >= terms.maxChildren) return { ok: false, reason: "hire_children" };
  if (typeof request.ensName !== "string" || !terms.childNames.includes(request.ensName)) return { ok: false, reason: "hire_worker_not_allowed" };
  const apiIds = Array.isArray(request.apiIds) ? [...request.apiIds] : [];
  if (apiIds.length === 0 || !apiIds.every((id) => typeof id === "string" && taskApiIds.includes(id))) return { ok: false, reason: "hire_api_not_subset" };
  if (!(nowMs < terms.budget.expiresAtMs)) return { ok: false, reason: "hire_expiry_after_parent" };
  const used = usedUpperBound(terms, requests, supplied);
  const remainingTotal = BigInt(terms.budget.total) - used.consumed;
  const remainingCalls = terms.budget.maxCalls - used.calls;
  let budget: Budget;
  if (request.budget !== undefined) {
    const parsed = parseBudget(request.budget);
    if (!parsed.ok) return { ok: false, reason: "hire_action_invalid" };
    budget = parsed.value;
    if (budget.expiresAtMs > terms.budget.expiresAtMs || !(nowMs < budget.expiresAtMs)) return { ok: false, reason: "hire_expiry_after_parent" };
    if (BigInt(budget.perCall) > BigInt(terms.budget.perCall) || BigInt(budget.total) > remainingTotal || budget.maxCalls > remainingCalls) return { ok: false, reason: "hire_budget_exceeds_parent" };
  } else {
    const wanted = request.maxCalls ?? 1;
    if (typeof wanted !== "number" || !Number.isSafeInteger(wanted) || wanted < 1) return { ok: false, reason: "hire_action_invalid" };
    const maxCalls = Math.min(wanted, remainingCalls);
    if (maxCalls < 1 || remainingTotal < 1n) return { ok: false, reason: "hire_budget_exceeds_parent" };
    const perCall = minBig(BigInt(terms.budget.perCall), remainingTotal);
    const total = minBig(perCall * BigInt(maxCalls), remainingTotal);
    budget = { total: total.toString(), perCall: perCall.toString(), maxCalls, expiresAtMs: terms.budget.expiresAtMs };
  }
  const instruction = typeof request.instruction === "string" ? suppliedTextOf(Buffer.from(request.instruction.slice(0, 2000), "utf8")).trim() : "";
  // v1: one child level, so the child's own hire depth is always 0 (DH-6).
  const parsed = parseHireAction({ kind: "hire", seq, ensName: request.ensName, instruction, apiIds, budget, maxDepth: 0 });
  if (!parsed.ok) return { ok: false, reason: "hire_action_invalid" };
  return { ok: true, action: parsed.value };
}

/**
 * Whether a parsed supply fits the pending request it answers. A hire seq takes `child_result` (for exactly the
 * published action, under this task's root), `refused` or `failed`; a call seq never takes `child_result`.
 */
export function supplyKindError(terms: DelegatedTerms | undefined, request: StoredRequest, supply: StoredCallSupply | StoredChildSupply): string | undefined {
  if (request.hire === undefined) return isChildSupply(supply) ? "supply_kind_mismatch" : undefined;
  if (terms === undefined) return "supply_kind_mismatch";
  if (!isChildSupply(supply)) return supply.outcome === "refused" || supply.outcome === "failed" ? undefined : "supply_kind_mismatch";
  const child = supply.child;
  if (child.actionSha256 !== hireActionSha256(request.hire) || child.rootTaskId !== terms.rootTaskId || child.worker.ensName !== request.hire.ensName) return "child_result_mismatch";
  return undefined;
}

/** What the brain gets back for a hire seq. The child's answer and claims are untrusted data. */
export function hireOutcomeOf(supply: StoredCallSupply | StoredChildSupply): HireOutcome {
  if (!isChildSupply(supply)) return { ok: false, reason: supply.reason ?? supply.outcome };
  const child = supply.child;
  return {
    ok: true,
    childTaskId: child.childTaskId,
    ensName: child.worker.ensName,
    status: child.status,
    answer: child.answer,
    claims: child.claims.map((claim) => ({ text: claim.text, callNumber: claim.callNumber, quote: claim.quote })),
    answerSignatureValid: child.answerSignatureValid,
    calls: child.calls.map((call) => ({ callNumber: call.callNumber, outcome: call.outcome })),
    reason: child.reason,
  };
}

/** The supplied rows of a delegated task, in seq order, for `delegatedSuppliedSha256`. */
export function delegatedEntriesOf(supplied: readonly (StoredCallSupply | StoredChildSupply)[]): DelegatedSuppliedEntry[] {
  // The frozen helper, so W's rows and R's rows come from the same code.
  return supplied.map((entry) => delegatedSuppliedEntryOf({ ...entry, taskSecret: "" } as DelegatedSupplyInput));
}

function cleanText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : "";
  return suppliedTextOf(Buffer.from(text.slice(0, max), "utf8"));
}

/**
 * The brain's output made signable in delegated mode: as `cleanResult`, plus `childTaskId` on a claim that cites a
 * child this task received a `child_result` for. A claim naming any other child is dropped (never re-attributed to
 * an own call).
 */
export function cleanDelegatedResult(produced: { readonly answer: unknown; readonly claims: readonly unknown[] }, childTaskIds: readonly string[]): { answer: string; claims: DelegatedClaim[] } {
  const claims: DelegatedClaim[] = [];
  for (const raw of Array.isArray(produced.claims) ? produced.claims.slice(0, MAX_CLAIMS) : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const text = cleanText(entry["text"], 400);
    const quote = cleanText(entry["quote"], 200).replace(/\n/g, " ");
    const callNumber = typeof entry["callNumber"] === "number" && Number.isSafeInteger(entry["callNumber"]) && entry["callNumber"] >= 1 && entry["callNumber"] <= 1000 ? entry["callNumber"] : 1000;
    if (text.length === 0 || quote.trim().length === 0) continue;
    const child = entry["childTaskId"];
    if (child !== undefined) {
      if (typeof child !== "string" || !childTaskIds.includes(child)) continue;
      claims.push({ text, callNumber, quote, childTaskId: child });
    } else {
      claims.push({ text, callNumber, quote });
    }
  }
  return { answer: cleanText(produced.answer, MAX_ANSWER_CHARS), claims };
}

/** Child task ids this task received a `child_result` for. */
export function childTaskIdsOf(supplied: readonly (StoredCallSupply | StoredChildSupply)[]): string[] {
  return supplied.filter(isChildSupply).map((entry) => entry.child.childTaskId);
}

import { existsSync } from "node:fs";
import path from "node:path";

import {
  acceptanceText,
  canonicalJson,
  answerSha256,
  answerText,
  answerTextFor,
  childMandateSha256,
  childResultSha256,
  claimsSha256,
  delegatedClaimsSha256,
  parseDelegatedSupplyInput,
  delegatedSuppliedSha256,
  hireActionSha256,
  HIRE_SEQ_RECORD_VERSION,
  MAX_BUNDLE_BYTES,
  parseHireAction,
  sha256Hex,
  suppliedSha256,
  type DelegatedSuppliedEntry,
  type HireRecord,
  type TreeEvent,
  type TreeState,
} from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { answerOptionFor, auditCall, auditTask, signedBy, suppliedFromTexts, type CallAudit, type Derived } from "./audit.js";
import { childHomeOf, delegatedSectionOf, parseDelegatedAgentAnswer, readChildMandate, readChildResult, readTreeJournal } from "./child-verdict.js";
import { hireRefusedText } from "./child-runner.js";
import { readHire } from "./hire.js";
import { readLedger, type LedgerLine } from "./ledger.js";
import { callDirOf, loadMandate } from "./plan-call.js";
import { decideTaskVerdict, recordedCalls, type RecordedCall } from "./task-verdict.js";

/**
 * The read-only audit of a delegated task's child graph (specs/delegated-d.md DH-11, lane R2). It walks the
 * requester's OWN files of one root task, never a worker's and never the network: the budget journal `tree.jsonl`
 * (strictly re-parsed and re-projected), `hire-seqs.json`, every node's `ledger.jsonl` (reconciled with the journal's
 * reservations), every child home (`child-mandate.json`, `mandate.json`, `child-result.json`, `hire.json`,
 * `hire-input.json`, `calls/<n>/`). Each child call is audited exactly like an own call (`auditCall`: Router
 * projection, bundle digests, release, fresh decryption); W2's acceptance and answer signatures and W1's delegated
 * answer signature are re-verified over texts rebuilt from R's own inputs; W1's claims (including those citing
 * `(childTaskId, callNumber)`) are re-matched against the freshly decrypted bytes. It writes only
 * `audit-delegated.json` in the root home (the fresh decryption uses a temporary directory inside the node's home and
 * removes it). Every disagreement is reported; damaged evidence is reported, not thrown.
 */

export interface ChildAudit {
  readonly childTaskId: string;
  readonly ensName: string;
  readonly status: "answered" | "no_answer" | "running";
  readonly calls: readonly CallAudit[];
  /** Re-verified against the pinned address over the rebuilt acceptance text; null when there is nothing to verify. */
  readonly acceptanceValid: boolean | null;
  readonly answerSignatureValid: boolean | null;
  readonly disagreements: readonly string[];
}

export interface DelegatedAuditReport {
  readonly version: "subetha-audit-delegated-v1";
  readonly taskId: string;
  readonly tree: { readonly ok: boolean; readonly reason?: string; readonly nodes: number; readonly reservations: number; readonly interrupted: readonly string[]; readonly disagreements: readonly string[] };
  readonly hireSeqs: { readonly disagreements: readonly string[] };
  readonly children: readonly ChildAudit[];
  readonly root: {
    readonly calls: readonly CallAudit[];
    readonly acceptanceValid: boolean | null;
    readonly answerSignatureValid: boolean | null;
    readonly quotesSaved?: string;
    readonly quotesRecomputed: string;
    readonly disagreements: readonly string[];
  };
  readonly disagreements: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type Reserved = Extract<LedgerLine, { type: "call_reserved" }>;

function reservedLines(ledger: readonly LedgerLine[]): Reserved[] {
  return ledger.filter((line): line is Reserved => line.type === "call_reserved");
}

/** Audits every call a node's ledger reserved, keeping the freshly decrypted bytes of the verified ones. */
async function auditNodeCalls(lab: Lab, home: string, ledger: readonly LedgerLine[]): Promise<Map<number, Derived>> {
  const out = new Map<number, Derived>();
  for (const line of reservedLines(ledger)) {
    try {
      out.set(line.callNumber, await auditCall(lab, home, line, ledger));
    } catch {
      out.set(line.callNumber, { audit: { callNumber: line.callNumber, derivedVerified: false, checks: {}, disagreements: ["call_evidence_unreadable"] } });
    }
  }
  return out;
}

/** The node's recorded calls with the derived validity and the FRESH bytes in place of the saved ones. */
function freshCallsOf(home: string, ledger: readonly LedgerLine[], derived: ReadonlyMap<number, Derived>): RecordedCall[] {
  return recordedCalls(home, ledger).map((call) => {
    const entry = derived.get(call.callNumber);
    const verified = entry?.audit.derivedVerified === true && entry.plaintext !== undefined;
    const { response: _saved, responseSha256: _savedSha, ...rest } = call;
    return { ...rest, verified, unverifiedReason: verified ? null : (call.unverifiedReason ?? "not_verified"), ...(verified ? { response: entry!.plaintext!, responseSha256: sha256Hex(entry!.plaintext!) } : {}) };
  });
}

/**
 * DB-7: every journal reservation of this node against its ledger's `call_reserved`. A reservation without a ledger
 * line is an interrupted call (nothing was signed; it stays charged), reported as such; any identity mismatch, and a
 * ledger reservation without a journal line, is a disagreement.
 */
function reconcile(state: TreeState, nodeId: string, ledger: readonly LedgerLine[], interrupted: string[]): string[] {
  const out: string[] = [];
  const journal = [...state.reservations.values()].filter((entry) => entry.path[entry.path.length - 1] === nodeId);
  const lines = reservedLines(ledger);
  // One-to-one: a call number or an order id reserved twice in one ledger is itself a disagreement.
  const seenNumbers = new Set<number>();
  const seenOrders = new Set<string>();
  for (const line of lines) {
    if (seenNumbers.has(line.callNumber)) out.push(`ledger_duplicate_call_number:${nodeId}:${line.callNumber}`);
    if (seenOrders.has(line.orderId)) out.push(`ledger_duplicate_order_id:${nodeId}:${line.callNumber}`);
    seenNumbers.add(line.callNumber);
    seenOrders.add(line.orderId);
  }
  for (const entry of journal) {
    const matches = lines.filter((candidate) => candidate.callNumber === entry.callNumber);
    const line = matches.length === 1 ? matches[0] : undefined;
    if (matches.length > 1) continue;
    if (line === undefined) interrupted.push(`${nodeId}#${entry.callNumber}`);
    else if (line.orderId !== entry.orderId || line.quoteId !== entry.quoteId || line.paymentId !== entry.paymentId || line.intentSha256 !== entry.intentSha256 || line.total !== entry.total) out.push(`tree_ledger_reservation_differs:${nodeId}:${entry.callNumber}`);
  }
  for (const line of lines) {
    if (!journal.some((entry) => entry.callNumber === line.callNumber)) out.push(`ledger_reservation_without_tree_line:${nodeId}:${line.callNumber}`);
  }
  return out;
}

/** A hire record whose nested fields this audit reads have the shapes it reads (else it is reported, not used). */
function wellFormedHire(record: HireRecord): boolean {
  const worker: unknown = record.worker;
  if (!isRecord(worker) || typeof worker["kind"] !== "string") return false;
  if (worker["kind"] === "ens" && !(typeof worker["address"] === "string" && typeof worker["blockNumber"] === "string" && typeof worker["ensName"] === "string")) return false;
  const supplied: unknown = record.supplied;
  if (!Array.isArray(supplied) || !supplied.every((item) => isRecord(item) && typeof item["seq"] === "number" && typeof item["outcome"] === "string" && (item["text"] === undefined || typeof item["text"] === "string") && (item["callNumber"] === undefined || typeof item["callNumber"] === "number"))) return false;
  const acceptance: unknown = record.acceptance;
  if (acceptance !== undefined && !(isRecord(acceptance) && typeof acceptance["text"] === "string" && typeof acceptance["signature"] === "string" && typeof acceptance["valid"] === "boolean")) return false;
  const result: unknown = record.result;
  if (result !== undefined && !(isRecord(result) && typeof result["answerSha256"] === "string" && typeof result["claimsSha256"] === "string" && typeof result["signature"] === "string" && typeof result["valid"] === "boolean")) return false;
  return true;
}

function readNodeLedger(home: string): LedgerLine[] | undefined {
  try {
    return readLedger(path.join(home, "ledger.jsonl"));
  } catch {
    return undefined;
  }
}

function acceptanceOf(home: string): string | undefined {
  const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
  try {
    return isRecord(input) ? acceptanceText(input["hire"] as never, input["task"] as never) : undefined;
  } catch {
    return undefined;
  }
}

/** The task secret R sent this node's worker (its hire input), or undefined. */
function taskSecretOf(home: string): string | undefined {
  const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
  return isRecord(input) && typeof input["taskSecret"] === "string" ? input["taskSecret"] : undefined;
}

interface ChildWalk {
  readonly audit: ChildAudit;
  readonly fresh: RecordedCall[];
}

async function auditChild(lab: Lab, rootHome: string, state: TreeState, events: readonly TreeEvent[], childTaskId: string, interrupted: string[]): Promise<ChildWalk> {
  const out: string[] = [];
  const node = state.nodes.get(childTaskId)!;
  const bound = events.find((event): event is Extract<TreeEvent, { type: "child_bound" }> => event.type === "child_bound" && event.node.taskId === childTaskId)!;
  const ended = events.find((event): event is Extract<TreeEvent, { type: "child_ended" }> => event.type === "child_ended" && event.childTaskId === childTaskId);
  const status = ended === undefined ? "running" : ended.status;
  const home = childHomeOf(rootHome, childTaskId);
  const empty = (ensName: string, codes: string[]): ChildWalk => ({ audit: { childTaskId, ensName, status, calls: [], acceptanceValid: null, answerSignatureValid: null, disagreements: codes }, fresh: [] });
  if (!existsSync(home)) return empty("", ["child_home_missing"]);

  // The child's mandate: the journal's digest, the journal node, and the derived home mandate (never wider).
  const mandate = readChildMandate(home);
  if (mandate === undefined) out.push("child_mandate_missing_or_invalid");
  else {
    if (childMandateSha256(mandate) !== bound.childMandateSha256) out.push("child_mandate_differs_from_journal");
    if (!sameJson(mandate.apiIds, node.apiIds) || !sameJson(mandate.budget, node.budget) || mandate.depth !== node.depth || mandate.maxDepth !== node.maxDepth || mandate.parentTaskId !== bound.parentTaskId || mandate.parentSeq !== bound.seq || mandate.actionSha256 !== bound.actionSha256) out.push("child_node_differs_from_mandate");
  }
  const homeMandate = loadMandate(home);
  if (homeMandate === undefined) out.push("child_home_mandate_missing_or_invalid");
  else {
    if (homeMandate.taskId !== childTaskId) out.push("child_home_mandate_task_differs");
    const budget = node.budget;
    if (BigInt(homeMandate.totalMax) > BigInt(budget.total) || BigInt(homeMandate.perCallMaxTotal) > BigInt(budget.perCall) || homeMandate.maxCalls > budget.maxCalls || homeMandate.expiresAtMs > budget.expiresAtMs) out.push("child_home_mandate_wider_than_child_mandate");
  }

  const ledger = readNodeLedger(home);
  if (ledger === undefined) return empty(mandate?.ensName ?? "", [...out, "child_ledger_unreadable"]);
  out.push(...reconcile(state, childTaskId, ledger, interrupted));
  const derived = await auditNodeCalls(lab, home, ledger);
  const calls = [...derived.values()].map((entry) => entry.audit);
  const fresh = freshCallsOf(home, ledger, derived);
  const reservations = reservedLines(ledger);

  let acceptanceValid: boolean | null = null;
  let answerSignatureValid: boolean | null = null;
  const result = readChildResult(home);
  if (ended !== undefined && result === undefined) out.push("child_result_missing_or_invalid");
  if (result !== undefined) {
    if (ended !== undefined && childResultSha256(result) !== ended.childResultSha256) out.push("child_result_differs_from_journal");
    if (ended !== undefined && result.status !== ended.status) out.push("child_result_status_differs_from_journal");
    if (result.rootTaskId !== state.rootTaskId || result.parentTaskId !== bound.parentTaskId || result.parentSeq !== bound.seq || result.actionSha256 !== bound.actionSha256 || result.childTaskId !== childTaskId || result.childMandateSha256 !== bound.childMandateSha256) out.push("child_result_identity_differs");
    if (mandate !== undefined && result.worker.ensName !== mandate.ensName) out.push("child_result_name_differs_from_mandate");
  }
  const rawHire = readHire(home);
  const hire = rawHire !== undefined && wellFormedHire(rawHire) ? rawHire : undefined;
  if (rawHire !== undefined && hire === undefined) out.push("child_hire_record_malformed");
  const ens = hire !== undefined && hire.worker.kind === "ens" ? hire.worker : undefined;
  if (hire !== undefined && ens === undefined) out.push("child_hire_record_not_ens");
  if (result?.worker.address === null) {
    // Never resolved: no identity, and nothing may have been reserved or signed under it.
    if (reservations.length > 0) out.push("unresolved_child_has_calls");
    if (ens !== undefined) out.push("unresolved_child_has_hire_record");
  } else if (result !== undefined && ens === undefined) out.push("child_hire_record_missing");
  if (ens !== undefined && result?.worker.address !== null) {
    // W2's evidence is audited whenever R recorded it, whether or not the child has ended.
    if (result !== undefined && (ens.address !== result.worker.address || ens.blockNumber !== result.worker.block || ens.ensName !== result.worker.ensName)) out.push("child_snapshot_differs_from_hire_record");
    if (mandate !== undefined && ens.ensName !== mandate.ensName) out.push("child_hire_name_differs_from_mandate");
    const address = ens.address;
    const acceptance = acceptanceOf(home);
    if (acceptance === undefined) out.push("child_hire_input_missing_or_invalid");
    else if (result?.acceptanceSha256 !== undefined && result.acceptanceSha256 !== null && result.acceptanceSha256 !== sha256Hex(acceptance)) out.push("child_acceptance_digest_differs");
    if (hire!.acceptance !== undefined || result !== undefined) {
      acceptanceValid = acceptance !== undefined && hire!.acceptance !== undefined && hire!.acceptance.text === acceptance && (await signedBy(acceptance, hire!.acceptance.signature, address));
      if (hire!.acceptance !== undefined && hire!.acceptance.valid !== acceptanceValid) out.push("child_acceptance_validity_differs_from_hire_record");
      if (result !== undefined && acceptanceValid !== result.acceptanceValid) out.push("child_acceptance_validity_differs");
    }

    // The child's supplied transcript, rebuilt from R's own records of the child: its call seqs from the stored texts
    // and its hire seqs from its `hire-seqs.json` (a child may not hire, but a hire it asked for is refused, journaled
    // and supplied, and the child signs over that refusal row too).
    const supplied = suppliedFromTexts(hire!);
    if (!supplied.consistent) out.push("child_supplied_digest_mismatch");
    const childSeqOut: string[] = [];
    let hireRows: DelegatedSuppliedEntry[] = [];
    try {
      hireRows = auditHireSeqs(rootHome, state, events, childSeqOut, { home, taskId: childTaskId });
    } catch {
      childSeqOut.push("hire_seqs_evidence_unreadable");
    }
    out.push(...childSeqOut.map((code) => `child_${code}`));
    const entries: DelegatedSuppliedEntry[] = [...supplied.entries.filter((entry) => !hireRows.some((row) => row.seq === entry.seq)), ...hireRows].sort((left, right) => left.seq - right.seq);
    if (result !== undefined) {
      let digest: string | undefined;
      try {
        digest = delegatedSuppliedSha256(entries);
      } catch {
        digest = undefined;
      }
      if (digest !== result.suppliedSha256) out.push("child_supplied_sha256_differs");
    }
    // The answer W2 signed: the result's when the child ended answered, else the child home's saved answer.
    const saved = parseDelegatedAgentAnswer(readJson(path.join(home, "worker-answer.json"), 64 * 1024));
    const signedAnswer =
      result?.status === "answered" && result.answer !== null && result.answerSignature !== null
        ? { answer: result.answer, claims: result.claims, signature: result.answerSignature }
        : hire!.result !== undefined && saved.ok
          ? { answer: saved.value.answer, claims: saved.value.claims, signature: hire!.result.signature }
          : undefined;
    if (hire!.result !== undefined || result?.status === "answered") {
      answerSignatureValid = false;
      if (signedAnswer !== undefined && acceptance !== undefined && supplied.complete) {
        try {
          // The delegated 7.2 text (equal to the witness text when no row is a hire row and no claim cites a child).
          const text = answerText({ acceptanceSha256: sha256Hex(acceptance), taskId: childTaskId, answerSha256: answerSha256(signedAnswer.answer), claimsSha256: delegatedClaimsSha256(signedAnswer.claims), suppliedSha256: delegatedSuppliedSha256(entries) });
          answerSignatureValid = await signedBy(text, signedAnswer.signature, address);
        } catch {
          answerSignatureValid = false;
        }
      }
      if (hire!.result !== undefined) {
        if (signedAnswer === undefined) out.push("child_answer_missing");
        else {
          if (hire!.result.signature !== signedAnswer.signature) out.push("child_answer_signature_differs_from_hire_record");
          let digests = false;
          try {
            digests = hire!.result.answerSha256 === answerSha256(signedAnswer.answer) && hire!.result.claimsSha256 === claimsSha256(signedAnswer.claims);
          } catch {
            digests = false;
          }
          if (!digests) out.push("child_answer_digest_differs_from_hire_record");
        }
        if (hire!.result.valid !== answerSignatureValid) out.push("child_answer_validity_differs_from_hire_record");
      }
    }
    if (result !== undefined && (answerSignatureValid ?? false) !== result.answerSignatureValid) out.push("child_answer_validity_differs");

    // The result's call rows against R's own evidence of the child's calls.
    const suppliedText = new Map<number, string>();
    for (const item of hire!.supplied) if (item.callNumber !== undefined && typeof item.text === "string") suppliedText.set(item.callNumber, sha256Hex(item.text));
    if (result !== undefined) {
      for (const row of result.calls) {
        const reserved = reservations.find((line) => line.callNumber === row.callNumber);
        const audit = derived.get(row.callNumber)?.audit;
        if (reserved === undefined) {
          out.push(`child_result_call_unknown:${row.callNumber}`);
          continue;
        }
        if (row.paymentId !== null && row.paymentId !== reserved.paymentId) out.push(`child_result_call_payment_differs:${row.callNumber}`);
        if ((row.outcome === "verified") !== (audit?.derivedVerified === true)) out.push(`child_result_call_verdict_differs:${row.callNumber}`);
        if (row.bundleSha256 !== null) {
          const bytes = readBounded(path.join(callDirOf(home, row.callNumber), "bundle.json"), MAX_BUNDLE_BYTES);
          if (bytes === undefined || sha256Hex(bytes) !== row.bundleSha256) out.push(`child_result_call_bundle_differs:${row.callNumber}`);
        }
        if (row.textSha256 !== null && suppliedText.get(row.callNumber) !== row.textSha256) out.push(`child_result_call_text_differs:${row.callNumber}`);
      }
      if (ended !== undefined) for (const line of reservations) if (!result.calls.some((row) => row.callNumber === line.callNumber)) out.push(`child_result_call_missing:${line.callNumber}`);
    }
  }
  // A running child (bound, not ended) has its calls audited above and no result to compare yet.
  return { audit: { childTaskId, ensName: mandate?.ensName ?? result?.worker.ensName ?? "", status, calls, acceptanceValid, answerSignatureValid, disagreements: out }, fresh };
}

/** One hire seq of `hire-seqs.json`, read loosely (R1 writes it; every field is checked before use). */
interface SeqView {
  readonly seq: number;
  readonly action: unknown;
  readonly history: readonly Record<string, unknown>[];
  /** Every history item is an object with a known state and a timestamp, in the frozen order. */
  readonly wellFormed: boolean;
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const isDigest = (value: unknown): boolean => typeof value === "string" && HEX_DIGEST.test(value);

/** The frozen fields of each history state (`HireSeqHistoryState` plus R1's `at`), exactly. */
function stateFieldsOk(item: Record<string, unknown>): boolean {
  const keys = Object.keys(item).sort().join(",");
  const want = (...fields: string[]): boolean => keys === ["at", "state", ...fields].sort().join(",");
  switch (item["state"]) {
    case "received":
      return want("actionSha256") && isDigest(item["actionSha256"]);
    case "refused":
      return want("reason") && typeof item["reason"] === "string";
    case "bound":
      return want("childTaskId", "childMandateSha256") && typeof item["childTaskId"] === "string" && isDigest(item["childMandateSha256"]);
    case "child_started":
      return want("resolved") && typeof item["resolved"] === "boolean";
    case "child_ended":
      return want("childResultSha256") && isDigest(item["childResultSha256"]);
    case "supplying":
      return want("payload") && isRecord(item["payload"]);
    case "supplied":
      return (want("outcome") || (want("outcome", "textSha256") && isDigest(item["textSha256"]))) && (item["outcome"] === "child_result" || item["outcome"] === "refused");
    default:
      return false;
  }
}

/**
 * Legal transitions (spec 3.4): received → refused → supplying → supplied, or received → bound → child_started →
 * child_ended → supplying → supplied. Any prefix is legal (an interrupted seq); `supplying` may repeat (a resend);
 * every other state occurs at most once.
 */
const NEXT: Readonly<Record<string, readonly string[]>> = {
  "": ["received"],
  received: ["refused", "bound"],
  refused: ["supplying"],
  bound: ["child_started"],
  child_started: ["child_ended"],
  child_ended: ["supplying"],
  supplying: ["supplying", "supplied"],
  supplied: [],
};

function historyWellFormed(raw: readonly unknown[]): boolean {
  let last = "";
  for (const item of raw) {
    if (!isRecord(item) || typeof item["at"] !== "string" || typeof item["state"] !== "string" || !stateFieldsOk(item)) return false;
    if (!(NEXT[last] ?? []).includes(item["state"])) return false;
    last = item["state"];
  }
  return true;
}

function readHireSeqs(home: string, taskId: string): { ok: true; seqs: SeqView[] } | { ok: false; reason: string } | undefined {
  const file = path.join(home, "hire-seqs.json");
  if (!existsSync(file)) return undefined;
  const raw = readJson(file, 4 * 1024 * 1024);
  if (!isRecord(raw) || raw["version"] !== HIRE_SEQ_RECORD_VERSION || raw["taskId"] !== taskId || !Array.isArray(raw["seqs"])) return { ok: false, reason: "hire_seqs_unreadable" };
  const seqs: SeqView[] = [];
  for (const entry of raw["seqs"] as unknown[]) {
    if (!isRecord(entry) || typeof entry["seq"] !== "number" || !Array.isArray(entry["history"])) return { ok: false, reason: "hire_seqs_unreadable" };
    const history = entry["history"] as unknown[];
    seqs.push({ seq: entry["seq"], action: entry["action"], history: history.filter(isRecord), wellFormed: historyWellFormed(history) });
  }
  return { ok: true, seqs };
}

/**
 * `hire-seqs.json` against the journal: each seq's action digest, its terminal decision (bound with the same child and
 * mandate digest, or refused with the same reason), `child_ended` with the same result digest, and a `child_result`
 * supply carrying that digest. Returns the delegated supplied entries of the hire seqs (acknowledged supplies only),
 * rebuilt from R's own records.
 */
function auditHireSeqs(rootHome: string, state: TreeState, events: readonly TreeEvent[], out: string[], node: { readonly home: string; readonly taskId: string } = { home: rootHome, taskId: state.rootTaskId }): DelegatedSuppliedEntry[] {
  const taskId = node.taskId;
  const supplied: DelegatedSuppliedEntry[] = [];
  const read = readHireSeqs(node.home, taskId);
  const decisions = [...state.hireSeqs.entries()].filter(([key]) => key.startsWith(`${taskId}\n`));
  if (read === undefined) {
    if (decisions.length > 0) out.push("hire_seqs_missing");
    return supplied;
  }
  if (!read.ok) {
    out.push(read.reason);
    return supplied;
  }
  for (const [key] of decisions) {
    const seq = Number(key.split("\n")[1]);
    if (!read.seqs.some((entry) => entry.seq === seq)) out.push(`hire_seq_record_missing:${seq}`);
  }
  for (const entry of read.seqs) {
    const seq = entry.seq;
    const action = parseHireAction(entry.action);
    const actionSha = action.ok ? hireActionSha256(action.value) : undefined;
    if (!action.ok) out.push(`hire_seq_action_invalid:${seq}`);
    if (action.ok && action.value.seq !== seq) out.push(`hire_seq_action_seq_differs:${seq}`);
    if (!entry.wellFormed) out.push(`hire_seq_history_invalid:${seq}`);
    const decision = state.hireSeqs.get(`${taskId}\n${seq}`);
    // The recorded action is the one the seq's terminal decision was made on (bound or refused alike).
    if (decision !== undefined && actionSha !== undefined && decision.actionSha256 !== actionSha) out.push(`hire_seq_action_differs_from_journal:${seq}`);
    const states = (name: string): Record<string, unknown>[] => entry.history.filter((item) => item["state"] === name);
    const received = states("received")[0];
    if (received === undefined) out.push(`hire_seq_received_missing:${seq}`);
    else if (actionSha !== undefined && received["actionSha256"] !== actionSha) out.push(`hire_seq_action_digest_differs:${seq}`);
    const bound = states("bound")[0];
    const refused = states("refused")[0];
    if (bound !== undefined && refused !== undefined) out.push(`hire_seq_bound_and_refused:${seq}`);
    if (bound !== undefined) {
      if (decision?.state !== "bound" || decision.childTaskId !== bound["childTaskId"]) out.push(`hire_seq_bound_not_in_journal:${seq}`);
      else {
        const line = events.find((event): event is Extract<TreeEvent, { type: "child_bound" }> => event.type === "child_bound" && event.node.taskId === decision.childTaskId);
        if (line?.childMandateSha256 !== bound["childMandateSha256"]) out.push(`hire_seq_mandate_digest_differs:${seq}`);
      }
    }
    if (refused !== undefined) {
      // Every refusal R records is journaled first (DH-4 decision: a conflicting action is never recorded or
      // supplied as a `hire_seq_conflict` refusal; the parent's hire ends instead), with the same reason.
      const reason = refused["reason"];
      if (decision === undefined) out.push(`hire_seq_refusal_not_in_journal:${seq}`);
      else if (decision.state !== "refused" || decision.reason !== reason) out.push(`hire_seq_refusal_differs_from_journal:${seq}`);
    }
    if (bound === undefined && refused === undefined && decision !== undefined) out.push(`hire_seq_decision_not_recorded:${seq}`);
    const childId = decision?.state === "bound" ? decision.childTaskId : undefined;
    const endedLine = childId === undefined ? undefined : events.find((event): event is Extract<TreeEvent, { type: "child_ended" }> => event.type === "child_ended" && event.childTaskId === childId);
    const endedState = states("child_ended")[0];
    if (endedState !== undefined && (endedLine === undefined || endedLine.childResultSha256 !== endedState["childResultSha256"])) out.push(`hire_seq_child_ended_differs_from_journal:${seq}`);
    // `resolved: true` says the child's acceptance was verified: a child result without an identity contradicts it.
    const started = states("child_started")[0];
    if (started?.["resolved"] === true && childId !== undefined && readChildResult(childHomeOf(rootHome, childId))?.worker.address === null) out.push(`hire_seq_started_differs_from_result:${seq}`);

    // The supply W1 acknowledged for this seq (the payload persisted before sending is the one that was sent).
    const done = states("supplied").at(-1);
    const payload = states("supplying").at(-1)?.["payload"];
    if (done === undefined) continue;
    // The persisted payload itself is parsed strictly and hashed: the child it carries must be byte-for-byte the
    // child result R recorded (its canonical digest equals the journal's and the child file's).
    const parsed = parseDelegatedSupplyInput(payload);
    if (!parsed.ok || parsed.value.taskId !== taskId || parsed.value.seq !== seq || done["outcome"] !== parsed.value.outcome) {
      out.push(`hire_seq_supply_payload_invalid:${seq}`);
      continue;
    }
    const value = parsed.value;
    if (value.outcome === "child_result") {
      let fileDigest: string | undefined;
      try {
        const result = value.child.childTaskId !== childId ? undefined : readChildResult(childHomeOf(rootHome, value.child.childTaskId));
        fileDigest = result === undefined ? undefined : childResultSha256(result);
      } catch {
        fileDigest = undefined;
      }
      // parseDelegatedSupplyInput already requires childSha256 == canonical digest of the payload's child.
      const digest = value.childSha256;
      if (fileDigest !== digest || done["textSha256"] !== digest || endedLine === undefined || endedLine.childResultSha256 !== digest) {
        out.push(`hire_seq_child_supply_differs:${seq}`);
        continue;
      }
      supplied.push({ seq, outcome: "child_result", textSha256: digest });
    } else if (value.outcome === "refused") {
      if (decision?.state === "bound") out.push(`hire_seq_refused_supply_for_bound_seq:${seq}`);
      const digest = value.text === undefined ? undefined : sha256Hex(value.text);
      if (value.textSha256 !== digest || (done["textSha256"] ?? undefined) !== digest) out.push(`hire_seq_refusal_text_differs:${seq}`);
      // The whole payload is exactly what R writes for the journaled refusal (reason, fixed text, the node's secret).
      const journaledReason = decision?.state === "refused" ? decision.reason : undefined;
      const secret = taskSecretOf(node.home);
      const text = journaledReason === undefined ? undefined : hireRefusedText(journaledReason);
      const expected = text === undefined || secret === undefined ? undefined : { taskId, taskSecret: secret, seq, outcome: "refused", text, textSha256: sha256Hex(text), reason: journaledReason };
      if (expected === undefined || canonicalJson(expected) !== canonicalJson(value)) out.push(`hire_seq_refusal_payload_differs:${seq}`);
      supplied.push({ seq, outcome: "refused", ...(digest === undefined ? {} : { textSha256: digest }) });
    } else out.push(`hire_seq_supply_outcome_invalid:${seq}`);
  }
  return supplied;
}

/** Audits the delegated root task in `options.home` and writes `audit-delegated.json` there. Asks nobody. */
export async function auditDelegated(deps: { readonly lab: Lab }, options: { readonly home: string; readonly answerFile?: string }): Promise<{ ok: true; report: DelegatedAuditReport; file: string } | { ok: false; reason: string }> {
  const home = options.home;
  const mandate = loadMandate(home);
  if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
  const ledger = readNodeLedger(home);
  if (ledger === undefined) return { ok: false, reason: "ledger_unreadable" };
  const journal = readTreeJournal(home);
  const interrupted: string[] = [];
  const treeOut: string[] = [];
  const seqOut: string[] = [];
  const rootOut: string[] = [];
  const children: ChildAudit[] = [];
  const childFresh = new Map<string, RecordedCall[]>();
  let hireSupplied: DelegatedSuppliedEntry[] = [];

  if (journal.ok) {
    if (journal.state.rootTaskId !== mandate.taskId) treeOut.push("tree_root_differs_from_task");
    const root = journal.state.nodes.get(journal.state.rootTaskId);
    if (root !== undefined && (BigInt(root.budget.total) > BigInt(mandate.totalMax) || BigInt(root.budget.perCall) > BigInt(mandate.perCallMaxTotal) || root.budget.maxCalls > mandate.maxCalls || root.budget.expiresAtMs > mandate.expiresAtMs)) treeOut.push("tree_root_wider_than_mandate");
    treeOut.push(...reconcile(journal.state, journal.state.rootTaskId, ledger, interrupted));
    for (const node of journal.state.nodes.values()) {
      if (node.depth === 0) continue;
      try {
        const walk = await auditChild(deps.lab, home, journal.state, journal.events, node.taskId, interrupted);
        children.push(walk.audit);
        childFresh.set(node.taskId, walk.fresh);
      } catch {
        // Damaged evidence of one child is reported; the other children and the root are still audited.
        children.push({ childTaskId: node.taskId, ensName: "", status: "running", calls: [], acceptanceValid: null, answerSignatureValid: null, disagreements: ["child_evidence_unreadable"] });
        childFresh.set(node.taskId, []);
      }
    }
    try {
      hireSupplied = auditHireSeqs(home, journal.state, journal.events, seqOut);
    } catch {
      seqOut.push("hire_seqs_evidence_unreadable");
    }
  }

  // The root's own calls, audited like any call.
  const rootDerived = await auditNodeCalls(deps.lab, home, ledger);
  const rootCalls = [...rootDerived.values()].map((entry) => entry.audit);
  const rootFresh = freshCallsOf(home, ledger, rootDerived);

  const answerRaw = readJson(options.answerFile ?? path.join(home, "worker-answer.json"), 64 * 1024);
  const parsedAnswer = answerRaw === undefined ? undefined : parseDelegatedAgentAnswer(answerRaw);
  const answer = parsedAnswer?.ok === true ? parsedAnswer.value : undefined;
  if (answerRaw !== undefined && answer === undefined) rootOut.push("answer_malformed");

  // W1's final signature in delegated mode: delegated claims and supplied digests (child rows included).
  let answerSignatureValid: boolean | null = null;
  const rawRecord = readHire(home);
  const record = rawRecord !== undefined && wellFormedHire(rawRecord) ? rawRecord : undefined;
  if (rawRecord !== undefined && record === undefined) rootOut.push("hire_record_malformed");
  // W1's acceptance (7.1), re-verified against the pinned address from the text rebuilt from R's own hire input.
  let acceptanceValid: boolean | null = null;
  if (record !== undefined && record.worker.kind === "ens") {
    const acceptance = acceptanceOf(home);
    // Progress of the root: a result, a call seq, an own reservation, any hire record or any journaled hire decision
    // or tree reservation (every reservation's path starts at the root), acknowledged or not.
    const progress =
      record.result !== undefined ||
      record.seqs.length > 0 ||
      hireSupplied.length > 0 ||
      ledger.some((line) => line.type === "call_reserved") ||
      existsSync(path.join(home, "hire-seqs.json")) ||
      (journal.ok && (journal.state.hireSeqs.size > 0 || journal.state.reservations.size > 0));
    if (record.acceptance !== undefined) {
      acceptanceValid = acceptance !== undefined && record.acceptance.text === acceptance && (await signedBy(acceptance, record.acceptance.signature, record.worker.address));
      if (record.acceptance.valid !== acceptanceValid) rootOut.push("acceptance_validity_differs");
    } else if (progress) rootOut.push("acceptance_missing");
    // Nothing is planned, hired or answered without a valid acceptance.
    if (acceptanceValid !== true && progress) rootOut.push("progress_without_valid_acceptance");
  }
  if (record !== undefined && record.worker.kind === "ens" && record.result !== undefined) {
    answerSignatureValid = false;
    const acceptance = acceptanceOf(home);
    const callRows = suppliedFromTexts({ ...record, supplied: record.supplied.filter((item) => item.outcome !== "child_result" && !hireSupplied.some((entry) => entry.seq === item.seq)) });
    for (const item of record.supplied) {
      const fromSeqs = hireSupplied.find((entry) => entry.seq === item.seq);
      if (fromSeqs !== undefined && (item.outcome !== fromSeqs.outcome || (item.textSha256 !== undefined && item.textSha256 !== fromSeqs.textSha256))) rootOut.push(`supplied_hire_seq_differs:${item.seq}`);
      else if (fromSeqs === undefined && item.outcome === "child_result") rootOut.push(`supplied_child_row_without_hire_seq:${item.seq}`);
    }
    if (!callRows.consistent) rootOut.push("supplied_digest_mismatch");
    const entries: DelegatedSuppliedEntry[] = [...callRows.entries, ...hireSupplied].sort((left, right) => left.seq - right.seq);
    if (acceptance === undefined) rootOut.push("hire_input_missing_or_invalid");
    else if (answer === undefined) rootOut.push("worker_answer_missing_or_invalid");
    else if (!callRows.complete) rootOut.push("supplied_transcript_not_reconstructible");
    else {
      try {
        const claimsDigest = delegatedClaimsSha256(answer.claims);
        if (record.result.claimsSha256 !== claimsDigest) rootOut.push("claims_digest_differs");
        if (record.result.answerSha256 !== answerSha256(answer.answer)) rootOut.push("answer_digest_differs");
        const text = answerText({ acceptanceSha256: sha256Hex(acceptance), taskId: answer.taskId, answerSha256: answerSha256(answer.answer), claimsSha256: claimsDigest, suppliedSha256: delegatedSuppliedSha256(entries) });
        answerSignatureValid = answer.taskId === mandate.taskId && (await signedBy(text, record.result.signature, record.worker.address));
      } catch {
        answerSignatureValid = false;
      }
    }
    if (answerSignatureValid !== record.result.valid) rootOut.push("answer_validity_differs");
  }

  // Quotes re-matched against the FRESH bytes of the root's and every child's calls, compared with the saved verdict.
  const recomputed = decideTaskVerdict({ mandate, ledger, calls: rootFresh, ...(answer === undefined ? {} : { answer }), childCalls: childFresh });
  const saved = readJson(path.join(home, "task-verdict.json"), 1024 * 1024);
  const savedQuotes = isRecord(saved) && isRecord(saved["summary"]) && typeof saved["summary"]["quotes"] === "string" ? saved["summary"]["quotes"] : undefined;
  if (saved === undefined) {
    if (record?.result !== undefined || answer !== undefined) rootOut.push("task_verdict_missing");
  } else if (!isRecord(saved)) rootOut.push("task_verdict_malformed");
  else {
    if (!sameJson(saved["summary"], recomputed.summary)) rootOut.push("summary_differs");
    const savedClaims = Array.isArray(saved["claims"]) ? (saved["claims"] as unknown[]) : [];
    if (savedClaims.length !== recomputed.claims.length) rootOut.push("claims_differ");
    else
      recomputed.claims.forEach((claim, index) => {
        const other = savedClaims[index];
        if (!sameJson(other, claim)) rootOut.push(`claim_differs:${index + 1}`);
      });
    // The saved child section against one rebuilt from R's records with the FRESH child calls: every field of every
    // child (snapshot, attribution, claims, calls, payment references, budget), both directions of membership, the
    // tree usage and the refused hires.
    const delegated = isRecord(saved["delegated"]) ? saved["delegated"] : undefined;
    if (delegated === undefined) {
      if (journal.ok) rootOut.push("child_section_missing");
    } else {
      const rebuilt = delegatedSectionOf(home, mandate.taskId, journal, childFresh);
      const savedChildren = Array.isArray(delegated["children"]) ? (delegated["children"] as unknown[]) : [];
      // Unique ids and the same number of rows, so a second row for one child can never hide behind the first.
      const savedIds = savedChildren.map((entry) => (isRecord(entry) && typeof entry["childTaskId"] === "string" ? entry["childTaskId"] : ""));
      if (new Set(savedIds).size !== savedIds.length) rootOut.push("child_section_duplicate_child");
      if (savedChildren.length !== rebuilt.children.length) rootOut.push("child_section_count_differs");
      for (const child of rebuilt.children) {
        const savedChild = savedChildren.find((entry) => isRecord(entry) && entry["childTaskId"] === child.childTaskId);
        if (savedChild === undefined) rootOut.push(`child_section_missing:${child.childTaskId}`);
        else if (!sameJson(savedChild, child)) rootOut.push(`child_section_differs:${child.childTaskId}`);
      }
      for (const entry of savedChildren) {
        const id = isRecord(entry) && typeof entry["childTaskId"] === "string" ? entry["childTaskId"] : undefined;
        if (id === undefined || !rebuilt.children.some((child) => child.childTaskId === id)) rootOut.push("child_section_unknown_child");
      }
      if (!sameJson(delegated["tree"], rebuilt.tree)) rootOut.push("tree_section_differs");
      if (!sameJson(delegated["refusedHires"], rebuilt.refusedHires)) rootOut.push("refused_hires_differ");
      if (!sameJson(delegated["problems"], rebuilt.problems) || delegated["rootTaskId"] !== rebuilt.rootTaskId || delegated["version"] !== rebuilt.version) rootOut.push("child_section_header_differs");
    }
  }

  const tree = journal.ok
    ? { ok: true, nodes: journal.state.nodes.size, reservations: journal.state.reservations.size, interrupted, disagreements: treeOut }
    : { ok: false, reason: journal.reason, nodes: 0, reservations: 0, interrupted, disagreements: [`tree_journal:${journal.reason}`] };
  const count = (list: readonly { readonly disagreements: readonly string[] }[]): number => list.reduce((sum, item) => sum + item.disagreements.length, 0);
  const disagreements = tree.disagreements.length + seqOut.length + rootOut.length + count(rootCalls) + count(children) + children.reduce((sum, child) => sum + count(child.calls), 0);
  const report: DelegatedAuditReport = {
    version: "subetha-audit-delegated-v1",
    taskId: mandate.taskId,
    tree,
    hireSeqs: { disagreements: seqOut },
    children,
    root: { calls: rootCalls, acceptanceValid, answerSignatureValid, ...(savedQuotes === undefined ? {} : { quotesSaved: savedQuotes }), quotesRecomputed: recomputed.summary.quotes, disagreements: rootOut },
    disagreements,
  };
  const file = path.join(home, "audit-delegated.json");
  writePrivateJson(file, report);
  return { ok: true, report, file };
}

/**
 * A delegated root home, from any persisted sign of it: the budget journal, or delegated terms of depth 0 in the hire
 * input (written before anything is sent). A delegated root whose journal is gone is still audited as one, so the
 * missing journal is reported instead of falling back to the default auditor.
 */
export function isDelegatedRoot(home: string): boolean {
  if (existsSync(path.join(home, "tree.jsonl"))) return true;
  const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
  if (!isRecord(input)) return false;
  const delegated = input["delegated"];
  return isRecord(delegated) && delegated["depth"] === 0;
}

/**
 * The audit of any finished task, as the requester MCP core and `poc audit` show it: `auditDelegated` for a delegated
 * root (its tree, hire seqs, children and root), `auditTask` for every other task (unchanged).
 */
export async function auditAnyTask(deps: { readonly lab: Lab }, options: { readonly home: string; readonly handoffDir: string }): Promise<{ ok: true; disagreements: number; view: Record<string, unknown>; file: string } | { ok: false; reason: string }> {
  if (isDelegatedRoot(options.home)) {
    const audited = await auditDelegated(deps, { home: options.home });
    if (!audited.ok) return audited;
    const report = audited.report;
    return { ok: true, disagreements: report.disagreements, file: audited.file, view: { mode: "delegated", disagreements: report.disagreements, tree: report.tree, hireSeqs: report.hireSeqs, children: report.children, root: report.root } };
  }
  const audited = await auditTask(deps, { home: options.home, ...answerOptionFor(options.home, options.handoffDir) });
  if (!audited.ok) return audited;
  const report = audited.report;
  return { ok: true, disagreements: report.disagreements, file: audited.file, view: { disagreements: report.disagreements, calls: report.calls, ...(report.hire === undefined ? {} : { hire: report.hire }), ...(report.task === undefined ? {} : { task: report.task }) } };
}

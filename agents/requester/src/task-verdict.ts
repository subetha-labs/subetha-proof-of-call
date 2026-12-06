import path from "node:path";

import {
  inboundAssetOf,
  parseAgentAnswer,
  TASK_NOT_CHECKED,
  taskNonClaims,
  TASK_VERDICT_VERSION,
  ZUSDC_NON_CLAIMS,
  type AgentAnswer,
  type AnswerClaim,
  type ApiTarget,
  type AttributionEvidence,
  type ClaimStatus,
  type Mandate,
  type TaskVerdict,
  type TaskVerdictCall,
} from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { readLedger, summarize, type LedgerLine } from "./ledger.js";
import { callDirOf, callKindOf, loadMandate, type CallRecord } from "./plan-call.js";
import { modeNonClaims } from "./verdict.js";

/**
 * The task verdict of agent mode (specs/agent-mode.md section 3). Everything here is decided from the requester's own
 * records: its ledger, its call records, its per-call verdicts and the responses it decrypted itself. The worker's
 * answer is the thing being checked, never an input to a decision about a call.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Worker-executor calls only (worker-executor design 8.3, 8.4): the second predicate of a call, "worker attributed",
 * as the task verdict states it. `attributed` is never true for a call that is not verified. `missing`: for a
 * verified call that is not attributed, the pieces of evidence it lacks (at least one); absent otherwise. The report
 * pages print it as the one line of requirement WD-3 (`attributionLineOf` in `report.ts`).
 */
export interface CallAttribution {
  readonly attributed: boolean;
  readonly missing?: readonly AttributionEvidence[];
}

/** One call as the requester recorded it, with the response it decrypted (present only for a verified call). */
export interface RecordedCall {
  readonly callNumber: number;
  readonly api: ApiTarget;
  readonly paymentId: string;
  readonly total: string;
  readonly verified: boolean;
  readonly unverifiedReason: string | null;
  readonly inboundTxRef?: string;
  readonly outboundTxRef?: string;
  readonly responseSha256?: string;
  readonly response?: Buffer;
  /** Present exactly for a call of worker-executor mode; absent for every other call, whose rows are unchanged. */
  readonly attribution?: CallAttribution;
}

/** A row of the task verdict's `calls`; a worker-executor call's row also carries its attribution. */
export type TaskVerdictCallRow = TaskVerdictCall & { readonly attribution?: CallAttribution };

const ALL_EVIDENCE: readonly AttributionEvidence[] = ["grant", "session_record", "statement"];

/**
 * The attribution of one worker-executor call for the task verdict, from what the requester saved about it: the
 * call's own verdict (`attribution`, which verification computed from the saved evidence and revalidates whenever the
 * verdict is read) and the ledger's verdict line. Rules:
 *  - a call that is not verified HERE (the row's own `verified`, which also needs the decrypted response) is never
 *    attributed, whatever a file says;
 *  - attributed only when the saved member states each of the three pieces of evidence as exactly `true` AND a ledger
 *    verdict line of this call says `attributed: true`;
 *  - otherwise `missing` names the pieces not stated `true`; when the saved member states all three and the ledger
 *    does not agree, nothing of the member is relied on and all three are named.
 */
function callAttributionOf(verified: boolean, saved: unknown, ledgerAttributed: boolean): CallAttribution {
  if (!verified) return { attributed: false };
  const member = isRecord(saved) ? saved : {};
  const missing: AttributionEvidence[] = [];
  if (member["grant"] !== true) missing.push("grant");
  if (member["sessionRecord"] !== true) missing.push("session_record");
  if (member["statement"] !== true) missing.push("statement");
  // The saved predicate itself must say attributed: three flags without it are a member that contradicts itself.
  if (missing.length === 0 && member["attributed"] === true && ledgerAttributed) return { attributed: true };
  return { attributed: false, missing: missing.length === 0 ? ALL_EVIDENCE : missing };
}

const BEFORE_BLOCKS = /[A-Za-z0-9.+-]/;
const AFTER_BLOCKS = /[A-Za-z0-9]/;

/**
 * Whether `needle` occurs in `haystack` as a whole token: the character before it is not a letter, a digit, a dot or
 * a sign, and the character after it is not a letter or a digit and does not continue a decimal. So `548` is not
 * found in `1548.2`, `27.1` is not found in `-27.1`, and `1548` is not found in `1548.2`.
 */
export function occursAsToken(haystack: string, needle: string): boolean {
  return tokenAt(haystack, needle, 0) !== -1;
}

/**
 * Where `needle` first occurs in `haystack` as a whole token at or after `from` (the rule of `occursAsToken`), or -1.
 * The report pages use this to mark a matched quote in the answer, so a mark never covers part of a longer value.
 */
export function tokenAt(haystack: string, needle: string, from: number): number {
  if (needle.length === 0) return -1;
  for (let start = from; ; ) {
    const at = haystack.indexOf(needle, start);
    if (at === -1) return -1;
    const before = at === 0 ? "" : haystack[at - 1]!;
    const after = haystack[at + needle.length] ?? "";
    const next = haystack[at + needle.length + 1] ?? "";
    const startsWithSign = needle[0] === "-" || needle[0] === "+";
    const beforeOk = before === "" || !(startsWithSign ? /[A-Za-z0-9.]/ : BEFORE_BLOCKS).test(before);
    const afterOk = after === "" || (!AFTER_BLOCKS.test(after) && !(after === "." && /[0-9]/.test(next)));
    if (beforeOk && afterOk) return at;
    start = at + 1;
  }
}

/** Numbers of three or more characters that stand alone in a text (not attached to a letter, e.g. not the `24` of `24h`). */
export function numbersIn(text: string): string[] {
  const found = new Set<string>();
  const pattern = /[0-9]+(?:\.[0-9]+)?/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const value = match[0];
    const before = match.index === 0 ? "" : text[match.index - 1]!;
    const after = text[match.index + value.length] ?? "";
    if (value.length < 3 || /[A-Za-z0-9_]/.test(before) || /[A-Za-z_]/.test(after)) continue;
    found.add(value);
  }
  return [...found];
}

/** One scalar of a JSON document: where it is, and its text exactly as the document has it (a string without its quotes). */
export interface JsonLeaf {
  readonly path: string;
  readonly text: string;
}

/**
 * How a response reads as JSON. `too_complex` is JSON that goes beyond the reader's depth or count limits: it is
 * kept apart from `not_json` so that nothing ever treats it as plain text (a quote planted inside one of its strings
 * would then look like a token of the text).
 */
export type JsonRead = { readonly kind: "json"; readonly leaves: JsonLeaf[] } | { readonly kind: "too_complex" } | { readonly kind: "not_json" };

const MAX_JSON_DEPTH = 16;
const MAX_JSON_LEAVES = 512;

/**
 * The scalar values of a JSON text with their paths. Numbers keep the digits of the document (`1548.20` stays
 * `1548.20`); keys are not values. Bounded depth and count.
 */
export function readJsonValues(text: string): JsonRead {
  const leaves: JsonLeaf[] = [];
  let at = 0;
  let overLimit = false;
  const space = (): void => {
    while (at < text.length && (text[at] === " " || text[at] === "\n" || text[at] === "\r" || text[at] === "\t")) at += 1;
  };
  const string = (): string | undefined => {
    if (text[at] !== '"') return undefined;
    const start = at;
    at += 1;
    while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    if (at >= text.length) return undefined;
    at += 1;
    try {
      const value: unknown = JSON.parse(text.slice(start, at));
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };
  /** Takes one scalar value. The count limit is exact: the value after the last allowed one is refused, not taken. */
  const leaf = (path: string, value: string): boolean => {
    if (leaves.length >= MAX_JSON_LEAVES) {
      overLimit = true;
      return false;
    }
    leaves.push({ path, text: value });
    return true;
  };
  const value = (path: string, depth: number): boolean => {
    if (depth > MAX_JSON_DEPTH) {
      overLimit = true;
      return false;
    }
    space();
    const char = text[at];
    if (char === "{") {
      at += 1;
      space();
      if (text[at] === "}") return (at += 1), true;
      for (;;) {
        space();
        const key = string();
        if (key === undefined) return false;
        space();
        if (text[at] !== ":") return false;
        at += 1;
        if (!value(path === "" ? key : `${path}.${key}`, depth + 1)) return false;
        space();
        if (text[at] === ",") at += 1;
        else if (text[at] === "}") return (at += 1), true;
        else return false;
      }
    }
    if (char === "[") {
      at += 1;
      space();
      if (text[at] === "]") return (at += 1), true;
      for (let index = 0; ; index += 1) {
        if (!value(`${path}[${index}]`, depth + 1)) return false;
        space();
        if (text[at] === ",") at += 1;
        else if (text[at] === "]") return (at += 1), true;
        else return false;
      }
    }
    if (char === '"') {
      const parsed = string();
      if (parsed === undefined) return false;
      return leaf(path, parsed);
    }
    const scalar = /^(-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/.exec(text.slice(at, at + 64));
    if (scalar === null) return false;
    at += scalar[0].length;
    return leaf(path, scalar[0]);
  };
  const whole = value("", 0);
  // The limit decides before anything else: a document the reader gave up on is never "not JSON".
  if (overLimit) return { kind: "too_complex" };
  if (!whole) return { kind: "not_json" };
  space();
  return at === text.length ? { kind: "json", leaves } : { kind: "not_json" };
}

/** The scalar values of a JSON text, or `undefined` if the text is not one JSON value within the reader's limits. */
export function jsonLeaves(text: string): JsonLeaf[] | undefined {
  const read = readJsonValues(text);
  return read.kind === "json" ? read.leaves : undefined;
}

/**
 * A quote that cannot point at one value: nothing but punctuation, a JSON literal (`true`, `false`, `null`), or
 * fewer than two letters or digits (a single digit, a single letter). Such a quote matches almost any response, so
 * it backs nothing.
 */
export function isWeakQuote(quote: string): boolean {
  const trimmed = quote.trim();
  if (/^(true|false|null)$/i.test(trimmed)) return true;
  return (trimmed.match(/[A-Za-z0-9]/g) ?? []).length < 2;
}

/**
 * Where a quote stands in a response. Only a JSON response can back a quote, and the quote must be a whole value of
 * it (never a key, never a part of a longer string): the paths of the values equal to it are returned. A response
 * that is not JSON, or JSON beyond the reader's limits, backs nothing: there is no text rule.
 */
export function quotedAt(response: string, quote: string): string[] {
  if (isWeakQuote(quote)) return [];
  const read = readJsonValues(response);
  if (read.kind !== "json") return [];
  return read.leaves.filter((leaf) => leaf.text === quote).map((leaf) => (leaf.path === "" ? "(value)" : leaf.path)).slice(0, 4);
}

/**
 * A claim of a delegated answer (specs/delegated-d.md DH-9): with `childTaskId` it cites call `callNumber` of that
 * child, otherwise the worker's own call. Without `childTaskId` it is an `AnswerClaim` exactly.
 */
export type DelegatedAnswerClaim = AnswerClaim & { readonly childTaskId?: string };

/** The status of one claim against the requester's own records of the calls it may cite (the rule of the task verdict). */
export function claimStatusOf(claim: AnswerClaim, calls: ReadonlyMap<number, RecordedCall>): { status: ClaimStatus; where: string[] } {
  return statusOf(claim, calls);
}

function statusOf(claim: AnswerClaim, calls: ReadonlyMap<number, RecordedCall>): { status: ClaimStatus; where: string[] } {
  const call = calls.get(claim.callNumber);
  if (call === undefined) return { status: "call_unknown", where: [] };
  if (!call.verified || call.response === undefined) return { status: "call_not_verified", where: [] };
  const quote = claim.quote.trim();
  if (isWeakQuote(quote)) return { status: "quote_too_weak", where: [] };
  const response = call.response.toString("utf8");
  const read = readJsonValues(response);
  if (read.kind === "too_complex") return { status: "response_too_complex", where: [] };
  if (read.kind === "not_json") return { status: "response_not_json", where: [] };
  const where = quotedAt(response, quote);
  if (where.length === 0) return { status: "quote_not_in_response", where: [] };
  if (!claim.text.includes(quote)) return { status: "quote_not_in_claim", where: [] };
  return { status: "backed", where };
}

const MAX_SENTENCES = 40;

/** The sentences of an answer, bounded. A decimal point does not end a sentence. */
export function sentencesOf(answer: string): string[] {
  return answer
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "")
    .slice(0, MAX_SENTENCES)
    .map((sentence) => sentence.slice(0, 300));
}

export interface TaskVerdictInput {
  readonly mandate: Mandate;
  readonly ledger: readonly LedgerLine[];
  readonly calls: readonly RecordedCall[];
  /** The worker's answer if it is present and well-formed. */
  readonly answer?: AgentAnswer;
  /**
   * Set when the task's calls ran through SubEtha's witness: adds the witness lines to `nonClaims` (and the ENS
   * signature line for an ENS worker, the common-operator line where one operator runs every party). Absent: the
   * local flow's list, unchanged.
   */
  readonly witness?: { readonly ensWorker: boolean; readonly commonOperator?: boolean; /** The task's execution mode; absent: `witness-executor`. */ readonly mode?: "witness-executor" | "requester-executor" | "worker-executor" };
  /**
   * Delegated mode only (specs/delegated-d.md DH-11): the requester's own records of each child's calls, by child task
   * id. A claim with `childTaskId` is checked against that child's call exactly like an own call; without this map
   * such a claim cites no call the requester knows (`call_unknown`). Absent: the verdict is unchanged.
   */
  readonly childCalls?: ReadonlyMap<string, readonly RecordedCall[]>;
}

/** The verdict row of one recorded call (no response bytes, only their count). */
export function verdictCallOf(call: RecordedCall): TaskVerdictCallRow {
  return {
    callNumber: call.callNumber,
    api: call.api,
    paymentId: call.paymentId,
    total: call.total,
    verified: call.verified,
    unverifiedReason: call.unverifiedReason,
    ...(call.inboundTxRef === undefined ? {} : { inboundTxRef: call.inboundTxRef }),
    ...(call.outboundTxRef === undefined ? {} : { outboundTxRef: call.outboundTxRef }),
    ...(call.responseSha256 === undefined ? {} : { responseSha256: call.responseSha256 }),
    ...(call.response === undefined ? {} : { responseBytes: call.response.length }),
    // Worker-executor calls only; a row that is not verified never says attributed, whatever it was given.
    ...(call.attribution === undefined ? {} : { attribution: call.verified ? call.attribution : { attributed: false } }),
  };
}

/**
 * The `nonClaims` of a task verdict (`taskNonClaims`), with the lines of the task's mode worded for the release's
 * body-privacy state (worker-executor requirements WM-7, WD-7): for `requester-executor` and `worker-executor` the
 * lines come from `modeNonClaims`, never from a list that states body privacy unconditionally. `witness-executor`
 * (or no mode) and the local flow have fixed lists and are passed through as before.
 */
function taskNonClaimsFor(witnessIn: TaskVerdictInput["witness"], mandate: Mandate): readonly string[] {
  // A task paid in zUSDC (requester-executor design 14.6): the asset is the MANDATE's (`inboundAssetOf`; a task never
  // changes asset), so every caller — the hire, the local task, the audit's recomputation — gets the two zUSDC lines
  // from the same place and none can leave them out. Any other mandate: the member is not passed at all, and the list
  // is the very one from before it existed.
  const paysZusdc = inboundAssetOf(mandate.inbound)?.asset === "zusdc";
  // The local flow has no mode lines; a zUSDC mandate there still gets the two payment lines after the local list.
  if (witnessIn === undefined) return paysZusdc ? Object.freeze([...taskNonClaims(), ...ZUSDC_NON_CLAIMS]) : taskNonClaims();
  const witness = paysZusdc ? { ...witnessIn, inboundAsset: "zusdc" as const } : witnessIn;
  if (witness.mode !== "requester-executor" && witness.mode !== "worker-executor") return taskNonClaims(witness);
  const modeLines = modeNonClaims(witness.mode);
  // `modeNonClaims` has lines for exactly these two kinds; without them nothing is written (never another mode's list).
  if (modeLines === undefined) throw new TypeError("mode non-claims unavailable");
  return taskNonClaims({ ...witness, modeLines });
}

/** Pure. */
export function decideTaskVerdict(input: TaskVerdictInput): TaskVerdict {
  const byNumber = new Map(input.calls.map((call) => [call.callNumber, call]));
  const childMaps = new Map([...(input.childCalls ?? new Map<string, readonly RecordedCall[]>()).entries()].map(([id, calls]) => [id, new Map(calls.map((call) => [call.callNumber, call]))]));
  const answer = input.answer !== undefined && input.answer.taskId === input.mandate.taskId ? input.answer : undefined;
  const claims = (answer?.claims ?? []).map((claim) => {
    const childTaskId = (claim as DelegatedAnswerClaim).childTaskId;
    return { ...claim, ...statusOf(claim, childTaskId === undefined ? byNumber : (childMaps.get(childTaskId) ?? new Map<number, RecordedCall>())) };
  });
  const childVerified = [...(input.childCalls?.values() ?? [])].flat();
  // Only responses that read as JSON count as text a number can be found in (the same rule as for quotes).
  const verifiedText = [...input.calls, ...childVerified]
    .filter((call) => call.verified && call.response !== undefined)
    .map((call) => call.response!.toString("utf8"))
    .filter((text) => readJsonValues(text).kind === "json");
  const written = answer === undefined ? [] : numbersIn([answer.answer, ...answer.claims.map((claim) => claim.text)].join("\n"));
  // A number counts as present whatever its sign: "fell 1.60%" is a fair way to state a response's "-1.60". (Claims
  // are stricter: a claim's quote must be the value exactly, sign included.)
  const unbackedNumbers = written.filter((value) => !verifiedText.some((text) => occursAsToken(text, value) || occursAsToken(text, `-${value}`) || occursAsToken(text, `+${value}`)));
  const summary = summarize(input.ledger);
  const verifiedCalls = input.calls.filter((call) => call.verified).length;
  const backedClaims = claims.filter((claim) => claim.status === "backed").length;
  // A statement about the submitted quotes and nothing else: the answer's text and each claim's meaning stay unchecked.
  // No claim at all is its own case: nothing was compared, which is not "quotes were submitted and none matched".
  const quotes = claims.length === 0 ? "none_submitted" : backedClaims === 0 ? "none_matched" : backedClaims === claims.length ? "all_matched" : "some_matched";
  const matched = claims.filter((claim) => claim.status === "backed").map((claim) => claim.quote.trim());
  const uncheckedSentences = answer === undefined ? [] : sentencesOf(answer.answer).filter((sentence) => !matched.some((quote) => occursAsToken(sentence, quote)));
  // One row per recorded call; a worker-executor call's row also carries its attribution (design 8.4).
  const calls: TaskVerdictCallRow[] = input.calls.map(verdictCallOf);
  const refusals = input.ledger
    .filter((line): line is Extract<LedgerLine, { type: "call_refused" }> => line.type === "call_refused")
    .map((line) => ({ ...(line.host === undefined ? {} : { host: line.host }), ...(line.path === undefined ? {} : { path: line.path }), reason: line.reason }));
  return {
    version: TASK_VERDICT_VERSION,
    taskId: input.mandate.taskId,
    calls,
    refusals,
    answer: { present: answer !== undefined, text: answer?.answer ?? "" },
    claims,
    unbackedNumbers,
    uncheckedSentences,
    summary: { paidCalls: input.calls.length, verifiedCalls, claims: claims.length, backedClaims, consumed: summary.consumed.toString(), totalMax: input.mandate.totalMax, quotes, uncheckedSentences: uncheckedSentences.length },
    notChecked: TASK_NOT_CHECKED,
    nonClaims: taskNonClaimsFor(input.witness, input.mandate),
  };
}

const MAX_RESPONSE_BYTES = 64 * 1024;

/** The requester's own records of every call it reserved budget for, in ledger order. */
export function recordedCalls(home: string, ledger: readonly LedgerLine[]): RecordedCall[] {
  const out: RecordedCall[] = [];
  for (const line of ledger) {
    if (line.type !== "call_reserved") continue;
    const dir = callDirOf(home, line.callNumber);
    const call = readJson(path.join(dir, "call.json"));
    const api = isRecord(call) && isRecord(call["api"]) ? call["api"] : undefined;
    const target: ApiTarget = { method: "GET", host: typeof api?.["host"] === "string" ? api["host"] : "unknown.invalid", port: 443, path: typeof api?.["path"] === "string" ? api["path"] : "/" };
    const verdict = readJson(path.join(dir, "verdict.json"));
    // A verdict counts only if it is this call's: same order id as the reservation, and the ledger says the same.
    const decided = isRecord(verdict) && verdict["orderId"] === line.orderId && verdict["callNumber"] === line.callNumber ? verdict : undefined;
    const ledgerVerdict = ledger.filter((entry): entry is Extract<LedgerLine, { type: "call_verdict" }> => entry.type === "call_verdict" && entry.callNumber === line.callNumber && entry.orderId === line.orderId);
    const verified = decided?.["verified"] === true && decided["unverifiedReason"] === null && ledgerVerdict.some((entry) => entry.verified === true);
    const router = isRecord(decided?.["router"]) ? decided["router"] : undefined;
    const local = isRecord(decided?.["local"]) ? decided["local"] : undefined;
    const response = verified ? readBounded(path.join(dir, "response.bin"), MAX_RESPONSE_BYTES) : undefined;
    // Worker-executor calls only (the mode from the call's own record, `callKindOf`): the second predicate.
    const workerExecutor = isRecord(call) && callKindOf(call as unknown as Pick<CallRecord, "execution" | "planned">) === "worker-executor";
    const attribution = workerExecutor ? callAttributionOf(verified && response !== undefined, decided?.["attribution"], ledgerVerdict.some((entry) => entry.verified === true && entry.attributed === true)) : undefined;
    out.push({
      callNumber: line.callNumber,
      api: target,
      paymentId: line.paymentId,
      total: line.total,
      // Verified needs the response the requester decrypted: without it nothing can be quoted from the call.
      verified: verified && response !== undefined,
      unverifiedReason: verified && response !== undefined ? null : decided === undefined ? "no_verdict" : typeof decided["unverifiedReason"] === "string" ? decided["unverifiedReason"] : "not_verified",
      ...(typeof router?.["inboundTxRef"] === "string" ? { inboundTxRef: router["inboundTxRef"] } : {}),
      ...(typeof router?.["outboundTxRef"] === "string" ? { outboundTxRef: router["outboundTxRef"] } : {}),
      ...(typeof local?.["responseSha256"] === "string" ? { responseSha256: local["responseSha256"] } : {}),
      ...(response === undefined ? {} : { response }),
      ...(attribution === undefined ? {} : { attribution }),
    });
  }
  return out;
}

/**
 * Whether any call this home reserved budget for was executed through the witness transport, from the requester's
 * own call records (`call.json` `execution.transport`, written before the execution was requested).
 */
export function usedWitness(home: string, ledger: readonly LedgerLine[]): boolean {
  return ledger.some((line) => {
    if (line.type !== "call_reserved") return false;
    const call = readJson(path.join(callDirOf(home, line.callNumber), "call.json"));
    return isRecord(call) && isRecord(call["execution"]) && call["execution"]["transport"] === "witness";
  });
}

/**
 * Whether any call this home reserved budget for was executed by this requester itself (requester-executor mode),
 * from the same records. A task has one mode (`mode.json`); its calls all carry it.
 */
export function usedRequesterExecutor(home: string, ledger: readonly LedgerLine[]): boolean {
  return ledger.some((line) => {
    if (line.type !== "call_reserved") return false;
    const call = readJson(path.join(callDirOf(home, line.callNumber), "call.json"));
    return isRecord(call) && isRecord(call["execution"]) && call["execution"]["transport"] === "requester-executor";
  });
}

/**
 * Whether any call this home reserved budget for is a worker-executor call, from the same records. The mode is read
 * as `callKindOf` reads it: the execution request's kind, or — for a call that ended before one existed — the mode
 * the call was planned in.
 */
export function usedWorkerExecutor(home: string, ledger: readonly LedgerLine[]): boolean {
  return ledger.some((line) => {
    if (line.type !== "call_reserved") return false;
    const call = readJson(path.join(callDirOf(home, line.callNumber), "call.json"));
    return isRecord(call) && callKindOf(call as unknown as Pick<CallRecord, "execution" | "planned">) === "worker-executor";
  });
}

export type VerifyTaskResult = { readonly ok: true; readonly verdict: TaskVerdict; readonly file: string } | { readonly ok: false; readonly reason: string };

/** Reads the home and the worker's answer, decides, and saves `task-verdict.json` in the home. Asks nobody. */
export function verifyTask(options: { readonly home: string; readonly handoffDir: string }): VerifyTaskResult {
  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
  const ledger = readLedger(path.join(options.home, "ledger.jsonl"));
  const parsed = parseAgentAnswer(readJson(path.join(options.handoffDir, "answer.json"), 64 * 1024));
  // A local worker (serve-task) whose calls ran through the witness: the witness lines, without the ENS line. One
  // whose calls this requester executed itself, or whose calls a hired worker executed: the lines of that mode
  // instead, worded for the release's body-privacy state (`decideTaskVerdict`). A home's calls carry one mode; the
  // worker-executor lines are looked for first, so a home that holds such a call never gets another mode's list.
  const witness = usedWorkerExecutor(options.home, ledger)
    ? { witness: { ensWorker: false, mode: "worker-executor" as const } }
    : usedRequesterExecutor(options.home, ledger)
      ? { witness: { ensWorker: false, mode: "requester-executor" as const } }
      : usedWitness(options.home, ledger)
        ? { witness: { ensWorker: false } }
        : {};
  const verdict = decideTaskVerdict({ mandate, ledger, calls: recordedCalls(options.home, ledger), ...(parsed.ok ? { answer: parsed.value } : {}), ...witness });
  const file = path.join(options.home, "task-verdict.json");
  writePrivateJson(file, verdict);
  return { ok: true, verdict, file };
}

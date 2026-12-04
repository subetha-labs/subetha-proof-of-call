import path from "node:path";

import {
  parseAgentAnswer,
  TASK_NON_CLAIMS,
  TASK_VERDICT_VERSION,
  type AgentAnswer,
  type AnswerClaim,
  type ApiTarget,
  type ClaimStatus,
  type Mandate,
  type TaskVerdict,
  type TaskVerdictCall,
} from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { readLedger, summarize, type LedgerLine } from "./ledger.js";
import { callDirOf, loadMandate } from "./plan-call.js";

/**
 * The task verdict of agent mode (specs/agent-mode.md section 3). Everything here is decided from the requester's own
 * records: its ledger, its call records, its per-call verdicts and the responses it decrypted itself. The worker's
 * answer is the thing being checked, never an input to a decision about a call.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
}

const BEFORE_BLOCKS = /[A-Za-z0-9.+-]/;
const AFTER_BLOCKS = /[A-Za-z0-9]/;

/**
 * Whether `needle` occurs in `haystack` as a whole token: the character before it is not a letter, a digit, a dot or
 * a sign, and the character after it is not a letter or a digit and does not continue a decimal. So `548` is not
 * found in `1548.2`, `27.1` is not found in `-27.1`, and `1548` is not found in `1548.2`.
 */
export function occursAsToken(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  for (let from = 0; ; ) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? "" : haystack[at - 1]!;
    const after = haystack[at + needle.length] ?? "";
    const next = haystack[at + needle.length + 1] ?? "";
    const startsWithSign = needle[0] === "-" || needle[0] === "+";
    const beforeOk = before === "" || !(startsWithSign ? /[A-Za-z0-9.]/ : BEFORE_BLOCKS).test(before);
    const afterOk = after === "" || (!AFTER_BLOCKS.test(after) && !(after === "." && /[0-9]/.test(next)));
    if (beforeOk && afterOk) return true;
    from = at + 1;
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
 * The scalar values of a JSON text with their paths, or `undefined` if the text is not one JSON value. Numbers keep
 * the digits of the document (`1548.20` stays `1548.20`); keys are not values. Bounded depth and count.
 */
export function jsonLeaves(text: string): JsonLeaf[] | undefined {
  const leaves: JsonLeaf[] = [];
  let at = 0;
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
  const value = (path: string, depth: number): boolean => {
    if (depth > 16 || leaves.length > 512) return false;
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
      leaves.push({ path, text: parsed });
      return true;
    }
    const scalar = /^(-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/.exec(text.slice(at, at + 64));
    if (scalar === null) return false;
    at += scalar[0].length;
    leaves.push({ path, text: scalar[0] });
    return true;
  };
  if (!value("", 0)) return undefined;
  space();
  return at === text.length ? leaves : undefined;
}

/**
 * Where a quote stands in a response. For a JSON response the quote must be a whole value (never a key, never a part
 * of a longer string): the paths of the values equal to it are returned. For any other response it must occur as a
 * whole token, and the result is `["(text)"]`. An empty result means the response does not back the quote.
 */
export function quotedAt(response: string, quote: string): string[] {
  // Punctuation alone (a quote mark, a comma) backs nothing.
  if (!/[A-Za-z0-9]/.test(quote)) return [];
  const leaves = jsonLeaves(response);
  if (leaves === undefined) return occursAsToken(response, quote) ? ["(text)"] : [];
  return leaves.filter((leaf) => leaf.text === quote).map((leaf) => (leaf.path === "" ? "(value)" : leaf.path)).slice(0, 4);
}

function statusOf(claim: AnswerClaim, calls: ReadonlyMap<number, RecordedCall>): { status: ClaimStatus; where: string[] } {
  const call = calls.get(claim.callNumber);
  if (call === undefined) return { status: "call_unknown", where: [] };
  if (!call.verified || call.response === undefined) return { status: "call_not_verified", where: [] };
  const quote = claim.quote.trim();
  const where = quotedAt(call.response.toString("utf8"), quote);
  if (where.length === 0) return { status: "quote_not_in_response", where: [] };
  if (!claim.text.includes(quote)) return { status: "quote_not_in_claim", where: [] };
  return { status: "backed", where };
}

export interface TaskVerdictInput {
  readonly mandate: Mandate;
  readonly ledger: readonly LedgerLine[];
  readonly calls: readonly RecordedCall[];
  /** The worker's answer if it is present and well-formed. */
  readonly answer?: AgentAnswer;
}

/** Pure. */
export function decideTaskVerdict(input: TaskVerdictInput): TaskVerdict {
  const byNumber = new Map(input.calls.map((call) => [call.callNumber, call]));
  const answer = input.answer !== undefined && input.answer.taskId === input.mandate.taskId ? input.answer : undefined;
  const claims = (answer?.claims ?? []).map((claim) => ({ ...claim, ...statusOf(claim, byNumber) }));
  const verifiedText = input.calls.filter((call) => call.verified && call.response !== undefined).map((call) => call.response!.toString("utf8"));
  const written = answer === undefined ? [] : numbersIn([answer.answer, ...answer.claims.map((claim) => claim.text)].join("\n"));
  // A number counts as present whatever its sign: "fell 1.60%" is a fair way to state a response's "-1.60". (Claims
  // are stricter: a claim's quote must be the value exactly, sign included.)
  const unbackedNumbers = written.filter((value) => !verifiedText.some((text) => occursAsToken(text, value) || occursAsToken(text, `-${value}`) || occursAsToken(text, `+${value}`)));
  const summary = summarize(input.ledger);
  const verifiedCalls = input.calls.filter((call) => call.verified).length;
  const backedClaims = claims.filter((claim) => claim.status === "backed").length;
  const grounding = backedClaims === 0 ? "none" : backedClaims === claims.length && unbackedNumbers.length === 0 && verifiedCalls === input.calls.length ? "full" : "partial";
  const calls: TaskVerdictCall[] = input.calls.map((call) => ({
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
  }));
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
    summary: { paidCalls: input.calls.length, verifiedCalls, claims: claims.length, backedClaims, consumed: summary.consumed.toString(), totalMax: input.mandate.totalMax, grounding },
    nonClaims: TASK_NON_CLAIMS,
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
    const verified = decided?.["verified"] === true && decided["unverifiedReason"] === null && ledgerVerdict.some((entry) => entry.verified);
    const router = isRecord(decided?.["router"]) ? decided["router"] : undefined;
    const local = isRecord(decided?.["local"]) ? decided["local"] : undefined;
    const response = verified ? readBounded(path.join(dir, "response.bin"), MAX_RESPONSE_BYTES) : undefined;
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
    });
  }
  return out;
}

export type VerifyTaskResult = { readonly ok: true; readonly verdict: TaskVerdict; readonly file: string } | { readonly ok: false; readonly reason: string };

/** Reads the home and the worker's answer, decides, and saves `task-verdict.json` in the home. Asks nobody. */
export function verifyTask(options: { readonly home: string; readonly handoffDir: string }): VerifyTaskResult {
  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
  const ledger = readLedger(path.join(options.home, "ledger.jsonl"));
  const parsed = parseAgentAnswer(readJson(path.join(options.handoffDir, "answer.json"), 64 * 1024));
  const verdict = decideTaskVerdict({ mandate, ledger, calls: recordedCalls(options.home, ledger), ...(parsed.ok ? { answer: parsed.value } : {}) });
  const file = path.join(options.home, "task-verdict.json");
  writePrivateJson(file, verdict);
  return { ok: true, verdict, file };
}

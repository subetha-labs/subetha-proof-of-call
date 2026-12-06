import { readFileSync } from "node:fs";
import path from "node:path";

import type { ClaimStatus, Mandate, TaskVerdict, TaskVerdictCall } from "../../../packages/protocol/src/index.js";
import { isDelegatedVerdict, type TaskVerdictChild, type TaskVerdictDelegated } from "./child-verdict.js";
import { tokenAt, type TaskVerdictCallRow } from "./task-verdict.js";
import { attributionHtml, attributionLineOf, BRAND_BAR, escapeHtml, FEE_NOTE, formatUnits6, MARK_CALL_NOT_VERIFIED, MARK_CALL_VERIFIED, MARK_NOT_CHECKED, MARK_PAYMENT_RECORDED, MARK_REFUSED, partiesPanel, percent, STYLE, type ReportParties } from "./report.js";

/**
 * The page of an agent-mode task (specs/agent-mode.md, specs/demo-concept.md). The answer and its evidence come
 * first: the worker's words with every matched quote marked in place, then one block per submitted quote (where the
 * value was found, which call, what that call cost, its transactions), then the paid calls from the requester's
 * ledger, the requests refused before payment, the budget, and the mandate last. One static HTML file: no script, no
 * network request. Every value is escaped; the answer, the claims and the trace are the worker's text and are labelled
 * as such. No mark on the page says an answer is right.
 */

const EXPLORER_TX = "https://sepolia.basescan.org/tx/";
const BASE_SEPOLIA = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const e = (value: unknown): string => escapeHtml(String(value));

/** A note of whoever arranged a demonstration about one claim (by position in `verdict.claims`). Not the requester's. */
export interface ClaimAnnotation {
  readonly claimIndex: number;
  readonly text: string;
}

export interface TaskReportInput {
  readonly mandate: Mandate;
  readonly verdict: TaskVerdict;
  readonly instruction: string;
  /** The worker's own story of its steps (untrusted). */
  readonly trace: readonly string[];
  /** Which brain produced the answer, as the operator of the run knows it (not from the worker's files). */
  readonly brain?: string;
  /** Public addresses of the parties, when the operator of the run states them. */
  readonly parties?: ReportParties;
  /** Notes of the demonstrator about single claims (pinned showcase records only). Shown as such. */
  readonly annotations?: readonly ClaimAnnotation[];
  /**
   * Set for a pinned record of an arranged demonstration: when it was recorded and what was arranged. The page then
   * opens with a banner saying it is a recording and not live, so that it cannot be taken for a fresh run when it is
   * opened on its own.
   */
  readonly recorded?: { readonly at: string; readonly note: string };
}

/** The first line of the banner of a pinned record (the time is filled in). */
export const RECORDED_BANNER = (when: string): string => `Recorded controlled demonstration · ${when} · Base Sepolia testnet · scripted worker; not live.`;
function whenOf(at: string): string {
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}:[0-9]{2})/.exec(at);
  return match === null ? at : `${match[1]} ${match[2]} UTC`;
}

/** The worker's trace lines, bounded. Unreadable lines are dropped. */
export function readTrace(handoffDir: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(path.join(handoffDir, "trace.jsonl"), "utf8").slice(0, 64 * 1024);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split("\n").slice(0, 60)) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && typeof (parsed as { text?: unknown }).text === "string") out.push((parsed as { text: string }).text.slice(0, 300));
    } catch {
      // not a trace line
    }
  }
  return out;
}

const CLAIM_TEXT: Readonly<Record<ClaimStatus, string>> = {
  backed: "The quote matched a proven response",
  call_unknown: "Not matched: the requester paid for no such call",
  call_not_verified: "Not matched: that call was not verified",
  quote_too_weak: "Not matched: the quote is too short or too common to point at one value",
  response_not_json: "Not matched: the response is not JSON, and only a whole JSON value can match a quote",
  response_too_complex: "Not matched: the response is too deeply nested or too large to be read value by value",
  quote_not_in_response: "Not matched: the quoted value is not in the response the requester decrypted",
  quote_not_in_claim: "Not matched: the claim does not contain the value it quotes",
};

const REASONS: Readonly<Record<string, string>> = {
  api_not_allowed: "The API is not one the mandate names.",
  total_cap_exceeded: "The total budget of the mandate would have been exceeded.",
  max_calls_exceeded: "The mandate's number of calls was used up.",
  per_call_cap_exceeded: "The price was above the per-call cap.",
  mandate_expired: "The mandate had expired.",
  profile_mismatch: "The Router's quote was for a different route than the mandate names.",
  request_limit: "The worker made too many requests.",
  invalid_request: "The worker's request was not a valid request.",
  no_bundle: "The worker returned no proof bundle.",
  no_result: "The worker returned no result for this call.",
  no_verdict: "The call was paid for and never decided.",
};
const reasonText = (reason: string | null): string => (reason === null ? "" : `${REASONS[reason] ?? "See the recorded reason."} <span class="dim">Recorded reason: <code>${e(reason)}</code></span>`);

function txLink(ref: string | undefined, isBaseSepolia: boolean): string {
  if (ref === undefined) return '<span class="dim">none recorded</span>';
  if (!isBaseSepolia || !/^0x[0-9a-f]{64}$/.test(ref)) return `<code>${e(ref)}</code>`;
  return `<a href="${EXPLORER_TX}${ref}" rel="noopener noreferrer"><code>${ref.slice(0, 10)}…${ref.slice(-6)}</code></a>`;
}

const TASK_STYLE = `
.answer{font-family:var(--serif);font-size:25px;line-height:1.6;margin:0 0 6px;padding-left:18px;border-left:3px solid var(--ink);white-space:pre-wrap;overflow-wrap:anywhere}
.answer a.q{font-family:var(--mono);font-size:.84em;font-weight:600;color:var(--quote);background:var(--quote-tint);border-bottom:3px solid var(--quote);border-radius:3px 3px 0 0;padding:1px 6px 0;text-decoration:none}
.answer a.q:hover{background:#c9e7e2}
.answer .unq{color:var(--ink2);border-bottom:2px dashed var(--ink3)}
.key{font-size:14px;color:var(--ink3);margin:14px 0 0;display:flex;gap:8px 18px;flex-wrap:wrap;align-items:center}
.key i{display:inline-block;width:22px;border-bottom:3px solid var(--quote);margin-right:6px;vertical-align:middle}
.key i.plain{border-bottom:2px dashed var(--ink3)}
.recorded{border:2px solid var(--ink);border-radius:4px;background:var(--surface);padding:14px 18px;margin:26px 0 0}
.recorded p{margin:0;color:var(--ink2);font-size:.94em}
.recorded .recorded-head{font-family:var(--mono);font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--ink);margin-bottom:6px}
.task{font-family:var(--serif);font-size:22px;line-height:1.45;margin:0 0 10px;font-style:italic}
.grade{font-family:var(--serif);font-size:28px;font-weight:600;line-height:1.2;margin:0 0 6px}
.limits{border:1px solid var(--warn);border-left-width:5px;background:var(--warn-tint);border-radius:4px;padding:14px 18px;margin:18px 0}
.limits p{margin:0 0 6px}
.claim{border:1px solid var(--rule2);border-radius:6px;background:#fffefb;padding:18px 20px;margin:0 0 14px;scroll-margin-top:16px}
.claim:target{outline:3px solid var(--quote);outline-offset:2px}
.claim .value{font-family:var(--mono);font-size:30px;font-weight:700;line-height:1.1;margin:0 0 6px;color:var(--quote);overflow-wrap:anywhere}
.claim.unmatched .value{color:var(--warn)}
.claim .said{margin:0 0 12px;color:var(--ink2)}
.statuses{display:grid;gap:10px;margin:0 0 6px}
.status{display:grid;grid-template-columns:178px 1fr;gap:14px;align-items:start}
.status p{margin:0;font-size:.92em;color:var(--ink2);overflow-wrap:anywhere}
.status .badge{justify-self:start}
.demo-note{border:1px solid var(--warn);border-left-width:5px;background:var(--warn-tint);border-radius:4px;padding:10px 14px;margin:0 0 12px}
.demo-note p{margin:0;font-size:.92em}
.demo-note .kicker{color:var(--warn);font-weight:700;margin-bottom:4px}
.history th{text-align:left;font-family:var(--mono);font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.1em;color:var(--ink3);padding:0 12px 8px 0}
.history td{padding:12px 12px 12px 0;border-top:1px solid var(--rule);vertical-align:top}
.history a code,.facts a code{white-space:nowrap}
.trace{font-size:16px;color:var(--ink2);margin:0;padding-left:22px}
.unchecked li{margin:0 0 8px}
@media (max-width:760px){.answer{font-size:20px}.grade{font-size:23px}.status{grid-template-columns:1fr;gap:6px}.claim .value{font-size:24px}}
`;

interface Range {
  readonly at: number;
  readonly end: number;
  readonly html: (text: string) => string;
}

/**
 * The answer with the matched quotes marked in place and the sentences without a matched quote underlined. A quote is
 * marked only where it stands as a whole value (not the head or tail of a longer number), once per claim, and links
 * to that claim's block below. Everything is escaped piece by piece.
 */
export function markAnswer(answer: string, verdict: TaskVerdict): string {
  const ranges: Range[] = [];
  const free = (at: number, end: number): boolean => !ranges.some((range) => at < range.end && end > range.at);
  verdict.claims.forEach((claim, index) => {
    if (claim.status !== "backed" || claim.quote === "") return;
    // The same whole-token rule as the verdict: never the head of `1550.7`, the digits of `-1.21`, or part of a word.
    for (let from = 0; ; ) {
      const at = tokenAt(answer, claim.quote, from);
      if (at === -1) return;
      const end = at + claim.quote.length;
      if (free(at, end)) {
        ranges.push({ at, end, html: (text) => `<a class="q" href="#claim-${index + 1}">${e(text)}</a>` });
        return;
      }
      from = at + 1;
    }
  });
  const quoteRanges = [...ranges];
  for (const sentence of verdict.uncheckedSentences) {
    if (sentence === "") continue;
    const at = answer.indexOf(sentence);
    if (at === -1) continue;
    const end = at + sentence.length;
    if (!quoteRanges.some((range) => at < range.end && end > range.at) && free(at, end)) ranges.push({ at, end, html: (text) => `<span class="unq">${e(text)}</span>` });
  }
  ranges.sort((left, right) => left.at - right.at);
  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    out += e(answer.slice(cursor, range.at)) + range.html(answer.slice(range.at, range.end));
    cursor = range.end;
  }
  return out + e(answer.slice(cursor));
}

const CHILD_STATUS: Readonly<Record<TaskVerdictChild["status"], string>> = {
  answered: "Answered",
  no_answer: "Ended without an answer",
  running: "Still running when this record was made",
};

/**
 * Worker-executor design 8.4, requirement WD-3: the attribution of one call row of the task verdict, as the one line
 * "verified; worker attributed" / "verified; worker not attributed (missing: …)" / "not verified (<reason>)" — and,
 * for an attributed call only, the note of what the witness's record and the worker's statement say. Empty for a row
 * without `attribution` (a call of another mode): those rows are printed exactly as before. The row is read as data.
 */
function rowAttribution(call: TaskVerdictCall): string {
  const attribution: unknown = (call as TaskVerdictCallRow).attribution;
  if (typeof attribution !== "object" || attribution === null || Array.isArray(attribution)) return "";
  const member = attribution as { readonly attributed?: unknown; readonly missing?: unknown };
  // A row states the missing pieces as a list; an attributed row has none. A row that is not verified never counts
  // as attributed, whatever it says.
  return `<br>${attributionHtml(attributionLineOf({ verified: call.verified === true, reason: call.unverifiedReason, attributed: member.attributed, missing: Array.isArray(member.missing) ? member.missing : [] }))}`;
}

const signatureMark = (valid: boolean, what: string): string =>
  valid ? `<span class="badge none">${what} SIGNATURE VALID · ATTRIBUTION ONLY</span>` : `<span class="badge fail">${what} SIGNATURE NOT VALID</span>`;

/**
 * The sub-workers of a delegated task (specs/delegated-d.md DH-11): each child's ENS snapshot, its signature checks
 * (attribution only), its own calls with their verdicts and payment evidence, and the budget tree's usage against
 * every node's caps. Only present when the verdict carries a child section; everything is escaped.
 */
export function renderChildSection(delegated: TaskVerdictDelegated, money: (atomic: string) => string, isBase: boolean): string {
  const problems = (list: readonly string[]): string => (list.length === 0 ? "" : `<p><span class="badge fail">RECORDS DISAGREE</span> ${list.map((code) => `<code>${e(code)}</code>`).join(", ")}</p>`);
  const callRows = (calls: readonly TaskVerdictCall[]): string =>
    calls.length === 0
      ? '<p class="dim">The requester paid for no call of this sub-worker.</p>'
      : `<table class="history"><tr><th>Call</th><th>API</th><th>Evidence</th><th>Paid</th><th>Requester → Router</th><th>Router's credential → API</th></tr>${calls
          .map(
            (call) =>
              `<tr><td class="call">${e(call.callNumber)}</td><td><code>GET https://${e(call.api.host)}${e(call.api.path)}</code>${call.responseBytes === undefined ? "" : `<br><span class="dim">proven response: ${e(call.responseBytes)} bytes${call.responseSha256 === undefined ? "" : `, sha256 ${e(call.responseSha256.slice(0, 16))}…`}</span>`}</td><td>${call.inboundTxRef === undefined ? "" : `${MARK_PAYMENT_RECORDED} `}${call.verified ? MARK_CALL_VERIFIED : MARK_CALL_NOT_VERIFIED}${call.verified ? "" : `<br><span class="dim">${reasonText(call.unverifiedReason)}</span>`}${rowAttribution(call)}</td><td>${money(call.total)}</td><td>${txLink(call.inboundTxRef, isBase)}</td><td>${txLink(call.outboundTxRef, isBase)}</td></tr>`,
          )
          .join("")}</table>`;
  const children = delegated.children
    .map((child) => {
      const snapshot =
        child.snapshot === null
          ? '<span class="dim">never resolved: no identity recorded</span>'
          : `<code>${e(child.snapshot.address)}</code> at block <code>${e(child.snapshot.block)}</code>${child.snapshot.blockHash === undefined ? "" : ` <span class="dim">(${e(child.snapshot.blockHash.slice(0, 12))}…)</span>`}`;
      const claims =
        child.claims.length === 0
          ? ""
          : `<h4>The sub-worker's own quotes</h4><ul>${child.claims.map((claim) => `<li><span class="badge ${claim.status === "backed" ? "quote" : "fail"}">${claim.status === "backed" ? "QUOTE MATCHED" : "QUOTE NOT MATCHED"}</span> <code>${e(claim.quote)}</code> in call ${e(claim.callNumber)} <span class="dim">(${e(CLAIM_TEXT[claim.status])})</span></li>`).join("")}</ul>`;
      return `<section class="claim" id="child-${e(child.childTaskId)}">
<p class="kicker">Sub-worker hired for request ${e(child.parentSeq)} of <code>${e(child.parentTaskId)}</code></p>
<p class="value">${e(child.ensName === "" ? "(name not recorded)" : child.ensName)}</p>
<table class="facts">
<tr><th scope="row">Sub-task</th><td><code>${e(child.childTaskId)}</code></td></tr>
<tr><th scope="row">ENS name resolved to</th><td>${snapshot}</td></tr>
<tr><th scope="row">Outcome</th><td>${e(CHILD_STATUS[child.status])}${child.reason === null ? "" : ` <span class="dim">Recorded reason: <code>${e(child.reason)}</code></span>`}</td></tr>
<tr><th scope="row">Budget used</th><td>${money(child.budget.used.consumed)} of ${money(child.budget.caps.total)}; ${e(child.budget.used.calls)} of ${e(child.budget.caps.maxCalls)} calls; at most ${money(child.budget.caps.perCall)} per call</td></tr>
</table>
<div class="statuses">
<div class="status">${signatureMark(child.attribution.acceptanceValid, "ACCEPTANCE")}<p>Whether the key the name resolved to signed the acceptance of this sub-task.</p></div>
<div class="status">${signatureMark(child.attribution.answerSignatureValid, "ANSWER")}<p>Whether the same key signed this answer over the results the requester supplied. Says who wrote it, not that it is right.</p></div>
</div>
<h4>The sub-worker's answer (its own words, not checked as a text)</h4>
<p>${child.answer.present ? e(child.answer.text) : '<span class="dim">No answer.</span>'}</p>
${claims}
<h4>Calls the requester paid for under this sub-worker</h4>
${callRows(child.calls)}
${problems(child.problems)}
</section>`;
    })
    .join("\n");
  const refused =
    delegated.refusedHires.length === 0
      ? ""
      : `<h4>Hires refused before anything was resolved or signed</h4><ul>${delegated.refusedHires.map((hire) => `<li>${MARK_REFUSED} request ${e(hire.seq)} of <code>${e(hire.parentTaskId)}</code>: <code>${e(hire.reason)}</code></li>`).join("")}</ul>`;
  const tree =
    delegated.tree === null
      ? ""
      : `<h4>Budget tree: what each node was charged before any signature</h4><table class="history"><tr><th>Task</th><th>Spent</th><th>Calls</th><th>Sub-workers</th></tr>${delegated.tree.nodes
          .map((node) => `<tr><td><code>${e(node.taskId)}</code>${node.depth === 0 ? ' <span class="dim">(top worker)</span>' : ""}</td><td>${money(node.used.consumed)} of ${money(node.caps.total)}</td><td>${e(node.used.calls)} of ${e(node.caps.maxCalls)}</td><td>${e(node.used.children)}</td></tr>`)
          .join("")}</table><p class="dim">Every paid call is charged to its own task and to every task above it, so a sub-worker spends out of its parent's budget.</p>`;
  return `<h2>Sub-workers the requester hired</h2>
<div class="panel">
<p class="dim">${e(delegated.note)}</p>
${children === "" ? '<p class="dim">No sub-worker was hired.</p>' : children}
${refused}
${tree}
${problems(delegated.problems)}
</div>

`;
}

export function renderTaskReport(input: TaskReportInput): string {
  const { mandate, verdict } = input;
  const isUsdc = mandate.inbound.network === BASE_SEPOLIA && mandate.inbound.asset.toLowerCase() === BASE_SEPOLIA_USDC;
  const isBase = mandate.inbound.network === BASE_SEPOLIA;
  const money = (atomic: string): string => {
    const units = isUsdc ? formatUnits6(atomic) : undefined;
    return units === undefined ? `${e(atomic)} <span class="dim">(smallest unit)</span>` : `${e(units)} test USDC`;
  };
  const summary = verdict.summary;
  // The headline speaks about the submitted quotes only. It never says the answer is right or complete.
  const grade =
    summary.quotes === "all_matched"
      ? `All ${summary.claims} submitted ${summary.claims === 1 ? "quote" : "quotes"} matched proven API responses`
      : summary.quotes === "some_matched"
        ? `${summary.backedClaims} of ${summary.claims} submitted quotes matched proven API responses`
        : summary.claims === 0
          ? "The worker submitted no quote: nothing in the answer was compared with a proven API response"
          : "None of the submitted quotes matched a proven API response";
  const limits = `<div class="limits"><p><strong>Not checked:</strong></p><ul>${verdict.notChecked.map((line) => `<li>${e(line)}</li>`).join("")}</ul></div>`;
  const unchecked =
    !verdict.answer.present || verdict.uncheckedSentences.length === 0
      ? ""
      : `<h4>Sentences of the answer with no matched quote</h4><ul class="unchecked">${verdict.uncheckedSentences.map((sentence) => `<li>${MARK_NOT_CHECKED} ${e(sentence)}</li>`).join("")}</ul>`;
  const callOf = (callNumber: number): TaskVerdict["calls"][number] | undefined => verdict.calls.find((call) => call.callNumber === callNumber);
  const delegated = isDelegatedVerdict(verdict) ? verdict.delegated : undefined;
  const childOf = (childTaskId: string): TaskVerdictChild | undefined => delegated?.children.find((child) => child.childTaskId === childTaskId);
  const notes = new Map<number, string>((input.annotations ?? []).map((note) => [note.claimIndex, note.text]));
  const claims =
    verdict.claims.length === 0
      ? '<p class="dim">The worker submitted no quote.</p>'
      : verdict.claims
          .map((claim, index) => {
            const matched = claim.status === "backed";
            // A claim citing a sub-worker's call (delegated mode) names that child; every other claim reads as before.
            const childId = (claim as { readonly childTaskId?: string }).childTaskId;
            const child = childId === undefined ? undefined : childOf(childId);
            const call = childId === undefined ? callOf(claim.callNumber) : child?.calls.find((entry) => entry.callNumber === claim.callNumber);
            const of = childId === undefined ? "" : ` of sub-worker ${child === undefined || child.ensName === "" ? `<code>${e(childId)}</code>` : `<code>${e(child.ensName)}</code>`}`;
            const where = matched ? `Found as a whole value at <code>${claim.where.map(e).join("</code>, <code>")}</code> in the response of call ${e(claim.callNumber)}${of}.` : `${e(CLAIM_TEXT[claim.status])}.`;
            const callLine =
              call === undefined
                ? `<div class="status"><span class="badge none">NO SUCH PAID CALL</span><p>${childId === undefined ? "The requester's ledger has no call" : `The requester's records${of} have no call`} ${e(claim.callNumber)}.</p></div>`
                : `<div class="status">${call.verified ? MARK_CALL_VERIFIED : MARK_CALL_NOT_VERIFIED}<p>Call ${e(call.callNumber)}${of}: <code>GET https://${e(call.api.host)}${e(call.api.path)}</code>${call.verified ? ", witnessed by the Router's Verifier; the requester decrypted the response itself." : `. ${reasonText(call.unverifiedReason)}`}</p></div>`;
            const note = notes.get(index);
            const facts =
              call === undefined
                ? ""
                : `<table class="facts"><tr><th scope="row">Recorded cost of call ${e(call.callNumber)}${of}</th><td>${money(call.total)} <span class="dim">(the whole call, not this value)</span></td></tr><tr><th scope="row">Requester → Router</th><td>${txLink(call.inboundTxRef, isBase)}</td></tr><tr><th scope="row">Router's credential → API</th><td>${txLink(call.outboundTxRef, isBase)}</td></tr></table>`;
            return `<section class="claim${matched ? "" : " unmatched"}" id="claim-${index + 1}">
<p class="kicker">Submitted quote ${index + 1}</p>
<p class="value">${e(claim.quote)}</p>
<p class="said">In the worker's sentence: “${e(claim.text)}”</p>
${note === undefined ? "" : `<div class="demo-note"><p class="kicker">Note from the demonstration</p><p>${e(note)}</p></div>`}
<div class="statuses">
<div class="status"><span class="badge ${matched ? "quote" : "fail"}">${matched ? "QUOTE MATCHED" : "QUOTE NOT MATCHED"}</span><p>${where}</p></div>
${callLine}
<div class="status">${MARK_NOT_CHECKED}<p>Sentence meaning and reasoning not checked.</p></div>
</div>
${facts}
</section>`;
          })
          .join("\n");
  const numbers = verdict.unbackedNumbers.length === 0 ? "" : `<p><span class="badge fail">CHECK</span> Numbers written in the answer that appear in no proven response: ${verdict.unbackedNumbers.map((value) => `<code>${e(value)}</code>`).join(", ")}.</p>`;
  const history =
    verdict.calls.length === 0
      ? '<p class="dim">The requester paid for no call.</p>'
      : `<table class="history"><tr><th>Call</th><th>API</th><th>Evidence</th><th>Paid</th><th>Requester → Router</th><th>Router's credential → API</th></tr>${verdict.calls
          .map(
            (call) =>
              `<tr><td class="call">${e(call.callNumber)}</td><td><code>GET https://${e(call.api.host)}${e(call.api.path)}</code>${call.responseBytes === undefined ? "" : `<br><span class="dim">proven response: ${e(call.responseBytes)} bytes${call.responseSha256 === undefined ? "" : `, sha256 ${e(call.responseSha256.slice(0, 16))}…`}</span>`}</td><td>${call.inboundTxRef === undefined ? "" : `${MARK_PAYMENT_RECORDED} `}${call.verified ? MARK_CALL_VERIFIED : MARK_CALL_NOT_VERIFIED}${call.verified ? "" : `<br><span class="dim">${reasonText(call.unverifiedReason)}</span>`}${rowAttribution(call)}</td><td>${money(call.total)}</td><td>${txLink(call.inboundTxRef, isBase)}</td><td>${txLink(call.outboundTxRef, isBase)}</td></tr>`,
          )
          .join("")}</table>`;
  const children = delegated === undefined ? "" : renderChildSection(delegated, money, isBase);
  const refusals =
    verdict.refusals.length === 0
      ? ""
      : `<h2>Refused before any payment</h2><div class="card refused">${verdict.refusals.map((entry) => `<p>${MARK_REFUSED}${entry.host === undefined ? "" : ` <code>GET https://${e(entry.host)}${e(entry.path ?? "")}</code>`}: ${reasonText(entry.reason)}</p>`).join("")}<p class="dim">The requester signed nothing for these requests and no funds moved.</p></div>`;
  const allowed = mandate.allow.map((api) => `<li><code>GET https://${e(api.host)}${e(api.path)}</code> <span class="dim">at most ${money(api.upstream.maxAmount)} to the API</span></li>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Proof of Call task report · ${e(verdict.taskId)}</title>
<style>${STYLE}${TASK_STYLE}</style>
</head>
<body>
<main>
${BRAND_BAR}
<header>
<h1>The requester's record of a task</h1>
<p class="sub">A requester agent gave a worker agent a task, a set of paid APIs it may use and a budget. This is the worker's answer, and what the requester's own record shows about it. Task <code>${e(verdict.taskId)}</code>.</p>
</header>
${input.recorded === undefined ? "" : `<div class="recorded" role="note"><p class="recorded-head">${e(RECORDED_BANNER(whenOf(input.recorded.at)))}</p><p>${e(input.recorded.note)}</p></div>`}

<h2>The answer, and which of its quotes matched</h2>
<div class="panel">
<p class="kicker">The task</p>
<p class="task">${e(input.instruction === "" ? "(not recorded)" : input.instruction)}</p>
<p class="grade">${e(grade)}</p>
<p class="dim">${e(summary.backedClaims)} of ${e(summary.claims)} submitted ${summary.claims === 1 ? "quote" : "quotes"} matched; ${e(summary.verifiedCalls)} of ${e(summary.paidCalls)} paid ${summary.paidCalls === 1 ? "call" : "calls"} verified; ${e(summary.uncheckedSentences)} ${summary.uncheckedSentences === 1 ? "sentence" : "sentences"} of the answer with no matched quote.</p>
${limits}
<h4>The worker's answer (its own words, not checked as a text)</h4>
<p class="answer">${verdict.answer.present ? markAnswer(verdict.answer.text, verdict) : '<span class="dim">The worker returned no readable answer.</span>'}</p>
<p class="key"><span><i></i>submitted quote, matched: select it to see the matching response value</span><span><i class="plain"></i>sentence without a matched quote: not checked</span></p>
<h4>Each submitted quote, and where it was found</h4>
${claims}
${numbers}
${unchecked}
</div>

<h2>API calls the requester paid for</h2>
<div class="panel">
${history}
<p class="dim">This list comes from the requester's own ledger, not from the worker. A call that was paid for and not verified stays on it. Each “call verified” is the Router's zkTLS check of that call plus the requester's own decryption of the proven response. ${e(FEE_NOTE)}</p>
</div>

${children}${refusals}

<h2>Budget</h2>
<div class="panel">
<div class="meter"><div class="meter-head"><span>Spent against the total cap</span><span>${money(summary.consumed)} of ${money(summary.totalMax)}</span></div><div class="track"><div class="fill spend" style="width:${percent(summary.consumed, summary.totalMax)}%"></div></div></div>
<div class="meter"><div class="meter-head"><span>Paid calls that were verified</span><span>${e(summary.verifiedCalls)} of ${e(summary.paidCalls)}</span></div><div class="track"><div class="fill good" style="width:${percent(summary.verifiedCalls, summary.paidCalls)}%"></div></div></div>
</div>

<h2>The mandate</h2>
<div class="panel">
<p>The worker${input.brain === undefined ? "" : ` (<code>${e(input.brain)}</code>)`} may be paid for calls to these APIs only:</p>
<ul>${allowed}</ul>
<table class="facts">
<tr><th>At most per call</th><td>${money(mandate.perCallMaxTotal)}</td></tr>
<tr><th>At most in total</th><td>${money(mandate.totalMax)}</td></tr>
<tr><th>At most this many calls</th><td>${e(mandate.maxCalls)}</td></tr>
</table>
</div>

<h2>What this proves</h2>
<div class="panel proof">
<p><strong>Verified call</strong>: the API was called with the payment credential issued for that purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.</p>
<p><strong>Matched quote</strong>: the value a claim quotes is a whole value of the JSON response the requester decrypted for a verified call, and the claim's text contains it. It identifies a matching value in the response; it does not establish how the answer was produced. It does not show that the claim is true, that the answer's other sentences are true, or that the worker's reasoning is right.</p>
<p><strong>Complete history</strong>: every call paid through this mandate is listed, whatever the worker says. Requests the worker may have made elsewhere on its own are outside this record.</p>
<p>These are statements to a requester who trusts the Router as witness and, in proxy mode, the Router-to-provider network path (worker collusion with an attacker on that path is outside the guarantee). They do not show who ran a session.</p>
<p><strong>What a task verdict does not say</strong> (<code>nonClaims</code>, saved with every verdict):</p>
<ul>${verdict.nonClaims.map((line) => `<li>${e(line)}</li>`).join("")}</ul>
</div>

${partiesPanel(input.parties)}

${input.trace.length === 0 ? "" : `<h2>The worker's own account of its steps</h2><div class="panel"><p class="dim">Written by the worker. Not checked, and not used for any verdict above.</p><ol class="trace">${input.trace.map((line) => `<li>${e(line)}</li>`).join("")}</ol></div>`}

<footer>SubEtha Proof of Call, agent mode. Built from the requester's ledger, its saved verdicts and the responses it decrypted; settlement links are not checked for finality.</footer>
</main>
</body>
</html>
`;
}

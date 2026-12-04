import { readFileSync } from "node:fs";
import path from "node:path";

import type { ClaimStatus, Mandate, TaskVerdict } from "../../../packages/protocol/src/index.js";
import { escapeHtml, FEE_NOTE, formatUnits6, partiesPanel, percent, STYLE, type ReportParties } from "./report.js";

/**
 * The page of an agent-mode task (specs/agent-mode.md): the task, the worker's answer with every claim marked, the
 * history of paid calls with a verdict each, the requests refused before payment, and the budget. One static HTML
 * file: no script, no network request. Every value is escaped; the answer, the claims and the trace are the worker's
 * text and are labelled as such.
 */

const EXPLORER_TX = "https://sepolia.basescan.org/tx/";
const BASE_SEPOLIA = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const e = (value: unknown): string => escapeHtml(String(value));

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
  call_unknown: "Not backed: the requester paid for no such call",
  call_not_verified: "Not backed: that call was not verified",
  quote_too_weak: "Not backed: the quote is too short or too common to point at one value",
  response_not_json: "Not backed: the response is not JSON, and only a whole JSON value can back a quote",
  response_too_complex: "Not backed: the response is too deeply nested or too large to be read value by value",
  quote_not_in_response: "Not backed: the quoted value is not in the response the requester decrypted",
  quote_not_in_claim: "Not backed: the claim does not contain the value it quotes",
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
  if (ref === undefined) return '<span class="dim">none</span>';
  if (!isBaseSepolia || !/^0x[0-9a-f]{64}$/.test(ref)) return `<code>${e(ref)}</code>`;
  return `<a href="${EXPLORER_TX}${ref}"><code>${ref.slice(0, 10)}…${ref.slice(-4)}</code></a>`;
}

const TASK_STYLE = `
.answer{font-size:22px;line-height:1.45;margin:0 0 8px;white-space:pre-wrap;overflow-wrap:anywhere}
.claims td{padding:12px 0;border-top:1px solid #e6e9ee;vertical-align:top}
.claims .mark{width:150px;padding-right:16px}
.badge.warn{color:#8a5a00;border-color:#8a5a00;background:#fdf3dc}
.history th{text-align:left;font-size:15px;text-transform:uppercase;letter-spacing:.06em;color:#4a5361;padding:0 12px 8px 0}
.history td{padding:12px 12px 12px 0;border-top:1px solid #e6e9ee;vertical-align:top}
.trace{font-size:16px;color:#3a4350;margin:0;padding-left:22px}
.grade{font-size:26px;font-weight:700;margin:0 0 6px}
.grade.all_matched{color:#1f7a3d}.grade.some_matched{color:#8a5a00}.grade.none_matched{color:#b42318}
.limits{border:2px solid #8a5a00;background:#fdf3dc;border-radius:10px;padding:14px 18px;margin:14px 0}
.limits p{margin:0 0 6px}.limits ul{margin:0;padding-left:22px}
.unchecked li{margin:0 0 6px}
`;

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
      : `<h4>Sentences of the answer with no matched quote</h4><ul class="unchecked">${verdict.uncheckedSentences.map((sentence) => `<li><span class="badge warn">NOT CHECKED</span> ${e(sentence)}</li>`).join("")}</ul>`;
  const claims =
    verdict.claims.length === 0
      ? '<p class="dim">The worker listed no claim.</p>'
      : `<table class="claims">${verdict.claims
          .map((claim) => {
            const ok = claim.status === "backed";
            const where = ok ? ` at <code>${claim.where.map(e).join("</code>, <code>")}</code>` : "";
            return `<tr><td class="mark"><span class="badge ${ok ? "pass" : "fail"}">${ok ? "QUOTE MATCHED" : "NOT BACKED"}</span></td><td>${e(claim.text)}<br><span class="dim">${e(CLAIM_TEXT[claim.status])}. Quoted value <code>${e(claim.quote)}</code>, call ${e(claim.callNumber)}${where}.</span></td></tr>`;
          })
          .join("")}</table>`;
  const numbers = verdict.unbackedNumbers.length === 0 ? "" : `<p><span class="badge warn">CHECK</span> Numbers written in the answer that appear in no proven response: ${verdict.unbackedNumbers.map((value) => `<code>${e(value)}</code>`).join(", ")}.</p>`;
  const history =
    verdict.calls.length === 0
      ? '<p class="dim">The requester paid for no call.</p>'
      : `<table class="history"><tr><th>Call</th><th>API</th><th>zkTLS verdict</th><th>Paid</th><th>Requester → Router</th><th>Router's credential → API</th></tr>${verdict.calls
          .map(
            (call) =>
              `<tr><td class="call">${e(call.callNumber)}</td><td><code>GET https://${e(call.api.host)}${e(call.api.path)}</code>${call.responseBytes === undefined ? "" : `<br><span class="dim">proven response: ${e(call.responseBytes)} bytes${call.responseSha256 === undefined ? "" : `, sha256 ${e(call.responseSha256.slice(0, 16))}…`}</span>`}</td><td><span class="badge ${call.verified ? "pass" : "fail"}">${call.verified ? "VERIFIED" : "NOT VERIFIED"}</span>${call.verified ? "" : `<br><span class="dim">${reasonText(call.unverifiedReason)}</span>`}</td><td>${money(call.total)}</td><td>${txLink(call.inboundTxRef, isBase)}</td><td>${txLink(call.outboundTxRef, isBase)}</td></tr>`,
          )
          .join("")}</table>`;
  const refusals =
    verdict.refusals.length === 0
      ? ""
      : `<h2>Refused before any payment</h2><div class="card refused">${verdict.refusals.map((entry) => `<p><span class="state"><strong>Refused</strong></span>${entry.host === undefined ? "" : ` <code>GET https://${e(entry.host)}${e(entry.path ?? "")}</code>`}: ${reasonText(entry.reason)}</p>`).join("")}<p class="dim">The requester signed nothing for these requests and no funds moved.</p></div>`;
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
<header>
<h1>Proof of Call task report</h1>
<p class="sub">A requester agent gave a worker agent a task, a set of paid APIs it may use and a budget. This is the answer, and what the requester could prove about it. Task <code>${e(verdict.taskId)}</code>.</p>
</header>

<h2>The task</h2>
<div class="panel">
<p class="answer">${e(input.instruction === "" ? "(not recorded)" : input.instruction)}</p>
<p>The worker${input.brain === undefined ? "" : ` (<code>${e(input.brain)}</code>)`} may be paid for calls to these APIs only:</p>
<ul>${allowed}</ul>
<table class="facts">
<tr><th>At most per call</th><td>${money(mandate.perCallMaxTotal)}</td></tr>
<tr><th>At most in total</th><td>${money(mandate.totalMax)}</td></tr>
<tr><th>At most this many calls</th><td>${e(mandate.maxCalls)}</td></tr>
</table>
</div>

<h2>The answer, and which of its quotes matched</h2>
<div class="card ${summary.quotes === "all_matched" ? "ok" : summary.quotes === "some_matched" ? "refused" : "bad"}">
<p class="grade ${summary.quotes}">${e(grade)}</p>
<p class="dim">${e(summary.backedClaims)} of ${e(summary.claims)} submitted ${summary.claims === 1 ? "quote" : "quotes"} matched; ${e(summary.verifiedCalls)} of ${e(summary.paidCalls)} paid ${summary.paidCalls === 1 ? "call" : "calls"} verified; ${e(summary.uncheckedSentences)} ${summary.uncheckedSentences === 1 ? "sentence" : "sentences"} of the answer with no matched quote.</p>
${limits}
<h4>The worker's answer (its own words, not checked as a text)</h4>
<p class="answer">${verdict.answer.present ? e(verdict.answer.text) : '<span class="dim">The worker returned no readable answer.</span>'}</p>
<h4>Quotes the requester compared with the proven responses</h4>
${claims}
${numbers}
${unchecked}
</div>

<h2>API calls the requester paid for</h2>
<div class="panel">
${history}
<p class="dim">This list comes from the requester's own ledger, not from the worker. Each verdict is the Router's zkTLS check of that call plus the requester's own decryption of the proven response. ${e(FEE_NOTE)}</p>
</div>

${refusals}

<h2>Budget</h2>
<div class="panel">
<div class="meter"><div class="meter-head"><span>Spent against the total cap</span><span>${money(summary.consumed)} of ${money(summary.totalMax)}</span></div><div class="track"><div class="fill spend" style="width:${percent(summary.consumed, summary.totalMax)}%"></div></div></div>
<div class="meter"><div class="meter-head"><span>Paid calls that were verified</span><span>${e(summary.verifiedCalls)} of ${e(summary.paidCalls)}</span></div><div class="track"><div class="fill good" style="width:${percent(summary.verifiedCalls, summary.paidCalls)}%"></div></div></div>
</div>

<h2>What this proves</h2>
<div class="panel proof">
<p><strong>Verified call</strong>: the API was called with the payment credential issued for that purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.</p>
<p><strong>Matched quote</strong>: the value a claim quotes is a whole value of the JSON response the requester decrypted for a verified call, and the claim's text contains it. It shows where that value came from. It does not show that the claim is true, that the answer's other sentences are true, or that the worker's reasoning is right.</p>
<p><strong>Complete history</strong>: every call paid through this mandate is listed, whatever the worker says. Requests the worker may have made elsewhere on its own are outside this record.</p>
<p>These are statements to a requester who trusts the Router. They do not show who ran a session.</p>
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

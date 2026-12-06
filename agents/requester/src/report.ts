/**
 * The requester's human-readable report: one self-contained HTML page (inline CSS, no script, no network request)
 * built from the mandate, the ledger and the saved verdicts. It renders only what the evidence files already
 * publish: identifiers, amounts, check results, digests and settlement references. It never reads the call
 * directories' private files (owner key, intent, payment header, decrypted response) and prints no local path.
 *
 * Every value is treated as untrusted text and escaped. The output is deterministic: the same input gives the same
 * bytes (no generation time inside), so a committed report can be checked against its evidence file.
 */
import path from "node:path";

import { attributionLine, NON_CLAIMS, WITNESS_CALL_NON_CLAIMS, WITNESS_NON_CLAIMS, type AttributionEvidence } from "../../../packages/protocol/src/index.js";
import { readJson } from "../../../packages/runtime/src/fsutil.js";
import { verdictNonClaims } from "./verdict.js";

const BASE_SEPOLIA = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const EXPLORER_TX = "https://sepolia.basescan.org/tx/";

export interface ReportMandate {
  readonly allow: readonly string[];
  readonly worker?: string;
  readonly perCallMaxTotal?: string;
  readonly totalMax?: string;
  readonly maxCalls?: number;
  readonly expiresAt?: string;
  readonly tlsModes?: readonly string[];
}

export interface ReportEvent {
  readonly at: string;
  readonly type: string;
  readonly callNumber?: number;
  readonly reason?: string;
  readonly outcome?: string;
  readonly verified?: boolean;
  readonly api?: string;
}

export interface ReportInput {
  readonly taskId?: string;
  readonly mandate: ReportMandate;
  /** Saved verdicts, as written by `verify` (unknown shape: read defensively). */
  readonly verdicts: readonly unknown[];
  readonly ledger: { readonly consumed: string; readonly totalMax?: string; readonly calls: number; readonly maxCalls?: number; readonly verifiedCalls: number; readonly events: readonly ReportEvent[] };
  /** Public addresses of the parties, when the operator of the run states them. */
  readonly parties?: ReportParties;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * The list printed under "What a verdict does not say": this code's own constants, never text read from a file. The
 * witness list when any saved verdict carries the witness lines (a call executed through the witness), else the local
 * list. When a saved verdict is of worker-executor mode (it carries `attribution`, which only that mode's verdicts
 * do): that mode's list, worded for the release's body-privacy state (`verdictNonClaims`).
 */
export function reportNonClaims(verdicts: readonly unknown[]): readonly string[] {
  if (verdicts.some((verdict) => isRecord(verdict) && isRecord(verdict["attribution"]))) return verdictNonClaims("worker-executor");
  const witness = verdicts.some((verdict) => isRecord(verdict) && Array.isArray(verdict["nonClaims"]) && verdict["nonClaims"].includes(WITNESS_NON_CLAIMS[0]));
  return witness ? WITNESS_CALL_NON_CLAIMS : NON_CLAIMS;
}

const ALL_EVIDENCE: readonly AttributionEvidence[] = ["grant", "session_record", "statement"];

/**
 * Worker-executor design 8.4, requirement WD-3: the one line a report prints about the two predicates of a call —
 * "verified; worker attributed", "verified; worker not attributed (missing: …)" or "not verified (<reason>)". The
 * words are the protocol's (`attributionLine`). Rules: a call that is not verified is never attributed; attributed
 * only when `attributed` and each of the three pieces of evidence is exactly `true`; a verified call that is not
 * attributed names the pieces not stated `true` (all three when the statement contradicts itself). Never throws.
 */
export function attributionLineOf(call: { readonly verified: boolean; readonly reason?: string | null; readonly attributed?: unknown; readonly grant?: unknown; readonly sessionRecord?: unknown; readonly statement?: unknown; readonly missing?: unknown }): string {
  if (!call.verified) return `${attributionLine({ verified: false, attributed: false })} (${typeof call.reason === "string" && call.reason !== "" ? call.reason : "not_verified"})`;
  // The missing pieces: as listed (a task verdict's row), else from the three flags (a call verdict's member).
  const listed = Array.isArray(call.missing) ? ALL_EVIDENCE.filter((name) => (call.missing as readonly unknown[]).includes(name)) : undefined;
  const flagged = ALL_EVIDENCE.filter((name) => (name === "grant" ? call.grant : name === "session_record" ? call.sessionRecord : call.statement) !== true);
  const missing = listed ?? flagged;
  if (call.attributed === true && missing.length === 0) return attributionLine({ verified: true, attributed: true });
  return attributionLine({ verified: true, attributed: false, missing: missing.length === 0 ? ALL_EVIDENCE : missing });
}

/**
 * The line for a saved call verdict (`verdict.json`), or `undefined` when the verdict has no `attribution` member —
 * a call of another mode, about which nothing is printed here.
 */
export function verdictAttributionLine(verdict: unknown): string | undefined {
  if (!isRecord(verdict) || !isRecord(verdict["attribution"])) return undefined;
  const attribution = verdict["attribution"];
  const verified = verdict["verified"] === true && verdict["unverifiedReason"] === null;
  return attributionLineOf({ verified, reason: text(verdict["unverifiedReason"]) ?? null, attributed: attribution["attributed"], grant: attribution["grant"], sessionRecord: attribution["sessionRecord"], statement: attribution["statement"] });
}

/** Whether a line produced by `attributionLineOf` is the attributed one. */
const isAttributedLine = (line: string): boolean => line === attributionLine({ verified: true, attributed: true });

/**
 * Printed with an ATTRIBUTED call only (requirement WD-3; design 11.1 line 7, 11.2): what the witness's record and
 * the worker's statement say, in the words "authenticated" and "connected" — not that the connection was then used,
 * and not who held the key. For a call that is not attributed no sentence about who ran it is printed at all.
 */
export const ATTRIBUTED_NOTE =
  "The witness recorded that it authenticated a request signed by the worker's key under the requester's grant and connected it to the purchase's Verifier, and that key signed a statement naming this proof. The proof itself does not identify the worker, and the record does not show that the connection was then used or who held the key.";

/** The attribution block of a call card or table cell: the line, and for an attributed call the note. Escaped. */
export function attributionHtml(line: string | undefined): string {
  if (line === undefined) return "";
  return `<span class="attribution">Worker attribution: <code>${escapeHtml(line)}</code>${isAttributedLine(line) ? ` <span class="dim">${escapeHtml(ATTRIBUTED_NOTE)}</span>` : ""}</span>`;
}

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const e = (value: unknown): string => escapeHtml(typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : "");

function eventsOf(value: unknown): ReportEvent[] {
  if (!Array.isArray(value)) return [];
  const out: ReportEvent[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const at = text(item["at"]);
    const type = text(item["type"]);
    if (at === undefined || type === undefined) continue;
    const callNumber = count(item["callNumber"]);
    const reason = text(item["reason"]);
    const outcome = text(item["outcome"]);
    const host = text(item["host"]);
    const apiPath = text(item["path"]);
    out.push({
      at,
      type,
      ...(callNumber === undefined ? {} : { callNumber }),
      ...(reason === undefined ? {} : { reason }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(typeof item["verified"] === "boolean" ? { verified: item["verified"] } : {}),
      ...(host === undefined || apiPath === undefined ? {} : { api: `https://${host}${apiPath}` }),
    });
  }
  return out;
}

/**
 * A saved call verdict of worker-executor mode (it carries `attribution`) as a report may show it: reconciled with the
 * LEDGER first, because a verdict file alone is not the requester's record of a decision. Verdicts of every other
 * mode are returned as they are (their rendering is unchanged). Rules, with the ledger lines read as data:
 *  - the verdict must be this call's — its `callNumber` the one asked for and its `orderId` the reservation line's —
 *    and a `call_verdict` line of that call and order must say the same `verified`; a verdict that says verified
 *    without that is shown as NOT verified (`verdict_not_in_ledger`), and so never attributed;
 *  - `attributed` must be said by both the saved member and such a line (`verified` and `attributed: true`); when
 *    they disagree nothing of the member is relied on: not attributed, every piece of evidence missing.
 */
function reconciledWithLedger(saved: Record<string, unknown>, ledgerLines: readonly unknown[], callNumber: number | undefined): Record<string, unknown> {
  const attribution = saved["attribution"];
  if (!isRecord(attribution)) return saved;
  const lines = ledgerLines.filter(isRecord);
  const number = callNumber ?? count(saved["callNumber"]);
  const reserved = lines.find((line) => line["type"] === "call_reserved" && line["callNumber"] === number);
  const orderId = text(reserved?.["orderId"]);
  const decided = lines.filter((line) => line["type"] === "call_verdict" && line["callNumber"] === number && orderId !== undefined && line["orderId"] === orderId);
  const savedVerified = saved["verified"] === true && saved["unverifiedReason"] === null;
  const own = number !== undefined && saved["callNumber"] === number && orderId !== undefined && saved["orderId"] === orderId;
  const ledgerVerified = decided.some((line) => line["verified"] === true);
  const none = { attributed: false, grant: false, sessionRecord: false, statement: false };
  if (!own || decided.length === 0 || savedVerified !== ledgerVerified) {
    // Not the ledger's decision. A verdict that is not verified stays as it says; a verified one is not shown as such.
    return savedVerified || saved["verified"] === true ? { ...saved, verified: false, unverifiedReason: "verdict_not_in_ledger", attribution: { ...none, reason: "not_verified" } } : saved;
  }
  const ledgerAttributed = decided.some((line) => line["verified"] === true && line["attributed"] === true);
  if ((attribution["attributed"] === true) !== ledgerAttributed) return { ...saved, attribution: { ...none, reason: "attribution_not_in_ledger" } };
  return saved;
}

/** Input from an evidence file written by `demo/run-demo.sh` (`{ api, call1, call2, …, ledger }`). */
export function reportInputFromEvidence(evidence: unknown): ReportInput | undefined {
  if (!isRecord(evidence) || !isRecord(evidence["ledger"])) return undefined;
  const ledger = evidence["ledger"];
  const verdicts = Object.keys(evidence)
    .filter((key) => /^call[0-9]+$/.test(key) && isRecord(evidence[key]))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
    // A worker-executor verdict is shown only as the evidence file's own ledger events bear it out.
    .map((key) => reconciledWithLedger(evidence[key] as Record<string, unknown>, Array.isArray(ledger["events"]) ? (ledger["events"] as readonly unknown[]) : [], undefined));
  const api = text(evidence["api"]);
  const taskId = text(ledger["taskId"]);
  const totalMax = text(ledger["totalMax"]);
  const maxCalls = count(ledger["maxCalls"]);
  return {
    ...(taskId === undefined ? {} : { taskId }),
    mandate: { allow: api === undefined ? [] : [api], ...(totalMax === undefined ? {} : { totalMax }), ...(maxCalls === undefined ? {} : { maxCalls }) },
    verdicts,
    ledger: {
      consumed: text(ledger["consumed"]) ?? "0",
      ...(totalMax === undefined ? {} : { totalMax }),
      calls: count(ledger["calls"]) ?? 0,
      ...(maxCalls === undefined ? {} : { maxCalls }),
      verifiedCalls: count(ledger["verifiedCalls"]) ?? 0,
      events: eventsOf(ledger["events"]),
    },
  };
}

/**
 * Input from the requester's private home. Reads `mandate.json`, `ledger.jsonl` (through the caller's summary) and
 * `calls/<n>/verdict.json` only: no other file of a call directory is opened.
 */
export function reportInputFromHome(home: string, mandate: unknown, ledgerLines: readonly unknown[], summary: { readonly consumed: bigint; readonly calls: number; readonly verifiedCalls: number }): ReportInput {
  const record = isRecord(mandate) ? mandate : {};
  const allow = Array.isArray(record["allow"]) ? record["allow"].filter(isRecord).map((entry) => `${text(entry["method"]) ?? "GET"} https://${text(entry["host"]) ?? ""}${text(entry["path"]) ?? ""}`) : [];
  const expiresAtMs = typeof record["expiresAtMs"] === "number" && Number.isFinite(record["expiresAtMs"]) ? record["expiresAtMs"] : undefined;
  const totalMax = text(record["totalMax"]);
  const maxCalls = count(record["maxCalls"]);
  const perCallMaxTotal = text(record["perCallMaxTotal"]);
  const worker = text(record["worker"]);
  const taskId = text(record["taskId"]);
  const events = eventsOf(ledgerLines);
  const verdicts: unknown[] = [];
  for (const event of events) {
    if (event.type !== "call_reserved" || event.callNumber === undefined) continue;
    const saved = readJson(path.join(home, "calls", String(event.callNumber), "verdict.json"));
    verdicts.push(isRecord(saved) ? reconciledWithLedger(saved, ledgerLines, event.callNumber) : { callNumber: event.callNumber, pending: true });
  }
  return {
    ...(taskId === undefined ? {} : { taskId }),
    mandate: {
      allow,
      ...(worker === undefined ? {} : { worker }),
      ...(perCallMaxTotal === undefined ? {} : { perCallMaxTotal }),
      ...(totalMax === undefined ? {} : { totalMax }),
      ...(maxCalls === undefined ? {} : { maxCalls }),
      ...(expiresAtMs === undefined ? {} : { expiresAt: new Date(expiresAtMs).toISOString() }),
      ...(Array.isArray(record["acceptTlsModes"]) ? { tlsModes: record["acceptTlsModes"].filter((mode): mode is string => typeof mode === "string") } : {}),
    },
    verdicts,
    ledger: { consumed: summary.consumed.toString(), ...(totalMax === undefined ? {} : { totalMax }), calls: summary.calls, ...(maxCalls === undefined ? {} : { maxCalls }), verifiedCalls: summary.verifiedCalls, events },
  };
}

const DECIMAL = /^(0|[1-9][0-9]{0,29})$/;

/** `2000` -> `0.002`. Six decimals (the test USDC this project settles in). */
export function formatUnits6(atomic: string): string | undefined {
  if (!DECIMAL.test(atomic)) return undefined;
  const padded = atomic.padStart(7, "0");
  const whole = padded.slice(0, -6);
  const fraction = padded.slice(-6).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

/** Sum of decimal strings; undefined if any is not a plain decimal. */
function sum(values: readonly (string | undefined)[]): string | undefined {
  let total = 0n;
  for (const value of values) {
    if (value === undefined || !DECIMAL.test(value)) return undefined;
    total += BigInt(value);
  }
  return total.toString();
}

function amount(atomic: string | undefined, isUsdc: boolean): string {
  if (atomic === undefined) return "not recorded";
  const units = isUsdc ? formatUnits6(atomic) : undefined;
  return units === undefined ? `${e(atomic)} atomic units` : `${e(units)} test USDC <span class="dim">(${e(atomic)} atomic)</span>`;
}

/** Width of a bar in percent, 0 to 100, from two non-negative integers given as decimal strings or numbers. */
export function percent(part: string | number, whole: string | number | undefined): number {
  const partText = String(part);
  const wholeText = whole === undefined ? "" : String(whole);
  if (!DECIMAL.test(partText) || !DECIMAL.test(wholeText)) return 0;
  const w = BigInt(wholeText);
  if (w === 0n) return 0;
  const scaled = (BigInt(partText) * 1000n) / w;
  return Math.min(100, Number(scaled) / 10);
}

function txLink(ref: unknown, network: string | undefined): string {
  const value = text(ref);
  if (value === undefined) return '<span class="dim">none</span>';
  if (network === BASE_SEPOLIA && /^0x[0-9a-f]{64}$/.test(value)) {
    return `<a href="${EXPLORER_TX}${value}" rel="noopener noreferrer"><code>${value.slice(0, 10)}…${value.slice(-4)}</code></a>`;
  }
  return `<code>${e(value)}</code>`;
}

const REASONS: Readonly<Record<string, string>> = {
  api_not_allowed: "The API is not the one named in the mandate.",
  no_bundle: "The worker returned no proof bundle, so nothing shows that the API was called.",
  decrypt_failed: "The requester could not decrypt a proven response with its own key.",
  router_unreachable: "The Router could not be reached for its verdict.",
  order_already_verified: "This order was already verified once; it is not counted twice.",
  per_call_cap_exceeded: "The quoted price is above the per-call cap.",
  total_cap_exceeded: "The call would take the spend above the total cap.",
  max_calls_reached: "The mandate's number of calls is used up.",
  mandate_expired: "The mandate has expired.",
};
function reasonText(reason: string | undefined): string {
  if (reason === undefined) return "No reason was recorded.";
  const known = REASONS[reason];
  return `${known === undefined ? "" : `${known} `}<span class="dim">Recorded reason: <code>${e(reason)}</code></span>`;
}

function badge(pass: boolean): string {
  return pass ? '<span class="badge pass">PASS</span>' : '<span class="badge fail">FAIL</span>';
}
/** `evaluated: false` — the check could not be made at all (no session took place): neither a pass nor a fail. */
function checkRow(label: string, pass: unknown, note = "", evaluated = true): string {
  if (!evaluated) return `<tr><td>${label}</td><td class="result wide"><span class="badge none">NOT EVALUATED</span><br><span class="dim">no proof bundle</span></td></tr>`;
  return `<tr><td>${label}${note === "" ? "" : ` <span class="dim">${note}</span>`}</td><td class="result">${badge(pass === true)}</td></tr>`;
}

/** Reasons that mean no TLS session with a proof exists for the call: its checks were never made. */
export const NO_SESSION_REASONS: readonly string[] = ["no_bundle", "no_result"];
/** Whether a saved verdict is of a call for which no proof bundle exists (so the session checks were not evaluated). */
export function hasNoSession(verdict: unknown): boolean {
  return isRecord(verdict) && verdict["verified"] !== true && typeof verdict["unverifiedReason"] === "string" && NO_SESSION_REASONS.includes(verdict["unverifiedReason"]);
}

export const VERIFIED_HEADLINE = "the API named in the mandate was called in a session the Router's Verifier witnessed";
export const VERIFIED_LEAD = "The Router's zkTLS Verifier witnessed the session, and the requester decrypted the proven response with its own key. The worker's report text is not an input to this verdict.";
export const FEE_NOTE = "The Router's fee is a flat amount per purchase, set by the Router's operator; the requester pays it on top of the API's price.";
export const RELAYER_NOTE =
  "The requester signs a transfer authorization (EIP-3009) and a facilitator submits it on chain, often batched through Multicall3. So the explorer's “From” of the Requester → Router transaction is the facilitator or a relayer contract, not the requester: read the USDC Transfer event inside it (from the requester's address to the Router's inbound recipient).";

/** Public addresses of the parties of a deployment, when the operator states them. Shown as they are; nothing is derived here. */
export interface ReportParties {
  readonly requester?: string;
  readonly routerInbound?: string;
  readonly routerOutbound?: string;
}
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export function partiesFromEnv(env: Readonly<Record<string, string | undefined>>): ReportParties {
  const pick = (name: string): string | undefined => (ADDRESS.test(env[name] ?? "") ? env[name] : undefined);
  const requester = pick("PROOF_OF_CALL_REQUESTER_ADDRESS");
  const routerInbound = pick("PROOF_OF_CALL_ROUTER_INBOUND_RECIPIENT");
  const routerOutbound = pick("PROOF_OF_CALL_ROUTER_OUTBOUND_ADDRESS");
  return { ...(requester === undefined ? {} : { requester }), ...(routerInbound === undefined ? {} : { routerInbound }), ...(routerOutbound === undefined ? {} : { routerOutbound }) };
}
const ADDRESS_URL = "https://sepolia.basescan.org/address/";
/** The "who is who" panel: the addresses when known, and always how to read the inbound transaction. */
export function partiesPanel(parties: ReportParties | undefined): string {
  const row = (label: string, address: string | undefined): string => (address === undefined || !ADDRESS.test(address) ? "" : infoRow(label, `<a href="${ADDRESS_URL}${address}" rel="noopener noreferrer"><code>${address}</code></a>`));
  const rows = [row("Requester pays from", parties?.requester), row("Router receives at", parties?.routerInbound), row("Router pays the API from", parties?.routerOutbound)].join("");
  return `<h2>Who is who on chain</h2>
<div class="panel">
${rows === "" ? '<p class="dim">The addresses of this deployment were not given to the report.</p>' : `<table class="facts">${rows}</table>`}
<p class="dim">${e(RELAYER_NOTE)}</p>
<p class="dim">${e(FEE_NOTE)}</p>
</div>`;
}
function infoRow(label: string, value: string): string {
  return `<tr><th scope="row">${label}</th><td>${value}</td></tr>`;
}

function verdictCard(verdict: unknown): string {
  const record = isRecord(verdict) ? verdict : {};
  const callNumber = count(record["callNumber"]);
  const title = `Call ${callNumber === undefined ? "" : e(callNumber)}`;
  if (record["pending"] === true) {
    return `<section class="card pending"><p class="kicker">${title}</p><h3><span class="state">No verdict yet</span></h3><p>The call was paid for and handed to the worker. Run <code>verify</code> to decide it.</p></section>`;
  }
  const verified = record["verified"] === true;
  const router = isRecord(record["router"]) ? record["router"] : undefined;
  const local = isRecord(record["local"]) ? record["local"] : undefined;
  const deliverable = isRecord(record["deliverable"]) ? record["deliverable"] : {};
  const amounts = isRecord(record["amounts"]) ? record["amounts"] : {};
  const network = text(amounts["network"]);
  const isUsdc = network === BASE_SEPOLIA && text(amounts["asset"])?.toLowerCase() === BASE_SEPOLIA_USDC;
  const upstream = text(amounts["upstream"]);
  const fee = text(amounts["routerFee"]);
  const total = sum([upstream, fee]);

  // No proof bundle: no session was witnessed, so the session's checks were never made. They are shown as such,
  // not as passes or fails (a "pass" for "the request is the one approved" would describe a request nobody made).
  const evaluated = !hasNoSession(record);
  const routerRows =
    router === undefined && evaluated
      ? '<tr><td>The Router gave no verdict for this call.</td><td class="result"><span class="badge fail">FAIL</span></td></tr>'
      : [
          // The purchase's status is a fact the Router states whether or not a session happened: it is always evaluated.
          checkRow("The Router reports the purchase as delivered", router?.["status"] === "delivered_private", `status <code>${e(router?.["status"])}</code>`),
          checkRow("The request is the one the requester approved and paid for", router?.["intentMatches"], "", evaluated),
          checkRow("Host, port and path are the API named in the mandate", router?.["targetMatches"], "", evaluated),
          checkRow("The request line is the expected <code>GET</code> of that path", router?.["requestLineMatches"], "", evaluated),
          checkRow("The API answered <code>200 OK</code>", router?.["status200"], "", evaluated),
          checkRow("The Router recorded the Provider's payment receipt", router?.["receiptRecorded"], "", evaluated),
          checkRow("The delivery proof was accepted", router?.["deliveryProof"], "", evaluated),
          checkRow("The TLS mode is one the mandate accepts", router?.["tlsModeMatches"], `mode <code>${e(router?.["tlsMode"])}</code>`, evaluated),
        ].join("");
  const localRows =
    local === undefined && evaluated
      ? '<tr><td>The requester had no proven response to decrypt.</td><td class="result"><span class="badge fail">FAIL</span></td></tr>'
      : [checkRow("The proof bundle was verified before decryption", local?.["verifiedBundleBeforeDecrypt"], "", evaluated), checkRow("The requester decrypted the response with its own key", local?.["decryptOk"], "", evaluated)].join("");
  const responseBytes = local === undefined ? undefined : count(local["responseBytes"]);
  const responseSha = local === undefined ? undefined : text(local["responseSha256"]);

  const headline = verified
    ? `<span class="state">Verified</span>: ${e(VERIFIED_HEADLINE)}`
    : '<span class="state">Not verified</span>';
  const lead = verified
    ? `<p>${e(VERIFIED_LEAD)}</p>`
    : `<p>${reasonText(text(record["unverifiedReason"]) ?? undefined)}</p><p>The payment to the Router was already made, so ${total === undefined ? "the reserved amount" : amount(total, isUsdc)} stays counted against the budget.</p>`;
  // Worker-executor calls only (the verdict carries `attribution`): the one line about the two predicates. Nothing is
  // added to the card of a call of another mode.
  const attributionLineText = verdictAttributionLine(record);
  const attribution = attributionLineText === undefined ? "" : `\n<p>${attributionHtml(attributionLineText)}</p>`;

  return `<section class="card ${verified ? "ok" : "bad"}">
<p class="kicker">${title}</p>
<p class="marks">${MARK_PAYMENT_RECORDED}${verified ? MARK_CALL_VERIFIED : MARK_CALL_NOT_VERIFIED}</p>
<h3>${headline}</h3>
${lead}${attribution}
<div class="cols">
<div><h4>Checked by the Router's zkTLS Verifier</h4><table class="checks">${routerRows}</table></div>
<div><h4>Checked by the requester itself</h4><table class="checks">${localRows}${checkRow("The worker's report points at the proven response", deliverable["referencesResponse"], "informational", evaluated)}</table></div>
</div>
<table class="facts">
${infoRow(verified ? "Paid for this call" : "Counted against the budget", `${amount(total, isUsdc)}: ${amount(upstream, isUsdc)} for the API, ${amount(fee, isUsdc)} Router fee`)}
${infoRow("Payment id", `<code>${e(record["paymentId"])}</code>`)}
${infoRow("Requester → Router", txLink(router?.["inboundTxRef"], network))}
${infoRow("Router's credential → API", txLink(router?.["outboundTxRef"], network))}
${responseSha === undefined ? "" : infoRow("Proven response", `${responseBytes === undefined ? "" : `${e(responseBytes)} bytes, `}sha256 <code>${e(responseSha)}</code>`)}
</table>
<p class="dim">${e(FEE_NOTE)}</p>
</section>`;
}

function refusedCard(event: ReportEvent): string {
  return `<section class="card refused">
<p class="kicker">Before any call</p>
<p class="marks">${MARK_REFUSED}</p>
<h3><span class="state">Refused before any payment</span></h3>
<p>${reasonText(event.reason)}</p>
<p>${event.api === undefined ? "" : `Asked for: <code>${e(event.api)}</code>. `}The requester signed nothing and no funds moved.</p>
</section>`;
}

const EVENT_LABELS: Readonly<Record<string, string>> = {
  mandate_created: "Mandate created",
  call_refused: "Call refused before payment",
  call_reserved: "Budget reserved",
  call_signed: "Requester signed the payment to the Router",
  call_purchase: "Router accepted the purchase",
  call_handed_over: "Call handed to the worker",
  call_execution: "Execution requested from the witness",
  call_verdict: "Verdict",
};
function timeOf(at: string): string {
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]+)?Z$/.exec(at);
  return match === null ? e(at) : `${match[2]} <span class="dim">UTC</span>`;
}
function timelineRow(event: ReportEvent): string {
  const label = EVENT_LABELS[event.type] ?? e(event.type);
  const detail =
    event.type === "call_verdict"
      ? event.verified === true
        ? MARK_CALL_VERIFIED
        : MARK_CALL_NOT_VERIFIED
      : event.type === "call_refused"
        ? `<code>${e(event.reason)}</code>`
        : event.type === "call_purchase" || event.type === "call_execution"
          ? `<code>${e(event.outcome)}</code>${event.type === "call_execution" && event.reason !== undefined ? ` <code>${e(event.reason)}</code>` : ""}`
          : "";
  return `<tr><td class="time">${timeOf(event.at)}</td><td>${event.callNumber === undefined ? "" : `<span class="call">Call ${e(event.callNumber)}</span>`}</td><td>${label}</td><td>${detail}</td></tr>`;
}

function bar(label: string, valueText: string, width: number, tone: string): string {
  return `<div class="meter"><div class="meter-head"><span>${label}</span><span>${valueText}</span></div><div class="track"><div class="fill ${tone}" style="width:${width.toFixed(1)}%"></div></div></div>`;
}

/** The line at the top of every report page: the product's name and descriptor, as on the demo page. */
export const BRAND_BAR = '<p class="brandbar"><strong>SubEtha Proof of Call</strong><span>Receipts for paid API calls.</span></p>';
/**
 * The marks every page uses, with one fixed meaning each. None of them says an answer is right, so none is green:
 * "Call verified" is the blue stamp, "Quote matched" the teal underline, "not verified / not matched" amber and
 * dashed, "not checked / not evaluated" a neutral dashed outline. Text and border shape carry the meaning, not colour.
 */
export const MARK_CALL_VERIFIED = '<span class="badge pass">CALL VERIFIED</span>';
export const MARK_CALL_NOT_VERIFIED = '<span class="badge fail">CALL NOT VERIFIED</span>';
export const MARK_PAYMENT_RECORDED = '<span class="badge paid">PAYMENT RECORDED</span>';
export const MARK_REFUSED = '<span class="badge refusedmark">REFUSED BEFORE PAYMENT</span>';
export const MARK_NOT_CHECKED = '<span class="badge none">NOT CHECKED</span>';

/** The page style, shared with the task report of agent mode. */
export const STYLE = `
:root{color-scheme:light;--paper:#f6f3ec;--surface:#fffdf8;--ink:#14161a;--ink2:#454a53;--ink3:#6b717b;--rule:#d8d2c3;--rule2:#b9b2a0;--call:#1b3a9c;--call-tint:#e8ecfa;--quote:#0a655e;--quote-tint:#dff1ee;--warn:#8a4a00;--warn-tint:#fbefdc;--slate:#39424f;--serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,ui-serif,serif;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:18px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Arial,system-ui,sans-serif}
main{max-width:1040px;margin:0 auto;padding:0 28px 72px}
.brandbar{display:flex;gap:14px;align-items:baseline;flex-wrap:wrap;border-bottom:1px solid var(--rule);padding:16px 0 14px;margin:0 0 44px;font-size:16px}
.brandbar strong{letter-spacing:.01em}
.brandbar span{font-family:var(--mono);font-size:13px;color:var(--ink2)}
h1{font-family:var(--serif);font-weight:600;font-size:46px;line-height:1.08;margin:0 0 10px;letter-spacing:-.015em}
h2{font-family:var(--serif);font-weight:600;font-size:30px;line-height:1.12;margin:56px 0 16px;letter-spacing:-.01em}
h3{font-family:var(--serif);font-weight:600;font-size:26px;line-height:1.25;margin:8px 0 12px}
h4{font-family:var(--mono);font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.12em;color:var(--ink3);margin:22px 0 8px}
p{margin:0 0 12px}
code{font:0.86em var(--mono);background:#f1eee5;padding:1px 6px;border-radius:3px;overflow-wrap:anywhere}
a{color:var(--call);text-underline-offset:3px}
:focus-visible{outline:3px solid var(--call);outline-offset:2px;border-radius:3px}
.sub{font-size:20px;color:var(--ink2);margin:0;max-width:44em}
.dim{color:var(--ink3);font-size:.9em}
.panel,.card{background:var(--surface);border:1px solid var(--rule2);border-radius:6px;padding:24px 28px;margin:0 0 20px}
.card{border-left-width:6px}
.card.ok{border-left-color:var(--call)}
.card.bad{border-left-color:var(--warn);border-left-style:dashed}
.card.refused{border-left-color:var(--slate)}
.card.pending{border-left-color:var(--ink3)}
.kicker{font-family:var(--mono);font-size:13px;text-transform:uppercase;letter-spacing:.12em;color:var(--ink3);margin:0}
.ok .state{color:var(--call)}.bad .state{color:var(--warn)}.refused .state{color:var(--slate)}.pending .state{color:var(--ink2)}
.marks{display:flex;gap:10px;flex-wrap:wrap;margin:10px 0 14px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:8px 32px}
table{border-collapse:collapse;width:100%}
.checks td{padding:8px 0;border-top:1px solid var(--rule);vertical-align:top}
.checks .result{text-align:right;width:92px}
.checks .result.wide{width:170px}
.facts{margin-top:20px}
.facts th{text-align:left;font-weight:600;width:260px;padding:8px 16px 8px 0;vertical-align:top;border-top:1px solid var(--rule)}
.facts td{padding:8px 0;border-top:1px solid var(--rule);overflow-wrap:anywhere}
.badge{display:inline-block;font-family:var(--mono);font-size:12px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;padding:4px 9px 3px;border-radius:3px;border:2px solid currentColor;line-height:1.2;white-space:nowrap}
.badge.pass{color:var(--call);background:var(--call-tint)}
.badge.fail{color:var(--warn);background:var(--warn-tint);border-style:dashed}
.badge.none{color:var(--ink3);border:1px dashed var(--ink3);font-weight:600}
.badge.paid{color:var(--ink2);border-width:1px;font-weight:600}
.badge.quote{color:var(--quote);background:var(--quote-tint);border-width:0 0 3px;border-radius:2px}
.badge.refusedmark{color:#fff;background:var(--slate);border-color:var(--slate)}
.meter{margin:0 0 18px}
.meter-head{display:flex;justify-content:space-between;gap:16px;font-weight:600;margin-bottom:6px;flex-wrap:wrap}
.track{height:14px;background:#e9e4d7;border-radius:2px;overflow:hidden}
.fill{height:100%}.fill.spend{background:var(--ink)}.fill.good{background:var(--call)}
.proof{border-left:6px solid var(--ink)}
.timeline td{padding:8px 12px 8px 0;border-top:1px solid var(--rule);vertical-align:top}
.timeline .time{white-space:nowrap;font-variant-numeric:tabular-nums}
.call{font-weight:600;white-space:nowrap}
ul{margin:0;padding-left:22px}
footer{margin-top:40px;color:var(--ink3);font-size:15px}
@media (max-width:760px){body{font-size:16px}main{padding:0 18px 56px}h1{font-size:32px}h2{font-size:24px}h3{font-size:21px}.cols{grid-template-columns:1fr}.panel,.card{padding:20px 18px}.facts th{width:auto;display:block;padding-bottom:0}.facts td{display:block;border-top:0}table.history,table.history tbody,table.history tr,table.history td{display:block}table.history th{display:none}table.history tr{border-top:1px solid var(--rule);padding:10px 0}table.history td{border-top:0;padding:3px 0}table.timeline,table.timeline tbody{display:block}table.timeline tr{display:flex;flex-wrap:wrap;gap:2px 10px;align-items:baseline;border-top:1px solid var(--rule);padding:8px 0}table.timeline td{border-top:0;padding:0}table.timeline td:empty{display:none}}
`;

/** Renders the whole page. */
export function renderReport(input: ReportInput): string {
  const { mandate, ledger } = input;
  const firstVerdict = input.verdicts.find((verdict) => isRecord(verdict) && isRecord(verdict["amounts"]));
  const firstAmounts = isRecord(firstVerdict) && isRecord(firstVerdict["amounts"]) ? firstVerdict["amounts"] : {};
  const isUsdc = text(firstAmounts["network"]) === BASE_SEPOLIA && text(firstAmounts["asset"])?.toLowerCase() === BASE_SEPOLIA_USDC;
  const refused = ledger.events.filter((event) => event.type === "call_refused");
  const apis = mandate.allow.length === 0 ? "<li>not recorded</li>" : mandate.allow.map((api) => `<li><code>${e(api)}</code></li>`).join("");
  const spendLabel = `${amount(ledger.consumed, isUsdc)} of ${ledger.totalMax === undefined ? "an unrecorded cap" : amount(ledger.totalMax, isUsdc)}`;
  const callsLabel = `${e(ledger.verifiedCalls)} verified of ${e(ledger.calls)} paid ${ledger.calls === 1 ? "call" : "calls"}${ledger.maxCalls === undefined ? "" : ` <span class="dim">(the mandate allows ${e(ledger.maxCalls)})</span>`}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Proof of Call report${input.taskId === undefined ? "" : ` · ${e(input.taskId)}`}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${BRAND_BAR}
<header>
<h1>Proof of Call report</h1>
<p class="sub">A requester agent hired a worker agent, named the paid API it must use and set a budget. This is what happened${input.taskId === undefined ? "" : `, task <code>${e(input.taskId)}</code>`}.</p>
</header>

<h2>Budget</h2>
<div class="panel">
${bar("Spent against the total cap", spendLabel, percent(ledger.consumed, ledger.totalMax), "spend")}
${bar("Calls that were verified", callsLabel, percent(ledger.verifiedCalls, ledger.calls), "good")}
<p class="dim">${e(refused.length)} ${refused.length === 1 ? "call was" : "calls were"} refused before any payment and cost nothing.</p>
</div>

<h2>The mandate</h2>
<div class="panel">
<p>The worker${mandate.worker === undefined ? "" : ` <code>${e(mandate.worker)}</code>`} may be paid for calls to this API only:</p>
<ul>${apis}</ul>
<table class="facts">
${mandate.perCallMaxTotal === undefined ? "" : infoRow("At most per call", amount(mandate.perCallMaxTotal, isUsdc))}
${mandate.totalMax === undefined ? "" : infoRow("At most in total", amount(mandate.totalMax, isUsdc))}
${mandate.maxCalls === undefined ? "" : infoRow("At most this many calls", e(mandate.maxCalls))}
${mandate.tlsModes === undefined ? "" : infoRow("Accepted TLS modes", mandate.tlsModes.map((mode) => `<code>${e(mode)}</code>`).join(", "))}
${mandate.expiresAt === undefined ? "" : infoRow("Expires", `<code>${e(mandate.expiresAt)}</code>`)}
</table>
<p class="dim">The mandate stays with the requester. The worker never holds the requester's keys.</p>
</div>

<h2>What happened</h2>
${refused.map(refusedCard).join("\n")}
${input.verdicts.map(verdictCard).join("\n")}

<h2>What this proves</h2>
<div class="panel proof">
<p><strong>Verified</strong> means: the API named in the mandate (host, path, method) was called with the payment credential issued for this purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.</p>
<p>It is a statement about the call, made to a requester who trusts the Router as witness and, in proxy mode, the Router-to-provider network path (worker collusion with an attacker on that path is outside the guarantee). It does not show who ran the session.</p>
<p><strong>What a verdict does not say</strong> (<code>nonClaims</code>, saved with every verdict):</p>
<ul>${reportNonClaims(input.verdicts).map((line) => `<li>${e(line)}</li>`).join("")}</ul>
</div>

${partiesPanel(input.parties)}

<h2>Timeline</h2>
<div class="panel">
<table class="timeline">
${ledger.events.map(timelineRow).join("\n")}
</table>
</div>

<footer>SubEtha Proof of Call. Built from the requester's ledger and saved verdicts; settlement links are not checked for finality.</footer>
</main>
</body>
</html>
`;
}

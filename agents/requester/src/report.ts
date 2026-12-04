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

import { readJson } from "../../../packages/runtime/src/fsutil.js";

const BASE_SEPOLIA = "eip155:84532";
const BASE_SEPOLIA_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const EXPLORER_TX = "https://sepolia.basescan.org/tx/";

export interface ReportMandate {
  readonly allow: readonly string[];
  readonly worker?: string;
  /** The worker as resolved from its ENS name when the mandate was written (untrusted text: the name owner's records). */
  readonly workerIdentity?: { readonly ensName: string; readonly chain: string; readonly address: string; readonly agentContext: string; readonly endpoints: readonly { readonly protocol: string; readonly url: string }[]; readonly resolvedAtBlock?: string };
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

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

/** Input from an evidence file written by `demo/run-demo.sh` (`{ api, call1, call2, …, ledger }`). */
export function reportInputFromEvidence(evidence: unknown): ReportInput | undefined {
  if (!isRecord(evidence) || !isRecord(evidence["ledger"])) return undefined;
  const ledger = evidence["ledger"];
  const verdicts = Object.keys(evidence)
    .filter((key) => /^call[0-9]+$/.test(key) && isRecord(evidence[key]))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))
    .map((key) => evidence[key]);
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
  const identityRecord = isRecord(record["workerIdentity"]) ? record["workerIdentity"] : undefined;
  const identityName = identityRecord === undefined ? undefined : text(identityRecord["ensName"]);
  const identityAddress = identityRecord === undefined ? undefined : text(identityRecord["address"]);
  const endpointsRecord = identityRecord !== undefined && isRecord(identityRecord["endpoints"]) ? identityRecord["endpoints"] : {};
  const identityBlock = identityRecord === undefined ? undefined : text(identityRecord["resolvedAtBlock"]);
  const workerIdentity =
    identityRecord === undefined || identityName === undefined || identityAddress === undefined
      ? undefined
      : {
          ensName: identityName,
          chain: identityRecord["chainId"] === 1 ? "Ethereum Mainnet" : "Sepolia",
          address: identityAddress,
          agentContext: text(identityRecord["agentContext"]) ?? "",
          endpoints: ["web", "a2a", "mcp"].flatMap((protocol) => (typeof endpointsRecord[protocol] === "string" ? [{ protocol, url: endpointsRecord[protocol] as string }] : [])),
          ...(identityBlock === undefined ? {} : { resolvedAtBlock: identityBlock }),
        };
  const verdicts: unknown[] = [];
  for (const event of events) {
    if (event.type !== "call_reserved" || event.callNumber === undefined) continue;
    const saved = readJson(path.join(home, "calls", String(event.callNumber), "verdict.json"));
    verdicts.push(isRecord(saved) ? saved : { callNumber: event.callNumber, pending: true });
  }
  return {
    ...(taskId === undefined ? {} : { taskId }),
    mandate: {
      allow,
      ...(worker === undefined ? {} : { worker }),
      ...(workerIdentity === undefined ? {} : { workerIdentity }),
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
  worker_signature_missing: "The worker was hired by ENS name, but its result carries no signature.",
  worker_signature_invalid: "The result was not signed by the key of the address the worker's ENS name resolved to.",
};
function reasonText(reason: string | undefined): string {
  if (reason === undefined) return "No reason was recorded.";
  const known = REASONS[reason];
  return `${known === undefined ? "" : `${known} `}<span class="dim">Recorded reason: <code>${e(reason)}</code></span>`;
}

function badge(pass: boolean): string {
  return pass ? '<span class="badge pass">PASS</span>' : '<span class="badge fail">FAIL</span>';
}
function checkRow(label: string, pass: unknown, note = ""): string {
  return `<tr><td>${label}${note === "" ? "" : ` <span class="dim">${note}</span>`}</td><td class="result">${badge(pass === true)}</td></tr>`;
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

  const routerRows =
    router === undefined
      ? '<tr><td>The Router gave no verdict for this call.</td><td class="result"><span class="badge fail">FAIL</span></td></tr>'
      : [
          checkRow("The Router reports the purchase as delivered", router["status"] === "delivered_private", `status <code>${e(router["status"])}</code>`),
          checkRow("The request is the one the requester approved and paid for", router["intentMatches"]),
          checkRow("Host, port and path are the API named in the mandate", router["targetMatches"]),
          checkRow("The request line is the expected <code>GET</code> of that path", router["requestLineMatches"]),
          checkRow("The API answered <code>200 OK</code>", router["status200"]),
          checkRow("The Router recorded the Provider's payment receipt", router["receiptRecorded"]),
          checkRow("The delivery proof was accepted", router["deliveryProof"]),
          checkRow("The TLS mode is one the mandate accepts", router["tlsModeMatches"], `mode <code>${e(router["tlsMode"])}</code>`),
        ].join("");
  const localRows =
    local === undefined
      ? '<tr><td>The requester had no proven response to decrypt.</td><td class="result"><span class="badge fail">FAIL</span></td></tr>'
      : [checkRow("The proof bundle was verified before decryption", local["verifiedBundleBeforeDecrypt"]), checkRow("The requester decrypted the response with its own key", local["decryptOk"])].join("");
  const responseBytes = local === undefined ? undefined : count(local["responseBytes"]);
  const responseSha = local === undefined ? undefined : text(local["responseSha256"]);

  // A worker hired by ENS name: the verdict carries the signature check (specs/ens-identity.md).
  const worker = isRecord(record["worker"]) ? record["worker"] : undefined;
  const workerName = worker === undefined ? undefined : text(worker["ensName"]);
  const signer = worker === undefined ? undefined : text(worker["signer"]);
  const workerRows =
    worker === undefined || workerName === undefined
      ? ""
      : `<h4>Checked against the worker's ENS name</h4><table class="checks">${checkRow(`The result is signed by the address <code>${e(workerName)}</code> resolved to`, worker["signatureValid"], `resolved <code>${e(worker["address"])}</code>${signer === undefined ? ", no signature" : `, signed by <code>${e(signer)}</code>`}`)}</table>`;
  const headline = verified
    ? workerName === undefined
      ? '<span class="state">Verified</span>: the worker called the API you named'
      : `<span class="state">Verified</span>: <code>${e(workerName)}</code> returned proof that the API you named was called`
    : '<span class="state">Not verified</span>';
  const lead = verified
    ? "<p>The Router's zkTLS Verifier witnessed the call, and the requester decrypted the proven response with its own key. Nothing the worker said was used to reach this verdict.</p>"
    : `<p>${reasonText(text(record["unverifiedReason"]) ?? undefined)}</p><p>The payment to the Router was already made, so ${total === undefined ? "the reserved amount" : amount(total, isUsdc)} stays counted against the budget.</p>`;

  return `<section class="card ${verified ? "ok" : "bad"}">
<p class="kicker">${title}</p>
<h3>${headline}</h3>
${lead}
<div class="cols">
<div><h4>Checked by the Router's zkTLS Verifier</h4><table class="checks">${routerRows}</table></div>
<div><h4>Checked by the requester itself</h4><table class="checks">${localRows}${checkRow("The worker's report points at the proven response", deliverable["referencesResponse"], "informational")}</table>${workerRows}</div>
</div>
<table class="facts">
${infoRow(verified ? "Paid for this call" : "Counted against the budget", `${amount(total, isUsdc)}: ${amount(upstream, isUsdc)} for the API, ${amount(fee, isUsdc)} Router fee`)}
${infoRow("Payment id", `<code>${e(record["paymentId"])}</code>`)}
${infoRow("Requester → Router", txLink(router?.["inboundTxRef"], network))}
${infoRow("Router's credential → API", txLink(router?.["outboundTxRef"], network))}
${responseSha === undefined ? "" : infoRow("Proven response", `${responseBytes === undefined ? "" : `${e(responseBytes)} bytes, `}sha256 <code>${e(responseSha)}</code>`)}
</table>
</section>`;
}

function refusedCard(event: ReportEvent): string {
  return `<section class="card refused">
<p class="kicker">Before any call</p>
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
        ? '<span class="badge pass">VERIFIED</span>'
        : '<span class="badge fail">NOT VERIFIED</span>'
      : event.type === "call_refused"
        ? `<code>${e(event.reason)}</code>`
        : event.type === "call_purchase"
          ? `<code>${e(event.outcome)}</code>`
          : "";
  return `<tr><td class="time">${timeOf(event.at)}</td><td>${event.callNumber === undefined ? "" : `<span class="call">Call ${e(event.callNumber)}</span>`}</td><td>${label}</td><td>${detail}</td></tr>`;
}

function bar(label: string, valueText: string, width: number, tone: string): string {
  return `<div class="meter"><div class="meter-head"><span>${label}</span><span>${valueText}</span></div><div class="track"><div class="fill ${tone}" style="width:${width.toFixed(1)}%"></div></div></div>`;
}

const STYLE = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#f6f7f9;color:#14181f;font:18px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:1040px;margin:0 auto;padding:40px 28px 72px}
h1{font-size:40px;line-height:1.15;margin:0 0 8px;letter-spacing:-.01em}
h2{font-size:26px;margin:48px 0 16px}
h3{font-size:26px;line-height:1.25;margin:4px 0 12px}
h4{font-size:16px;text-transform:uppercase;letter-spacing:.06em;color:#4a5361;margin:20px 0 8px}
p{margin:0 0 12px}
code{font:0.9em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#eceff3;padding:1px 6px;border-radius:4px;overflow-wrap:anywhere}
a{color:#0b4fbf}
.sub{font-size:20px;color:#3a4350;margin:0}
.dim{color:#5b6472;font-size:.9em}
.panel,.card{background:#fff;border:1px solid #d9dee6;border-radius:12px;padding:24px 28px;margin:0 0 20px}
.card{border-left-width:8px}
.card.ok{border-left-color:#1f7a3d}
.card.bad{border-left-color:#b42318}
.card.refused{border-left-color:#8a5a00}
.card.pending{border-left-color:#5b6472}
.kicker{font-size:15px;text-transform:uppercase;letter-spacing:.08em;color:#4a5361;margin:0}
.ok .state{color:#1f7a3d}.bad .state{color:#b42318}.refused .state{color:#8a5a00}.pending .state{color:#3a4350}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:8px 32px}
table{border-collapse:collapse;width:100%}
.checks td{padding:8px 0;border-top:1px solid #e6e9ee;vertical-align:top}
.checks .result{text-align:right;width:92px}
.facts{margin-top:20px}
.facts th{text-align:left;font-weight:600;width:260px;padding:8px 16px 8px 0;vertical-align:top;border-top:1px solid #e6e9ee}
.facts td{padding:8px 0;border-top:1px solid #e6e9ee}
.badge{display:inline-block;font-size:14px;font-weight:700;letter-spacing:.05em;padding:2px 10px;border-radius:999px;border:2px solid}
.badge.pass{color:#1f7a3d;border-color:#1f7a3d;background:#eaf6ee}
.badge.fail{color:#b42318;border-color:#b42318;background:#fdecea}
.meter{margin:0 0 18px}
.meter-head{display:flex;justify-content:space-between;gap:16px;font-weight:600;margin-bottom:6px}
.track{height:18px;background:#e6e9ee;border-radius:9px;overflow:hidden}
.fill{height:100%}.fill.spend{background:#0b4fbf}.fill.good{background:#1f7a3d}
.proof{border-left:8px solid #0b4fbf}
.timeline td{padding:8px 12px 8px 0;border-top:1px solid #e6e9ee;vertical-align:top}
.timeline .time{white-space:nowrap;font-variant-numeric:tabular-nums}
.call{font-weight:600;white-space:nowrap}
ul{margin:0;padding-left:22px}
footer{margin-top:40px;color:#5b6472;font-size:15px}
@media (max-width:760px){body{font-size:16px}h1{font-size:30px}h3{font-size:22px}.cols{grid-template-columns:1fr}.facts th{width:auto;display:block;border-top:1px solid #e6e9ee;padding-bottom:0}.facts td{display:block;border-top:0}}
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
</div>${
  mandate.workerIdentity === undefined
    ? ""
    : `
<h2>The worker, by ENS name</h2>
<div class="panel">
<p>The requester hired <strong><code>${e(mandate.workerIdentity.ensName)}</code></strong>. Before the mandate was written it resolved the name on ${e(mandate.workerIdentity.chain)} and stored what it found. A name that did not resolve, or had no agent records, would have been refused before any payment.</p>
<table class="facts">
${infoRow("Address", `<code>${e(mandate.workerIdentity.address)}</code>`)}
${infoRow("<code>agent-context</code>", e(mandate.workerIdentity.agentContext))}
${mandate.workerIdentity.endpoints.map((endpoint) => infoRow(`<code>agent-endpoint[${e(endpoint.protocol)}]</code>`, `<code>${e(endpoint.url)}</code>`)).join("\n")}
${mandate.workerIdentity.resolvedAtBlock === undefined ? "" : infoRow("Read at block", `<code>${e(mandate.workerIdentity.resolvedAtBlock)}</code>`)}
</table>
<p class="dim">The records are the name owner's own statements. Each result must be signed by the key of this address.</p>
</div>`
}

<h2>What happened</h2>
${refused.map(refusedCard).join("\n")}
${input.verdicts.map(verdictCard).join("\n")}

<h2>What this proves</h2>
<div class="panel proof">
<p><strong>Verified</strong> means: the API named in the mandate (host, path, method) was called with the payment credential issued for this purchase, in a TLS session the Router's Verifier witnessed; it answered 200; and the requester decrypted the proven response with its own key.</p>
<p>It is a statement about the call, made to a requester who trusts the Router. The full list of what a verdict does not say is saved with every verdict (<code>nonClaims</code>).</p>
</div>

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

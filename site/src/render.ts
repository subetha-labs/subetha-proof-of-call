/**
 * Rendering of a lookup result into the page. All text is set with `textContent` (never as HTML), so the name's
 * records and the published records (both untrusted) cannot inject markup.
 */
import type { EnsChainId } from "../../packages/identity/src/ens.js";
import type { CheckedRecord, LookupResult } from "./lookup.js";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function row(table: HTMLTableElement, label: string, value: string | HTMLElement): void {
  const tr = el("tr");
  tr.append(el("th", undefined, label));
  const td = el("td");
  if (typeof value === "string") td.textContent = value;
  else td.append(value);
  tr.append(td);
  table.append(tr);
}
function code(text: string): HTMLElement {
  return el("code", undefined, text);
}
function link(href: string, text: string): HTMLElement {
  const a = el("a", undefined, text);
  // Only https links are made clickable; anything else is shown as text.
  if (/^https:\/\//.test(href)) {
    a.href = href;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
  }
  return a;
}
function badge(pass: boolean, text?: string): HTMLElement {
  return el("span", `badge ${pass ? "pass" : "fail"}`, text ?? (pass ? "PASS" : "FAIL"));
}

const REFUSALS: Readonly<Record<string, string>> = {
  ens_name_invalid: "That is not a valid ENS name.",
  ens_unreachable: "The ENS resolver could not be reached through this RPC. Try again, or use another RPC URL.",
  ens_name_not_found: "This name does not resolve to an address on this chain.",
  ens_no_agent_context: "This name resolves, but it publishes no agent-context record (ENSIP-26): it does not present itself as an agent.",
  ens_no_web_endpoint: "This name has an agent-context but no usable agent-endpoint[web] record, so there is nowhere to read its records from.",
};
const NO_RECORDS: Readonly<Record<string, string>> = {
  index_unreachable: "The endpoint in the name's record did not serve a records index.",
  index_malformed: "The endpoint served something that is not a records index.",
  index_for_another_name: "The endpoint serves another name's records. They are not shown under this name.",
  index_empty: "The agent has published no records yet.",
};
const CHECK_LABELS: Readonly<Record<string, string>> = {
  intentMatches: "The request is the one the requester approved and paid for",
  targetMatches: "Host, port and path are the API named in the mandate",
  requestLineMatches: "The request line is the expected GET of that path",
  status200: "The API answered 200 OK",
  receiptRecorded: "The Router recorded the Provider's payment receipt",
  deliveryProof: "The delivery proof was accepted",
  tlsModeMatches: "The TLS mode is one the mandate accepts",
  decryptOk: "The requester decrypted the response with its own key",
  verifiedBundleBeforeDecrypt: "The proof bundle was verified before decryption",
};

function units6(atomic: string): string {
  if (!/^(0|[1-9][0-9]{0,29})$/.test(atomic)) return atomic;
  const padded = atomic.padStart(7, "0");
  return `${padded.slice(0, -6)}.${padded.slice(-6).replace(/0+$/, "") || "0"}`;
}

function workerPanel(result: Extract<LookupResult, { worker: unknown }>, chainId: EnsChainId): HTMLElement {
  const { worker } = result;
  const panel = el("section", "panel");
  panel.append(el("h2", undefined, "Who this agent is, according to ENS"));
  const table = el("table", "facts");
  row(table, "Name", link(`https://${chainId === 1 ? "" : "sepolia."}app.ens.domains/${encodeURIComponent(worker.ensName)}`, worker.ensName));
  row(table, "Chain", chainId === 1 ? "Ethereum Mainnet" : "Sepolia");
  row(table, "Address", code(worker.address));
  row(table, "agent-context", worker.agentContext);
  row(table, "agent-endpoint[web]", link(worker.endpoints.web, worker.endpoints.web));
  if (worker.endpoints.a2a !== undefined) row(table, "agent-endpoint[a2a]", code(worker.endpoints.a2a));
  if (worker.endpoints.mcp !== undefined) row(table, "agent-endpoint[mcp]", code(worker.endpoints.mcp));
  row(table, "Read at block", code(worker.resolvedAtBlock));
  panel.append(table);
  panel.append(el("p", "dim", "These records were read from ENS just now, in your browser. They are the name owner's own statements."));
  return panel;
}

function recordCard(item: CheckedRecord, ensName: string): HTMLElement {
  const check = item.check;
  if (check.state === "unreachable" || check.state === "malformed") {
    const card = el("section", "card bad");
    card.append(el("p", "kicker", item.path), el("h3", undefined, check.state === "unreachable" ? "Record could not be fetched" : "Not a Proof of Call record"));
    return card;
  }
  const { record } = check;
  const signed = check.state === "signed_by_name";
  const verified = signed && record.verdict.verified;
  const card = el("section", `card ${verified ? "ok" : signed ? "refused" : "bad"}`);
  card.append(el("p", "kicker", `Task ${record.claim.taskId}, call ${record.claim.callNumber}`));
  const headline = el("h3");
  if (!signed) {
    headline.append(el("span", "state", check.state === "other_name" ? "Record names another agent" : "Signature does not match the name"));
  } else if (verified) {
    headline.append(el("span", "state", "Verified"), document.createTextNode(`: ${ensName} returned proof that the named API was called`));
  } else {
    headline.append(el("span", "state", "Signed by the name, not verified by the requester"));
  }
  card.append(headline);

  const identity = el("table", "checks");
  const tr = el("tr");
  const label = el("td", undefined, `The result is signed by the address ${ensName} resolves to`);
  if ("signer" in check && check.signer !== undefined) label.append(el("span", "note", ` signed by ${check.signer}`));
  const result = el("td", "result");
  result.append(badge(signed));
  tr.append(label, result);
  identity.append(tr);
  card.append(el("h4", undefined, "Checked in your browser, against ENS"), identity);
  if (!signed) {
    card.append(el("p", undefined, "This record is not shown as this agent's work: the key of the address the name resolves to did not sign it."));
    return card;
  }

  const checks = el("table", "checks");
  for (const [key, pass] of Object.entries(record.verdict.checks)) {
    const line = el("tr");
    const cell = el("td", "result");
    cell.append(badge(pass));
    line.append(el("td", undefined, CHECK_LABELS[key] ?? key), cell);
    checks.append(line);
  }
  card.append(el("h4", undefined, "The requester's verdict, as published (Router zkTLS checks and the requester's own decryption)"), checks);
  if (!record.verdict.verified && record.verdict.unverifiedReason !== null) card.append(el("p", "dim", `Recorded reason: ${record.verdict.unverifiedReason}`));

  const facts = el("table", "facts");
  row(facts, "API", code(record.api));
  row(facts, "Worker's report", record.deliverableText);
  const isBaseSepoliaUsdc = record.verdict.network === "eip155:84532" && record.verdict.asset.toLowerCase() === "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
  const money = (atomic: string): string => (isBaseSepoliaUsdc ? `${units6(atomic)} test USDC` : `${atomic} atomic`);
  row(facts, "Paid", `${money(record.verdict.upstream)} for the API, ${money(record.verdict.routerFee)} Router fee`);
  row(facts, "Payment id", code(record.verdict.paymentId));
  const tx = (ref: string | undefined): string | HTMLElement => (ref === undefined ? "none" : record.verdict.network === "eip155:84532" ? link(`https://sepolia.basescan.org/tx/${ref}`, `${ref.slice(0, 10)}…${ref.slice(-4)}`) : code(ref));
  row(facts, "Requester → Router", tx(record.verdict.inboundTxRef));
  row(facts, "Router's credential → API", tx(record.verdict.outboundTxRef));
  if (record.claim.bundleSha256 !== undefined) row(facts, "Proof bundle (signed)", code(`sha256 ${record.claim.bundleSha256}`));
  if (record.verdict.responseSha256 !== undefined) row(facts, "Proven response", code(`sha256 ${record.verdict.responseSha256}`));
  row(facts, "Record", link(item.url, item.path));
  card.append(facts);
  return card;
}

export function render(out: HTMLElement, result: LookupResult, chainId: EnsChainId): void {
  out.replaceChildren();
  if (result.state === "refused") {
    const card = el("section", "card bad");
    card.append(el("h3", undefined, REFUSALS[result.reason] ?? result.reason));
    if (result.address !== undefined) card.append(el("p", undefined, `Address: ${result.address}`));
    card.append(el("p", "dim", "A requester using Proof of Call refuses to hire such a name, before any payment."));
    out.append(card);
    return;
  }
  out.append(workerPanel(result, chainId));
  out.append(el("h2", undefined, "Published Proof of Call records"));
  if (result.state === "no_records") {
    const card = el("section", "card refused");
    card.append(el("h3", undefined, NO_RECORDS[result.why] ?? result.why), el("p", "dim", `Looked at ${result.indexUrl}`));
    out.append(card);
    return;
  }
  const signed = result.records.filter((item) => item.check.state === "signed_by_name").length;
  out.append(el("p", undefined, `${result.records.length} record${result.records.length === 1 ? "" : "s"} at the endpoint in the name's record; ${signed} signed by the address the name resolves to.`));
  for (const item of result.records) out.append(recordCard(item, result.worker.ensName));
}


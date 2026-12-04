#!/usr/bin/env node
// Compact view of the JSON that a requester or worker command prints, for the demo video.
// Reads the JSON from stdin and prints a short summary that fits a half-screen terminal at a large font.
// It only formats: it calls nothing, changes nothing, and adds no value that is not in the input.
// The full output of every command is still on disk (the verdict file, the ledger) and in evidence/.
import path from "node:path";

const tty = process.stdout.isTTY || process.env.FORCE_COLOR === "1";
const paint = (code, text) => (tty ? `\u001b[${code}m${text}\u001b[0m` : text);
const green = (t) => paint("1;32", t);
const red = (t) => paint("1;31", t);
const bold = (t) => paint("1", t);
const dim = (t) => paint("2", t);

/** Atomic units of a 6-decimal token, as a decimal string: "11000" -> "0.011". */
function units(atomic) {
  if (typeof atomic !== "string" || !/^\d+$/.test(atomic)) return String(atomic);
  const padded = atomic.padStart(7, "0");
  const whole = padded.slice(0, -6);
  const fraction = padded.slice(-6).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}
const rel = (file) => (typeof file === "string" ? path.relative(process.cwd(), file) || "." : String(file));
const short = (hash) => (typeof hash === "string" && hash.length > 22 ? `${hash.slice(0, 12)}…${hash.slice(-8)}` : String(hash));
const clock = (iso) => (typeof iso === "string" ? `${iso.slice(11, 19)} UTC` : String(iso));
const mark = (value) => (value === true ? green("yes") : red("no"));
const row = (label, value) => `  ${label.padEnd(18)}${value}`;
/** A long text as rows of at most `width` characters, the label on the first row only. */
function wrapped(label, text, width = 46) {
  const rows = [];
  let line = "";
  for (const word of String(text).split(/\s+/)) {
    if (line !== "" && line.length + 1 + word.length > width) {
      rows.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") rows.push(line);
  return rows.map((value, index) => row(index === 0 ? label : "", value));
}

function mandate(doc) {
  return [
    bold("MANDATE created"),
    row("task", doc.taskId),
    ...doc.allow.map((entry) => row("allowed API", entry.replace("https://", ""))),
    row("per call", `at most ${units(doc.perCallMaxTotal)} test USDC`),
    row("in total", `at most ${units(doc.totalMax)} test USDC, ${doc.maxCalls} calls`),
    row("expires", clock(doc.expiresAt)),
  ];
}

function task(doc) {
  return [
    bold("TASK written for the worker"),
    ...wrapped("instruction", doc.task.instruction),
    row("API", `${doc.task.api.method} ${doc.task.api.host}${doc.task.api.path}`),
    row("file", rel(doc.written)),
  ];
}

function refused(doc) {
  // Only the policy stage is a refusal by the mandate. Any other stage is a step that failed (for example the
  // worker's session), and must not read as a refusal.
  return [
    red(doc.stage === "policy" ? "REFUSED at the policy check" : `FAILED at stage: ${doc.stage}`),
    row("reason", doc.reason),
    ...("signed" in doc ? [row("payment signed", doc.signed ? "yes" : green("no"))] : []),
  ];
}

function handedOver(doc) {
  return [
    bold(`CALL ${doc.callNumber} paid and handed over`),
    row("paid", `${units(doc.amounts.total)} test USDC on Base Sepolia`),
    row("", dim(`API price ${units(doc.amounts.upstream)} + Router fee ${units(doc.amounts.routerFee)}`)),
    row("payment id", doc.paymentId),
    row("TLS mode", doc.tls.mode),
    row("hand-off dir", rel(doc.handoff)),
  ];
}

function workerResult(doc) {
  const proof = doc.bundle === null ? red("none") : green(doc.bundle);
  return [
    bold("WORKER returned"),
    row("proof bundle", proof),
    ...wrapped("report", doc.deliverable.text),
    ...(doc.deliverable.responseSha256 === undefined ? [] : [row("response hash", short(doc.deliverable.responseSha256))]),
  ];
}

function verdict(doc) {
  const v = doc.verdict;
  const lines = [v.verified ? green(`CALL ${v.callNumber}  verified: true`) : red(`CALL ${v.callNumber}  verified: false  (${v.unverifiedReason})`)];
  // A verdict can lack the Router section (the Router could not be reached) and the local section (nothing decrypted).
  const router = v.router;
  lines.push(bold("  Router"));
  if (router === undefined) {
    lines.push(row("  status", "not read"));
  } else {
    lines.push(row("  status", router.status));
    lines.push(row("  this API", mark(router.targetMatches === true && router.requestLineMatches === true)));
    lines.push(row("  status 200", mark(router.status200 === true)));
    lines.push(row("  zkTLS proof", mark(router.deliveryProof === true)));
  }
  lines.push(bold("  Requester's own check"));
  lines.push(row("  decrypted", mark(v.local?.decryptOk === true)));
  lines.push(row("  report refers", mark(v.deliverable?.referencesResponse === true)));
  lines.push(bold("  Payments (Base Sepolia)"));
  lines.push(row("  to Router", typeof router?.inboundTxRef === "string" ? short(router.inboundTxRef) : "—"));
  lines.push(row("  to API", typeof router?.outboundTxRef === "string" ? short(router.outboundTxRef) : "—"));
  lines.push(dim(`  does not claim: ${Array.isArray(v.nonClaims) ? v.nonClaims.length : 0} items listed in the verdict`));
  lines.push(dim(`  full verdict: ${rel(doc.file)}`));
  return lines;
}

function ledger(doc) {
  const lines = [
    bold(`LEDGER  task ${doc.taskId}`),
    row("calls paid", `${doc.calls} of ${doc.maxCalls}`),
    row("calls proven", doc.verifiedCalls === doc.calls ? green(String(doc.verifiedCalls)) : red(String(doc.verifiedCalls))),
    row("spent", `${units(doc.consumed)} of ${units(doc.totalMax)} test USDC`),
  ];
  for (const event of doc.events) {
    if (event.type === "call_refused") lines.push(row("", dim(`${clock(event.at)}  refused (${event.reason})`)));
    if (event.type === "call_verdict") lines.push(row("", dim(`${clock(event.at)}  call ${event.callNumber} verified: ${event.verified}`)));
  }
  return lines;
}

function view(doc) {
  if (doc === null || typeof doc !== "object") return undefined;
  if (doc.created === true && Array.isArray(doc.allow)) return mandate(doc);
  if (typeof doc.written === "string" && doc.task !== undefined) return task(doc);
  if (doc.handedOver === true) return handedOver(doc);
  if (doc.verdict !== undefined) return verdict(doc);
  if (doc.deliverable !== undefined && "bundle" in doc) return workerResult(doc);
  if (Array.isArray(doc.events) && "consumed" in doc) return ledger(doc);
  if (doc.ok === false && typeof doc.reason === "string") return refused(doc);
  return undefined;
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
let doc;
try {
  doc = JSON.parse(input);
} catch {
  process.stdout.write(input);
  process.exit(0);
}
let lines;
try {
  lines = view(doc);
} catch {
  lines = undefined; // an unexpected shape: show the JSON as it is rather than fail
}
process.stdout.write(lines === undefined ? `${JSON.stringify(doc, null, 2)}\n` : `${lines.join("\n")}\n`);

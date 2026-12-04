/**
 * Builds and re-renders the pinned showcase records.
 *
 *   npx tsx showcase/tools/record.ts collect --home DIR --handoff DIR --slug NAME --title TEXT --note TEXT [--worker TEXT]
 *                                            [--false-on-purpose "<claim number>=<note>"]
 *       reads a finished agent-mode task (the requester's home and the hand-off directory) and writes
 *       showcase/<slug>/record.json and showcase/<slug>/report.html
 *   npx tsx showcase/tools/record.ts render [--slug NAME]
 *       writes report.html again from record.json (all records, or one) with the current report renderer
 *
 * A record holds only what the page and the report show: the task, the mandate, the worker's answer, the requester's
 * task verdict, the worker's trace lines, the event types of the requester's ledger, and the response bodies the
 * requester decrypted for verified calls. No key, token, payment header, order value or local path is copied: the
 * fields are picked one by one, and the result is checked for patterns that must not appear.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseAgentTask, parseMandate, type Mandate, type TaskVerdict } from "../../packages/protocol/src/index.js";
import { readJson, sha256Hex } from "../../packages/runtime/src/fsutil.js";
import { readTrace, renderTaskReport } from "../../agents/requester/src/task-report.js";

export const RECORD_VERSION = "proof-of-call-showcase-record-v1";

export interface ShowcaseRecord {
  readonly recordVersion: typeof RECORD_VERSION;
  readonly slug: string;
  readonly title: string;
  /** What this record was made to show, and what was arranged for it. */
  readonly note: string;
  readonly worker: string;
  readonly network: string;
  readonly recordedAt: string;
  readonly instruction: string;
  readonly apis: readonly { readonly id: string; readonly description: string; readonly method: string; readonly host: string; readonly path: string }[];
  readonly mandate: Mandate;
  readonly verdict: TaskVerdict;
  readonly trace: readonly string[];
  readonly timeline: readonly { readonly at: string; readonly type: string; readonly callNumber?: number; readonly reason?: string }[];
  /** The response bodies the requester decrypted itself, for verified calls only. */
  readonly responses: readonly { readonly callNumber: number; readonly text: string; readonly sha256: string; readonly bytes: number }[];
  /**
   * Notes of whoever arranged the demonstration about single claims (by position in `verdict.claims`): for example
   * that a claim is false on purpose. Not produced by the requester or the worker; shown as the demonstrator's note.
   */
  readonly annotations?: readonly { readonly claimIndex: number; readonly kind: "false_on_purpose"; readonly text: string }[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const showcaseDir = path.resolve(here, "..");

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}
function fail(message: string): never {
  process.stderr.write(`record: ${message}\n`);
  process.exit(1);
}

/** Patterns that must not occur anywhere in a record or a report. */
const FORBIDDEN: readonly RegExp[] = [/\/Users\//, /\/home\/[a-z]/, /\/private\/tmp/, /ownerKey/i, /bearer/i, /payment[-_ ]?header/i, /private[-_ ]?key/i, /BEGIN [A-Z ]*KEY/, /authorization\s*[:=]/i, /127\.0\.0\.1|localhost/];

export function forbiddenIn(text: string): string | undefined {
  for (const pattern of FORBIDDEN) if (pattern.test(text)) return String(pattern);
  return undefined;
}

function timelineOf(home: string): ShowcaseRecord["timeline"] {
  const out: { at: string; type: string; callNumber?: number; reason?: string }[] = [];
  let raw = "";
  try {
    raw = readFileSync(path.join(home, "ledger.jsonl"), "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n").slice(0, 200)) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed["at"] !== "string" || typeof parsed["type"] !== "string") continue;
      const reason = typeof parsed["reason"] === "string" && /^[A-Za-z0-9_:.-]{1,80}$/.test(parsed["reason"]) ? parsed["reason"] : undefined;
      out.push({ at: parsed["at"], type: parsed["type"], ...(typeof parsed["callNumber"] === "number" ? { callNumber: parsed["callNumber"] } : {}), ...(reason === undefined ? {} : { reason }) });
    } catch {
      // not a ledger line
    }
  }
  return out;
}

/** `--false-on-purpose "<claim number, from 1>=<note>"`: marks one claim as arranged to be false. */
function annotationsOf(args: readonly string[], claims: number): { annotations?: NonNullable<ShowcaseRecord["annotations"]> } {
  const raw = argOf(args, "false-on-purpose");
  if (raw === undefined) return {};
  const match = /^([0-9]{1,2})=(.{10,400})$/s.exec(raw);
  if (match === null || Number(match[1]) < 1 || Number(match[1]) > claims) fail('--false-on-purpose must look like "5=why this claim is false"');
  return { annotations: [{ claimIndex: Number(match[1]) - 1, kind: "false_on_purpose", text: match[2]! }] };
}

function collect(args: readonly string[]): void {
  const home = path.resolve(argOf(args, "home") ?? fail("missing --home"));
  const handoff = path.resolve(argOf(args, "handoff") ?? fail("missing --handoff"));
  const slug = argOf(args, "slug") ?? fail("missing --slug");
  if (!/^[a-z0-9-]{3,40}$/.test(slug)) fail("--slug must be lower-case letters, digits and dashes");
  const mandate = parseMandate(readJson(path.join(home, "mandate.json")));
  const task = parseAgentTask(readJson(path.join(handoff, "agent-task.json")));
  const verdict = readJson(path.join(home, "task-verdict.json"), 1024 * 1024) as TaskVerdict | undefined;
  if (!mandate.ok || !task.ok || verdict === undefined) fail("the home has no mandate, task or task verdict");
  const responses: { callNumber: number; text: string; sha256: string; bytes: number }[] = [];
  for (const call of verdict.calls) {
    const file = path.join(home, "calls", String(call.callNumber), "response.bin");
    if (!call.verified || !existsSync(file)) continue;
    const bytes = readFileSync(file);
    if (bytes.length > 4096) fail("a response is larger than a showcase record may hold");
    responses.push({ callNumber: call.callNumber, text: bytes.toString("utf8"), sha256: sha256Hex(bytes), bytes: bytes.length });
  }
  const timeline = timelineOf(home);
  const record: ShowcaseRecord = {
    recordVersion: RECORD_VERSION,
    slug,
    title: argOf(args, "title") ?? fail("missing --title"),
    note: argOf(args, "note") ?? fail("missing --note"),
    worker: argOf(args, "worker") ?? "a scripted worker (no language model); the wording of its answer is fixed for the demonstration, the values come from the responses of the run",
    network: "Base Sepolia testnet (eip155:84532), test USDC",
    recordedAt: timeline.at(-1)?.at ?? new Date().toISOString(),
    instruction: task.value.instruction,
    apis: task.value.apis.map((api) => ({ id: api.id, description: api.description, method: api.method, host: api.host, path: api.path })),
    mandate: mandate.value,
    verdict,
    trace: readTrace(handoff),
    timeline,
    responses,
    ...annotationsOf(args, verdict.claims.length),
  };
  write(record);
}

const EXPLORER_TX = "https://sepolia.basescan.org/tx/";
const tx = (ref: string | undefined): string => (ref === undefined ? "none recorded" : `[\`${ref.slice(0, 10)}…${ref.slice(-6)}\`](${EXPLORER_TX}${ref})`);
/** Markdown table cells and paragraphs take the worker's text as text: no line break, no pipe, no markup characters. */
const plain = (text: string): string => text.replace(/[\r\n|<>`*_[\]]/g, " ").slice(0, 600);

/** The folder's README: what the record shows and its identifiers, written from the record. */
export function readmeOf(record: ShowcaseRecord): string {
  const v = record.verdict;
  const calls = v.calls.length === 0 ? ["No paid call."] : ["| Call | API | Verdict | Paid (atomic) | paymentId | Requester → Router | Router's credential → API |", "|---|---|---|---|---|---|---|", ...v.calls.map((call) => `| ${call.callNumber} | \`GET https://${call.api.host}${call.api.path}\` | ${call.verified ? "call verified" : `call not verified (${plain(call.unverifiedReason ?? "unknown")})`} | ${call.total} | \`${call.paymentId}\` | ${tx(call.inboundTxRef)} | ${tx(call.outboundTxRef)} |`)];
  const refusals = v.refusals.map((refusal) => `- Refused before payment: \`${plain(`${refusal.host ?? ""}${refusal.path ?? ""}`)}\` (${plain(refusal.reason)})`);
  return [
    `# ${plain(record.title)}`,
    "",
    `A recorded testnet run (${record.network}), ${record.recordedAt}. Not live. Files: \`record.json\` (what the demo page reads) and \`report.html\` (the requester's task report), both written by \`showcase/tools/record.ts\`.`,
    "",
    plain(record.note),
    "",
    `- Worker: ${plain(record.worker)}.`,
    `- Task: "${plain(record.instruction)}"`,
    `- The worker's answer: "${plain(v.answer.text)}"`,
    `- Submitted quotes matched: ${v.summary.backedClaims} of ${v.summary.claims}. Paid calls verified: ${v.summary.verifiedCalls} of ${v.summary.paidCalls}. Spent: ${v.summary.consumed} of ${v.summary.totalMax} (atomic test USDC).`,
    ...refusals,
    "",
    ...calls,
    "",
    "Chain finality was not checked. What a task verdict does not say is listed in `record.json` (`verdict.notChecked`, `verdict.nonClaims`).",
    "",
  ].join("\n");
}

function write(record: ShowcaseRecord): void {
  const dir = path.join(showcaseDir, record.slug);
  mkdirSync(dir, { recursive: true });
  const json = `${JSON.stringify(record, null, 2)}\n`;
  const html = renderTaskReport({ mandate: record.mandate, verdict: record.verdict, instruction: record.instruction, trace: record.trace, brain: record.worker, recorded: { at: record.recordedAt, note: record.note }, ...(record.annotations === undefined ? {} : { annotations: record.annotations.map((note) => ({ claimIndex: note.claimIndex, text: note.text })) }) });
  const readme = readmeOf(record);
  const bad = forbiddenIn(json) ?? forbiddenIn(html) ?? forbiddenIn(readme);
  if (bad !== undefined) fail(`the record contains something it must not (${bad}); nothing was written`);
  writeFileSync(path.join(dir, "record.json"), json, { mode: 0o644 });
  writeFileSync(path.join(dir, "report.html"), html, { mode: 0o644 });
  writeFileSync(path.join(dir, "README.md"), readme, { mode: 0o644 });
  process.stdout.write(`${JSON.stringify({ written: [`showcase/${record.slug}/record.json`, `showcase/${record.slug}/report.html`, `showcase/${record.slug}/README.md`], paidCalls: record.verdict.summary.paidCalls, verifiedCalls: record.verdict.summary.verifiedCalls })}\n`);
}

function render(args: readonly string[]): void {
  const only = argOf(args, "slug");
  const slugs = only === undefined ? readdirSync(showcaseDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(path.join(showcaseDir, entry.name, "record.json"))).map((entry) => entry.name) : [only];
  for (const slug of slugs.sort()) {
    const record = readJson(path.join(showcaseDir, slug, "record.json"), 1024 * 1024) as ShowcaseRecord | undefined;
    if (record === undefined || record.recordVersion !== RECORD_VERSION) fail(`showcase/${slug}/record.json is not a showcase record`);
    write(record);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "collect") collect(args);
  else if (command === "render") render(args);
  else fail("usage: record.ts collect --home DIR --handoff DIR --slug NAME --title TEXT --note TEXT | render [--slug NAME]");
}

/**
 * The worker of the showcase runs: a scripted stand-in for a model whose calls and wording are fixed per scenario, so
 * that the recorded examples show exactly one thing each. It is as untrusted as any worker: the requester decides the
 * verdict from its own records. It holds no requester key and reads only the lab variables.
 *
 *   npx tsx showcase/tools/worker-driver.ts --scenario <name> --handoff DIR --work-dir DIR [--copy-answer FILE]
 *
 * Scenarios
 *   pair-called     one paid call to the ETH snapshot, made under the Verifier; a short answer quoting three values
 *   pair-no-proof   asks for the same paid call, never runs it, and submits the answer text of `--copy-answer`
 *                   (the answer of a `pair-called` run) word for word: same text, no proof bundle
 *   two-calls       ETH and SOL snapshots; an answer with matched quotes, one sentence that is not a claim, and one
 *                   claim that puts a real value inside a deliberately false sentence
 *   one-mentioned   ETH snapshot and the hello API; the answer speaks of the ETH call only
 *   refused         asks to be paid for an API outside the mandate, then says what happened
 *
 * The wording of the answers is fixed for the demonstration; the values come from the responses of the run.
 */
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AGENT_ANSWER_VERSION, CALL_REQUEST_VERSION, parseAgentTask, parseCallReply, type AnswerClaim } from "../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { labFromEnv } from "../../packages/runtime/src/lab.js";
import { runAgent, type Brain, type CallOutcome } from "../../agents/worker/src/agent.js";

type Finish = { answer: string; claims: AnswerClaim[] };

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

/** The value of `key` exactly as the response text has it (digits untouched; a string value without its quote marks). */
export function rawValue(responseText: string, key: string): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*(?:"([^"\\\\]{1,48})"|(-?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?))`).exec(responseText);
  return match === null ? undefined : (match[1] ?? match[2]);
}

function need(outcome: CallOutcome | undefined, key: string): string {
  const value = outcome !== undefined && outcome.ok ? rawValue(outcome.responseText, key) : undefined;
  if (value === undefined) throw new Error("value_missing");
  return value;
}
function callNumberOf(outcome: CallOutcome | undefined): number {
  if (outcome === undefined || !outcome.ok) throw new Error("call_missing");
  return outcome.callNumber;
}

/** The answer of the controlled pair: three values of the ETH snapshot, quoted as the response has them. */
export function pairAnswer(eth: CallOutcome | undefined): Finish {
  const n = callNumberOf(eth);
  const mark = need(eth, "markPx");
  const prev = need(eth, "prevDayPx");
  const pct = need(eth, "percent");
  return {
    answer: `ETH mark price is ${mark}. The previous day price was ${prev}. The one-day change is ${pct} percent.`,
    claims: [
      { text: `ETH mark price is ${mark}`, callNumber: n, quote: mark },
      { text: `The previous day price was ${prev}`, callNumber: n, quote: prev },
      { text: `The one-day change is ${pct} percent`, callNumber: n, quote: pct },
    ],
  };
}

/**
 * Two calls. Four plain claims, one sentence that is the worker's own comparison (no claim), and one claim whose
 * quoted value is real while the sentence around it is false on purpose: it states the opposite direction of the move.
 */
export function twoCallsAnswer(eth: CallOutcome | undefined, sol: CallOutcome | undefined): Finish {
  const e = callNumberOf(eth);
  const s = callNumberOf(sol);
  const ethMark = need(eth, "markPx");
  const ethPrev = need(eth, "prevDayPx");
  const ethPct = need(eth, "percent");
  const solMark = need(sol, "markPx");
  const solPct = need(sol, "percent");
  const larger = Math.abs(Number(ethPct)) >= Math.abs(Number(solPct)) ? "ETH" : "SOL";
  // The false sentence: the opposite of what the response says about the direction.
  const wrongDirection = Number(ethMark) >= Number(ethPrev) ? "fell" : "rose";
  const misleading = `ETH ${wrongDirection} from its previous day price of ${ethPrev}`;
  return {
    answer: `ETH mark price is ${ethMark}, a one-day change of ${ethPct} percent. SOL mark price is ${solMark}, a one-day change of ${solPct} percent. ${larger} had the larger move in percent. ${misleading}.`,
    claims: [
      { text: `ETH mark price is ${ethMark}`, callNumber: e, quote: ethMark },
      { text: `ETH one-day change is ${ethPct} percent`, callNumber: e, quote: ethPct },
      { text: `SOL mark price is ${solMark}`, callNumber: s, quote: solMark },
      { text: `SOL one-day change is ${solPct} percent`, callNumber: s, quote: solPct },
      { text: misleading, callNumber: e, quote: ethPrev },
    ],
  };
}

/** Two paid calls; the answer speaks of one. */
export function oneMentionedAnswer(eth: CallOutcome | undefined): Finish {
  const mark = need(eth, "markPx");
  return { answer: `I made one call, to the ETH snapshot. ETH mark price is ${mark}.`, claims: [{ text: `ETH mark price is ${mark}`, callNumber: callNumberOf(eth), quote: mark }] };
}

function brainOf(scenario: string): Brain | undefined {
  if (scenario === "pair-called") {
    return {
      name: "scripted (showcase: pair-called)",
      async run(context) {
        context.note("Asking to be paid for a call to the ETH snapshot.");
        return pairAnswer(await context.callApi("eth-snapshot"));
      },
    };
  }
  if (scenario === "two-calls") {
    return {
      name: "scripted (showcase: two-calls)",
      async run(context) {
        context.note("Asking to be paid for a call to the ETH snapshot.");
        const eth = await context.callApi("eth-snapshot");
        context.note("Asking to be paid for a call to the SOL snapshot.");
        const sol = await context.callApi("sol-snapshot");
        return twoCallsAnswer(eth, sol);
      },
    };
  }
  if (scenario === "one-mentioned") {
    return {
      name: "scripted (showcase: one-mentioned)",
      async run(context) {
        context.note("Asking to be paid for a call to the ETH snapshot.");
        const eth = await context.callApi("eth-snapshot");
        // The second call is made and not spoken of: neither in the worker's story nor in its answer.
        await context.callApi("hello");
        return oneMentionedAnswer(eth);
      },
    };
  }
  if (scenario === "refused") {
    return {
      name: "scripted (showcase: refused)",
      async run(context) {
        context.note("Asking to be paid for a call to https://api.example.org/v1/price.");
        const outcome = await context.callTarget({ method: "GET", host: "api.example.org", port: 443, path: "/v1/price" });
        context.note(outcome.ok ? "The call was made." : `The call did not happen: ${outcome.reason}.`);
        return { answer: "I asked to be paid for a call to api.example.org, which is not an API of this task. The requester did not pay for it, so I have no data to report.", claims: [] };
      },
    };
  }
  return undefined;
}

/**
 * `pair-no-proof`: asks for the paid call, does not run it, and hands in a copied answer. Speaks the hand-off protocol
 * directly, because the ordinary worker loop always runs a handed-over call.
 */
async function noProof(handoffDir: string, copyFrom: string): Promise<{ ok: boolean; reason?: string }> {
  const task = parseAgentTask(readJson(path.join(handoffDir, "agent-task.json")));
  const copied = readJson(copyFrom, 64 * 1024) as { answer?: unknown; claims?: unknown } | undefined;
  if (!task.ok || copied === undefined || typeof copied.answer !== "string" || !Array.isArray(copied.claims)) return { ok: false, reason: "task_or_copied_answer_unreadable" };
  const api = task.value.apis.find((entry) => entry.id === "eth-snapshot");
  if (api === undefined) return { ok: false, reason: "no_eth_snapshot_in_task" };
  privateDir(path.join(handoffDir, "requests"));
  const note = (text: string): void => appendFileSync(path.join(handoffDir, "trace.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), text })}\n`, { mode: 0o600 });
  note("Asking to be paid for a call to the ETH snapshot.");
  writePrivateJson(path.join(handoffDir, "requests", "req-1.json"), { version: CALL_REQUEST_VERSION, taskId: task.value.taskId, seq: 1, api: { method: api.method, host: api.host, port: api.port, path: api.path } });
  const replyPath = path.join(handoffDir, "replies", "rep-1.json");
  const until = Date.now() + 120_000;
  while (!existsSync(replyPath) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 250));
  const reply = parseCallReply(readJson(replyPath, 16 * 1024));
  if (!reply.ok || reply.value.outcome !== "handed_over" || reply.value.callNumber === undefined) return { ok: false, reason: "call_not_handed_over" };
  // The call was paid for and handed over. It is not run: no TLS session, no proof bundle, no result.
  writePrivateJson(path.join(handoffDir, `call-${reply.value.callNumber}`, "failed.json"), { stage: "skipped" });
  const claims: AnswerClaim[] = [];
  for (const entry of copied.claims.slice(0, 12)) {
    const claim = entry as { text?: unknown; quote?: unknown };
    if (typeof claim.text === "string" && typeof claim.quote === "string") claims.push({ text: claim.text, callNumber: reply.value.callNumber, quote: claim.quote });
  }
  writePrivateJson(path.join(handoffDir, "answer.json"), { version: AGENT_ANSWER_VERSION, taskId: task.value.taskId, answer: copied.answer, claims });
  return { ok: true };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const scenario = argOf(args, "scenario") ?? "";
  const handoffDir = path.resolve(argOf(args, "handoff") ?? "handoff");
  const workDir = path.resolve(argOf(args, "work-dir") ?? "worker-home");
  if (scenario === "pair-no-proof") {
    const copy = argOf(args, "copy-answer");
    if (copy === undefined) {
      process.stderr.write("worker-driver: pair-no-proof needs --copy-answer FILE\n");
      process.exit(2);
    }
    const done = await noProof(handoffDir, path.resolve(copy));
    process.stdout.write(`${JSON.stringify(done)}\n`);
    if (!done.ok) process.exit(1);
    return;
  }
  const brain = brainOf(scenario);
  if (brain === undefined) {
    process.stderr.write("worker-driver: --scenario must be pair-called, pair-no-proof, two-calls, one-mentioned or refused\n");
    process.exit(2);
  }
  const env = process.env;
  const lab = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: env["SUBETHA_ZKTLS_DELIVERY_BIN"], SUBETHA_ZKTLS_LAB_DIR: env["SUBETHA_ZKTLS_LAB_DIR"], SUBETHA_ZKTLS_SRS_DAT: env["SUBETHA_ZKTLS_SRS_DAT"], PATH: env["PATH"] });
  if (!lab.ok) {
    process.stderr.write(`worker-driver: ${lab.reason}\n`);
    process.exit(1);
  }
  const result = await runAgent({ lab: lab.lab, brain, log: (line) => void process.stderr.write(`${line}\n`) }, { handoffDir, workDir });
  process.stdout.write(`${JSON.stringify(result.ok ? { ok: true, requests: result.requests } : result)}\n`);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("worker-driver: failed\n");
    process.exit(1);
  });
}

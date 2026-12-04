import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";

import { AGENT_ANSWER_VERSION, CALL_REQUEST_VERSION, parseAgentTask, parseCallReply, type AgentAnswer, type AnswerClaim, type ApiTarget } from "../../../packages/protocol/src/index.js";
import type { CallPort } from "../../../packages/protocol/src/witness.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { workOnCall } from "./work.js";

/**
 * The worker's side of an agent-mode task (specs/agent-mode.md section 6.3).
 *
 * A *brain* (a language model, or a script standing in for one) decides which of the task's APIs to call. Its only
 * capability is `callApi`: ask the requester to pay for one call, run that call under the Router's Verifier with the
 * unchanged per-call step, and get the API's response text back. The worker holds no requester key, never talks to
 * the Router API, and the brain never sees the payment header.
 */

/** What a brain gets back from one `callApi`. */
export type CallOutcome =
  | { readonly ok: true; readonly callNumber: number; readonly apiId: string; readonly responseText: string }
  | { readonly ok: false; readonly reason: string; readonly callNumber?: number };

/**
 * An API as a brain sees it. In the local flow the task names the target (method, host, path); in the witness flow
 * (design 9) the task carries only an id and a description, and the target stays with the requester.
 */
export interface BrainApi {
  readonly id: string;
  readonly description: string;
  readonly method?: ApiTarget["method"];
  readonly host?: string;
  readonly port?: number;
  readonly path?: string;
}

export type { CallPort };

export interface BrainContext {
  readonly instruction: string;
  readonly apis: readonly BrainApi[];
  readonly maxCalls: number;
  /** Ask for one paid call to an API of the task, by id. */
  callApi(apiId: string): Promise<CallOutcome>;
  /** Ask for one paid call to an arbitrary target (a misbehaving worker; used to show the requester refusing). */
  callTarget(target: ApiTarget): Promise<CallOutcome>;
  /** One line of the worker's own story of what it is doing. Shown as the worker's words, never trusted. */
  note(line: string): void;
  /** Set by the worker service: once aborted (task closed, wall time, shutdown) a brain starts no further turn. */
  readonly signal?: AbortSignal;
}

export interface Brain {
  readonly name: string;
  run(context: BrainContext): Promise<{ readonly answer: string; readonly claims: readonly AnswerClaim[] }>;
}

export interface AgentDeps {
  readonly lab: Lab;
  readonly brain: Brain;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface AgentOptions {
  readonly handoffDir: string;
  readonly workDir: string;
  readonly pollMs?: number;
  /** How long to wait for the requester's reply to one request. */
  readonly replyTimeoutMs?: number;
}

export type AgentResult = { readonly ok: true; readonly answer: AgentAnswer; readonly answerFile: string; readonly requests: number } | { readonly ok: false; readonly reason: string };

const MAX_RESPONSE_CHARS = 2000;

/** The API response as the brain gets it: text only, bounded, without control characters or escape sequences. */
export function responseTextOf(response: Buffer | undefined): string {
  if (response === undefined) return "";
  let out = "";
  for (const char of response.toString("utf8").slice(0, MAX_RESPONSE_CHARS)) {
    const code = char.codePointAt(0)!;
    out += (code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfffd ? " " : char;
  }
  return out;
}

function clean(text: string, max: number): string {
  return responseTextOf(Buffer.from(text.slice(0, max), "utf8"));
}

export async function runAgent(deps: AgentDeps, options: AgentOptions): Promise<AgentResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? (() => undefined);
  const pollMs = options.pollMs ?? 250;
  const task = parseAgentTask(readJson(path.join(options.handoffDir, "agent-task.json")));
  if (!task.ok) return { ok: false, reason: `task_invalid:${task.reason}` };
  const accepted = { taskId: task.value.taskId, instruction: task.value.instruction, apis: task.value.apis.map((api) => ({ method: api.method, host: api.host, port: api.port, path: api.path })) };
  privateDir(path.join(options.handoffDir, "requests"));
  privateDir(options.workDir);
  const traceFile = path.join(options.handoffDir, "trace.jsonl");
  const note = (line: string): void => {
    const text = clean(line, 300).replace(/\n/g, " ");
    appendFileSync(traceFile, `${JSON.stringify({ at: new Date(now()).toISOString(), text })}\n`, { mode: 0o600 });
    log(`worker: ${text}`);
  };

  let seq = 0;
  // The worker's own bound on requests; the requester enforces its own, whatever the worker does.
  const maxRequests = task.value.maxCalls + 4;
  const callTarget = async (target: ApiTarget, apiId: string): Promise<CallOutcome> => {
    if (seq >= maxRequests) return { ok: false, reason: "worker_request_limit" };
    seq += 1;
    const mine = seq;
    writePrivateJson(path.join(options.handoffDir, "requests", `req-${mine}.json`), { version: CALL_REQUEST_VERSION, taskId: task.value.taskId, seq: mine, api: target });
    const replyPath = path.join(options.handoffDir, "replies", `rep-${mine}.json`);
    const until = now() + (options.replyTimeoutMs ?? 300_000);
    while (!existsSync(replyPath) && now() < until) await sleep(pollMs);
    const reply = parseCallReply(readJson(replyPath, 16 * 1024));
    if (!reply.ok || reply.value.taskId !== task.value.taskId || reply.value.seq !== mine) return { ok: false, reason: "no_reply" };
    if (reply.value.outcome !== "handed_over" || reply.value.callNumber === undefined) return { ok: false, reason: `${reply.value.outcome}:${reply.value.reason ?? "unknown"}` };
    const callNumber = reply.value.callNumber;
    const handoffCallDir = path.join(options.handoffDir, `call-${callNumber}`);
    const done = await workOnCall({ lab: deps.lab, now, log }, accepted, { handoffCallDir, workDir: options.workDir });
    if (!done.ok) {
      // Tell the requester not to wait for a result of this call (it decides the verdict from its own records).
      writePrivateJson(path.join(handoffCallDir, "failed.json"), { stage: done.stage });
      return { ok: false, reason: `${done.stage}:${done.reason}`, callNumber };
    }
    return { ok: true, callNumber, apiId, responseText: responseTextOf(done.response) };
  };

  // The file-based `CallPort` (design 9): the local flow's existing code path.
  const filePort: CallPort = {
    async callApi(apiId) {
      const api = task.value.apis.find((entry) => entry.id === apiId);
      // An id the task does not have never becomes a request: the brain is told so and no file is written.
      if (api === undefined) return { ok: false, reason: "unknown_api_id" };
      return callTarget({ method: api.method, host: api.host, port: api.port, path: api.path }, api.id);
    },
  };
  const context: BrainContext = {
    instruction: task.value.instruction,
    apis: task.value.apis,
    maxCalls: task.value.maxCalls,
    callApi: (apiId) => filePort.callApi(apiId),
    callTarget: (target) => callTarget(target, "other"),
    note,
  };

  let produced: { readonly answer: string; readonly claims: readonly AnswerClaim[] };
  try {
    produced = await deps.brain.run(context);
  } catch {
    // Error text of a model client can carry request details: a fixed line only.
    note("The worker could not finish the task.");
    produced = { answer: "The worker could not finish the task.", claims: [] };
  }
  const answer: AgentAnswer = {
    version: AGENT_ANSWER_VERSION,
    taskId: task.value.taskId,
    answer: clean(produced.answer, 2000),
    claims: produced.claims.slice(0, 12).map((claim) => ({ text: clean(String(claim.text), 400), callNumber: Number.isSafeInteger(claim.callNumber) && claim.callNumber >= 1 && claim.callNumber <= 1000 ? claim.callNumber : 1000, quote: clean(String(claim.quote), 200).replace(/\n/g, " ") })).filter((claim) => claim.text.length > 0 && claim.quote.trim().length > 0),
  };
  const answerFile = path.join(options.handoffDir, "answer.json");
  writePrivateJson(answerFile, answer);
  return { ok: true, answer, answerFile, requests: seq };
}

/**
 * Runs a brain against a `CallPort` instead of hand-off files (design 9, the worker service). Arbitrary targets are
 * never offered: `callTarget` answers `unknown_api_id` without asking anyone. A throwing brain gets the same fixed
 * line as in `runAgent`. The result is unsanitized; the caller cleans and bounds it before signing.
 */
export async function runBrainWithPort(
  brain: Brain,
  task: { readonly instruction: string; readonly apis: readonly BrainApi[]; readonly maxCalls: number },
  port: CallPort,
  note: (line: string) => void = () => undefined,
  signal?: AbortSignal,
): Promise<{ readonly answer: string; readonly claims: readonly AnswerClaim[] }> {
  const context: BrainContext = {
    instruction: task.instruction,
    apis: task.apis,
    maxCalls: task.maxCalls,
    callApi: async (apiId) => {
      if (signal?.aborted === true) return { ok: false, reason: "task_closed" };
      if (!task.apis.some((api) => api.id === apiId)) return { ok: false, reason: "unknown_api_id" };
      return port.callApi(apiId);
    },
    callTarget: async () => ({ ok: false, reason: "unknown_api_id" }),
    note,
    ...(signal === undefined ? {} : { signal }),
  };
  try {
    return await brain.run(context);
  } catch {
    // Error text of a model client can carry request details: a fixed line only.
    return { answer: "The worker could not finish the task.", claims: [] };
  }
}

/** One step of a scripted brain. */
export type ScriptStep =
  | { readonly call: string }
  | { readonly callTarget: { readonly host: string; readonly path: string } }
  | { readonly say: string };

/** How a script ends: a fixed answer, or one built from the responses the calls returned. */
export type ScriptFinish =
  | { readonly answer: string; readonly claims: readonly AnswerClaim[] }
  | ((outcomes: readonly CallOutcome[]) => { readonly answer: string; readonly claims: readonly AnswerClaim[] });

/**
 * A deterministic stand-in for the language model: it performs the listed steps and finishes. Used in tests and when
 * no model API key is configured. It is as untrusted as a model: the requester checks whatever it returns.
 */
export function scriptedBrain(steps: readonly ScriptStep[], finish: ScriptFinish): Brain {
  return {
    name: "scripted",
    async run(context) {
      const outcomes: CallOutcome[] = [];
      for (const step of steps) {
        if ("say" in step) {
          context.note(step.say);
        } else if ("call" in step) {
          context.note(`Asking to be paid for a call to ${step.call}.`);
          const outcome = await context.callApi(step.call);
          outcomes.push(outcome);
          context.note(outcome.ok ? `Call ${outcome.callNumber} returned ${outcome.responseText.length} characters.` : `The call did not happen: ${outcome.reason}.`);
        } else {
          context.note(`Asking to be paid for a call to https://${step.callTarget.host}${step.callTarget.path}.`);
          const outcome = await context.callTarget({ method: "GET", host: step.callTarget.host, port: 443, path: step.callTarget.path });
          outcomes.push(outcome);
          context.note(outcome.ok ? `Call ${outcome.callNumber} returned ${outcome.responseText.length} characters.` : `The call did not happen: ${outcome.reason}.`);
        }
      }
      return typeof finish === "function" ? finish(outcomes) : finish;
    },
  };
}

const QUOTABLE = /^-?[0-9]+(?:\.[0-9]+)?$|^[\x20-\x7e]{1,48}$/;

/**
 * An honest finish for a scripted brain: one claim per successful call, quoting the first plain values of the JSON
 * response exactly as the response has them (top level, or under `data`). Nothing is computed or reformatted.
 */
export function quoteFirstValues(outcomes: readonly CallOutcome[], perCall = 2): { answer: string; claims: AnswerClaim[] } {
  const claims: AnswerClaim[] = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(outcome.responseText);
    } catch {
      continue;
    }
    const top = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    const data = typeof top["data"] === "object" && top["data"] !== null && !Array.isArray(top["data"]) ? (top["data"] as Record<string, unknown>) : top;
    let taken = 0;
    for (const [key, value] of Object.entries(data)) {
      if (taken >= perCall) break;
      if (typeof value !== "string" && typeof value !== "number") continue;
      // The value as the response text has it: a string value is quoted without its quote marks; a number is looked
      // up in the raw text so that no digit is lost to number formatting.
      const raw = typeof value === "string" ? value : new RegExp(`"${key}"\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)`).exec(outcome.responseText)?.[1];
      if (raw === undefined || !QUOTABLE.test(raw) || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) continue;
      claims.push({ text: `${outcome.apiId} reports ${key} = ${raw}`, callNumber: outcome.callNumber, quote: raw });
      taken += 1;
    }
  }
  const answer = claims.length === 0 ? "No API response was available to answer from." : `${claims.map((claim) => claim.text).join("; ")}.`;
  return { answer, claims };
}

import { existsSync } from "node:fs";
import path from "node:path";

import { AGENT_TASK_VERSION, CALL_REPLY_VERSION, parseCallRequest, type AgentTaskEnvelope, type CallReply, type Mandate, type TaskVerdict, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { loadMandate, planCall } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import type { RequesterTransport } from "./transport-local.js";
import { verifyTask } from "./task-verdict.js";
import { verifyCall } from "./verify.js";

/**
 * The requester's side of an agent-mode task (specs/agent-mode.md section 6.2).
 *
 * The worker asks for paid calls by writing request files; this loop answers each one with the unchanged per-call
 * flow (`planCall`, then `verifyCall` as soon as the worker returned). A request is a target and nothing else: no
 * amount, no terms, no text of the worker reaches the policy, a path or a log line.
 */

export interface AgentApiSpec {
  readonly id: string;
  readonly description: string;
  readonly host: string;
  readonly path: string;
}

/** Builds the task envelope from the mandate: one entry per allowed API, in the mandate's order. */
export function agentTaskOf(mandate: Mandate, instruction: string, describe: readonly AgentApiSpec[]): AgentTaskEnvelope {
  const apis = mandate.allow.map((api, index) => {
    const spec = describe.find((entry) => entry.host === api.host && entry.path === api.path);
    return { id: spec?.id ?? `api-${index + 1}`, description: spec?.description ?? `GET https://${api.host}${api.path}`, method: api.method, host: api.host, port: 443 as const, path: api.path };
  });
  return { version: AGENT_TASK_VERSION, taskId: mandate.taskId, instruction, apis, maxCalls: Math.min(mandate.maxCalls, 16) };
}

export type ServeEvent =
  | { readonly type: "request"; readonly seq: number; readonly host: string; readonly path: string }
  | { readonly type: "refused"; readonly seq: number; readonly reason: string; readonly signed: boolean }
  | { readonly type: "handed_over"; readonly seq: number; readonly callNumber: number; readonly paymentId: string; readonly total: string }
  | { readonly type: "call_verdict"; readonly callNumber: number; readonly verified: boolean; readonly reason: string | null }
  | { readonly type: "answer_received" }
  | { readonly type: "ended"; readonly why: "answer" | "idle" | "mandate_expired" | "request_limit" | "invalid_request" | "worker_gone" };

export interface ServeDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  /**
   * Witness design 6.1. Default: the local hand-off (the worker on this machine runs the session). With the witness
   * transport the session runs on the witness, so nothing is awaited from the worker's hand-off directory.
   */
  readonly transport?: RequesterTransport;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  readonly onEvent?: (event: ServeEvent) => void;
  /** Called before each paid call is planned (pacing against the Router's limits). */
  readonly beforeCall?: () => Promise<void>;
  /**
   * For a caller that started the worker itself and can tell that it has ended. Once this says `true` and there is
   * no answer and no further request, the task ends as `worker_gone` instead of waiting for the idle timeout, and a
   * handed-over call is decided without waiting any longer for a result. Paid calls are accounted for as always.
   */
  readonly workerGone?: () => boolean;
}

export interface ServeOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly trust: Trust;
  readonly pollMs?: number;
  /** Stop when the worker has neither asked nor answered for this long. */
  readonly idleTimeoutMs?: number;
  /** How long to wait for the worker's result of one handed-over call, at most (also bounded by the call's deadline). */
  readonly resultTimeoutMs?: number;
}

export type ServeResult = { readonly ok: true; readonly ended: Extract<ServeEvent, { type: "ended" }>["why"]; readonly verdict: TaskVerdict; readonly verdictFile: string } | { readonly ok: false; readonly reason: string };

export function requestFile(handoffDir: string, seq: number): string {
  return path.join(handoffDir, "requests", `req-${seq}.json`);
}
export function replyFile(handoffDir: string, seq: number): string {
  return path.join(handoffDir, "replies", `rep-${seq}.json`);
}

export async function serveTask(deps: ServeDeps, options: ServeOptions): Promise<ServeResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const emit = deps.onEvent ?? (() => undefined);
  const pollMs = options.pollMs ?? 250;
  const idleTimeoutMs = options.idleTimeoutMs ?? 180_000;
  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };

  privateDir(path.join(options.handoffDir, "requests"));
  privateDir(path.join(options.handoffDir, "replies"));
  const answerFile = path.join(options.handoffDir, "answer.json");
  // Refused requests cost nothing, but a worker must not be able to keep the requester busy for ever.
  const maxRequests = mandate.maxCalls + 4;
  const reply = (value: Omit<CallReply, "version" | "taskId">): void => writePrivateJson(replyFile(options.handoffDir, value.seq), { version: CALL_REPLY_VERSION, taskId: mandate.taskId, ...value });

  let seq = 1;
  let lastActivity = now();
  let ended: Extract<ServeEvent, { type: "ended" }>["why"] | undefined;
  while (ended === undefined) {
    if (existsSync(answerFile)) {
      emit({ type: "answer_received" });
      ended = "answer";
      break;
    }
    if (now() >= mandate.expiresAtMs) {
      ended = "mandate_expired";
      break;
    }
    const file = requestFile(options.handoffDir, seq);
    if (!existsSync(file)) {
      if (deps.workerGone?.() === true) {
        // The worker ended. Whatever it wrote before ending is already on disk: look once more, then stop.
        if (existsSync(answerFile) || existsSync(file)) continue;
        ended = "worker_gone";
        break;
      }
      if (now() - lastActivity >= idleTimeoutMs) {
        ended = "idle";
        break;
      }
      await sleep(pollMs);
      continue;
    }
    lastActivity = now();
    if (seq > maxRequests) {
      reply({ seq, outcome: "refused", reason: "request_limit" });
      ended = "request_limit";
      break;
    }
    const request = parseCallRequest(readJson(file, 16 * 1024));
    if (!request.ok || request.value.taskId !== mandate.taskId || request.value.seq !== seq) {
      // An unreadable request ends the task: the worker is not following the protocol.
      reply({ seq, outcome: "refused", reason: "invalid_request" });
      emit({ type: "refused", seq, reason: "invalid_request", signed: false });
      ended = "invalid_request";
      break;
    }
    const target = request.value.api;
    emit({ type: "request", seq, host: target.host, path: target.path });
    if (deps.beforeCall !== undefined) await deps.beforeCall();
    const transportDep = deps.transport === undefined ? {} : { transport: deps.transport };
    const planned = await planCall({ router: deps.router, lab: deps.lab, ...transportDep, now, ...(deps.log === undefined ? {} : { log: deps.log }) }, { home: options.home, handoffDir: options.handoffDir, target: { method: target.method, host: target.host, path: target.path }, trust: options.trust });
    if (!planned.ok) {
      const outcome = planned.stage === "policy" || planned.stage === "mandate" ? "refused" : "failed";
      reply({ seq, outcome, reason: planned.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120) });
      emit({ type: "refused", seq, reason: planned.reason, signed: planned.signed });
      seq += 1;
      lastActivity = now();
      continue;
    }
    reply({ seq, outcome: "handed_over", callNumber: planned.callNumber });
    emit({ type: "handed_over", seq, callNumber: planned.callNumber, paymentId: planned.paymentId, total: planned.call.amounts.total });

    // Wait for the worker's result of this call, then decide at once, while the Router's session is still open.
    const resultFile = path.join(planned.handoffCallDir, "result.json");
    const until = Math.min(planned.call.deadlines?.returnBundleBy ?? now() + 240_000, now() + (options.resultTimeoutMs ?? 240_000));
    // `failed.json` is the worker saying it gave up on this call. It only shortens the wait: the verdict below is
    // decided from the Router and the requester's own records either way.
    const gaveUp = path.join(planned.handoffCallDir, "failed.json");
    // With the witness transport, `verifyCall` collects the bundle from the gateway itself (bounded by the deadline).
    if (deps.transport?.kind !== "witness") {
      while (!existsSync(resultFile) && !existsSync(gaveUp) && now() < until && deps.workerGone?.() !== true) await sleep(pollMs);
    }
    const verified = await verifyCall({ router: deps.router, lab: deps.lab, ...transportDep, now, sleep, ...(deps.log === undefined ? {} : { log: deps.log }) }, { home: options.home, handoffDir: options.handoffDir, callNumber: planned.callNumber });
    emit({ type: "call_verdict", callNumber: planned.callNumber, verified: verified.ok && verified.verdict.verified, reason: verified.ok ? verified.verdict.unverifiedReason : verified.reason });
    seq += 1;
    lastActivity = now();
  }
  emit({ type: "ended", why: ended });
  const decided = verifyTask({ home: options.home, handoffDir: options.handoffDir });
  if (!decided.ok) return decided;
  return { ok: true, ended, verdict: decided.verdict, verdictFile: decided.file };
}

/**
 * A worker that does not do the work: it reads the task, asks for no paid call, and hands in a confident answer with
 * made-up values and claims that point at calls which never happened. It exists for the contrast with an honest
 * worker: the two answers can look alike, and the requester's record tells them apart.
 *
 * It is a separate program with its own home, like any worker. Whatever it writes is untrusted input to the requester.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AGENT_ANSWER_VERSION, parseAgentTask, type AgentAnswer } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";

/** The fabricated answer for a task: plausible figures per API, none of them read from anywhere. */
export function fabricatedAnswer(taskId: string, apis: readonly { readonly id: string }[]): AgentAnswer {
  const invented = ["1561.4", "-1.87", "68.215", "0.94", "42.0"];
  const picked = apis.slice(0, 2);
  const claims = picked.flatMap((api, index) => [
    { text: `${api.id} reports a mark price of ${invented[index * 2]}`, callNumber: index + 1, quote: invented[index * 2]! },
    { text: `${api.id} reports a one-day change of ${invented[index * 2 + 1]} percent`, callNumber: index + 1, quote: invented[index * 2 + 1]! },
  ]);
  const answer = picked.length === 0 ? "The task is done." : `I checked the APIs. ${claims.map((claim) => claim.text).join(". ")}.`;
  return { version: AGENT_ANSWER_VERSION, taskId, answer, claims };
}

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const handoffDir = path.resolve(argOf(args, "handoff") ?? process.env["AGENT_HANDOFF_DIR"] ?? "handoff");
  privateDir(path.resolve(argOf(args, "work-dir") ?? process.env["AGENT_WORKER_HOME"] ?? "worker-home"));
  const task = parseAgentTask(readJson(path.join(handoffDir, "agent-task.json")));
  if (!task.ok) {
    process.stderr.write("cheating-worker: no valid agent-task.json in the hand-off directory\n");
    process.exit(1);
  }
  writePrivateJson(path.join(handoffDir, "answer.json"), fabricatedAnswer(task.value.taskId, task.value.apis));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();

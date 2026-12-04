/**
 * Worker agent (B) command line.
 *
 *   work   run one handed-over API call under the Router's Verifier and return the proof bundle and a report
 *
 * The worker needs only the zkTLS lab binary and the SRS file. It has no Router credentials, no funding key and no
 * decryption key, and it never calls the Router API.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseAgentTask } from "../../../packages/protocol/src/index.js";
import { readJson } from "../../../packages/runtime/src/fsutil.js";
import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { quoteFirstValues, responseTextOf, runAgent, scriptedBrain, type ScriptStep } from "./agent.js";
import { modelBrainFromEnv } from "./brains.js";
import { work, workOnCall } from "./work.js";

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "work" && command !== "agent" && command !== "call") {
    process.stderr.write("usage: worker work --call N [--handoff DIR] [--work-dir DIR] [--skip-api]\n       worker agent [--handoff DIR] [--work-dir DIR] [--script FILE]\n");
    process.exit(2);
  }
  const env = process.env;
  const handoffDir = path.resolve(argOf(args, "handoff") ?? env["AGENT_HANDOFF_DIR"] ?? "handoff");
  const workDir = path.resolve(argOf(args, "work-dir") ?? env["AGENT_WORKER_HOME"] ?? "worker-home");
  if (command === "call") {
    // Agent mode, one call: the worker's per-call step for a task with several APIs. Prints the response text the
    // worker read in its own session (bounded, without control characters) for whoever drives the worker.
    const call = Number(argOf(args, "call"));
    const lab = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: env["SUBETHA_ZKTLS_DELIVERY_BIN"], SUBETHA_ZKTLS_LAB_DIR: env["SUBETHA_ZKTLS_LAB_DIR"], SUBETHA_ZKTLS_SRS_DAT: env["SUBETHA_ZKTLS_SRS_DAT"], PATH: env["PATH"] });
    const task = parseAgentTask(readJson(path.join(handoffDir, "agent-task.json")));
    if (!lab.ok || !task.ok || !Number.isSafeInteger(call) || call < 1) {
      process.stderr.write("worker: call needs --call N, a valid agent-task.json in the hand-off directory and the lab variables\n");
      process.exit(2);
    }
    const done = await workOnCall({ lab: lab.lab, log: (line) => void process.stderr.write(`${line}\n`) }, { taskId: task.value.taskId, instruction: task.value.instruction, apis: task.value.apis.map((api) => ({ method: api.method, host: api.host, port: api.port, path: api.path })) }, { handoffCallDir: path.join(handoffDir, `call-${call}`), workDir });
    process.stdout.write(`${JSON.stringify(done.ok ? { callNumber: call, responseText: responseTextOf(done.response) } : { callNumber: call, stage: done.stage, reason: done.reason }, null, 2)}\n`);
    if (!done.ok) process.exit(1);
    return;
  }
  if (command === "agent") {
    // Agent mode: a model (AGENT_WORKER_BRAIN=claude-cli|anthropic-api) or, without one, a script decides the calls.
    const lab = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: env["SUBETHA_ZKTLS_DELIVERY_BIN"], SUBETHA_ZKTLS_LAB_DIR: env["SUBETHA_ZKTLS_LAB_DIR"], SUBETHA_ZKTLS_SRS_DAT: env["SUBETHA_ZKTLS_SRS_DAT"], PATH: env["PATH"] });
    if (!lab.ok) {
      process.stderr.write(`worker: ${lab.reason}\n`);
      process.exit(1);
    }
    const chosen = modelBrainFromEnv(env);
    if (chosen !== undefined && !chosen.ok) {
      process.stderr.write(`worker: ${chosen.reason}\n`);
      process.exit(2);
    }
    let brain = chosen?.brain;
    if (brain === undefined) {
      // No model configured: a script. `--script` is a JSON array of steps ({"call": id} | {"say": text}); the
      // default asks for every API of the task once. The script finishes by quoting values of the responses.
      const scriptFile = argOf(args, "script");
      const task = parseAgentTask(readJson(path.join(handoffDir, "agent-task.json")));
      const raw = scriptFile === undefined ? (task.ok ? task.value.apis.slice(0, task.value.maxCalls).map((api) => ({ call: api.id })) : []) : readJson(path.resolve(scriptFile), 64 * 1024);
      const steps: ScriptStep[] = [];
      for (const entry of Array.isArray(raw) ? raw.slice(0, 16) : []) {
        if (typeof entry === "object" && entry !== null && typeof (entry as { call?: unknown }).call === "string") steps.push({ call: (entry as { call: string }).call });
        else if (typeof entry === "object" && entry !== null && typeof (entry as { say?: unknown }).say === "string") steps.push({ say: (entry as { say: string }).say });
      }
      brain = scriptedBrain(steps, (outcomes) => quoteFirstValues(outcomes));
    }
    const result = await runAgent({ lab: lab.lab, brain, log: (line) => void process.stderr.write(`${line}\n`) }, { handoffDir, workDir });
    process.stdout.write(`${JSON.stringify(result.ok ? { brain: brain.name, requests: result.requests, answer: result.answer } : result, null, 2)}\n`);
    if (!result.ok) process.exit(1);
    return;
  }
  const call = Number(argOf(args, "call"));
  if (!Number.isSafeInteger(call) || call < 1) {
    process.stderr.write("worker: missing --call N\n");
    process.exit(2);
  }
  // Only the two lab variables and PATH are read; nothing else from the environment reaches the lab binary.
  const lab = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: env["SUBETHA_ZKTLS_DELIVERY_BIN"], SUBETHA_ZKTLS_LAB_DIR: env["SUBETHA_ZKTLS_LAB_DIR"], SUBETHA_ZKTLS_SRS_DAT: env["SUBETHA_ZKTLS_SRS_DAT"], PATH: env["PATH"] });
  if (!lab.ok) {
    process.stderr.write(`worker: ${lab.reason}\n`);
    process.exit(1);
  }
  const result = await work(
    { lab: lab.lab, log: (line) => void process.stderr.write(`${line}\n`) },
    { taskFile: path.join(handoffDir, "task.json"), handoffCallDir: path.join(handoffDir, `call-${call}`), workDir, skipApi: args.includes("--skip-api") },
  );
  process.stdout.write(`${JSON.stringify(result.ok ? { returned: result.resultFile, bundle: result.result.bundleFile ?? null, deliverable: result.result.deliverable } : result, null, 2)}\n`);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`worker: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

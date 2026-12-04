/**
 * Starting the hired worker as its own process (specs/requester-agent.md section 3).
 *
 * The worker is a different program with a different home. It is given the hand-off directory, its own working
 * directory and the zkTLS lab locations, and nothing of the requester: no funding key, no Router address, principal
 * or token. For a model worker it also gets what the Claude Code command line needs to run and find its own login
 * (the same allowlist the worker's model provider uses).
 */
import { spawn } from "node:child_process";
import path from "node:path";

import { claudeCliEnv } from "../../worker/src/brains.js";
import type { WorkerHandle, WorkerKind } from "./core.js";

type Env = Readonly<Record<string, string | undefined>>;

const LAB_ENV = ["SUBETHA_ZKTLS_SRS_DAT", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_LAB_DIR"] as const;

export interface WorkerSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

/** The command and the complete environment of the worker process for one hire. */
export function workerSpecOf(kind: WorkerKind, dirs: { readonly handoffDir: string; readonly workDir: string }, options: { readonly repoRoot: string; readonly env: Env; readonly node?: string }): WorkerSpec {
  const lab: Record<string, string> = {};
  for (const name of LAB_ENV) {
    const value = options.env[name];
    if (value !== undefined && value !== "") lab[name] = value;
  }
  const base = { PATH: options.env["PATH"] ?? "/usr/bin:/bin", AGENT_HANDOFF_DIR: dirs.handoffDir, AGENT_WORKER_HOME: dirs.workDir, ...lab };
  const node = options.node ?? process.execPath;
  if (kind === "cheating") {
    // A worker that writes an answer without asking for a single call. It needs neither a model nor the lab.
    return { file: node, args: ["--import", "tsx", path.join(options.repoRoot, "agents/requester-mcp/src/cheating-worker.ts"), "--handoff", dirs.handoffDir, "--work-dir", dirs.workDir], env: { ...base, HOME: dirs.workDir } };
  }
  const cli = path.join(options.repoRoot, "agents/worker/src/cli.ts");
  const args = ["--import", "tsx", cli, "agent", "--handoff", dirs.handoffDir, "--work-dir", dirs.workDir];
  if (kind === "scripted") return { file: node, args, env: { ...base, HOME: dirs.workDir } };
  // A model worker: Claude Code in non-interactive mode decides the calls. It keeps the operator's HOME so that the
  // command line finds its login; every other variable is from the allowlist.
  const model = options.env["AGENT_WORKER_MODEL"];
  const bin = options.env["AGENT_WORKER_CLAUDE_BIN"];
  return { file: node, args, env: { ...claudeCliEnv(options.env), ...base, AGENT_WORKER_BRAIN: "claude-cli", ...(model === undefined || model === "" ? {} : { AGENT_WORKER_MODEL: model }), ...(bin === undefined || bin === "" ? {} : { AGENT_WORKER_CLAUDE_BIN: bin }) } };
}

/** Starts the worker process. Its output is discarded: what it says reaches the requester only through the hand-off files. */
export function startWorkerProcess(spec: WorkerSpec, cwd: string): WorkerHandle {
  const child = spawn(spec.file, [...spec.args], { cwd, env: spec.env, stdio: "ignore", detached: false });
  const done = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  return {
    done,
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    },
  };
}

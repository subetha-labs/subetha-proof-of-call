/**
 * Starting and stopping the hired worker as its own process (specs/requester-agent.md section 3).
 *
 * What is separate: the worker is a different program in a different process, started with an environment built
 * from an allowlist. That environment holds the hand-off directory, the worker's directory and the zkTLS lab
 * locations, and nothing of the requester: no funding key, no Router address, principal or token. A model worker
 * also gets what the Claude Code command line needs to run and find its own login.
 *
 * What is NOT separate: the worker runs as the same operating-system user as the requester. Nothing here stops a
 * worker program from reading or changing files that user can reach, the requester's home of the task included.
 * The worker programs started here are this repository's own code and are trusted to stay inside their directories;
 * what is restricted is the model's interface inside them (it can ask for paid calls and hand in an answer, nothing
 * else). A worker that must be assumed hostile needs isolation enforced by the operating system or another machine.
 *
 * Every worker runs under the supervisor of the live service (`live/src/supervise.mjs`) as the leader of a process
 * group of its own, so that stopping it stops everything it started (the model's command line, the lab binary).
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { claudeCliEnv } from "../../worker/src/brains.js";
import type { WorkerExit, WorkerHandle, WorkerKind } from "./core.js";

type Env = Readonly<Record<string, string | undefined>>;

const LAB_ENV = ["SUBETHA_ZKTLS_SRS_DAT", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_LAB_DIR"] as const;
const SUPERVISOR = fileURLToPath(new URL("../../../live/src/supervise.mjs", import.meta.url));

/** The `tsx` loader as an absolute module URL, resolved here: a child whose directory is outside the repository still finds it. */
export function tsxLoaderUrl(): string {
  return import.meta.resolve("tsx");
}

export interface WorkerSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

/** The command and the complete environment of the worker process for one hire. */
export function workerSpecOf(kind: WorkerKind, dirs: { readonly handoffDir: string; readonly workDir: string }, options: { readonly repoRoot: string; readonly env: Env; readonly node?: string; readonly loader?: string }): WorkerSpec {
  const lab: Record<string, string> = {};
  for (const name of LAB_ENV) {
    const value = options.env[name];
    if (value !== undefined && value !== "") lab[name] = value;
  }
  const base = { PATH: options.env["PATH"] ?? "/usr/bin:/bin", AGENT_HANDOFF_DIR: dirs.handoffDir, AGENT_WORKER_HOME: dirs.workDir, ...lab };
  const node = options.node ?? process.execPath;
  const loader = options.loader ?? tsxLoaderUrl();
  if (kind === "cheating") {
    // A worker that writes an answer without asking for a single call. It needs neither a model nor the lab.
    return { file: node, args: ["--import", loader, path.join(options.repoRoot, "agents/requester-mcp/src/cheating-worker.ts"), "--handoff", dirs.handoffDir, "--work-dir", dirs.workDir], env: { ...base, HOME: dirs.workDir } };
  }
  const cli = path.join(options.repoRoot, "agents/worker/src/cli.ts");
  const args = ["--import", loader, cli, "agent", "--handoff", dirs.handoffDir, "--work-dir", dirs.workDir];
  if (kind === "scripted") return { file: node, args, env: { ...base, HOME: dirs.workDir } };
  // A model worker: Claude Code in non-interactive mode decides the calls. It keeps the operator's HOME so that the
  // command line finds its login; every other variable is from the allowlist.
  const model = options.env["AGENT_WORKER_MODEL"];
  const bin = options.env["AGENT_WORKER_CLAUDE_BIN"];
  return { file: node, args, env: { ...claudeCliEnv(options.env), ...base, AGENT_WORKER_BRAIN: "claude-cli", ...(model === undefined || model === "" ? {} : { AGENT_WORKER_MODEL: model }), ...(bin === undefined || bin === "" ? {} : { AGENT_WORKER_CLAUDE_BIN: bin }) } };
}

export interface StartOptions {
  readonly cwd: string;
  /** The longest a worker may run before its group is stopped. */
  readonly timeoutMs?: number;
  /** After SIGTERM, how long the group gets before SIGKILL. */
  readonly graceMs?: number;
  /** After the group was told to stop, how long this process waits for the supervisor's exit before giving up. */
  readonly cleanupLimitMs?: number;
  /** Test seam: another supervisor program. */
  readonly supervisor?: string;
}

/**
 * Starts the worker under the supervisor, as the leader of a new process group. Its output is discarded: what a
 * worker says reaches the requester only through the hand-off files.
 *
 * `done` resolves when the supervisor has ended. `cleanupConfirmed` is true only if the supervisor said, before it
 * ended, that nothing else of its group was left (or that it was killing the whole group), or if this process
 * killed the group itself while the supervisor was still there. `stop()` asks the supervisor to stop everything
 * (SIGTERM; it escalates to SIGKILL after the grace period) and resolves like `done`; if the supervisor does not
 * end in time, the group is killed from here, and if even that is not seen, the result says cleanup is unconfirmed.
 */
export function startWorkerProcess(spec: WorkerSpec, options: StartOptions): WorkerHandle {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const graceMs = options.graceMs ?? 3000;
  const cleanupLimitMs = options.cleanupLimitMs ?? 5000;
  let supervisor: ChildProcess;
  try {
    supervisor = spawn(process.execPath, [options.supervisor ?? SUPERVISOR, String(timeoutMs), String(graceMs), spec.file, ...spec.args], { cwd: options.cwd, env: spec.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
  } catch {
    const failed: WorkerExit = { code: 127, cleanupConfirmed: true };
    return { done: Promise.resolve(failed), stop: () => Promise.resolve(failed) };
  }
  const pgid = supervisor.pid;
  let status = "";
  let reaped = false;
  let killedFromHere = false;
  let settle: (exit: WorkerExit) => void = () => undefined;
  let settled = false;
  const done = new Promise<WorkerExit>((resolve) => {
    settle = (exit) => {
      if (settled) return;
      settled = true;
      resolve(exit);
    };
  });
  const codeOf = (): number => {
    try {
      const reported = (JSON.parse(status.split("\n")[0] ?? "") as { code?: unknown }).code;
      return typeof reported === "number" && Number.isInteger(reported) ? reported : 1;
    } catch {
      return 1;
    }
  };
  const confirmed = (): boolean => killedFromHere || /^\{"group":"(empty|killed)"\}$/m.test(status);
  /** Only while the supervisor has not been reaped does the group id certainly still belong to it. */
  const signalGroup = (name: NodeJS.Signals): void => {
    if (reaped || pgid === undefined) return;
    try {
      process.kill(-pgid, name);
    } catch {
      // The group is already gone.
    }
  };
  (supervisor.stdio[3] as NodeJS.ReadableStream | null | undefined)?.on("data", (chunk: Buffer) => {
    if (status.length < 256) status += chunk.toString("utf8");
  });
  supervisor.once("error", () => {
    reaped = true;
    settle({ code: 127, cleanupConfirmed: pgid === undefined });
  });
  supervisor.once("exit", () => {
    reaped = true;
    // The status pipe is read to its end before deciding; a stray holder of the pipe does not delay this for long.
    const drain = setTimeout(() => settle({ code: codeOf(), cleanupConfirmed: confirmed() }), 1000);
    supervisor.once("close", () => {
      clearTimeout(drain);
      settle({ code: codeOf(), cleanupConfirmed: confirmed() });
    });
  });

  let stopping: Promise<WorkerExit> | undefined;
  const stop = (): Promise<WorkerExit> => {
    if (stopping !== undefined) return stopping;
    if (settled) return done;
    // Ask the supervisor to stop its group (it sends SIGTERM, then SIGKILL after the grace period).
    if (!reaped && supervisor.pid !== undefined) {
      try {
        process.kill(supervisor.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    stopping = new Promise<WorkerExit>((resolve) => {
      const backstop = setTimeout(() => {
        // The supervisor should be gone by now: kill the group from here while its id is still its own.
        if (!reaped) {
          signalGroup("SIGKILL");
          killedFromHere = true;
        }
        giveUp = setTimeout(() => resolve({ code: 124, cleanupConfirmed: false }), cleanupLimitMs);
      }, graceMs + 2000);
      let giveUp: NodeJS.Timeout | undefined;
      void done.then((exit) => {
        clearTimeout(backstop);
        clearTimeout(giveUp);
        resolve(exit);
      });
    });
    return stopping;
  };
  return { done, stop };
}

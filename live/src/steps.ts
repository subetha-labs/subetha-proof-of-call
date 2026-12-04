/**
 * The steps of one run, as the service sees them. The real implementation starts the SAME command-line tools the
 * demo launcher starts (`agents/requester/src/cli.ts`, `agents/worker/src/cli.ts`), each in its own process:
 * the requester process gets the Router credentials and the funding key, the worker process gets only the lab
 * variables. The service itself never calls the Router and never signs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface RunDirs {
  readonly root: string;
  readonly requesterHome: string;
  readonly workerHome: string;
  readonly handoffDir: string;
}

export interface ApiTargetText {
  readonly method: string;
  readonly host: string;
  readonly path: string;
}

export interface MandateInput {
  readonly taskId: string;
  readonly profileId: string;
  readonly api: ApiTargetText;
  readonly network: string;
  readonly asset: string;
  readonly upstreamPayTo: string;
  readonly upstreamMax: string;
  readonly perCallMax: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly ttlSeconds: number;
}

/** `ok` is the tool's exit status (0 = ok); `json` is what it printed on stdout, parsed, or undefined. */
export interface StepResult {
  readonly ok: boolean;
  readonly json?: unknown;
}

export interface Steps {
  mandate(dirs: RunDirs, input: MandateInput): Promise<StepResult>;
  task(dirs: RunDirs, instruction: string): Promise<StepResult>;
  /**
   * `target` undefined = the API named in the mandate. `offline: true` runs the step with no funding key, no Router
   * credential and an unreachable Router address: used for the call that must be refused by the mandate check alone,
   * so that it cannot pay or reach anything even if that check were wrong.
   */
  planCall(dirs: RunDirs, trust: string, target?: ApiTargetText, options?: { readonly offline?: boolean }): Promise<StepResult>;
  work(dirs: RunDirs, call: number, skipApi: boolean): Promise<StepResult>;
  verify(dirs: RunDirs, call: number): Promise<StepResult>;
  ledger(dirs: RunDirs): Promise<StepResult>;
  report(dirs: RunDirs, outFile: string): Promise<StepResult>;
}

type Env = Readonly<Record<string, string | undefined>>;

/** What the requester process may see. */
const REQUESTER_ENV = ["SUBETHA_ROUTER_DIR", "SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_TOKEN", "SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ZKTLS_SRS_DAT", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_LAB_DIR"] as const;
/** What the worker process may see: the lab variables only. No Router credential, no funding key. */
const WORKER_ENV = ["SUBETHA_ZKTLS_SRS_DAT", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_LAB_DIR"] as const;

function pick(env: Env, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

export function requesterEnvOf(env: Env, dirs: RunDirs): Record<string, string> {
  return { PATH: env["PATH"] ?? "/usr/bin:/bin", HOME: dirs.root, ...pick(env, REQUESTER_ENV), AGENT_REQUESTER_HOME: dirs.requesterHome, AGENT_HANDOFF_DIR: dirs.handoffDir };
}
/**
 * The requester's environment for a call that must be refused before any I/O: the Router checkout (code only) and the
 * lab locations stay, the funding key is absent, and the Router address is the discard port with placeholder
 * credentials. A process started with this cannot sign a payment and cannot reach a Router.
 */
export function offlineRequesterEnvOf(env: Env, dirs: RunDirs): Record<string, string> {
  const full = requesterEnvOf(env, dirs);
  delete full["SUBETHA_PAYER_PRIVATE_KEY"];
  return { ...full, SUBETHA_ROUTER_URL: "http://127.0.0.1:9", SUBETHA_ROUTER_PRINCIPAL: "offline", SUBETHA_ROUTER_TOKEN: "offline" };
}
export function workerEnvOf(env: Env, dirs: RunDirs): Record<string, string> {
  return { PATH: env["PATH"] ?? "/usr/bin:/bin", HOME: dirs.root, ...pick(env, WORKER_ENV), AGENT_WORKER_HOME: dirs.workerHome, AGENT_HANDOFF_DIR: dirs.handoffDir };
}

export type Exec = (file: string, args: readonly string[], options: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number; readonly killGraceMs?: number }) => Promise<{ readonly code: number; readonly stdout: string }>;

const MAX_STDOUT = 4 * 1024 * 1024;
/** After SIGTERM, how long the process group gets before SIGKILL. */
export const KILL_GRACE_MS = 3000;
/** After the tool itself exited, how long its output pipe may stay open (held by something it started). */
const DRAIN_MS = 1000;

/** True while any process of the group exists (EPERM = it exists and is not ours to signal). */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Stops a whole process group: SIGTERM, SIGKILL after `graceMs`, and resolves only when nothing of it is left. */
export function stopGroup(pgid: number, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!groupAlive(pgid)) return resolve();
    signalGroup(pgid, "SIGTERM");
    const kill = setTimeout(() => signalGroup(pgid, "SIGKILL"), graceMs);
    const poll = setInterval(() => {
      if (groupAlive(pgid)) return;
      clearTimeout(kill);
      clearInterval(poll);
      resolve();
    }, 25);
  });
}

/**
 * Runs one tool in its own process group. stderr is dropped: it is for a person at a terminal and may name local
 * paths. On timeout (or too much output) the WHOLE group is stopped — the tool and anything it started, such as the
 * native prover — and the promise resolves only when the group is gone, so the next step or run never overlaps an
 * orphan. The same sweep runs after a normal exit if the tool left something behind.
 */
export const nodeExec: Exec = (file, args, options) =>
  new Promise((resolve) => {
    const grace = options.killGraceMs ?? KILL_GRACE_MS;
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch {
      resolve({ code: 1, stdout: "" });
      return;
    }
    const pgid = child.pid;
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain !== undefined) clearTimeout(drain);
      const stdout = aborted ? "" : Buffer.concat(chunks).toString("utf8");
      // Whatever the tool started must be gone before the caller goes on.
      void (pgid === undefined ? Promise.resolve() : stopGroup(pgid, grace)).then(() => resolve({ code, stdout }));
    };
    const abort = (): void => {
      if (aborted || settled) return;
      aborted = true;
      chunks.length = 0;
      // 124: the conventional "timed out" status.
      finish(124);
    };
    const timer = setTimeout(abort, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_STDOUT) return abort();
      chunks.push(chunk);
    });
    child.on("error", () => finish(1));
    child.on("exit", (code) => {
      // Normally `close` follows at once. If something the tool started still holds the pipe, do not wait for it.
      drain = setTimeout(() => finish(code ?? 1), DRAIN_MS);
      child.once("close", () => finish(code ?? 1));
    });
  });

function parse(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

const apiText = (api: ApiTargetText): string => `${api.method}:${api.host}${api.path}`;

/** The steps as child processes of the repository's own tools. */
export function cliSteps(options: { readonly repoRoot: string; readonly env: Env; readonly timeoutMs: number; readonly exec?: Exec }): Steps {
  const exec = options.exec ?? nodeExec;
  const requesterCli = path.join(options.repoRoot, "agents/requester/src/cli.ts");
  const workerCli = path.join(options.repoRoot, "agents/worker/src/cli.ts");
  const run = async (cli: string, env: Record<string, string>, args: readonly string[]): Promise<StepResult> => {
    const result = await exec(process.execPath, ["--import", "tsx", cli, ...args], { cwd: options.repoRoot, env, timeoutMs: options.timeoutMs });
    const json = parse(result.stdout);
    return { ok: result.code === 0, ...(json === undefined ? {} : { json }) };
  };
  const requester = (dirs: RunDirs, args: readonly string[]): Promise<StepResult> => run(requesterCli, requesterEnvOf(options.env, dirs), args);
  const worker = (dirs: RunDirs, args: readonly string[]): Promise<StepResult> => run(workerCli, workerEnvOf(options.env, dirs), args);
  return {
    mandate: (dirs, input) =>
      requester(dirs, [
        "mandate", "--task", input.taskId, "--worker", "agent-b", "--profile", input.profileId, "--api", apiText(input.api),
        "--inbound-network", input.network, "--inbound-asset", input.asset,
        "--upstream-network", input.network, "--upstream-asset", input.asset, "--upstream-pay-to", input.upstreamPayTo, "--upstream-max", input.upstreamMax,
        "--per-call-max", input.perCallMax, "--total-max", input.totalMax, "--max-calls", String(input.maxCalls), "--ttl-seconds", String(input.ttlSeconds),
      ]),
    task: (dirs, instruction) => requester(dirs, ["task", "--instruction", instruction]),
    planCall: (dirs, trust, target, planOptions) =>
      run(requesterCli, planOptions?.offline === true ? offlineRequesterEnvOf(options.env, dirs) : requesterEnvOf(options.env, dirs), ["plan-call", "--trust", trust, ...(target === undefined ? [] : ["--api", apiText(target)])]),
    work: (dirs, call, skipApi) => worker(dirs, ["work", "--call", String(call), ...(skipApi ? ["--skip-api"] : [])]),
    verify: (dirs, call) => requester(dirs, ["verify", "--call", String(call)]),
    ledger: (dirs) => requester(dirs, ["ledger"]),
    report: (dirs, outFile) => requester(dirs, ["report", "--out", outFile]),
  };
}

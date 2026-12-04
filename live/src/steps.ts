/**
 * The steps of one run, as the service sees them. The real implementation starts the SAME command-line tools the
 * demo launcher starts (`agents/requester/src/cli.ts`, `agents/worker/src/cli.ts`), each in its own process:
 * the requester process gets the Router credentials and the funding key, the worker process gets only the lab
 * variables. The service itself never calls the Router and never signs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const REQUESTER_ENV = ["SUBETHA_ROUTER_DIR", "SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_TOKEN", "SUBETHA_PAYER_PRIVATE_KEY", "SUBETHA_ZKTLS_SRS_DAT", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_LAB_DIR", "PROOF_OF_CALL_REQUESTER_ADDRESS", "PROOF_OF_CALL_ROUTER_INBOUND_RECIPIENT", "PROOF_OF_CALL_ROUTER_OUTBOUND_ADDRESS"] as const;
/** The names under which the parties' public addresses reach the requester's report (they are not secrets). */
export function partyEnvOf(parties: { readonly requester?: string; readonly routerInbound?: string; readonly routerOutbound?: string } | undefined): Record<string, string> {
  return {
    ...(parties?.requester === undefined ? {} : { PROOF_OF_CALL_REQUESTER_ADDRESS: parties.requester }),
    ...(parties?.routerInbound === undefined ? {} : { PROOF_OF_CALL_ROUTER_INBOUND_RECIPIENT: parties.routerInbound }),
    ...(parties?.routerOutbound === undefined ? {} : { PROOF_OF_CALL_ROUTER_OUTBOUND_ADDRESS: parties.routerOutbound }),
  };
}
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

export interface ExecOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly killGraceMs?: number;
  /** Called when the tool's process group could not be confirmed gone within the cleanup limit. */
  readonly onCleanupFailure?: () => void;
  /** Test seams. */
  readonly cleanupLimitMs?: number;
  readonly supervisor?: string;
  readonly signalGroup?: (pgid: number, signal: NodeJS.Signals) => void;
}
export type Exec = (file: string, args: readonly string[], options: ExecOptions) => Promise<{ readonly code: number; readonly stdout: string }>;

const MAX_STDOUT = 4 * 1024 * 1024;
/** After SIGTERM, how long the process group gets before SIGKILL. */
export const KILL_GRACE_MS = 3000;
/** After the supervisor was told to stop everything (SIGKILL to the group), how long its exit may take. */
export const CLEANUP_LIMIT_MS = 5000;
const SUPERVISOR = fileURLToPath(new URL("./supervise.mjs", import.meta.url));

/**
 * Runs one tool under a small supervisor process (`supervise.mjs`), in a process group of its own. stderr is dropped:
 * it is for a person at a terminal and may name local paths.
 *
 * The supervisor is the group's leader and stays alive until nothing else of the group is left. That gives two
 * properties this function relies on:
 * - when a step returns, the tool AND everything it started (such as the native prover) are gone — after a timeout,
 *   after too much output, and also after a normal exit that left something behind;
 * - this process signals the group only while the supervisor has not been reaped, so the group id it signals cannot
 *   have been given to an unrelated process in the meantime. After the supervisor's exit it signals nothing.
 *
 * Cleanup is bounded. The supervisor stops the group by itself (SIGTERM, then SIGKILL to the whole group, itself
 * included). If it has not exited some time after it should have, this process sends SIGKILL to the group, and if
 * even then no exit is seen within `CLEANUP_LIMIT_MS`, the step ends as failed and `onCleanupFailure` is called: the
 * caller must then stop the service instead of starting anything next to processes that may still be alive.
 */
export const nodeExec: Exec = (file, args, options) =>
  new Promise((resolve) => {
    const grace = options.killGraceMs ?? KILL_GRACE_MS;
    const cleanupLimit = options.cleanupLimitMs ?? CLEANUP_LIMIT_MS;
    const signal = options.signalGroup ?? ((pgid: number, name: NodeJS.Signals): void => void process.kill(-pgid, name));
    let supervisor: ChildProcess;
    try {
      supervisor = spawn(process.execPath, [options.supervisor ?? SUPERVISOR, String(options.timeoutMs), String(grace), file, ...args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "ignore", "pipe"], detached: true });
    } catch {
      resolve({ code: 1, stdout: "" });
      return;
    }
    const pgid = supervisor.pid;
    const chunks: Buffer[] = [];
    let size = 0;
    let tooMuch = false;
    let status = "";
    let reaped = false;
    let settled = false;

    const codeOf = (): number => {
      if (tooMuch) return 124;
      try {
        const reported = (JSON.parse(status.split("\n")[0] ?? "") as { code?: unknown }).code;
        return typeof reported === "number" && Number.isInteger(reported) ? reported : 1;
      } catch {
        // The supervisor ended without reporting: the tool's outcome is unknown, which is a failure.
        return 1;
      }
    };
    const finish = (failedCleanup: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(backstop);
      clearTimeout(giveUp);
      const code = failedCleanup ? 124 : codeOf();
      resolve({ code, stdout: code === 124 ? "" : Buffer.concat(chunks).toString("utf8") });
      if (failedCleanup) options.onCleanupFailure?.();
    };
    /** Only while the supervisor has not been reaped does the group id certainly still belong to it. */
    const signalWhileOurs = (name: NodeJS.Signals): void => {
      if (reaped || pgid === undefined) return;
      try {
        signal(pgid, name);
      } catch {
        // The group is already gone.
      }
    };
    let giveUp: NodeJS.Timeout | undefined;
    // The supervisor should be gone by `timeout + grace`. If it is not, stop the group from here, and bound that too.
    let backstopKilled = false;
    const backstop = setTimeout(() => {
      signalWhileOurs("SIGKILL");
      backstopKilled = true;
      giveUp = setTimeout(() => finish(true), cleanupLimit);
    }, options.timeoutMs + grace + 2000);
    /**
     * The group is known to be gone only if the supervisor said so before it ended (its second line: the group was
     * empty, or it killed the whole group), or if this process killed the group itself while the supervisor was
     * still there. A supervisor that just disappears (killed from outside, crashed) has confirmed nothing: its tool
     * may be alive, and by then its group id can no longer be signalled safely.
     */
    const cleanupConfirmed = (): boolean => backstopKilled || /^\{"group":"(empty|killed)"\}$/m.test(status);

    supervisor.stdout?.on("data", (chunk: Buffer) => {
      if (tooMuch) return;
      size += chunk.length;
      if (size > MAX_STDOUT) {
        tooMuch = true;
        chunks.length = 0;
        // Ask the supervisor to stop everything now.
        signalWhileOurs("SIGTERM");
        return;
      }
      chunks.push(chunk);
    });
    (supervisor.stdio[3] as NodeJS.ReadableStream | null | undefined)?.on("data", (chunk: Buffer) => {
      if (status.length < 256) status += chunk.toString("utf8");
    });
    supervisor.on("error", () => {
      reaped = true;
      finish(false);
    });
    supervisor.on("exit", () => {
      // From here on nothing is signalled: the supervisor's id may be reused by the system.
      reaped = true;
      // `close` (all output read) follows at once; do not wait long for a stray holder of the pipes.
      // Without the supervisor's acknowledgement this is a cleanup failure: the caller must not go on.
      const drain = setTimeout(() => finish(!cleanupConfirmed()), 1000);
      supervisor.once("close", () => {
        clearTimeout(drain);
        finish(!cleanupConfirmed());
      });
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
export function cliSteps(options: { readonly repoRoot: string; readonly env: Env; readonly timeoutMs: number; readonly exec?: Exec; readonly onCleanupFailure?: () => void }): Steps {
  const exec = options.exec ?? nodeExec;
  const requesterCli = path.join(options.repoRoot, "agents/requester/src/cli.ts");
  const workerCli = path.join(options.repoRoot, "agents/worker/src/cli.ts");
  const run = async (cli: string, env: Record<string, string>, args: readonly string[]): Promise<StepResult> => {
    const result = await exec(process.execPath, ["--import", "tsx", cli, ...args], { cwd: options.repoRoot, env, timeoutMs: options.timeoutMs, ...(options.onCleanupFailure === undefined ? {} : { onCleanupFailure: options.onCleanupFailure }) });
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

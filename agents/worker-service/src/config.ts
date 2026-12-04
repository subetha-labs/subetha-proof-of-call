/**
 * Worker service configuration (specs/witness-design.md section 9). Everything comes from the environment the
 * operator gives the process; nothing here has a default name, endpoint or key.
 *
 * The worker can never spend (requirements K-7): it holds no Router address or token, no payment credential and no
 * funding key. `forbiddenEnvNames` lists environment names that look like one of those; the service refuses to start
 * while any is set, so a misconfigured unit cannot hand the worker a spending capability by accident.
 */
import { isAgentEndpoint, isEnsName, MAX_TASK_CALLS } from "../../../packages/protocol/src/witness.js";

/**
 * `claude-cli` is deliberately not offered: the hosted service must bound output tokens per turn, which only the API
 * brain does (`WORKER_MAX_TOKENS`). The local agent-mode worker keeps it.
 */
export type WorkerBrainKind = "anthropic-api" | "scripted" | "memory-only" | "sub-hire";

export interface WorkerServiceConfig {
  readonly dataDir: string;
  /** Path of the identity key file (0600). The key itself is never in the environment or the configuration. */
  readonly signerKeyFile: string;
  /** Optional: the address the key must have (the ENS address record), checked at start. */
  readonly expectedAddress?: string;
  /** This worker's own `agent-endpoint[mcp]` (7.1: it signs only for its own endpoint). */
  readonly endpoint: string;
  /** Its configured ENS names (7.1: it signs only for these). */
  readonly ensNames: readonly string[];
  readonly brain: WorkerBrainKind;
  readonly model?: string;
  /** Output tokens per model turn. */
  readonly maxTokens: number;
  readonly host: string;
  readonly port: number;
  readonly limits: WorkerLimits;
}

export interface WorkerLimits {
  /** Tasks without a signed result at the same time (design 9: at most 4). */
  readonly maxOpenTasks: number;
  /** Bounded wait for one supplied result. */
  readonly supplyTimeoutMs: number;
  /** A task's wall time ends at the acceptance expiry plus this. */
  readonly taskWallMs: number;
  /**
   * Global accept caps: new tasks accepted in any rolling hour / day, across all requesters. `accept_task` needs no
   * credential, and each accepted task can start a model brain, so these bound what anyone can spend on the model key
   * or how long they can keep every open-task slot busy. Counted from the persisted store, so a restart does not reset them.
   * They apply to delegated accepts too.
   */
  readonly maxAcceptsPerHour: number;
  readonly maxAcceptsPerDay: number;
  /**
   * Delegated mode only (specs/delegated-d.md DH-10): the bounded wait for the answer to a hire seq, while the child
   * runs. The parent's wall deadline is extended to cover it. Default `DEFAULT_CHILD_WAIT_MS` (75 minutes).
   */
  readonly childWaitMs?: number;
}

export const DEFAULT_LIMITS: WorkerLimits = Object.freeze({ maxOpenTasks: 4, supplyTimeoutMs: 15 * 60_000, taskWallMs: 45 * 60_000, maxAcceptsPerHour: 10, maxAcceptsPerDay: 40 });

/** Names (case-insensitive) that suggest a Router, payment or funding credential. */
const FORBIDDEN_ENV = [/ROUTER/i, /PAYER/i, /FUNDING/i, /REQUESTER/i, /PRINCIPAL/i, /OWNER_KEY/i, /X402/i, /WALLET/i, /MNEMONIC/i, /PRIVATE_KEY/i, /SEED_PHRASE/i];

export function forbiddenEnvNames(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter((name) => env[name] !== undefined && env[name] !== "" && FORBIDDEN_ENV.some((pattern) => pattern.test(name)))
    .sort();
}

function int(value: string | undefined, fallback: number, min: number, max: number): number | undefined {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^[0-9]+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return parsed >= min && parsed <= max ? parsed : undefined;
}

/**
 * Reads `WORKER_DATA_DIR`, `WORKER_SIGNER_KEY_FILE`, `WORKER_EXPECTED_ADDRESS` (optional), `WORKER_ENDPOINT`,
 * `WORKER_ENS_NAMES` (comma-separated), `WORKER_BRAIN`, `WORKER_MODEL` (optional), `WORKER_MAX_TOKENS`, `WORKER_HOST`
 * (default 127.0.0.1), `WORKER_PORT` (default 8790), `WORKER_MAX_OPEN_TASKS`, `WORKER_SUPPLY_TIMEOUT_MS`,
 * `WORKER_TASK_WALL_MS`, `WORKER_MAX_ACCEPTS_PER_HOUR` (default 10), `WORKER_MAX_ACCEPTS_PER_DAY` (default 40),
 * `WORKER_CHILD_WAIT_MS` (delegated mode, optional). Error messages name the variable, never its value.
 *
 * Delegated mode (specs/delegated-d.md OD-3): a numbered sub-worker is configured like any worker, with its own name
 * in `WORKER_ENS_NAMES` (e.g. `worker-01.subetha-agents.eth`); no name is a constant in code. `WORKER_BRAIN=sub-hire`
 * is the deterministic brain that hires one sub-worker when the requester's terms allow it (tests and demo).
 */
export function workerConfigFromEnv(env: Readonly<Record<string, string | undefined>>): { readonly ok: true; readonly config: WorkerServiceConfig } | { readonly ok: false; readonly reason: string } {
  const forbidden = forbiddenEnvNames(env);
  if (forbidden.length > 0) return { ok: false, reason: `refusing to start: the worker must hold no Router, payment or funding credential, but these are set: ${forbidden.join(", ")}` };
  const get = (name: string): string => (env[name] ?? "").trim();
  const dataDir = get("WORKER_DATA_DIR");
  if (dataDir === "") return { ok: false, reason: "WORKER_DATA_DIR is required" };
  const signerKeyFile = get("WORKER_SIGNER_KEY_FILE");
  if (signerKeyFile === "") return { ok: false, reason: "WORKER_SIGNER_KEY_FILE is required" };
  const expectedAddress = get("WORKER_EXPECTED_ADDRESS");
  if (expectedAddress !== "" && !/^0x[0-9a-fA-F]{40}$/.test(expectedAddress)) return { ok: false, reason: "WORKER_EXPECTED_ADDRESS must be an address" };
  const endpoint = get("WORKER_ENDPOINT");
  if (!isAgentEndpoint(endpoint)) return { ok: false, reason: "WORKER_ENDPOINT must be an https URL on port 443 without credentials (at most 300 characters)" };
  const ensNames = get("WORKER_ENS_NAMES")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (ensNames.length === 0 || !ensNames.every((name) => isEnsName(name))) return { ok: false, reason: "WORKER_ENS_NAMES must list one or more normalized .eth names" };
  const brain = get("WORKER_BRAIN");
  if (brain !== "anthropic-api" && brain !== "scripted" && brain !== "memory-only" && brain !== "sub-hire") return { ok: false, reason: "WORKER_BRAIN must be anthropic-api, scripted, memory-only or sub-hire" };
  const model = get("WORKER_MODEL");
  const maxTokens = int(env["WORKER_MAX_TOKENS"], 2000, 256, 8000);
  if (maxTokens === undefined) return { ok: false, reason: "WORKER_MAX_TOKENS must be 256..8000" };
  const port = int(env["WORKER_PORT"], 8790, 1, 65535);
  if (port === undefined) return { ok: false, reason: "WORKER_PORT must be a port number" };
  const maxOpenTasks = int(env["WORKER_MAX_OPEN_TASKS"], DEFAULT_LIMITS.maxOpenTasks, 1, 4);
  if (maxOpenTasks === undefined) return { ok: false, reason: "WORKER_MAX_OPEN_TASKS must be 1..4" };
  const supplyTimeoutMs = int(env["WORKER_SUPPLY_TIMEOUT_MS"], DEFAULT_LIMITS.supplyTimeoutMs, 1000, 60 * 60_000);
  if (supplyTimeoutMs === undefined) return { ok: false, reason: "WORKER_SUPPLY_TIMEOUT_MS must be 1000..3600000" };
  const taskWallMs = int(env["WORKER_TASK_WALL_MS"], DEFAULT_LIMITS.taskWallMs, 1000, 4 * 60 * 60_000);
  if (taskWallMs === undefined) return { ok: false, reason: "WORKER_TASK_WALL_MS must be 1000..14400000" };
  const maxAcceptsPerHour = int(env["WORKER_MAX_ACCEPTS_PER_HOUR"], DEFAULT_LIMITS.maxAcceptsPerHour, 1, 1000);
  if (maxAcceptsPerHour === undefined) return { ok: false, reason: "WORKER_MAX_ACCEPTS_PER_HOUR must be 1..1000" };
  const maxAcceptsPerDay = int(env["WORKER_MAX_ACCEPTS_PER_DAY"], DEFAULT_LIMITS.maxAcceptsPerDay, 1, 10_000);
  if (maxAcceptsPerDay === undefined) return { ok: false, reason: "WORKER_MAX_ACCEPTS_PER_DAY must be 1..10000" };
  if (maxAcceptsPerDay < maxAcceptsPerHour) return { ok: false, reason: "WORKER_MAX_ACCEPTS_PER_DAY must be at least WORKER_MAX_ACCEPTS_PER_HOUR" };
  const childWaitRaw = env["WORKER_CHILD_WAIT_MS"];
  const childWaitMs = childWaitRaw === undefined || childWaitRaw.trim() === "" ? undefined : int(childWaitRaw, 0, 1000, 4 * 60 * 60_000);
  if (childWaitRaw !== undefined && childWaitRaw.trim() !== "" && childWaitMs === undefined) return { ok: false, reason: "WORKER_CHILD_WAIT_MS must be 1000..14400000" };
  return {
    ok: true,
    config: {
      dataDir,
      signerKeyFile,
      ...(expectedAddress === "" ? {} : { expectedAddress }),
      endpoint,
      ensNames,
      brain,
      ...(model === "" ? {} : { model }),
      maxTokens,
      host: get("WORKER_HOST") || "127.0.0.1",
      port,
      limits: { maxOpenTasks, supplyTimeoutMs, taskWallMs, maxAcceptsPerHour, maxAcceptsPerDay, ...(childWaitMs === undefined ? {} : { childWaitMs }) },
    },
  };
}

/** Turns per task (design 9: at most `maxCalls + 3`). */
export function maxTurnsFor(maxCalls: number): number {
  return Math.min(maxCalls, MAX_TASK_CALLS) + 3;
}

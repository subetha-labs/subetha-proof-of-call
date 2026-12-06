/**
 * Worker service configuration (specs/witness-design.md section 9). Everything comes from the environment the
 * operator gives the process; nothing here has a default name, endpoint or key.
 *
 * The worker can never spend (requirements K-7): it holds no Router address or token, no payment credential and no
 * funding key. `forbiddenEnvNames` lists environment names that look like one of those; the service refuses to start
 * while any is set, so a misconfigured unit cannot hand the worker a spending capability by accident.
 */
import path from "node:path";

import { isAgentEndpoint, isEnsName, isWitnessOrigin, MAX_TASK_CALLS } from "../../../packages/protocol/src/witness.js";
import type { ExecutorConfig } from "./executor.js";
import { unboundedLocalAllowed } from "./storage-check.js";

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
  /**
   * Worker-executor mode (specs/worker-executor-design.md 7.1): present when `WORKER_EXECUTOR=1`, or when
   * `WORKER_EXECUTION_DIR` is set with the switch off (the hard switch: the startup of 7.4 still reconciles what an
   * earlier run left). Absent otherwise — the configuration of the two existing modes is unchanged.
   */
  readonly executor?: ExecutorConfig;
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
  const host = get("WORKER_HOST") || "127.0.0.1";
  const executor = executorConfigFromEnv(env, dataDir, host);
  if (executor !== undefined && !executor.ok) return executor;
  return {
    ok: true,
    config: {
      ...(executor === undefined ? {} : { executor: executor.config }),
      dataDir,
      signerKeyFile,
      ...(expectedAddress === "" ? {} : { expectedAddress }),
      endpoint,
      ensNames,
      brain,
      ...(model === "" ? {} : { model }),
      maxTokens,
      host,
      port,
      limits: { maxOpenTasks, supplyTimeoutMs, taskWallMs, maxAcceptsPerHour, maxAcceptsPerDay, ...(childWaitMs === undefined ? {} : { childWaitMs }) },
    },
  };
}

/**
 * The worker-executor variables (specs/worker-executor-tasks.md 4A): `WORKER_EXECUTOR` (`0` default, or `1`),
 * `WORKER_EXECUTOR_PAUSE_FILE` (optional), `WORKER_WITNESS_ORIGINS` (comma-separated origins), `SUBETHA_ZKTLS_DELIVERY_BIN`,
 * `SUBETHA_ZKTLS_SRS_DAT`, `WORKER_DELIVERY_SHA256` (64 lowercase hex: the pin every v2 acceptance commits to),
 * `WORKER_RUN_DIR` (apart from both data directories), `WORKER_EXECUTION_DIR` (dedicated to the execution store: not
 * the data directory, not containing it, not under its `tasks/`), `WORKER_EXECUTOR_STORAGE` (`capped` default, or `unbounded-local`, which is refused unless the
 * listener and every witness origin are loopback).
 *
 * `undefined` when the switch is off and no execution directory is configured. With the switch off and an execution
 * directory set (the hard switch of design 7.5), the run root is still required, so that startup can reconcile what an
 * earlier run left; the other values are then optional. The forbidden-variable refusal above runs first, whatever these
 * say. Error messages name the variable, never its value.
 */
function executorConfigFromEnv(env: Readonly<Record<string, string | undefined>>, dataDir: string, host: string): { readonly ok: true; readonly config: ExecutorConfig } | { readonly ok: false; readonly reason: string } | undefined {
  const get = (name: string): string => (env[name] ?? "").trim();
  const switchValue = get("WORKER_EXECUTOR");
  if (switchValue !== "" && switchValue !== "0" && switchValue !== "1") return { ok: false, reason: "WORKER_EXECUTOR must be 0 or 1" };
  const on = switchValue === "1";
  const executionDir = get("WORKER_EXECUTION_DIR");
  if (!on && executionDir === "") return undefined;
  if (executionDir === "") return { ok: false, reason: "WORKER_EXECUTION_DIR is required with WORKER_EXECUTOR=1" };
  const resolvedExec = path.resolve(executionDir);
  const resolvedData = path.resolve(dataDir);
  const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);
  // Dedicated to the execution store: it holds none of the task store's files (not the data directory, not one that
  // contains it, nothing under its `tasks/`). A directory of its own under the data directory is allowed.
  if (inside(resolvedData, resolvedExec) || inside(resolvedExec, path.join(resolvedData, "tasks"))) return { ok: false, reason: "WORKER_EXECUTION_DIR must be a directory of its own, apart from the task store of WORKER_DATA_DIR" };
  const runDir = get("WORKER_RUN_DIR");
  if (runDir === "") return { ok: false, reason: "WORKER_RUN_DIR is required with WORKER_EXECUTION_DIR" };
  const resolvedRun = path.resolve(runDir);
  if (inside(resolvedRun, resolvedExec) || inside(resolvedExec, resolvedRun) || inside(resolvedRun, resolvedData) || inside(resolvedData, resolvedRun)) return { ok: false, reason: "WORKER_RUN_DIR must be apart from WORKER_EXECUTION_DIR and WORKER_DATA_DIR" };
  const storage = get("WORKER_EXECUTOR_STORAGE") || "capped";
  if (storage !== "capped" && storage !== "unbounded-local") return { ok: false, reason: "WORKER_EXECUTOR_STORAGE must be capped or unbounded-local" };
  const origins = get("WORKER_WITNESS_ORIGINS")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin !== "");
  if (!origins.every((origin) => isWitnessOrigin(origin))) return { ok: false, reason: "WORKER_WITNESS_ORIGINS must list witness origins (https, or http on loopback)" };
  const deliveryBin = get("SUBETHA_ZKTLS_DELIVERY_BIN");
  const srsDat = get("SUBETHA_ZKTLS_SRS_DAT");
  const deliverySha256 = get("WORKER_DELIVERY_SHA256");
  if (deliverySha256 !== "" && !/^[0-9a-f]{64}$/.test(deliverySha256)) return { ok: false, reason: "WORKER_DELIVERY_SHA256 must be 64 lowercase hex" };
  if (on) {
    if (origins.length === 0) return { ok: false, reason: "WORKER_WITNESS_ORIGINS is required with WORKER_EXECUTOR=1" };
    if (deliveryBin === "") return { ok: false, reason: "SUBETHA_ZKTLS_DELIVERY_BIN is required with WORKER_EXECUTOR=1" };
    if (srsDat === "") return { ok: false, reason: "SUBETHA_ZKTLS_SRS_DAT is required with WORKER_EXECUTOR=1" };
    if (deliverySha256 === "") return { ok: false, reason: "WORKER_DELIVERY_SHA256 is required with WORKER_EXECUTOR=1" };
  }
  if (storage === "unbounded-local" && !unboundedLocalAllowed(host, origins)) {
    return { ok: false, reason: "WORKER_EXECUTOR_STORAGE=unbounded-local needs a loopback WORKER_HOST and loopback WORKER_WITNESS_ORIGINS" };
  }
  const pauseFile = get("WORKER_EXECUTOR_PAUSE_FILE");
  return {
    ok: true,
    config: { on, ...(pauseFile === "" ? {} : { pauseFile }), witnessOrigins: origins, deliveryBin, srsDat, deliverySha256, runDir, executionDir, storage },
  };
}

/** Turns per task (design 9: at most `maxCalls + 3`). */
export function maxTurnsFor(maxCalls: number): number {
  return Math.min(maxCalls, MAX_TASK_CALLS) + 3;
}

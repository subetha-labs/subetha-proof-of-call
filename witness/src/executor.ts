/**
 * Executor runner (design 4.6): the mechanics of `agents/worker/src/work.ts` `workOnCall` (session, then prove),
 * without the worker's reporting, for one execution of the witness.
 *
 * - One private directory per execution (0700) under the runtime directory (`WITNESS_TMP_DIR`, a tmpfs from
 *   `RuntimeDirectory=` on the demo host), created fresh; the final order is written into it (0600) and nowhere else.
 * - The lab binary runs without a shell, with a minimal environment (PATH and the SRS file only), under the live
 *   service's process-group supervisor (`live/src/supervise.mjs` through `nodeExec`): stopping one execution is
 *   SIGKILL to its group, confirmed empty. Executors stay in the service unit's control group (no transient scopes);
 *   core dumps are off by the unit's `LimitCORE=0`.
 * - No raw lab output is kept: stdout is read into memory by the supervisor wrapper and discarded, stderr is never
 *   read. Only the exit code, the duration and a fixed failure class remain.
 * - `bundle.json` counts only when prove exited 0; it is read bounded (256 KiB). The directory (with
 *   `private/secret.json` and the final order) is removed on every path by the caller (`remove`).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, chmodSync } from "node:fs";
import path from "node:path";

import { writePrivate } from "../../packages/runtime/src/fsutil.js";
import { MAX_BUNDLE_BYTES, type PurchaseFacts } from "../../packages/protocol/src/witness.js";
import { nodeExec, type Exec } from "../../live/src/steps.js";

export interface LabCommand {
  /** The lab binary (or, in tests, `node`). */
  readonly file: string;
  /** Arguments before the lab's own (in tests: the fake executor script). */
  readonly prefixArgs?: readonly string[];
  /** The SRS file the prover reads (`DELIVERY_SRS_DAT`). */
  readonly srsFile: string;
  readonly pathEnv?: string;
}

export interface ExecutorRunnerOptions {
  readonly lab: LabCommand;
  /** Executor version reported in views and `GET /v1/witness`. */
  readonly version: string;
  readonly exec?: Exec;
  /** A process group that could not be confirmed gone: the gateway must stop admitting (live/src/steps.ts rule). */
  readonly onCleanupFailure: () => void;
  readonly proveTimeoutMs?: number;
  readonly killGraceMs?: number;
}

/** Fixed failure classes. Nothing from the lab's output is ever turned into a reason. */
export type ExecutorFailure =
  | "executor_dir_exists"
  | "executor_session_failed"
  | "executor_session_timeout"
  | "executor_prove_failed"
  | "executor_prove_timeout"
  | "bundle_missing"
  | "bundle_too_large"
  | "session_output_missing";

export type StepOutcome = { readonly ok: true; readonly durationMs: number } | { readonly ok: false; readonly reason: ExecutorFailure; readonly durationMs: number };

const ORDER_FILE = "order_final.json";
const EXECUTOR_DIR = "executor";
const DEFAULT_PROVE_TIMEOUT_MS = 900_000;

export class ExecutorRunner {
  readonly version: string;
  readonly #lab: LabCommand;
  readonly #exec: Exec;
  readonly #onCleanupFailure: () => void;
  readonly #proveTimeoutMs: number;
  readonly #killGraceMs: number | undefined;

  constructor(options: ExecutorRunnerOptions) {
    this.version = options.version;
    this.#lab = options.lab;
    this.#exec = options.exec ?? nodeExec;
    this.#onCleanupFailure = options.onCleanupFailure;
    this.#proveTimeoutMs = options.proveTimeoutMs ?? DEFAULT_PROVE_TIMEOUT_MS;
    this.#killGraceMs = options.killGraceMs;
  }

  static orderFile(dir: string): string {
    return path.join(dir, ORDER_FILE);
  }
  static executorDir(dir: string): string {
    return path.join(dir, EXECUTOR_DIR);
  }

  /**
   * A fresh execution directory with the final order in it. The directory must not exist (a leftover is removed by
   * the caller first: before `started` nothing ran in it). The executor directory is created as `work.ts` does.
   */
  prepare(dir: string, finalOrder: Uint8Array): { readonly ok: true } | { readonly ok: false; readonly reason: ExecutorFailure } {
    mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch {
      return { ok: false, reason: "executor_dir_exists" };
    }
    chmodSync(dir, 0o700);
    writePrivate(ExecutorRunner.orderFile(dir), finalOrder);
    const exec = ExecutorRunner.executorDir(dir);
    mkdirSync(exec, { mode: 0o700 });
    mkdirSync(path.join(exec, "private_inbox"), { mode: 0o700 });
    return { ok: true };
  }

  #env(): Record<string, string> {
    return { PATH: this.#lab.pathEnv ?? "/usr/bin:/bin", DELIVERY_SRS_DAT: this.#lab.srsFile };
  }

  async #run(dir: string, args: readonly string[], timeoutMs: number): Promise<{ readonly code: number; readonly durationMs: number }> {
    const started = Date.now();
    const result = await this.#exec(this.#lab.file, [...(this.#lab.prefixArgs ?? []), ...args], {
      cwd: dir,
      env: this.#env(),
      timeoutMs,
      ...(this.#killGraceMs === undefined ? {} : { killGraceMs: this.#killGraceMs }),
      onCleanupFailure: this.#onCleanupFailure,
    });
    // `result.stdout` is deliberately dropped here: lab output may carry private material (4.6).
    return { code: result.code, durationMs: Date.now() - started };
  }

  /** `executor-session` against the purchase's loopback Verifier, all parameters from `PurchaseFacts` (X-3). */
  async session(dir: string, facts: PurchaseFacts, nowMs: number): Promise<StepOutcome> {
    const timeoutSecs = Math.max(1, Math.floor((facts.deadlines.sessionBy - nowMs) / 1000));
    const args = [
      "executor-session", "--executor-dir", ExecutorRunner.executorDir(dir), "--order", ExecutorRunner.orderFile(dir),
      "--verifier-addr", facts.verifierAddress, "--host", facts.target.host, "--port", "443", "--path", facts.target.path,
      "--trust", "mozilla", "--timeout-secs", String(timeoutSecs),
    ];
    if (facts.tlsMode === "proxy") args.push("--tls-mode", "proxy");
    const run = await this.#run(dir, args, (timeoutSecs + 60) * 1000);
    if (run.code === 0) return { ok: true, durationMs: run.durationMs };
    return { ok: false, reason: run.code === 124 ? "executor_session_timeout" : "executor_session_failed", durationMs: run.durationMs };
  }

  /** The saved session output a prove needs (C5): the session secret and the order file. */
  sessionOutputComplete(dir: string): boolean {
    return existsSync(path.join(ExecutorRunner.executorDir(dir), "private", "secret.json")) && existsSync(ExecutorRunner.orderFile(dir));
  }

  /** `executor-prove`; any partial `bundle.json` is removed first (the lab refuses to overwrite, 5.3). */
  async prove(dir: string): Promise<{ readonly ok: true; readonly bundle: Buffer; readonly durationMs: number } | { readonly ok: false; readonly reason: ExecutorFailure; readonly durationMs: number }> {
    if (!this.sessionOutputComplete(dir)) return { ok: false, reason: "session_output_missing", durationMs: 0 };
    const bundleFile = path.join(ExecutorRunner.executorDir(dir), "bundle.json");
    rmSync(bundleFile, { force: true });
    const run = await this.#run(dir, ["executor-prove", "--executor-dir", ExecutorRunner.executorDir(dir), "--order", ExecutorRunner.orderFile(dir)], this.#proveTimeoutMs);
    if (run.code !== 0) return { ok: false, reason: run.code === 124 ? "executor_prove_timeout" : "executor_prove_failed", durationMs: run.durationMs };
    if (!existsSync(bundleFile)) return { ok: false, reason: "bundle_missing", durationMs: run.durationMs };
    const stat = statSync(bundleFile);
    if (!stat.isFile() || stat.size === 0) return { ok: false, reason: "bundle_missing", durationMs: run.durationMs };
    if (stat.size > MAX_BUNDLE_BYTES) return { ok: false, reason: "bundle_too_large", durationMs: run.durationMs };
    return { ok: true, bundle: readFileSync(bundleFile), durationMs: run.durationMs };
  }

  /** Removes the execution directory (final order, session secret, partial outputs). Unlinked, not securely erased. */
  remove(dir: string): void {
    rmSync(dir, { recursive: true, force: true });
  }
}

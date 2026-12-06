/**
 * The REAL runner of the worker-side executor (specs/worker-executor-design.md 7.3, 7.4; tasks 4A "WK2 ↔ WK3",
 * brief WK3). It alone touches the run root and the processes, makes the one outbound connection and confirms
 * containment. It never reads or writes the execution store (`WORKER_EXECUTION_DIR`): every durable change is the
 * executor's, made when this runner reports a moment through `on` — which it AWAITS before the action that moment
 * guards. One runner per service process; between calls it keeps nothing but the handles of a call whose cleanup is
 * not yet confirmed. When the process dies it leaves everything to the next start's recovery.
 *
 * The run root for one call (`<token>` is the record's `runToken`; `<s>` is the token of the supervisor that runs
 * next — the session's, then the prover's — so the binary's own argument list carries that supervisor's token and the
 * recovery check of C1 can tell the binary from any other process):
 *
 *     <WORKER_RUN_DIR>/<token>/                         0700   the entry reconciliation knows
 *     <WORKER_RUN_DIR>/<token>/t-<s>/order_final.json   0600   the canonical order bytes the executor checked
 *     <WORKER_RUN_DIR>/<token>/t-<s>/executor/          0700   the binary's directory (with an empty `private_inbox/`,
 *         as the other callers of the binary prepare it); the binary writes
 *         private/secret.json  (`payload_hex`: THE RESPONSE PLAINTEXT), private/oracle.json, session.json, bundle.json
 *
 * `run`, in this order (design 7.3 steps 1–6). Each `on(update)` is awaited; if it rejects (the durable write
 * failed) no further guarded action is taken and the call ends `failed{storage: record_write_failed}`:
 *
 *   past `deadlineAtMs` already → `failed{timeout: execution_max}`, nothing created;
 *   the run directory and the order file (the record with `cleanup: "pending"` is already durable: the executor
 *     published it before calling `run`);
 *   the loopback forwarder, THEN the gated supervisor of `executor-session` (its arguments carry the forwarder's
 *     port); gate closed: nothing of the binary has run;
 *   on(supervisor_started) — the identity is durable before anything else happens;
 *   the 7.6 text signed with a fresh nonce (not persisted: see where it is drawn); on(attach_sent) — the latch — and,
 *     the absolute bound checked once more after that awaited write, only then ONE attach attempt:
 *     anything but a valid `101` ends the call `failed{attach: <code>}` (no answer: `outcome_unknown`);
 *   on(attached); K_gate: the grant's expiry, `credentialExpiresAt` and `sessionBy` at least `T_gate` away, else
 *     `failed{attach: deadline_before_gate}`; on(gate_opened); the stream is handed to the forwarder and the gate
 *     opens: the binary starts;
 *   session success = exit 0 AND complete output AND the supervisor's own "group empty"; the response is read from
 *     `executor/private/secret.json` (`payload_hex`, hex-decoded); on(session_done);
 *   ONE proof attempt: a fresh gated supervisor of `executor-prove`; on(prover_started) — identity durable before its
 *     gate; the directory takes the prover's token; the gate opens; success → the bundle is read from the run root,
 *     size-checked (≤ 256 KiB, valid JSON) and handed to the executor, which publishes its own copy.
 *
 * Failure reasons (stage: reason), all fixed words: timeout: execution_max · storage: record_write_failed, run_dir,
 * run_fs_full, run_bytes, runner_error · attach: witness_not_allowed, request_invalid, request_not_signed,
 * deadline_before_gate, redirect, outcome_unknown, or the witness's own error code · session: supervisor_not_started,
 * session_timeout, session_failed, session_output_missing, session_output_invalid, group_unconfirmed · prove:
 * supervisor_not_started, prove_timeout, prove_failed, bundle_missing, bundle_too_large, bundle_invalid,
 * group_unconfirmed.
 *
 * Time. `deadlineAtMs` (admission + `WORKER_EXECUTION_MAX_MS`) is absolute and is never recomputed: every wait is
 * bounded by what is left of it on the injected clock, and each supervisor gets it as its own absolute end
 * (`--until`, on the machine's clock: `Date.now() + (deadlineAtMs - now())`, which is `deadlineAtMs` itself in the
 * service, where `now` is `Date.now`). After a restart nothing is run at all, so nothing can be extended.
 *
 * Storage (design 7.1). Mechanism 2: every supervisor is started with `fileSizeLimitKiB` = `RUN_FS_BYTES_MAX`.
 * Mechanism 3: while a group runs, the run directory is measured every 250 ms and the group is stopped at 90% of
 * `RUN_FS_BYTES_MAX` (`failed{storage: run_bytes}`) — early termination only; the bound itself is the capped
 * filesystem's. `failed{storage: run_fs_full}` is reported only on an authoritative signal: a write of the runner's own
 * refused with ENOSPC or EDQUOT — when it creates the run directory, or one probe block written into it right after
 * the binary failed. Free-space figures decide nothing; without that refusal the failure stays the session's or the
 * proof's own — so a binary whose larger write was refused while the filesystem still takes one more block is reported
 * as `session_failed` / `prove_failed`, not as storage (its output is discarded: its own errno is never seen).
 *
 * Cleanup and recovery. Nothing under the run root is removed before every identity of the obligation was confirmed
 * gone by C1's recovery check (`confirmGroupGone`, which signals a group only when its identity is unambiguous). An
 * ambiguous identity → `unconfirmed`, nothing signalled further, nothing deleted. `recover` (automatic, at startup)
 * and `resolveByOperator` (the operator command) are two separate code paths: only the latter can remove an entry no
 * execution record owns, and only with `operatorConfirmed: true`. Recovery never starts a session or a proof.
 *
 * Plaintext. The order (it carries the payment header), `secret.json`, `oracle.json` and `session.json` exist only
 * under the run directory and go with it — in every outcome, once the groups are confirmed gone, and never before.
 * The binary's environment is exactly `PATH` and `DELIVERY_SRS_DAT`; its stdout and stderr are discarded by the
 * supervisor. Nothing here logs, and no failure reason carries a value.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, createReadStream, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";

import { granteeSessionText, GRANTEE_REQUEST_VERSION, MAX_GRANT_AHEAD_MS, responseSha256, WORKER_EXECUTOR_THRESHOLDS, type GranteeSessionRequest } from "../../../packages/protocol/src/execution-grant.js";
import { isSignatureHex, MAX_BUNDLE_BYTES, suppliedTextOf } from "../../../packages/protocol/src/witness.js";
import type { confirmGroupGone, GatedRun, startGated, SupervisorIdentity } from "../../../packages/runtime/src/gated-exec.js";
import type { startForwarder } from "../../requester/src/forwarder.js";
import type { attachGrantee } from "./attach-client.js";
import type { ExecutionRecord, ExecutorBounds, QuarantineRecord, SupervisorIdentityRef } from "./execution-store.js";
import type { CallRunner, ExecutorConfig, RecoveryInput, RecoveryOutput, RunResult, RunUpdate } from "./executor.js";
import { listRunRoot } from "./storage-check.js";

export interface RunnerDeps {
  readonly config: ExecutorConfig;
  readonly bounds: ExecutorBounds;
  /** C1's three functions, passed in (tasks 4A): the service passes the committed ones, a test may script them. */
  readonly startGated: typeof startGated;
  readonly confirmGroupGone: typeof confirmGroupGone;
  readonly startForwarder: typeof startForwarder;
  readonly attach: typeof attachGrantee;
  /** EIP-191 signature by the worker's identity key (the 7.6 text). */
  readonly signText: (text: string) => Promise<string>;
  /** The worker's own address (the grantee). */
  readonly address: string;
  readonly now: () => number;
  /** `--trust` of `executor-session`. Default `mozilla` (design 7.3); the local lab's fixture CA needs another value. */
  readonly trust?: string;
  /** The `PATH` the binary gets. Default `/usr/bin:/bin`. */
  readonly pathEnv?: string;
  /** The bounded wait for the attach answer, ms. Default 10,000 (as the requester's). */
  readonly attachTimeoutMs?: number;
  /** The run directory's measuring period, ms. Default 250 (design 7.1 mechanism 3). */
  readonly pollMs?: number;
  /** After SIGTERM, how long a group gets before SIGKILL. Default: the supervisor's. */
  readonly killGraceMs?: number;
  /** Test seam (fault injection): syncs a directory, `false` when that failed. Default: open + fsync. */
  readonly syncDirectory?: (dir: string) => boolean;
}

/** File names under the run directory (the plaintext cleanup must remove is `SECRET_FILE`, `ORACLE_FILE`, `SESSION_FILE` and `ORDER_FILE`). */
export const ORDER_FILE = "order_final.json";
export const SECRET_FILE = path.join("executor", "private", "secret.json");
export const ORACLE_FILE = path.join("executor", "private", "oracle.json");
export const SESSION_FILE = path.join("executor", "session.json");
export const BUNDLE_FILE = path.join("executor", "bundle.json");
/** The directory under the run directory that carries the running supervisor's token. */
export const tokenDirName = (supervisorToken: string): string => `t-${supervisorToken}`;

const RUN_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const HEX = /^(?:[0-9a-fA-F]{2})*$/;
const REASON = /^[A-Za-z0-9_.-]{1,64}$/;
/** `secret.json` holds the payload twice its size in hex, and little else; far above anything a call in scope writes. */
const MAX_SECRET_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 250;
/** The session's supervisor may outlive `sessionBy` by this much (the binary has its own `--timeout-secs`); never beyond `deadlineAtMs`. */
const SESSION_END_GRACE_MS = 60_000;

type Failure = Extract<RunResult, { outcome: "failed" }>["failure"];
const failed = (stage: Failure["stage"], reason: string): RunResult => ({ outcome: "failed", failure: { stage, reason: REASON.test(reason) ? reason : "unspecified" } });

/** The handles of one call of this process, kept until its cleanup is confirmed. */
interface Active {
  readonly runs: GatedRun[];
  readonly identities: SupervisorIdentity[];
  forwarder?: { close(): void };
  socket?: Duplex;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** A regular file (never a symbolic link) of at most `max` bytes, read whole; `undefined` otherwise. */
function readRegular(file: string, max: number): Buffer | "too_large" | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(file).isFile()) return undefined;
    // O_NOFOLLOW: a link put in the file's place after the check above is not opened either.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (stat.size > max) return "too_large";
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read <= 0) return undefined;
      offset += read;
    }
    return buffer;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Allocated bytes of everything under `dir` (links are not followed). What cannot be read just now is not counted. */
function treeBytes(dir: string): number {
  let total = 0;
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      continue;
    }
    for (const name of names) {
      const entry = path.join(current, name);
      try {
        const stat = lstatSync(entry);
        total += Math.max(stat.blocks * 512, stat.isFile() ? stat.size : 0);
        if (stat.isDirectory()) pending.push(entry);
      } catch {
        // Gone in the meantime.
      }
    }
  }
  return total;
}

function fsyncDirectory(dir: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

class Runner implements CallRunner {
  readonly #deps: RunnerDeps;
  readonly #runDir: string;
  /** By run token: the calls of this process whose cleanup is not confirmed yet. */
  readonly #active = new Map<string, Active>();

  constructor(deps: RunnerDeps) {
    this.#deps = deps;
    this.#runDir = deps.config.runDir;
  }

  /** An instant of the injected clock on the machine's clock (the supervisor's). The same instant where `now` is `Date.now`. */
  #wall(atMs: number): number {
    return Date.now() + (atMs - this.#deps.now());
  }

  #environment(): Record<string, string> {
    return { PATH: this.#deps.pathEnv ?? "/usr/bin:/bin", DELIVERY_SRS_DAT: this.#deps.config.srsDat };
  }

  /**
   * Asked after the binary failed: does the run filesystem refuse a write NOW? The runner writes one block of its own
   * into the call's run directory; only that write failing with ENOSPC or EDQUOT counts. Free-space figures are not
   * consulted: little room left is not a refusal, and a refusal can come with room shown (inodes, reserved blocks).
   * The binary's output is discarded, so its own errno is never seen; this is the one authoritative signal there is.
   */
  #runRootRefusesWrites(dir: string): boolean {
    const probe = path.join(dir, `probe-${randomBytes(8).toString("hex")}`);
    let fd: number | undefined;
    try {
      fd = openSync(probe, "wx", 0o600);
      writeSync(fd, Buffer.alloc(4096));
      fsyncSync(fd);
      return false;
    } catch (error) {
      const code = errorCode(error);
      return code === "ENOSPC" || code === "EDQUOT";
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(probe, { force: true });
    }
  }

  // ---- run (design 7.3 steps 1–6) -------------------------------------------------------------------------------

  async run(call: Parameters<CallRunner["run"]>[0], on: (update: RunUpdate) => Promise<void>): Promise<RunResult> {
    const active: Active = { runs: [], identities: [] };
    let refuseUpstream: (error: Error) => void = () => undefined;
    try {
      const { record } = call;
      const now = this.#deps.now;
      const expired = (): boolean => now() >= call.deadlineAtMs;
      if (expired()) return failed("timeout", "execution_max");
      if (!RUN_TOKEN.test(record.runToken)) return failed("storage", "run_dir");
      this.#active.set(record.runToken, active);
      const step = async (update: RunUpdate): Promise<boolean> => {
        try {
          await on(update);
          return true;
        } catch {
          return false;
        }
      };
      const writeFailed = (): RunResult => failed("storage", "record_write_failed");
      const fileSizeLimitKiB = Math.max(1, Math.floor(this.#deps.bounds.runFsBytesMax / 1024));
      const grace = this.#deps.killGraceMs === undefined ? {} : { killGraceMs: this.#deps.killGraceMs };

      // Step 1: the run directory (0700) with the order (0600) — the canonical bytes the executor checked.
      const dir = path.join(this.#runDir, record.runToken);
      const sessionToken = randomBytes(16).toString("hex");
      const sessionBase = path.join(dir, tokenDirName(sessionToken));
      try {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        mkdirSync(sessionBase, { mode: 0o700 });
        chmodSync(sessionBase, 0o700);
        const fd = openSync(path.join(sessionBase, ORDER_FILE), "wx", 0o600);
        try {
          let offset = 0;
          while (offset < call.finalOrder.length) offset += writeSync(fd, call.finalOrder, offset, call.finalOrder.length - offset);
        } finally {
          closeSync(fd);
        }
        // The binary's directory, prepared as the witness's runner and the requester's transport prepare it.
        mkdirSync(path.join(sessionBase, "executor"), { mode: 0o700 });
        mkdirSync(path.join(sessionBase, "executor", "private_inbox"), { mode: 0o700 });
      } catch (error) {
        const code = errorCode(error);
        return failed("storage", code === "ENOSPC" || code === "EDQUOT" ? "run_fs_full" : "run_dir");
      }

      // Step 2: the forwarder first (its port is in the binary's arguments), then the gated supervisor.
      let supplyUpstream: (stream: Duplex) => void = () => undefined;
      const upstream = new Promise<Duplex>((resolve, reject) => {
        supplyUpstream = resolve;
        refuseUpstream = reject;
      });
      upstream.catch(() => undefined);
      let forwarder: Awaited<ReturnType<typeof startForwarder>>;
      try {
        forwarder = await this.#deps.startForwarder({ connectUpstream: () => upstream });
      } catch {
        return failed("session", "supervisor_not_started");
      }
      active.forwarder = forwarder;
      const sessionEnd = Math.min(call.deadlines.sessionBy + SESSION_END_GRACE_MS, call.deadlineAtMs);
      const timeoutSecs = Math.max(1, Math.floor((Math.min(call.deadlines.sessionBy, call.deadlineAtMs) - now()) / 1000));
      const sessionArgs = [
        "executor-session", "--executor-dir", path.join(sessionBase, "executor"), "--order", path.join(sessionBase, ORDER_FILE), "--verifier-addr", `127.0.0.1:${forwarder.port}`,
        "--host", call.target.host, "--port", "443", "--path", call.target.path, "--trust", this.#deps.trust ?? "mozilla", "--timeout-secs", String(timeoutSecs), "--tls-mode", "proxy",
      ];
      let session: GatedRun;
      try {
        session = await this.#deps.startGated(this.#deps.config.deliveryBin, sessionArgs, {
          cwd: dir, env: this.#environment(), timeoutMs: Math.max(1, sessionEnd - now()), deadlineAtMs: this.#wall(sessionEnd), token: sessionToken, fileSizeLimitKiB, ...grace,
        });
      } catch {
        return failed("session", "supervisor_not_started");
      }
      active.runs.push(session);
      active.identities.push(session.identity);
      if (!(await step({ at: "supervisor_started", supervisor: session.identity }))) return writeFailed();

      // Step 3: the 7.6 text, signed; then the latch.
      if (!this.#deps.config.witnessOrigins.includes(call.witnessOrigin)) return failed("attach", "witness_not_allowed");
      if (call.grant.paymentId !== record.paymentId || call.grant.grantee !== this.#deps.address) return failed("attach", "request_invalid");
      // The nonce is fresh per call and is NOT persisted (coordinator decision, amending design 3.4): the durable latch
      // `attach_sent` and the one-attempt rule carry the at-most-once property, the nonce is never used again, and the
      // witness's session record is the evidence of what was presented.
      const nonce = randomBytes(16).toString("hex");
      const expiresAtMs = Math.min(now() + MAX_GRANT_AHEAD_MS, call.grant.expiresAtMs);
      let request: GranteeSessionRequest;
      try {
        const text = granteeSessionText({ witnessOrigin: call.witnessOrigin, paymentId: record.paymentId, grantSha256: record.grantSha256, nonce, expiresAtMs });
        let signature: string;
        try {
          signature = await this.#deps.signText(text);
        } catch {
          return failed("attach", "request_not_signed");
        }
        if (!isSignatureHex(signature)) return failed("attach", "request_not_signed");
        request = { version: GRANTEE_REQUEST_VERSION, paymentId: record.paymentId, grantSha256: record.grantSha256, nonce, expiresAtMs, granteeSignature: signature };
      } catch {
        return failed("attach", "request_invalid");
      }
      if (expired()) return failed("timeout", "execution_max");
      if (!(await step({ at: "attach_sent" }))) return writeFailed();
      // The durable write took time: past the absolute bound no connection is made at all.
      if (expired()) return failed("timeout", "execution_max");

      // Step 4: ONE attach attempt. From here the session is never started again, whatever happens.
      const attachTimeoutMs = Math.max(1, Math.min(this.#deps.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS, call.deadlineAtMs - now()));
      let attached: Awaited<ReturnType<typeof attachGrantee>>;
      try {
        attached = await this.#deps.attach({ origin: call.witnessOrigin, paymentId: record.paymentId, request, timeoutMs: attachTimeoutMs });
      } catch {
        attached = { ok: false, code: "outcome_unknown" };
      }
      if (!attached.ok) return failed("attach", attached.code);
      const socket = attached.socket;
      active.socket = socket;
      socket.on("error", () => undefined);

      // Step 5: `attached` durable; K_gate; the gate state durable; only then the gate.
      if (!(await step({ at: "attached" }))) return writeFailed();
      const gateAt = now();
      if (gateAt >= call.deadlineAtMs) return failed("timeout", "execution_max");
      const tGate = WORKER_EXECUTOR_THRESHOLDS.tGateMs;
      if (call.grant.expiresAtMs - gateAt < tGate || call.deadlines.credentialExpiresAt - gateAt < tGate || call.deadlines.sessionBy - gateAt < tGate) return failed("attach", "deadline_before_gate");
      if (!(await step({ at: "gate_opened" }))) return writeFailed();
      // Again after the awaited write: past the absolute bound the binary is never started.
      if (expired()) return failed("timeout", "execution_max");
      supplyUpstream(socket);
      session.openGate();
      const sessionEnded = await this.#watch(session, dir);
      socket.destroy();
      forwarder.close();
      if (sessionEnded.overBytes) return failed("storage", "run_bytes");
      if (sessionEnded.code !== 0) {
        if (sessionEnded.code === 124) return expired() ? failed("timeout", "execution_max") : failed("session", "session_timeout");
        return this.#runRootRefusesWrites(dir) ? failed("storage", "run_fs_full") : failed("session", "session_failed");
      }
      // Success needs all three: exit 0, complete output, the supervisor's own "group empty".
      const secret = readRegular(path.join(sessionBase, SECRET_FILE), MAX_SECRET_FILE_BYTES);
      if (secret === undefined || readRegular(path.join(sessionBase, ORDER_FILE), call.finalOrder.length) === undefined) return failed("session", "session_output_missing");
      if (!sessionEnded.groupConfirmedEmpty) return failed("session", "group_unconfirmed");
      // The response: `payload_hex` of the binary's own output file, hex-decoded. It stays in memory only.
      let payload: Buffer | undefined;
      if (secret !== "too_large") {
        try {
          const parsed = JSON.parse(secret.toString("utf8")) as { payload_hex?: unknown } | null;
          const hex = parsed === null || typeof parsed !== "object" ? undefined : parsed.payload_hex;
          if (typeof hex === "string" && HEX.test(hex)) payload = Buffer.from(hex, "hex");
        } catch {
          payload = undefined;
        }
      }
      if (payload === undefined) return failed("session", "session_output_invalid");
      if (expired()) return failed("timeout", "execution_max");
      if (!(await step({ at: "session_done" }))) return writeFailed();

      // Step 6: ONE proof attempt, under a fresh gated supervisor whose identity is durable before its gate.
      const proveToken = randomBytes(16).toString("hex");
      const proveBase = path.join(dir, tokenDirName(proveToken));
      const proveArgs = ["executor-prove", "--executor-dir", path.join(proveBase, "executor"), "--order", path.join(proveBase, ORDER_FILE)];
      let prover: GatedRun;
      try {
        prover = await this.#deps.startGated(this.#deps.config.deliveryBin, proveArgs, {
          cwd: dir, env: this.#environment(), timeoutMs: Math.max(1, call.deadlineAtMs - now()), deadlineAtMs: this.#wall(call.deadlineAtMs), token: proveToken, fileSizeLimitKiB, ...grace,
        });
      } catch {
        return failed("prove", "supervisor_not_started");
      }
      active.runs.push(prover);
      active.identities.push(prover.identity);
      if (!(await step({ at: "prover_started", supervisor: prover.identity }))) return writeFailed();
      // The directory takes the prover's token. The gate is closed and the session's group is confirmed empty, so
      // nothing runs under either name.
      try {
        renameSync(sessionBase, proveBase);
      } catch {
        return failed("storage", "run_dir");
      }
      if (expired()) return failed("timeout", "execution_max");
      prover.openGate();
      const proved = await this.#watch(prover, dir);
      if (proved.overBytes) return failed("storage", "run_bytes");
      if (proved.code !== 0) {
        if (proved.code === 124) return expired() ? failed("timeout", "execution_max") : failed("prove", "prove_timeout");
        return this.#runRootRefusesWrites(dir) ? failed("storage", "run_fs_full") : failed("prove", "prove_failed");
      }
      if (!proved.groupConfirmedEmpty) return failed("prove", "group_unconfirmed");
      if (expired()) return failed("timeout", "execution_max");
      // The bundle, read from the run root and checked; the executor publishes its own copy outside it.
      const bundle = readRegular(path.join(proveBase, BUNDLE_FILE), MAX_BUNDLE_BYTES);
      if (bundle === "too_large") return failed("prove", "bundle_too_large");
      if (bundle === undefined || bundle.length === 0) return failed("prove", "bundle_missing");
      try {
        JSON.parse(bundle.toString("utf8"));
      } catch {
        return failed("prove", "bundle_invalid");
      }
      return { outcome: "bundle", bundle, responseText: suppliedTextOf(payload), responseSha256: responseSha256(payload) };
    } catch {
      return failed("storage", "runner_error");
    } finally {
      // Whatever the outcome: the stream and the forwarder are closed and every supervisor is told to stop (before its
      // gate that is nothing; after it, the whole group). Confirmation and removal are `cleanup`'s.
      refuseUpstream(new Error("no upstream"));
      active.socket?.destroy();
      active.forwarder?.close();
      for (const run of active.runs) await run.stop().catch(() => undefined);
    }
  }

  /** Waits for a supervisor to end, measuring the run directory meanwhile; at 90% of the bound the group is stopped. */
  async #watch(run: GatedRun, dir: string): Promise<{ code: number; groupConfirmedEmpty: boolean; overBytes: boolean }> {
    const limit = this.#deps.bounds.runFsBytesMax * 0.9;
    let overBytes = false;
    const poll = setInterval(() => {
      if (overBytes || treeBytes(dir) < limit) return;
      overBytes = true;
      void run.stop().catch(() => undefined);
    }, this.#deps.pollMs ?? DEFAULT_POLL_MS);
    try {
      const done = await run.done;
      return { ...done, overBytes };
    } finally {
      clearInterval(poll);
    }
  }

  // ---- containment and removal ----------------------------------------------------------------------------------

  /** C1's recovery check for every identity. `false` as soon as one is not confirmed gone; nothing is deleted by this. */
  async #allGone(identities: readonly SupervisorIdentityRef[]): Promise<boolean> {
    for (const identity of identities) {
      let answer: "empty" | "ambiguous";
      try {
        answer = await this.#deps.confirmGroupGone(identity);
      } catch {
        return false;
      }
      if (answer !== "empty") return false;
    }
    return true;
  }

  /**
   * Removes the run directory an OWNED obligation names. `true` when it is absent afterwards (it may have been absent
   * already). A name that is not a run token, or an entry of that name that is not a real directory (a file, a
   * symbolic link), is never removed here.
   */
  #removeOwnedDirectory(name: string): boolean {
    if (!RUN_TOKEN.test(name)) return false;
    const target = path.join(this.#runDir, name);
    try {
      if (!lstatSync(target).isDirectory()) return false;
    } catch (error) {
      return errorCode(error) === "ENOENT" && this.#synced();
    }
    return this.#removeEntry(target, true);
  }

  /**
   * The run root's directory is synced before ANY removal is reported — also when the entry was already absent: an
   * earlier attempt may have removed it and then failed to sync (or died before it could), and "absent" seen through
   * the cache is not yet "removed" on the run filesystem. A failed sync is not success.
   */
  #synced(): boolean {
    return (this.#deps.syncDirectory ?? fsyncDirectory)(this.#runDir);
  }

  #removeEntry(target: string, directory: boolean): boolean {
    try {
      rmSync(target, directory ? { recursive: true, force: true } : { force: true });
    } catch {
      return false;
    }
    try {
      lstatSync(target);
      return false;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return false;
    }
    // The removal is on disk before anyone is told it happened.
    return this.#synced();
  }

  /** What `cleanup`, `recover` and the operator's resolution of an EXECUTION do: containment of every identity, then removal. */
  async #cleanOwned(supervisors: readonly SupervisorIdentityRef[], runToken: string | undefined): Promise<boolean> {
    const active = runToken === undefined ? undefined : this.#active.get(runToken);
    if (active !== undefined) {
      active.socket?.destroy();
      active.forwarder?.close();
      for (const run of active.runs) await run.stop().catch(() => undefined);
    }
    // Every recorded identity, and every one this process started for the call (one may be missing from the record
    // when its durable write failed).
    const identities: SupervisorIdentityRef[] = [...supervisors];
    for (const own of active?.identities ?? []) {
      if (!identities.some((known) => known.pgid === own.pgid && known.token === own.token)) identities.push(own);
    }
    if (!(await this.#allGone(identities))) return false;
    if (runToken !== undefined && !this.#removeOwnedDirectory(runToken)) return false;
    if (runToken !== undefined) this.#active.delete(runToken);
    return true;
  }

  /** Design 7.3 step 8 for a call of this process. */
  async cleanup(record: ExecutionRecord): Promise<"done" | "unconfirmed"> {
    try {
      return (await this.#cleanOwned(record.supervisors, record.runToken)) ? "done" : "unconfirmed";
    } catch {
      return "unconfirmed";
    }
  }

  /**
   * AUTOMATIC recovery (design 7.4 (iv)–(v)). An unexpected entry and an `unowned` quarantine: always `unconfirmed`,
   * nothing looked at, nothing deleted. An owned obligation: every recorded identity confirmed gone (none recorded
   * counts as gone: nothing was started), then its run directory removed. Nothing is ever started here.
   */
  async recover(input: RecoveryInput): Promise<RecoveryOutput> {
    try {
      if (input.kind === "unexpected_entry") return { kind: "unconfirmed" };
      if (input.kind === "quarantine" && input.record.origin !== "execution") return { kind: "unconfirmed" };
      const record = input.record;
      return (await this.#cleanOwned(record.supervisors, record.runToken)) ? { kind: "cleaned" } : { kind: "unconfirmed" };
    } catch {
      return { kind: "unconfirmed" };
    }
  }

  /**
   * OPERATOR-AUTHORIZED resolution — its own code path, never reached from startup. Origin `execution`: the same
   * containment check, `cleaned` only if it passes. Origin `unowned`: the operator's statement is the containment
   * evidence; the named run-root entry (and only it) is removed.
   */
  async resolveByOperator(input: { record: QuarantineRecord; entryPresent: boolean; operatorConfirmed: true }): Promise<RecoveryOutput> {
    try {
      if (input.operatorConfirmed !== true) return { kind: "unconfirmed" };
      const record = input.record;
      if (record.origin === "execution") return (await this.#cleanOwned(record.supervisors, record.runToken)) ? { kind: "cleaned" } : { kind: "unconfirmed" };
      if (record.origin !== "unowned") return { kind: "unconfirmed" };
      if (!(await this.#allGone(record.supervisors))) return { kind: "unconfirmed" };
      return this.#removeUnownedEntry(record.entryName) ? { kind: "cleaned" } : { kind: "unconfirmed" };
    } catch {
      return { kind: "unconfirmed" };
    }
  }

  /** Only `resolveByOperator` calls this. The entry itself is removed: a symbolic link is unlinked, never followed. */
  #removeUnownedEntry(name: string | undefined): boolean {
    if (typeof name !== "string" || name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\0") || path.basename(name) !== name) return false;
    const target = path.join(this.#runDir, name);
    let directory: boolean;
    try {
      directory = lstatSync(target).isDirectory();
    } catch (error) {
      return errorCode(error) === "ENOENT" && this.#synced();
    }
    return this.#removeEntry(target, directory);
  }

  listRunRoot(): { name: string; isDirectory: boolean }[] | undefined {
    try {
      return listRunRoot(this.#runDir);
    } catch {
      return undefined;
    }
  }

  /** The configured binary, hashed now. */
  binarySha256(): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(this.#deps.config.deliveryBin);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", () => reject(new Error("delivery_binary_unreadable")));
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }
}

/** The real `CallRunner` (tasks 4A). Constructed once per service process, in `main.ts`. */
export function createRunner(deps: RunnerDeps): CallRunner {
  return new Runner(deps);
}

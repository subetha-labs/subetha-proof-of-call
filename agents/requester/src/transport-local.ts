import { chmodSync, copyFileSync, existsSync } from "node:fs";
import path from "node:path";

import {
  HANDOFF_VERSION,
  parseWorkResult,
  type ExecutionCallRef,
  type ExecutionTransport,
  type ExecutionTransportKind,
  type HandoffPackage,
  type LocalHandoffInput,
  type TlsMode,
  type TransportCollectResult,
  type TransportReserveResult,
  type TransportStartResult,
  type Trust,
  type WorkResult,
} from "../../../packages/protocol/src/index.js";
import { inside, privateDir, readBounded, readJson, sha256Hex, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { SupervisorIdentity } from "../../../packages/runtime/src/gated-exec.js";
import type { WorkerExecutionRecord } from "./worker-execution-port.js";

/**
 * Design 6.1: the execution transport. `plan-call` and `verify` depend only on this. The local transport is today's
 * hand-off to a worker on the same machine; the witness transport (`transport-witness.ts`) is the HTTP client of the
 * witness gateway.
 */

/** The fields of the requester's call record a transport reads (a structural subset of `CallRecord`). */
export interface TransportCall extends ExecutionCallRef {
  readonly api: { readonly method: "GET"; readonly host: string; readonly port: 443; readonly path: string };
  readonly tls: { readonly mode: TlsMode; readonly trust: Trust };
}

export interface RequesterTransport extends ExecutionTransport<TransportCall> {
  readonly kind: ExecutionTransportKind;
  /** Witness and requester-executor transports: the witness origin (the `witness` line of the signed text). */
  readonly witnessOrigin?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// The durable execution request (`calls/<n>/execution.json`, 0600; design 6.1)
// ---------------------------------------------------------------------------------------------------------------

export const EXECUTION_RECORD_VERSION = "subetha-exec-record-v1";

/**
 * The requester's own progress of one Verifier session (requester-executor design 5.5, 6). Not the witness's session
 * record: R only ever receives that one as a view (`lastView`).
 */
export type SessionState = "prepared" | "supervised" | "attach_sent" | "attached" | "gate_opened" | "session_done" | "bundle_ready" | `refused:${string}` | `failed:${string}` | "unknown";

export interface SessionProgress {
  readonly state: SessionState;
  /** Attach requests that may have left R, counted across restarts (the latch of design 5.2 step 6). */
  readonly attachAttempts: number;
  /** The gated supervisor of the current (or last) session attempt, recorded before its gate can open. */
  readonly supervisor?: SupervisorIdentity;
  /** The token in the name of the run directory that holds this call's session output (`executor-run-<token>/`). */
  readonly runDirToken?: string;
  /** Prove attempts, counted across restarts, and the supervisor of the current (or last) one. */
  readonly prove?: { readonly attempts: number; readonly supervisor?: SupervisorIdentity };
  readonly attachSentAtMs?: number;
  readonly attachedAtMs?: number;
  readonly gateOpenedAtMs?: number;
  /** sha256 of `private/secret.json` as the finished session left it (the commit of the session output). */
  readonly secretSha256?: string;
  /** For a `failed:session_exists`: how the witness says the existing session ended, if it did. */
  readonly endedReason?: string;
  /** sha256 of the published `bundle.local.json`. */
  readonly bundleSha256?: string;
  readonly sessionResponseSha256?: string;
  /** The last session view the witness served for this purchase. */
  readonly lastView?: unknown;
}

export interface ExecutionRecord {
  readonly version: typeof EXECUTION_RECORD_VERSION;
  readonly transport: ExecutionTransportKind;
  readonly witnessOrigin?: string;
  readonly idempotencyKey: string;
  readonly slotId?: string;
  /** The 7.3 text R built from its own call record, its signature and expiry (witness transport only). */
  readonly text?: string;
  readonly signature?: string;
  readonly expiresAtMs?: number;
  /** Whether a request may have reached the gateway (set before the first POST is sent). */
  readonly sent?: boolean;
  /** Set by plan-call when it found this record on resume (not created in this run): the transport reads first. */
  readonly recovered?: boolean;
  /** The last view seen, without the bundle bytes. */
  readonly lastView?: unknown;
  /** Requester-executor transport only (design 6). */
  readonly session?: SessionProgress;
  /**
   * Worker-executor transport only (worker-executor design 4, 8.4): the members that transport writes, through its
   * own writer (`worker-execution-port.ts`, where each is described). `readExecution` hands them on AS SAVED, without
   * checking their shapes: code that acts on one of them reads the record with that file's strict readers
   * (`readWorkerExecution`, `readWorkerEvidence`) instead.
   */
  readonly reservation?: WorkerExecutionRecord["reservation"];
  readonly grant?: WorkerExecutionRecord["grant"];
  readonly grantRegistration?: WorkerExecutionRecord["grantRegistration"];
  readonly handover?: WorkerExecutionRecord["handover"];
  readonly workerState?: WorkerExecutionRecord["workerState"];
  readonly statement?: WorkerExecutionRecord["statement"];
  readonly statementRejected?: WorkerExecutionRecord["statementRejected"];
  readonly lastState: string;
  readonly updatedAt: string;
}

export function callDirFor(home: string, callNumber: number): string {
  return path.join(home, "calls", String(callNumber));
}

export function executionFile(callDir: string): string {
  return path.join(callDir, "execution.json");
}

const HEX32 = /^[0-9a-f]{32}$/;

export function readExecution(callDir: string): ExecutionRecord | undefined {
  const raw = readJson(executionFile(callDir), 64 * 1024);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record["version"] !== EXECUTION_RECORD_VERSION) return undefined;
  if (record["transport"] !== "local" && record["transport"] !== "witness" && record["transport"] !== "requester-executor" && record["transport"] !== "worker-executor") return undefined;
  if (typeof record["idempotencyKey"] !== "string" || !HEX32.test(record["idempotencyKey"])) return undefined;
  if (typeof record["lastState"] !== "string") return undefined;
  return record as unknown as ExecutionRecord;
}

/** Durable write (temp, fsync, rename, fsync dir). */
export function writeExecution(callDir: string, record: ExecutionRecord): void {
  writePrivateJson(executionFile(callDir), record);
}

export function updateExecution(callDir: string, patch: Partial<Omit<ExecutionRecord, "version" | "transport" | "idempotencyKey">>, now: () => number): ExecutionRecord {
  const current = readExecution(callDir);
  if (current === undefined) throw new Error("execution record missing");
  const next: ExecutionRecord = { ...current, ...patch, updatedAt: new Date(now()).toISOString() };
  writeExecution(callDir, next);
  return next;
}

// ---------------------------------------------------------------------------------------------------------------
// Local hand-off input (`calls/<n>/local-handoff.json`)
// ---------------------------------------------------------------------------------------------------------------

export function localHandoffFile(callDir: string): string {
  return path.join(callDir, "local-handoff.json");
}

export function readLocalHandoff(callDir: string): LocalHandoffInput | undefined {
  const raw = readJson(localHandoffFile(callDir), 16 * 1024);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const deadlines = record["deadlines"] as Record<string, unknown> | undefined;
  if (typeof record["verifierAddress"] !== "string" || typeof deadlines !== "object" || deadlines === null) return undefined;
  const times = ["credentialExpiresAt", "sessionBy", "returnBundleBy"] as const;
  if (times.some((key) => !Number.isSafeInteger(deadlines[key]))) return undefined;
  return {
    verifierAddress: record["verifierAddress"],
    deadlines: { credentialExpiresAt: deadlines["credentialExpiresAt"] as number, sessionBy: deadlines["sessionBy"] as number, returnBundleBy: deadlines["returnBundleBy"] as number },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// LocalHandoffTransport: today's behaviour behind the transport interface
// ---------------------------------------------------------------------------------------------------------------

const MAX_BUNDLE_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;

export class LocalHandoffTransport implements RequesterTransport {
  readonly kind = "local" as const;
  readonly #home: string;
  readonly #handoffDir: string;

  constructor(options: { readonly home: string; readonly handoffDir: string }) {
    this.#home = options.home;
    this.#handoffDir = options.handoffDir;
  }

  handoffCallDir(callNumber: number): string {
    return path.join(this.#handoffDir, `call-${callNumber}`);
  }

  async reserve(): Promise<TransportReserveResult> {
    return { ok: true };
  }

  /**
   * Plan-call step 8 as it was: the final order (the lab's own output file, with the bearer header), the Verifier
   * address and the deadlines, written into the directory shared with the worker. Nothing else is handed over.
   */
  async start(call: TransportCall, ctx: { readonly ownerKey: string; readonly finalOrder: Buffer; readonly idempotencyKey: string; readonly slotId?: string; readonly local?: LocalHandoffInput }): Promise<TransportStartResult> {
    const local = ctx.local;
    if (local === undefined) return { outcome: "refused", reason: "local_handoff_missing" };
    const callDir = callDirFor(this.#home, call.callNumber);
    const orderFinal = path.join(callDir, "order_final.json");
    if (!existsSync(orderFinal)) return { outcome: "refused", reason: "final_order_missing" };
    const handoffCallDir = privateDir(this.handoffCallDir(call.callNumber));
    const pkg: HandoffPackage = { version: HANDOFF_VERSION, taskId: call.taskId, callNumber: call.callNumber, api: call.api, tls: call.tls, verifier: { address: local.verifierAddress }, finalOrderFile: "order_final.json", deadlines: local.deadlines };
    copyFileSync(orderFinal, path.join(handoffCallDir, "order_final.json"));
    chmodSync(path.join(handoffCallDir, "order_final.json"), 0o600);
    writePrivateJson(path.join(handoffCallDir, "handoff.json"), pkg);
    return { outcome: "started" };
  }

  /** `readWorkerOutput` as it was: the worker's result as untrusted data, and the bundle bytes if usable. Does not wait. */
  async collect(call: TransportCall): Promise<TransportCollectResult> {
    const handoffCallDir = this.handoffCallDir(call.callNumber);
    const raw = readJson(path.join(handoffCallDir, "result.json"), MAX_RESULT_BYTES);
    if (raw === undefined) return { earlyReason: "no_bundle", detail: "no_result" };
    const parsed = parseWorkResult(raw);
    if (!parsed.ok || parsed.value.taskId !== call.taskId || parsed.value.callNumber !== call.callNumber) return { earlyReason: "no_bundle", detail: "invalid_result" };
    const result: WorkResult = parsed.value;
    if (result.bundleFile === undefined) return { earlyReason: "no_bundle", detail: "no_bundle", result };
    let bundle: Buffer | undefined;
    try {
      bundle = readBounded(inside(handoffCallDir, result.bundleFile), MAX_BUNDLE_BYTES);
    } catch {
      bundle = undefined;
    }
    if (bundle === undefined || bundle.length === 0) return { earlyReason: "no_bundle", detail: "no_bundle", result };
    return { bundle, bundleSha256: sha256Hex(bundle), result };
  }
}

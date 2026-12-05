import { closeSync, existsSync, fsyncSync, openSync, rmSync } from "node:fs";
import path from "node:path";

import {
  canonicalFinalOrder,
  finalOrderSha256,
  GRANT_ERRORS,
  GRANT_VERSION,
  grantSha256,
  grantText,
  grantViewBody,
  grantViewIsOwn,
  handoverSha256,
  isChecksumAddress,
  isSessionPathPaymentId,
  isSignatureHex,
  isWitnessOrigin,
  MAX_BUNDLE_BYTES,
  MAX_FINAL_ORDER_BYTES,
  MAX_SEQ,
  parseExecutionStateAnswer,
  parseGrantError,
  parseGrantJson,
  parseGrantView,
  parseReserveExecutionOutput,
  WORKER_EXECUTION_STATES,
  WORKER_EXECUTOR_THRESHOLDS,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateOk,
  type ExecutionStatementDefect,
  type GrantView,
  type TransportCollectResult,
  type TransportStartResult,
  type WorkerFailureStage,
} from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, sha256Hex, writeAll, writePrivate } from "../../../packages/runtime/src/fsutil.js";
import { noBundleReason } from "./attribution.js";
import { callDirFor, type TransportCall } from "./transport-local.js";
import {
  GRANT_VIEW_FILE,
  readReservationNote,
  statementEvidenceOf,
  readWorkerExecution,
  reservationNoteFile,
  updateWorkerExecution,
  WORKER_BUNDLE_FILE,
  WORKER_EXECUTOR_KIND,
  writeReservationNote,
  type GrantWitnessAccess,
  type ReservationBinding,
  type StatementRejection,
  type WorkerStatementEvidence,
  type WorkerExecutionPort,
  type WorkerExecutionRecord,
} from "./worker-execution-port.js";

/**
 * Worker-executor design 9 (and 2, 4, 8.1): the requester's side of one call whose TLS session and proof the hired
 * worker runs. Behind the transport interface it reserves the worker's executor, registers a purchase-bound grant at
 * the witness, hands the final order to the worker, and collects the bundle and the worker's statement.
 *
 * What this transport never does (WM-5, WR-2, WR-8). It buys nothing. It attaches no Verifier session and asks the
 * witness for no execution: it holds no code for either. It builds at most one grant per purchase and hands over at
 * most one content. Nothing falls back to another mode.
 *
 * Money and the credential — the order of `start`, each step durable BEFORE the action it records:
 *   1. `K_reg`: at least `tRegisterMs` of the credential and of the session window remain, or nothing is registered;
 *   2. the grant: text 7.5 from R's own call record only, signed with the funding key, written (fsync);
 *   3. `grantRegistration: sent` written, then `POST /v1/verifier-grants`; the answer noted durably;
 *   4. `K_ho`: at least `tHandoverMs` of the credential, the session window and the grant remain AND the worker's
 *      reservation has not expired, or nothing is handed over — the credential never leaves R;
 *   5. the latch: `handover: sent` with the digest of exactly what will be sent, written (fsync);
 *   6. `execute_call`.
 * A refusal at any step is terminal and recorded: the call is paid and not verified, and nothing later re-opens it.
 *
 * Uncertainty. After a lost answer only these are ever sent: the identical registration (the witness answers it as a
 * retrieval), `execution_state`, the identical `execute_call` (rebuilt from the persisted grant and reservation and
 * compared with the latched digest before it leaves; sent again only while step 4's margins still hold and only after
 * the worker said it has no execution for this call), and the grant view read. Never a new grant, a new purchase, or
 * a second attach request to anyone: the worker makes its one attach attempt, and R cannot ask for another.
 *
 * What R concludes about the purchase's claim when no bundle comes back is read from the witness's authenticated view
 * (`noBundleReason`); when that cannot be read the conclusion is `attach_outcome_unknown` until a later `collect`
 * reads it.
 *
 * Secrets. The final order (it carries the payment credential) is read from R's own `order_final.json` when a
 * hand-over is built and is passed to the worker's port and to nothing else; it is in no record, log or error of this
 * file. The owner key is passed to the witness access only. This file writes no log line.
 *
 * What the worker sends back. W holds the credential after the hand-over, so nothing W writes is stored or returned
 * because of its shape: a failure keeps its stage (a frozen set) and no reason; a statement is stored only after each
 * part was checked against R's own values and the pinned key, and then as R's values with the verified signature;
 * `recordRetainUntilMs` is not stored; anything rejected leaves a fixed code. (`reservationId` is W's choice too, but
 * it is fixed before the purchase, when no credential exists.) The residual, stated plainly: two things W chooses are
 * kept because the design requires them — the bundle bytes (`bundle.json`, design 8.1) and the bytes of a signature
 * that verifies under W's key. A malicious worker can encode what it likes in either; R cannot exclude that.
 *
 * Structurally an `ExecutionTransport<TransportCall>` (tasks section 4A): it carries no `implements` clause, because
 * the kind `worker-executor` enters the protocol's union with task WR2.
 */
export interface WorkerExecutorTransportDeps {
  /** The worker's three tools for this hire's task. Its task id must be the task id of the call records (`call.taskId`). */
  readonly port: WorkerExecutionPort;
  readonly witness: GrantWitnessAccess;
  /** The worker's signing address pinned in the hire record: the grantee of every grant of this hire. */
  readonly workerAddress: string;
  /** The address of the funding key (the purchase's payer): what a restricted witness lists. */
  readonly payerAddress: string;
  /** EIP-191 signature with the funding key that signed the purchase. */
  readonly signText: (text: string) => Promise<string>;
  /** R's private home (`calls/<n>/execution.json` lives there). */
  readonly home: string;
  readonly now: () => number;
  /** Default: `WORKER_EXECUTOR_THRESHOLDS`. Tests widen the type on their side. */
  readonly thresholds?: typeof WORKER_EXECUTOR_THRESHOLDS;
  // Additions to section 4A, all optional (a caller that passes none gets the design's behaviour):
  /**
   * The sha256 of the v2 acceptance text of THIS hire (`acceptanceSha256V2` of the text R rebuilt and whose signature
   * R verified against the pinned worker address) — a value, or a function read when a bundle arrives (the hire may
   * build the transport before the acceptance exists). W's execution statement is checked against it before anything
   * of the statement is stored. Without it no statement can be checked: the bundle is still collected, the record
   * says `statement_unchecked`, and the call cannot be attributed.
   */
  readonly acceptanceSha256?: string | (() => string | undefined);
  /** Default: a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** `collect`'s first poll interval; it doubles up to `maxPollMs`. Defaults 1 s and 5 s (design 8.1). */
  readonly pollMs?: number;
  readonly maxPollMs?: number;
  /** How long `collect` waits for another process that owns this call right now; default 30 s. */
  readonly lockWaitMs?: number;
}

/** In the call directory: held by the one process that drives this call's registration, hand-over or collection. */
export const HANDOVER_LOCK_FILE = "handover.lock";
/** A grant lives this long at most (design 2, "Grant expiry"). */
const GRANT_TTL_MS = 60_000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_MAX_POLL_MS = 5_000;
const DEFAULT_LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 100;
const LOCK_VERSION = "subetha-requester-handover-lock-v1";
/** Sends of the registration inside one `start` or one pass of `collect`: the first and one identical replay. */
const REGISTRATION_SENDS = 2;

type Reservation = NonNullable<WorkerExecutionRecord["reservation"]>;
type Grant = NonNullable<WorkerExecutionRecord["grant"]>;
/** Where driving a call stopped. `unknown`: an answer was lost; only the identical replays and reads follow. */
type Drive = { readonly at: "handed_over"; readonly fresh: boolean } | { readonly at: "unknown" } | { readonly at: "ended"; readonly reason: string };
type ViewRead = { readonly kind: "view"; readonly view: GrantView } | { readonly kind: "none" } | { readonly kind: "unreadable" };
type Registered = { readonly kind: "view"; readonly view: GrantView } | { readonly kind: "refused"; readonly code: string } | { readonly kind: "ambiguous" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isWorkerState(value: string): boolean {
  return (WORKER_EXECUTION_STATES as readonly string[]).includes(value);
}
/** The reason a terminal step state ends the call with. */
function endedReasonOf(record: WorkerExecutionRecord): string | undefined {
  const registration = record.grantRegistration?.lastState;
  if (registration !== undefined) {
    if (registration.startsWith("not_sent:")) return registration.slice("not_sent:".length);
    if (registration.startsWith("refused:")) return `grant_refused:${registration.slice("refused:".length)}`;
  }
  const handover = record.handover?.lastState;
  if (handover !== undefined) {
    if (handover.startsWith("not_sent:")) return handover.slice("not_sent:".length);
    if (handover.startsWith("refused:")) return `handover_refused:${handover.slice("refused:".length)}`;
    if (handover.startsWith("failed:")) return handover.slice("failed:".length);
  }
  return undefined;
}

const queues = new Map<string, Promise<unknown>>();
/** One operation at a time per call directory in this process. */
async function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  queues.set(key, run);
  try {
    return await run;
  } finally {
    if (queues.get(key) === run) queues.delete(key);
  }
}

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only "no such process" says it is gone; anything else (not permitted, say) is a live process.
    return (error as { code?: unknown }).code === "ESRCH";
  }
}

/**
 * Takes the call's lock file, or answers `undefined` when another owner may hold it. The file is created exclusively
 * and names its owner. An existing lock is replaced only when its owner's process certainly does not exist; an
 * unreadable file, a live process with that pid or an interrupted take-over leaves it alone. When in doubt the caller
 * does nothing. (This transport starts no process, so a dead owner leaves nothing running behind.)
 */
function tryLock(file: string): { release(): void } | undefined {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const create = (): boolean => {
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if ((error as { code?: unknown }).code === "EEXIST") return false;
      throw error;
    }
    try {
      writeAll(fd, Buffer.from(`${JSON.stringify({ version: LOCK_VERSION, pid: process.pid, token })}\n`));
      fsyncSync(fd);
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    } finally {
      closeSync(fd);
    }
    return true;
  };
  const held = {
    release: (): void => {
      const owner = readJson(file, 4096);
      if (isRecord(owner) && owner["token"] === token) rmSync(file, { force: true });
    },
  };
  if (create()) return held;
  const owner = readJson(file, 4096);
  if (!isRecord(owner) || owner["version"] !== LOCK_VERSION || typeof owner["pid"] !== "number" || !Number.isSafeInteger(owner["pid"]) || owner["pid"] <= 1 || typeof owner["token"] !== "string") return undefined;
  if (owner["pid"] === process.pid || !pidGone(owner["pid"])) return undefined;
  const guard = `${file}.takeover`;
  let guardFd: number;
  try {
    guardFd = openSync(guard, "wx", 0o600);
  } catch {
    return undefined;
  }
  try {
    const again = readJson(file, 4096);
    if (!isRecord(again) || again["token"] !== owner["token"]) return undefined;
    rmSync(file, { force: true });
    return create() ? held : undefined;
  } finally {
    closeSync(guardFd);
    rmSync(guard, { force: true });
  }
}

export class WorkerExecutorTransport {
  readonly kind = WORKER_EXECUTOR_KIND;
  readonly witnessOrigin: string;
  readonly #deps: WorkerExecutorTransportDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #thresholds: typeof WORKER_EXECUTOR_THRESHOLDS;
  readonly #binding: ReservationBinding;

  constructor(deps: WorkerExecutorTransportDeps) {
    if (!isWitnessOrigin(deps.witness.origin)) throw new Error("witness origin must be a serialized https origin (or http on loopback)");
    if (!isChecksumAddress(deps.workerAddress)) throw new Error("the worker address must be an EIP-55 address");
    if (!isChecksumAddress(deps.payerAddress)) throw new Error("the payer address must be an EIP-55 address");
    this.witnessOrigin = deps.witness.origin;
    this.#deps = deps;
    this.#now = deps.now;
    this.#sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#thresholds = deps.thresholds ?? WORKER_EXECUTOR_THRESHOLDS;
    // The optional timing members: a zero, negative or non-finite interval would make `collect` spin or never wake.
    for (const interval of [deps.pollMs, deps.maxPollMs]) {
      if (interval !== undefined && (!Number.isFinite(interval) || interval <= 0)) throw new Error("the poll intervals must be positive finite numbers of milliseconds");
    }
    if (deps.pollMs !== undefined && deps.maxPollMs !== undefined && deps.maxPollMs < deps.pollMs) throw new Error("maxPollMs must not be below pollMs");
    if (deps.lockWaitMs !== undefined && (!Number.isFinite(deps.lockWaitMs) || deps.lockWaitMs < 0)) throw new Error("lockWaitMs must be a finite number of milliseconds, zero or more");
    this.#binding = { workerAddress: deps.workerAddress, witnessOrigin: deps.witness.origin };
  }

  // -------------------------------------------------------------------------------------------------------------
  // reserve: before the quote. Nothing has been quoted, signed or paid; every refusal here costs nothing.
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Design 9, 2. In this order: the seq is required; the witness's description is read fresh and must offer the mode
   * to this payer (nothing is asked of W otherwise); that exchange and the `reserve_execution` exchange are timed
   * (the network pre-check); the reservation is noted durably. A reservation W granted in a call that is then refused
   * here is left to expire.
   */
  async reserve(input: { readonly profileId: string; readonly requestId: string; readonly worker?: { readonly seq: number } }): Promise<{ ok: true; slotId?: string; expiresAtMs?: number } | { ok: false; reason: string; retryAfterMs?: number }> {
    const seq = input.worker?.seq;
    if (seq === undefined || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SEQ) return { ok: false, reason: "worker_seq_missing" };

    const witnessAt = this.#now();
    let description: unknown;
    try {
      description = await this.#deps.witness.describe();
    } catch {
      return { ok: false, reason: "witness_unreachable" };
    }
    const witnessTook = this.#now() - witnessAt;
    if (!this.#offered(description)) return { ok: false, reason: "mode_unavailable" };
    if (witnessTook > this.#thresholds.maxPrecheckRoundTripMs) return { ok: false, reason: "network_out_of_scope" };

    const workerAt = this.#now();
    let raw: unknown;
    try {
      raw = await this.#deps.port.reserve(seq);
    } catch {
      raw = { ok: false, reason: "transport" };
    }
    const workerTook = this.#now() - workerAt;
    if (isRecord(raw) && raw["ok"] === false && raw["reason"] === "transport") return { ok: false, reason: "worker_unreachable" };
    // The port's answer is checked again here: nothing a port returns is trusted for its shape.
    const answer = parseReserveExecutionOutput(raw);
    if (!answer.ok) return { ok: false, reason: "worker_unreachable" };
    if (!answer.value.ok) return { ok: false, reason: answer.value.reason, ...(answer.value.retryAfterMs === undefined ? {} : { retryAfterMs: answer.value.retryAfterMs }) };
    if (workerTook > this.#thresholds.maxPrecheckRoundTripMs) return { ok: false, reason: "network_out_of_scope" };
    const reservation: Reservation = { reservationId: answer.value.reservationId, expiresAtMs: answer.value.expiresAtMs, seq };
    if (reservation.expiresAtMs <= this.#now()) return { ok: false, reason: "reservation_expired" };
    try {
      // A note under this id for another seq, expiry, worker or witness is never replaced.
      if (!writeReservationNote(this.#deps.home, reservation, this.#binding)) return { ok: false, reason: "reservation_conflict" };
    } catch {
      // Without the note `start` could not name the seq after a restart: do not buy.
      return { ok: false, reason: "reservation_not_recorded" };
    }
    return { ok: true, slotId: reservation.reservationId, expiresAtMs: reservation.expiresAtMs };
  }

  /**
   * Whether the description offers this mode to this payer (design 9): its origin is the configured one;
   * `worker-executor` is in `modes`, or in `modesRestricted` with this payer in `restricted.payers`; and
   * `verifierGrants` (the published limits of the grant path) is present.
   */
  #offered(description: unknown): boolean {
    if (!isRecord(description) || description["origin"] !== this.witnessOrigin) return false;
    if (!isRecord(description["verifierGrants"])) return false;
    const has = (list: unknown, item: string): boolean => Array.isArray(list) && list.includes(item);
    if (has(description["modes"], WORKER_EXECUTOR_KIND)) return true;
    const restricted = description["restricted"];
    return has(description["modesRestricted"], WORKER_EXECUTOR_KIND) && isRecord(restricted) && has(restricted["payers"], this.#deps.payerAddress);
  }

  // -------------------------------------------------------------------------------------------------------------
  // start: after finalize. Registers the grant and hands over, or stops before the credential leaves R.
  // -------------------------------------------------------------------------------------------------------------

  /** Design 9. Never throws on ambiguity: `unknown`, and only reads and identical replays follow. */
  async start(call: TransportCall, ctx: { readonly ownerKey: string; readonly finalOrder: Buffer; readonly idempotencyKey: string; readonly slotId?: string }): Promise<TransportStartResult> {
    const record = this.#record(call);
    if (record === undefined || record.idempotencyKey !== ctx.idempotencyKey) return { outcome: "refused", reason: "execution_record_missing" };
    let result: Drive | "busy";
    try {
      // Everything that can refuse this call is decided as its one owner and recorded before it is answered, so no
      // later `start` or `collect` — of this process or another — can take the call further after a refusal.
      result = await this.#owned(call, 0, () => this.#drive(call, ctx.ownerKey, ctx.slotId, ctx.finalOrder));
    } catch {
      return { outcome: "unknown" };
    }
    // `busy`: another process owns this call right now; nothing was read as final or sent here.
    if (result === "busy" || result.at === "unknown") return { outcome: "unknown" };
    if (result.at === "ended") return { outcome: "refused", reason: result.reason };
    return { outcome: result.fresh ? "started" : "exists" };
  }

  /** One owner per call: one at a time in this process, and across processes by the lock file in the call directory. */
  async #owned<T>(call: TransportCall, waitMs: number, work: () => Promise<T>): Promise<T | "busy"> {
    const callDir = this.#callDir(call);
    return exclusive(callDir, async () => {
      const until = Date.now() + waitMs;
      let lock = tryLock(path.join(callDir, HANDOVER_LOCK_FILE));
      while (lock === undefined && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
        lock = tryLock(path.join(callDir, HANDOVER_LOCK_FILE));
      }
      if (lock === undefined) return "busy";
      try {
        return await work();
      } finally {
        lock.release();
      }
    });
  }

  #callDir(call: TransportCall): string {
    return callDirFor(this.#deps.home, call.callNumber);
  }

  #record(call: TransportCall): WorkerExecutionRecord | undefined {
    const record = readWorkerExecution(this.#callDir(call));
    if (record === undefined || record.witnessOrigin !== this.witnessOrigin) return undefined;
    const execution = call.execution as { readonly idempotencyKey?: unknown } | undefined;
    if (execution !== undefined && execution.idempotencyKey !== record.idempotencyKey) return undefined;
    return record;
  }

  #save(callDir: string, patch: Parameters<typeof updateWorkerExecution>[1], clear?: Parameters<typeof updateWorkerExecution>[3]): WorkerExecutionRecord {
    return updateWorkerExecution(callDir, patch, this.#now, clear);
  }

  /** A terminal stop BEFORE anything of the step was sent, recorded durably. */
  #stopRegistration(callDir: string, reason: string): Drive {
    // A registration that was already sent stays on record as sent: the stop is then the hand-over's.
    if (readWorkerExecution(callDir)?.grantRegistration?.sentAtMs !== undefined) return this.#stopHandover(callDir, reason);
    this.#save(callDir, { grantRegistration: { lastState: `not_sent:${reason}` }, lastState: `not_verified:${reason}` });
    return { at: "ended", reason };
  }
  #stopHandover(callDir: string, reason: string): Drive {
    this.#save(callDir, { handover: { lastState: `not_sent:${reason}` }, lastState: `not_verified:${reason}` });
    return { at: "ended", reason };
  }

  /** What remains, in ms, of everything a step depends on. */
  #left(call: TransportCall, grantExpiresAtMs?: number): number {
    const deadlines = call.deadlines!;
    return Math.min(deadlines.credentialExpiresAt, deadlines.sessionBy, grantExpiresAtMs ?? Number.MAX_SAFE_INTEGER) - this.#now();
  }

  /** The state machine of one call, from its durable record. Used by `start` and, to resolve what is open, by `collect`. */
  async #drive(call: TransportCall, ownerKey: string, slotId?: string, given?: Buffer): Promise<Drive> {
    const callDir = this.#callDir(call);
    let record = this.#record(call);
    if (record === undefined) return { at: "ended", reason: "execution_record_missing" };
    if (call.deadlines === undefined || call.finalOrderSha256 === undefined) return { at: "ended", reason: "call_not_finalized" };
    const ended = endedReasonOf(record);
    if (ended !== undefined) return { at: "ended", reason: ended };

    // `start` only: the digest R grants must be the digest of the bytes R itself published (as the other transports
    // require). A mismatch ends the call durably. A latch that already exists is never overwritten: that hand-over
    // was built from R's own file under the same digest, and this caller is refused without anything being sent.
    if (given !== undefined && finalOrderSha256(given) !== call.finalOrderSha256) {
      if (record.handover?.sentAtMs !== undefined) return { at: "ended", reason: "final_order_digest_mismatch" };
      return this.#stopRegistration(callDir, "final_order_digest_mismatch");
    }

    // The latch is set: the credential may have left R. From here only reads and the identical replay.
    if (record.handover?.sentAtMs !== undefined) {
      if (isWorkerState(record.handover.lastState)) return { at: "handed_over", fresh: false };
      return this.#resolveHandover(call, callDir, record);
    }

    // Before anything is built: the call is one this mode can run at all.
    if (!isSessionPathPaymentId(call.paymentId)) return this.#stopRegistration(callDir, "payment_id_unroutable");
    if (call.tls.mode !== "proxy") return this.#stopRegistration(callDir, "tls_mode_not_proxy");

    // W's reservation for this call: from the record, else from the note `reserve` wrote under the slot id.
    let reservation = record.reservation;
    if (reservation === undefined) {
      const id = slotId ?? record.slotId;
      reservation = id === undefined ? undefined : readReservationNote(this.#deps.home, id, this.#binding);
      if (reservation === undefined) return this.#stopRegistration(callDir, "reservation_unknown");
      record = this.#save(callDir, { reservation });
      // The call's record now carries it durably; the note has no further reader.
      rmSync(reservationNoteFile(this.#deps.home, reservation.reservationId), { force: true });
    } else if (slotId !== undefined && slotId !== reservation.reservationId) {
      return this.#stopRegistration(callDir, "reservation_unknown");
    }

    // R's own published order must be the order whose digest the call record carries (the digest the grant binds).
    if (this.#canonicalOrder(callDir, call) === undefined) return this.#stopRegistration(callDir, "final_order_digest_mismatch");

    // The grant: one per purchase. A persisted one is the grant; it is never built a second time.
    let grant = record.grant;
    if (grant === undefined) {
      const startedAt = this.#now();
      const deadlines = call.deadlines;
      // A reservation that has already expired can carry no hand-over: nothing is signed for it.
      if (reservation.expiresAtMs <= startedAt) return this.#stopRegistration(callDir, "reservation_expired");
      // K_reg (design 2): checked before anything is signed, so a call that is too late leaves no grant behind.
      if (deadlines.sessionBy - startedAt < this.#thresholds.tRegisterMs) return this.#stopRegistration(callDir, "session_deadline_passed");
      if (deadlines.credentialExpiresAt - startedAt < this.#thresholds.tRegisterMs) return this.#stopRegistration(callDir, "credential_lifetime_too_short");
      const expiresAtMs = Math.min(startedAt + GRANT_TTL_MS, deadlines.sessionBy, deadlines.credentialExpiresAt);
      let text: string;
      try {
        // R's own records only: the call record, the execution record's key, the pinned address, the configured origin.
        text = grantText({ witnessOrigin: this.witnessOrigin, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256, grantee: this.#deps.workerAddress, nonce: record.idempotencyKey, expiresAtMs });
      } catch {
        return this.#stopRegistration(callDir, "grant_text_invalid");
      }
      let signature: string;
      try {
        signature = await this.#deps.signText(text);
      } catch {
        return this.#stopRegistration(callDir, "grant_not_signed");
      }
      if (!isSignatureHex(signature)) return this.#stopRegistration(callDir, "grant_signature_malformed");
      grant = { text, signature, grantee: this.#deps.workerAddress, expiresAtMs, sha256: grantSha256(text) };
      // Durable before the registration is sent (WG-6).
      record = this.#save(callDir, { grant });
    } else if (!this.#grantIsOwn(call, record, grant)) {
      return this.#stopRegistration(callDir, "grant_record_mismatch");
    }
    const wire = this.#grantOf(call, record, grant);

    // Registration. `registered` is the only state from which a hand-over is built.
    let registration = record.grantRegistration;
    if (registration?.lastState !== "registered") {
      if (registration !== undefined && registration.lastState !== "sent" && registration.lastState !== "unknown") {
        // `lapsed` or `claimed`, noted earlier: the grant can no longer carry a hand-over.
        return this.#stopHandover(callDir, registration.lastState === "claimed" ? "claimed_before_handover" : "handover_deadline");
      }
      if (registration === undefined) {
        // K_reg again, immediately before the first send: signing and the durable write took time, and after a
        // restart the persisted grant may be near its end. The reservation likewise: expired, nothing is registered.
        if (reservation.expiresAtMs <= this.#now()) return this.#stopRegistration(callDir, "reservation_expired");
        if (this.#left(call, grant.expiresAtMs) < this.#thresholds.tRegisterMs) {
          const deadlines = call.deadlines;
          return this.#stopRegistration(callDir, deadlines.sessionBy - this.#now() < this.#thresholds.tRegisterMs ? "session_deadline_passed" : "credential_lifetime_too_short");
        }
        // Durable before the request leaves (WR-2).
        registration = this.#save(callDir, { grantRegistration: { sentAtMs: this.#now(), lastState: "sent" } }).grantRegistration!;
      } else if (this.#left(call, grant.expiresAtMs) < this.#thresholds.tHandoverMs) {
        // The earlier answer was lost and it is now too late to hand over whatever the witness would say: the
        // registration is not replayed any further, and nothing is handed over.
        return this.#stopHandover(callDir, "handover_deadline");
      }
      const sentAtMs = registration.sentAtMs ?? this.#now();
      const answer = await this.#register(wire, ownerKey, grant);
      if (answer.kind === "ambiguous") {
        this.#save(callDir, { grantRegistration: { sentAtMs, lastState: "unknown" } });
        return { at: "unknown" };
      }
      if (answer.kind === "refused") {
        this.#save(callDir, { grantRegistration: { sentAtMs, lastState: `refused:${answer.code}` }, lastState: `not_verified:grant_refused:${answer.code}` });
        return { at: "ended", reason: `grant_refused:${answer.code}` };
      }
      // The durable note of the answer (design 2: part of interval `a`, before `K_ho`).
      record = this.#save(callDir, { grantRegistration: { sentAtMs, lastState: answer.view.status, lastView: answer.view } });
      this.#saveView(callDir, answer.view);
      if (answer.view.status === "lapsed") return this.#stopHandover(callDir, "handover_deadline");
      if (answer.view.status === "claimed") return this.#stopHandover(callDir, "claimed_before_handover");
    }

    // The hand-over is built and validated FIRST (reading, canonicalising, encoding and hashing the order take time
    // on a slow disk); the clock is read after it.
    const built = this.#handover(callDir, call, reservation, wire);
    if (built === undefined) return this.#stopHandover(callDir, "final_order_digest_mismatch");
    // K_ho (design 2), immediately before the latch. Failing it, the credential never leaves R.
    if (this.#left(call, grant.expiresAtMs) < this.#thresholds.tHandoverMs || reservation.expiresAtMs <= this.#now()) return this.#stopHandover(callDir, "handover_deadline");
    // The latch (WR-2): durable before `execute_call` is sent, with the digest of exactly what is sent.
    this.#save(callDir, { handover: { sentAtMs: this.#now(), handoverSha256: built.digest, lastState: "sent" } });
    return this.#send(call, callDir, built, true);
  }

  /** R's own `order_final.json` in its canonical bytes, only if its digest is the call record's (design 3.2). */
  #canonicalOrder(callDir: string, call: TransportCall): Buffer | undefined {
    const raw = readBounded(path.join(callDir, "order_final.json"), MAX_FINAL_ORDER_BYTES + 1);
    const canonical = raw === undefined ? undefined : canonicalFinalOrder(raw, "lab");
    if (canonical === undefined || !canonical.ok || canonical.value.sha256 !== call.finalOrderSha256) return undefined;
    return canonical.value.bytes;
  }

  /** Whether a persisted grant is the 7.5 text of THIS call, for the pinned worker, with its own digest. */
  #grantIsOwn(call: TransportCall, record: WorkerExecutionRecord, grant: Grant): boolean {
    try {
      const text = grantText({ witnessOrigin: this.witnessOrigin, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256!, grantee: this.#deps.workerAddress, nonce: record.idempotencyKey, expiresAtMs: grant.expiresAtMs });
      return text === grant.text && grant.grantee === this.#deps.workerAddress && grantSha256(text) === grant.sha256;
    } catch {
      return false;
    }
  }

  #grantOf(call: TransportCall, record: WorkerExecutionRecord, grant: Grant): ExecutionGrant {
    return { version: GRANT_VERSION, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256!, grantee: grant.grantee, nonce: record.idempotencyKey, expiresAtMs: grant.expiresAtMs, payerSignature: grant.signature };
  }

  /**
   * `POST /v1/verifier-grants` with the persisted grant, and at most one identical replay when no usable answer came
   * (the witness answers an identical grant as a retrieval: nothing is renewed or consumed). A view counts only if it
   * is a view of THIS registration; a known error code only with its own status; `internal` and anything else is
   * ambiguous.
   */
  async #register(wire: ExecutionGrant, ownerKey: string, grant: Grant): Promise<Registered> {
    for (let attempt = 0; attempt < REGISTRATION_SENDS; attempt += 1) {
      let answer: { status: number; body: unknown };
      try {
        answer = await this.#deps.witness.register(wire, ownerKey);
      } catch {
        continue;
      }
      // The reader first (duplicate keys, 16 KiB), then the object parsers.
      const json = typeof answer.body === "string" || answer.body instanceof Uint8Array ? parseGrantJson(answer.body) : undefined;
      if (json === undefined || !json.ok) continue;
      if (answer.status === 200 || answer.status === 201) {
        const view = parseGrantView(json.value);
        if (view.ok && grantViewIsOwn(view.value, { origin: this.witnessOrigin, paymentId: wire.paymentId }) && view.value.grantSha256 === grant.sha256 && view.value.grantee === grant.grantee && view.value.expiresAtMs === grant.expiresAtMs) return { kind: "view", view: view.value };
        continue;
      }
      const error = parseGrantError(answer.status, json.value);
      if (error !== undefined && error.code !== "internal" && Object.hasOwn(GRANT_ERRORS, error.code)) return { kind: "refused", code: error.code };
    }
    return { kind: "ambiguous" };
  }

  /** The hand-over of this call, rebuilt from R's own files each time: the same bytes every time, or nothing. */
  #handover(callDir: string, call: TransportCall, reservation: Reservation, grant: ExecutionGrant): { readonly input: Omit<ExecuteCallInput, "taskId" | "taskSecret">; readonly digest: string } | undefined {
    const order = this.#canonicalOrder(callDir, call);
    if (order === undefined) return undefined;
    const input = {
      seq: reservation.seq,
      reservationId: reservation.reservationId,
      grant,
      // The canonical bytes, never the file's own bytes (design 3.2): what W requires and hashes.
      finalOrderB64: order.toString("base64"),
      target: { host: call.api.host, port: 443 as const, path: call.api.path, method: "GET" as const },
      deadlines: { credentialExpiresAt: call.deadlines!.credentialExpiresAt, sessionBy: call.deadlines!.sessionBy },
    };
    try {
      // The digest excludes the task secret, which this transport never holds: a placeholder stands in for it.
      return { input, digest: handoverSha256({ ...input, taskId: call.taskId, taskSecret: "0".repeat(64) }) };
    } catch {
      return undefined;
    }
  }

  /** `execute_call`, once. `first`: this is the send the latch was just written for. */
  async #send(call: TransportCall, callDir: string, built: { readonly input: Omit<ExecuteCallInput, "taskId" | "taskSecret">; readonly digest: string }, first: boolean): Promise<Drive> {
    const latch = readWorkerExecution(callDir)?.handover;
    // Never anything but what the latch names.
    if (latch?.sentAtMs === undefined || latch.handoverSha256 !== built.digest) return { at: "unknown" };
    let raw: unknown;
    try {
      raw = await this.#deps.port.execute(built.input);
    } catch {
      raw = { ok: false, reason: "transport" };
    }
    const answer = isRecord(raw) && raw["ok"] === false && raw["reason"] === "transport" ? undefined : parseExecutionStateAnswer(raw);
    if (answer !== undefined && answer.ok && !answer.value.ok) {
      // W refused: by its own rules nothing was launched and no execution exists for this hand-over.
      const code = answer.value.reason;
      this.#save(callDir, { handover: { sentAtMs: latch.sentAtMs, handoverSha256: built.digest, lastState: `refused:${code}` }, lastState: `not_verified:handover_refused:${code}` });
      return { at: "ended", reason: `handover_refused:${code}` };
    }
    if (answer !== undefined && answer.ok && answer.value.ok && answer.value.handoverSha256 === built.digest) {
      this.#noteState(call, callDir, answer.value, answer.statementDefect);
      return { at: "handed_over", fresh: first };
    }
    // No usable answer (or a state for another hand-over, which is not an answer to this one).
    this.#save(callDir, { handover: { sentAtMs: latch.sentAtMs, handoverSha256: built.digest, lastState: "unknown" } });
    if (!first) return { at: "unknown" };
    const record = this.#record(call);
    return record === undefined ? { at: "unknown" } : this.#resolveHandover(call, callDir, record);
  }

  /**
   * The latch is set and W's answer is not known. First `execution_state`. Only when W says it has no execution for
   * this call, and only while `K_ho`'s margins and the reservation still hold, the IDENTICAL `execute_call` is sent
   * once more; otherwise nothing is sent and the hand-over is recorded as not admitted.
   */
  async #resolveHandover(call: TransportCall, callDir: string, record: WorkerExecutionRecord): Promise<Drive> {
    const latch = record.handover!;
    const reservation = record.reservation;
    const grant = record.grant;
    if (reservation === undefined || grant === undefined || latch.handoverSha256 === undefined || !this.#grantIsOwn(call, record, grant)) return { at: "unknown" };
    let raw: unknown;
    try {
      raw = await this.#deps.port.state(reservation.seq);
    } catch {
      raw = { ok: false, reason: "transport" };
    }
    const answer = isRecord(raw) && raw["ok"] === false && raw["reason"] === "transport" ? undefined : parseExecutionStateAnswer(raw);
    if (answer === undefined || !answer.ok) return { at: "unknown" };
    if (answer.value.ok) {
      if (answer.value.handoverSha256 !== latch.handoverSha256) return { at: "unknown" };
      this.#noteState(call, callDir, answer.value, answer.statementDefect);
      return { at: "handed_over", fresh: false };
    }
    if (answer.value.reason !== "execution_not_found") return { at: "unknown" };
    // Rebuilt first; the margins are read after it, immediately before the identical replay leaves.
    const built = this.#handover(callDir, call, reservation, this.#grantOf(call, record, grant));
    if (this.#left(call, grant.expiresAtMs) < this.#thresholds.tHandoverMs || reservation.expiresAtMs <= this.#now()) {
      // Too late for a first admission, and W has none: nothing will run. Never sent again.
      this.#save(callDir, { handover: { sentAtMs: latch.sentAtMs!, handoverSha256: latch.handoverSha256, lastState: "failed:handover_not_admitted" } });
      return { at: "ended", reason: "handover_not_admitted" };
    }
    if (built === undefined || built.digest !== latch.handoverSha256) {
      // What R could send now is not what the latch names: it is not sent.
      this.#save(callDir, { handover: { sentAtMs: latch.sentAtMs!, handoverSha256: latch.handoverSha256, lastState: "failed:handover_not_reproducible" } });
      return { at: "ended", reason: "handover_not_reproducible" };
    }
    return this.#send(call, callDir, built, false);
  }

  /** R's own acceptance digest for this hire, if the hire supplied one that is a digest. Never throws. */
  #acceptanceSha256(): string | undefined {
    const source = this.#deps.acceptanceSha256;
    try {
      const value = typeof source === "function" ? source() : source;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * W's state for the hand-over R sent, noted durably (never the bundle bytes). `statementDefect`: what
   * `parseExecutionStateAnswer` said of the same answer when it kept the bundle without a statement.
   */
  #noteState(call: TransportCall, callDir: string, state: ExecutionStateOk, statementDefect?: ExecutionStatementDefect): WorkerExecutionRecord {
    const current = readWorkerExecution(callDir);
    const latch = current?.handover;
    if (current === undefined || latch?.sentAtMs === undefined || latch.handoverSha256 === undefined) throw new Error("hand-over latch missing");
    const kept = current.workerState?.bundle;
    // The bundle's digest and size are R's own, computed from the bytes received — not the numbers W wrote beside them.
    const received = state.bundle === undefined ? undefined : Buffer.from(state.bundle.b64, "base64");
    const bundle = received === undefined ? undefined : { sha256: sha256Hex(received), bytes: received.length };
    // W's statement is W's to write, and W holds the credential. It is kept only for a bundle R received, and only
    // after every part of it was checked against R's own values and the pinned key (`statementEvidenceOf`); what is
    // stored is then R's values and the verified signature. Anything else leaves a fixed code — also a bundle that
    // came with no statement (`statement_missing`) or with something that is not one (`statement_malformed`): the
    // bundle is taken all the same, and a statement that is absent is never recorded as present. A failed
    // execution's statement is evidence of nothing R uses and is dropped.
    //
    // ONE RULE: the answer whose bundle R stores settles both statement members, and nothing else does.
    //  - Until a bundle is stored, every `bundle_ready` answer that carries a bundle REPLACES both members with what
    //    that answer itself gives — its verified statement and no code, or its code and no statement. Nothing of an
    //    earlier answer survives: not a statement the hand-over's own answer carried when the collected answer has
    //    none or a bad one (the record would otherwise say more than the collected answer did, or name a stale
    //    digest instead of the real defect), and not an old code beside a statement that is now kept. The answer R
    //    collects the bundle from is the last of these, so it is the one that stands.
    //  - Once this call's bundle is on disk as the record names it, no answer adds, replaces or removes them. A
    //    verdict is decided from these files and recomputed from them by every later reading; a statement that
    //    turned up afterwards must not make the files say more than the recorded verdict did.
    let statementPatch: { statement?: WorkerStatementEvidence; statementRejected?: StatementRejection } = {};
    let cleared: "statement" | "statementRejected" | undefined;
    if (state.state === "bundle_ready" && bundle !== undefined && this.#storedBundle(callDir) === undefined) {
      const read =
        state.statement === undefined
          ? { ok: false as const, code: statementDefect ?? ("statement_missing" as const) }
          : current.reservation === undefined || current.grant === undefined
            ? { ok: false as const, code: "statement_unchecked" as const }
            : statementEvidenceOf(state.statement, { taskId: call.taskId, seq: current.reservation.seq, paymentId: call.paymentId, grantSha256: current.grant.sha256, acceptanceSha256: this.#acceptanceSha256(), bundleSha256: bundle.sha256, workerAddress: this.#deps.workerAddress });
      statementPatch = read.ok ? { statement: read.evidence } : { statementRejected: read.code };
      cleared = read.ok ? "statementRejected" : "statement";
    }
    // A poll that shows what is already on record changes nothing on disk.
    const unchanged = latch.lastState === state.state && current.workerState?.state === state.state;
    if (unchanged && state.state !== "bundle_ready" && state.state !== "failed") return current;
    return this.#save(callDir, {
      handover: { sentAtMs: latch.sentAtMs, handoverSha256: latch.handoverSha256, lastState: state.state },
      workerState: {
        state: state.state,
        atMs: this.#now(),
        // `recordRetainUntilMs` is a number only W vouches for and R acts on nowhere: it is not kept.
        // The stage only (a frozen set). W's reason is free text of a party that holds the credential: never kept.
        ...(state.failure === undefined ? {} : { failure: { stage: state.failure.stage } }),
        ...(bundle !== undefined ? { bundle } : kept !== undefined && state.state === "bundle_ready" ? { bundle: kept } : {}),
      },
      ...statementPatch,
    }, cleared);
  }

  // -------------------------------------------------------------------------------------------------------------
  // collect: design 8.1
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Polls `execution_state` (1 s doubling to 5 s) until the bundle, a failure, or `returnBundleBy`. A bundle is kept
   * only if it decodes canonically, is at most 256 KiB and hashes to the digest W named; it is stored as
   * `bundle.json`, the statement in `execution.json`, and the witness's grant view in `grant-view.json`. The bundle
   * does not wait for the statement (design 10; WM-6): a bundle that passes those checks is collected when its
   * statement is missing, is not one, or fails R's checks, and `execution.json` then holds the fixed code of why no
   * statement is kept (`statementRejected`) — such a call can be verified and is never attributed. Without a
   * bundle the reason comes from that view. Whatever is still open from `start` (a lost registration or hand-over
   * answer) is resolved here by the same identical replays and by nothing else.
   */
  async collect(call: TransportCall, ctx: { readonly ownerKey: string }): Promise<TransportCollectResult> {
    if (this.#record(call) === undefined) return { earlyReason: "execution_unreachable", detail: "execution_record_missing" };
    if (call.deadlines === undefined || call.finalOrderSha256 === undefined) return { earlyReason: "execution_unreachable", detail: "call_not_finalized" };
    let collected: TransportCollectResult | "busy";
    try {
      collected = await this.#owned(call, this.#deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS, () => this.#collect(call, ctx.ownerKey));
    } catch {
      return { earlyReason: "execution_unreachable", detail: "collect_interrupted" };
    }
    return collected === "busy" ? { earlyReason: "execution_unreachable", detail: "handover_busy" } : collected;
  }

  async #collect(call: TransportCall, ownerKey: string): Promise<TransportCollectResult> {
    const callDir = this.#callDir(call);
    const returnBundleBy = call.deadlines!.returnBundleBy;

    // Collected before (a restart between collecting and verifying): the stored bytes, re-checked; nothing is asked of W.
    const stored = this.#storedBundle(callDir);
    if (stored !== undefined) {
      await this.#refreshView(call, callDir, ownerKey);
      return stored;
    }

    let wait = this.#deps.pollMs ?? DEFAULT_POLL_MS;
    const maxWait = this.#deps.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    for (;;) {
      const drive = await this.#drive(call, ownerKey);
      if (drive.at === "ended") return this.#noBundle(call, callDir, ownerKey, { kind: "ended", reason: drive.reason });
      if (drive.at === "handed_over") {
        const record = this.#record(call);
        const reservation = record?.reservation;
        const latch = record?.handover;
        if (record === undefined || reservation === undefined || latch?.handoverSha256 === undefined) return { earlyReason: "execution_unreachable", detail: "execution_record_missing" };
        // A failure W already reported is final at W: the claim's fate is the witness's to say.
        if (record.workerState?.state === "failed" && record.workerState.failure !== undefined) return this.#noBundle(call, callDir, ownerKey, { kind: "worker_failed", failure: record.workerState.failure });
        let raw: unknown;
        try {
          raw = await this.#deps.port.state(reservation.seq);
        } catch {
          raw = { ok: false, reason: "transport" };
        }
        // The requester's reading: a `bundle_ready` answer with a valid bundle is an answer whether or not its
        // statement is one (design 10). Every other rule of the contract still refuses the answer as a whole.
        const answer = isRecord(raw) && raw["ok"] === false && raw["reason"] === "transport" ? undefined : parseExecutionStateAnswer(raw);
        if (answer !== undefined && answer.ok && answer.value.ok && answer.value.handoverSha256 === latch.handoverSha256) {
          const state = answer.value;
          this.#noteState(call, callDir, state, answer.statementDefect);
          if (state.state === "failed" && state.failure !== undefined) return this.#noBundle(call, callDir, ownerKey, { kind: "worker_failed", failure: { stage: state.failure.stage } });
          if (state.state === "bundle_ready") {
            if (state.bundle === undefined) return this.#noBundle(call, callDir, ownerKey, { kind: "no_bundle" });
            // The parser already required canonical base64, the size and the digest; checked again on the bytes kept.
            const bytes = Buffer.from(state.bundle.b64, "base64");
            if (bytes.length === 0 || bytes.length > MAX_BUNDLE_BYTES || bytes.length !== state.bundle.bytes || sha256Hex(bytes) !== state.bundle.sha256 || bytes.toString("base64") !== state.bundle.b64) return this.#noBundle(call, callDir, ownerKey, { kind: "no_bundle" });
            writePrivate(path.join(callDir, WORKER_BUNDLE_FILE), bytes);
            this.#save(callDir, { lastState: "bundle_ready" });
            await this.#refreshView(call, callDir, ownerKey);
            return { bundle: bytes, bundleSha256: state.bundle.sha256 };
          }
        } else if (answer !== undefined && answer.ok && !answer.value.ok && answer.value.reason === "execution_not_found") {
          // W acknowledged this hand-over earlier and now has no execution for it: no bundle will come.
          return this.#noBundle(call, callDir, ownerKey, { kind: "no_bundle" });
        }
      }
      if (this.#now() >= returnBundleBy) return this.#noBundle(call, callDir, ownerKey, { kind: "no_bundle" });
      await this.#sleep(Math.min(wait, Math.max(1, returnBundleBy - this.#now())));
      wait = Math.min(wait * 2, maxWait);
    }
  }

  /** The bundle this transport stored for the call, only if the bytes on disk are still the bytes W's state named. */
  #storedBundle(callDir: string): { bundle: Buffer; bundleSha256: string } | undefined {
    const named = readWorkerExecution(callDir)?.workerState;
    if (named?.state !== "bundle_ready" || named.bundle === undefined) return undefined;
    const bytes = readBounded(path.join(callDir, WORKER_BUNDLE_FILE), MAX_BUNDLE_BYTES);
    if (bytes === undefined || bytes.length !== named.bundle.bytes || sha256Hex(bytes) !== named.bundle.sha256) return undefined;
    return { bundle: bytes, bundleSha256: named.bundle.sha256 };
  }

  /**
   * The end of a call without a bundle. The witness's authenticated view decides what is said about the claim; what
   * W said is kept in the record and is never the basis.
   *  - nothing was handed over (the credential never left R): the recorded reason, unless the view shows a claim;
   *  - the latch is set: the view's answer; W's own refusal or failure names the reason only where the view agrees
   *    that it could be so; an unreadable view is `attach_outcome_unknown`, which a later `collect` resolves.
   */
  async #noBundle(call: TransportCall, callDir: string, ownerKey: string, cause: { readonly kind: "ended"; readonly reason: string } | { readonly kind: "worker_failed"; readonly failure: { readonly stage: WorkerFailureStage } } | { readonly kind: "no_bundle" }): Promise<TransportCollectResult> {
    const record = this.#record(call);
    const latched = record?.handover?.sentAtMs !== undefined;
    const registrationSent = record?.grantRegistration?.sentAtMs !== undefined;
    const conclude = (earlyReason: "no_bundle" | "execution_failed", detail: string): TransportCollectResult => {
      try {
        this.#save(callDir, { lastState: `not_verified:${detail}` });
      } catch {
        // The conclusion is returned whether or not this note could be written.
      }
      return { earlyReason, detail };
    };
    // Nothing of this purchase ever reached the witness from R: there is no registration to read.
    if (!registrationSent && cause.kind === "ended") return conclude("execution_failed", cause.reason);
    const seen = await this.#readView(call, callDir, ownerKey);
    const fromView = seen.kind === "view" ? noBundleReason(seen.view) : seen.kind === "none" ? "no_session" : noBundleReason(undefined);
    const claimed = seen.kind === "view" && seen.view.status === "claimed";
    if (!latched) {
      // The credential never left R. A claim nevertheless is an anomaly, reported as the view states it.
      return claimed ? conclude("no_bundle", fromView) : conclude("execution_failed", cause.kind === "ended" ? cause.reason : "not_handed_over");
    }
    if (seen.kind === "unreadable") return conclude("no_bundle", "attach_outcome_unknown");
    if (cause.kind === "ended" && !claimed) return conclude("execution_failed", cause.reason);
    if (cause.kind === "worker_failed" && fromView === "no_bundle") return conclude("execution_failed", `worker_failed:${cause.failure.stage}`);
    return conclude("no_bundle", fromView);
  }

  /** After a bundle: the view is read for the attribution's evidence (b), unless a finished one is already saved. */
  async #refreshView(call: TransportCall, callDir: string, ownerKey: string): Promise<void> {
    const saved = this.#record(call)?.grantRegistration?.lastView;
    if (saved?.claim?.endedAtMs !== undefined && existsSync(path.join(callDir, GRANT_VIEW_FILE))) return;
    try {
      await this.#readView(call, callDir, ownerKey);
    } catch {
      // The bundle stands without it; the attribution reports the missing view.
    }
  }

  /**
   * `GET /v1/verifier-grants/{paymentId}` with R's credentials: this purchase's view from the configured witness,
   * the authoritative `404 grant_not_found`, or nothing usable. A view of this purchase is saved (`grant-view.json`
   * and the record's `lastView`).
   */
  async #readView(call: TransportCall, callDir: string, ownerKey: string): Promise<ViewRead> {
    if (!isSessionPathPaymentId(call.paymentId)) return { kind: "unreadable" };
    let answer: { status: number; body: unknown };
    try {
      answer = await this.#deps.witness.view(call.paymentId, ownerKey);
    } catch {
      return { kind: "unreadable" };
    }
    const json = typeof answer.body === "string" || answer.body instanceof Uint8Array ? parseGrantJson(answer.body) : undefined;
    if (json === undefined || !json.ok) return { kind: "unreadable" };
    if (answer.status !== 200) {
      const error = parseGrantError(answer.status, json.value);
      return error?.code === "grant_not_found" ? { kind: "none" } : { kind: "unreadable" };
    }
    const view = parseGrantView(json.value);
    if (!view.ok) return { kind: "unreadable" };
    if (!grantViewIsOwn(view.value, { origin: this.witnessOrigin, paymentId: call.paymentId })) {
      // Not this purchase's view from this witness: kept only when nothing is saved, so the attribution can name it.
      if (!existsSync(path.join(callDir, GRANT_VIEW_FILE))) this.#saveView(callDir, view.value);
      return { kind: "unreadable" };
    }
    this.#saveView(callDir, view.value);
    const registration = this.#record(call)?.grantRegistration;
    if (registration !== undefined) this.#save(callDir, { grantRegistration: { ...registration, lastView: view.value } });
    return { kind: "view", view: view.value };
  }

  #saveView(callDir: string, view: GrantView): void {
    writePrivate(path.join(callDir, GRANT_VIEW_FILE), grantViewBody(view));
  }
}

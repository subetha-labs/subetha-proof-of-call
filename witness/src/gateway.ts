/**
 * The witness gateway (design 4): admission of `POST /v1/executions` in the order of 4.2, the execution state machine
 * of 5, idempotency (5.2), restart recovery (5.3), retention (4.7), slots (4.5) and the public description (4.1).
 *
 * HTTP is a thin layer over this class (`http.ts`). Every answer is a fixed reason code; no caller value, no Router
 * answer and no lab output is ever echoed or logged. The final order and the payment header inside it are held only
 * in memory for the comparisons and in the per-execution directory while the session needs them.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readdirSync, mkdirSync, chmodSync } from "node:fs";
import path from "node:path";

import { getAddress, recoverMessageAddress } from "viem";

import {
  canonicalFinalOrder,
  decodeCanonicalBase64,
  EXEC_VIEW_VERSION,
  executionRequestTextOf,
  executionSignatureFresh,
  GATEWAY_ERRORS,
  isWitnessOrigin,
  isChecksumAddress,
  MAX_BUNDLE_BYTES,
  MAX_EXECUTION_SIGNATURE_AHEAD_MS,
  MAX_FINAL_ORDER_BYTES,
  MAX_GATEWAY_BODY_BYTES,
  MIN_SESSION_MS,
  parseExecutionRequest,
  parseExecutionSlotRequest,
  parseJsonBody,
  TERMINAL_EXECUTION_STATES,
  type ExecutionFailureStage,
  type ExecutionRequest,
  type ExecutionView,
  type GatewayError,
  type PurchaseFacts,
} from "../../packages/protocol/src/witness.js";
import type { ContainmentCheck } from "./containment.js";
import type { ExecutorRunner } from "./executor.js";
import { SlidingLimiter, SlotBook } from "./limits.js";
import { RouterFactsUnavailable, type Caller, type WitnessRouterFacts } from "./router-facts.js";
import type { FifoScheduler } from "./scheduler.js";
import { PublishUncertain, recordKey, RECORD_VERSION, type ExecutionRecord, type ExecutionStore } from "./store.js";

export const WITNESS_DESCRIPTION_VERSION = "subetha-witness-v1";

const DAY_MS = 86_400_000;
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
/** 409 answers of the T3b facts read: the caller owns the purchase; it is not executable. */
const OWNED_REFUSALS = new Set(["payer_unrecorded", "facts_not_available", "facts_refused"]);

export interface GatewayConfig {
  /** The witness origin (D1); part of every 7.3 text the gateway rebuilds. */
  readonly origin: string;
  /** The witness Router's inbound recipient address (EIP-55), stated in views and the description. */
  readonly routerRecipient: string;
  /** Per-execution directories (`WITNESS_TMP_DIR`; tmpfs `RuntimeDirectory=` on the demo host). */
  readonly runDir: string;
  /** `WITNESS_ENABLED`: the global admission switch (4.2 step 6). */
  readonly enabled: boolean;
  /** `WITNESS_CAPACITY`, stated in the description (the scheduler enforces it). */
  readonly capacity: number;
  /** The versioned catalogue of enabled zkTLS profiles (Q-8), served as is. */
  readonly catalogue: unknown;
  /** Principals allowed to reserve slots: principal id → sha256 hex of its token. Slots are refused when empty. */
  readonly slotPrincipals?: Readonly<Record<string, string>>;
  readonly slotTtlMs?: number;
  readonly rate?: { readonly postsPerMinute: number; readonly getsPerMinute: number };
  readonly retention?: { readonly bundleDays: number; readonly bundleMaxBytes: number; readonly tombstoneDays: number };
}

export interface GatewayDeps {
  readonly config: GatewayConfig;
  readonly store: ExecutionStore;
  readonly facts: WitnessRouterFacts;
  readonly scheduler: FifoScheduler;
  readonly runner: ExecutorRunner;
  readonly containment: ContainmentCheck;
  readonly owner: { readonly pid: number; readonly bootId: string };
  readonly pidAlive: (pid: number) => boolean;
  readonly now?: () => number;
  /** Fixed-field events only (no caller value beyond the record key, no Router answer, no lab output). */
  readonly log?: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  /**
   * Called once on a fatal condition (an executor group not confirmed gone; store durability unknown). The gateway has
   * already fenced the scheduler and turned admission off; the service should then exit so the unit's control-group
   * kill and restart recovery (5.3) take over.
   */
  readonly onFatal?: (reason: string) => void;
}

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface RequestHeaders {
  readonly principal?: string | undefined;
  readonly authorization?: string | undefined;
  readonly ownerKey?: string | undefined;
}

function errorAnswer(code: GatewayError, extra: Record<string, unknown> = {}): Answer {
  return { status: GATEWAY_ERRORS[code], body: { error: code, ...extra } };
}

function callerOf(headers: RequestHeaders, needOwnerKey: boolean): Caller | { readonly principalId: string; readonly token: string } | undefined {
  const principal = headers.principal;
  const auth = headers.authorization;
  if (principal === undefined || auth === undefined || !HEADER_VALUE.test(principal) || !auth.startsWith("Bearer ")) return undefined;
  const token = auth.slice("Bearer ".length);
  if (!HEADER_VALUE.test(token)) return undefined;
  if (!needOwnerKey) return { principalId: principal, token };
  const ownerKey = headers.ownerKey;
  if (ownerKey === undefined || !HEADER_VALUE.test(ownerKey)) return undefined;
  return { principalId: principal, token, ownerKey };
}

const isTerminal = (record: ExecutionRecord): boolean => TERMINAL_EXECUTION_STATES.includes(record.state);

/** `PLAINTEXT_DISCLOSURE` and `PERMANENT_FAILURE_DISCLOSURE` are stated in `GET /v1/witness` (Q-8, X-4, X-8). */
export const DISCLOSURES = Object.freeze({
  plaintext:
    "The executor on the witness host sees the provider's response in plaintext while it runs the session and the proof. It is kept only in a per-execution temporary directory, never logged, and removed on success, failure and restart. This is an operational control, not a cryptographic or secure-erasure guarantee.",
  permanentFailure:
    "A paid execution can end failed without a bundle (session or proof failure, a restart during the session, a deadline). Nothing is refunded; the call is then not verified.",
  commonOperator: "The witness gateway and the witness Router are run by the same operator (SubEtha).",
});


/**
 * Whether a slot caller's token hashes to the configured sha256 (hex). The two 32-byte digests are compared in
 * constant time; a configured value that is not 64 hex characters never matches.
 */
export function slotTokenMatches(token: string, expectedSha256Hex: string): boolean {
  if (typeof expectedSha256Hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(expectedSha256Hex)) return false;
  const actual = createHash("sha256").update(token).digest();
  return timingSafeEqual(actual, Buffer.from(expectedSha256Hex, "hex"));
}
export class WitnessGateway {
  readonly #deps: GatewayDeps;
  readonly #config: GatewayConfig;
  readonly #now: () => number;
  readonly #log: NonNullable<GatewayDeps["log"]>;
  readonly #postLimiter: SlidingLimiter;
  readonly #getLimiter: SlidingLimiter;
  readonly #slots: SlotBook;
  readonly #locks = new Map<string, Promise<unknown>>();
  /** Tickets held by this process per non-terminal record, independent of what a record re-read says. */
  readonly #held = new Map<string, string>();
  #fatalReason: string | undefined;
  /** In memory only, never written: the owner's credentials for the session-start facts read of a queued record. */
  readonly #callers = new Map<string, Caller>();
  /** Recovered `admitted` records waiting for their owner's credentials. */
  readonly #awaiting = new Set<string>();
  #ready = false;
  #admission: boolean;
  #trouble: string | undefined;

  constructor(deps: GatewayDeps) {
    if (!isWitnessOrigin(deps.config.origin)) throw new Error("the witness origin is not a serialized origin");
    if (!isChecksumAddress(deps.config.routerRecipient)) throw new Error("the Router recipient must be an EIP-55 address");
    this.#deps = deps;
    this.#config = deps.config;
    this.#now = deps.now ?? Date.now;
    this.#log = deps.log ?? (() => undefined);
    this.#admission = deps.config.enabled;
    const rate = deps.config.rate ?? { postsPerMinute: 30, getsPerMinute: 600 };
    this.#postLimiter = new SlidingLimiter(rate.postsPerMinute, 60_000);
    this.#getLimiter = new SlidingLimiter(rate.getsPerMinute, 60_000);
    this.#slots = new SlotBook((ticket) => deps.scheduler.release(ticket));
  }

  get admissionOn(): boolean {
    return this.#ready && this.#admission && this.#trouble === undefined;
  }
  get trouble(): string | undefined {
    return this.#trouble;
  }

  /** Rollback / operator switch (design 12 step 6): new admissions and slots off; started executions finish. */
  setAdmission(on: boolean): void {
    this.#admission = on;
  }

  /** A process group of an executor could not be confirmed gone: nothing new starts next to it (live/src/steps.ts). */
  cleanupFailed(): void {
    this.#fatal("executor_cleanup_failed");
  }

  get fatal(): string | undefined {
    return this.#fatalReason;
  }

  /** Stops everything new: admission off, the scheduler fenced (no queued job runs), the service told to exit. */
  #fatal(reason: string): void {
    if (this.#fatalReason !== undefined) return;
    this.#fatalReason = reason;
    this.#trouble = reason;
    this.#admission = false;
    this.#deps.scheduler.fence();
    this.#log("fatal", { reason });
    this.#deps.onFatal?.(reason);
  }

  /** Releases the ticket this process holds for a purchase, if any (tickets of a previous process mean nothing). */
  #releaseHeld(paymentId: string): void {
    const ticket = this.#held.get(paymentId);
    if (ticket === undefined) return;
    this.#held.delete(paymentId);
    this.#deps.scheduler.release(ticket);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Startup: containment, owner lock, recovery (5.3)
  // ---------------------------------------------------------------------------------------------------------------

  async start(): Promise<{ readonly ok: true; readonly recovered: Readonly<Record<string, number>> } | { readonly ok: false; readonly reason: string }> {
    const { store, scheduler, owner } = this.#deps;
    // Step 1 comes first: no recovery action and no cleanup unless no process of a previous instance is alive.
    const containment = this.#deps.containment();
    if (!containment.ok) {
      this.#trouble = containment.reason;
      this.#log("startup_refused", { reason: containment.reason });
      return { ok: false, reason: containment.reason };
    }
    if (!store.tryLock(owner)) {
      const held = store.readLock();
      if (held === undefined || (held.bootId === owner.bootId && this.#deps.pidAlive(held.pid))) {
        this.#trouble = "owner_lock_held";
        this.#log("startup_refused", { reason: "owner_lock_held" });
        return { ok: false, reason: "owner_lock_held" };
      }
      store.replaceLock(owner);
      this.#log("owner_lock_taken_over", { previousPid: held.pid });
    }

    const counts: Record<string, number> = { temps: store.removeTemps(), requeued: 0, reprove: 0, interrupted: 0, published: 0, expired: 0, kept: 0, unreadable: 0 };
    mkdirSync(this.#config.runDir, { recursive: true, mode: 0o700 });
    chmodSync(this.#config.runDir, 0o700);
    const keepDirs = new Set<string>();
    const { records, unreadable } = store.list();
    counts["unreadable"] = unreadable.length;
    if (unreadable.length > 0) this.#log("records_unreadable", { count: unreadable.length });
    const now = this.#now();

    for (const record of records) {
      const dir = this.#dirOf(record.paymentId);
      switch (record.state) {
        case "admitted": {
          if (record.sessionBy - now < MIN_SESSION_MS) {
            this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
            counts["expired"]! += 1;
            break;
          }
          const ticket = scheduler.reserveRecovered();
          if (ticket === "full") {
            this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "no_capacity" } });
            counts["interrupted"]! += 1;
            break;
          }
          store.write({ ...record, ticket: ticket.ticket });
          this.#held.set(record.paymentId, ticket.ticket);
          // Nothing ran for an admitted record: any leftover directory is removed; the session starts from a fresh one,
          // once its owner's credentials are back (see #attachCaller).
          this.#awaiting.add(record.paymentId);
          counts["requeued"]! += 1;
          break;
        }
        case "started":
          // The session may have used the credential: never re-run against the provider (X-4).
          this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "session_may_have_run" } });
          counts["interrupted"]! += 1;
          break;
        case "session_done":
        case "proving": {
          const stored = store.readBundle(record.paymentId);
          if (stored !== undefined) {
            // Publication recovery: the bundle and its digest were saved; no re-prove.
            this.#terminal(record, { state: "bundle_ready", bundle: { sha256: stored.sha256, bytes: stored.bytes.length } });
            counts["published"]! += 1;
            break;
          }
          if (!this.#deps.runner.sessionOutputComplete(dir)) {
            this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "session_output_missing" } });
            counts["interrupted"]! += 1;
            break;
          }
          const ticket = scheduler.reserveRecovered();
          if (ticket === "full") {
            this.#terminal(record, { state: "failed", failure: { stage: "interrupted", reason: "no_capacity" } });
            counts["interrupted"]! += 1;
            break;
          }
          store.write({ ...record, ticket: ticket.ticket });
          this.#held.set(record.paymentId, ticket.ticket);
          keepDirs.add(path.basename(dir));
          scheduler.enqueue(ticket.ticket, () => this.#guarded(record.paymentId, () => this.#prove(record.paymentId)));
          counts["reprove"]! += 1;
          break;
        }
        default:
          counts["kept"]! += 1;
      }
    }
    // 5.3 step 4: every per-execution directory not belonging to a re-proving record.
    for (const name of readdirSync(this.#config.runDir)) {
      if (!keepDirs.has(name)) this.#deps.runner.remove(path.join(this.#config.runDir, name));
    }
    this.evict();
    this.#ready = true;
    this.#log("started", counts);
    return { ok: true, recovered: counts };
  }

  /** Stops new admissions, lets started executions finish, then releases the owner lock. */
  async stop(): Promise<void> {
    this.#admission = false;
    this.#deps.scheduler.stopAdmission();
    await this.#deps.scheduler.drain();
    this.#deps.store.unlock(this.#deps.owner);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // POST /v1/executions (4.2)
  // ---------------------------------------------------------------------------------------------------------------

  async postExecution(body: Uint8Array, headers: RequestHeaders, ip: string): Promise<Answer> {
    // 1. Strict body, principal headers.
    const json = parseJsonBody(body, MAX_GATEWAY_BODY_BYTES);
    if (!json.ok) return errorAnswer(json.reason === "body_too_large" ? "body_too_large" : "bad_request");
    const parsed = parseExecutionRequest(json.value);
    if (!parsed.ok) return errorAnswer("bad_request");
    const request = parsed.value;
    const caller = callerOf(headers, true) as Caller | undefined;
    if (caller === undefined) return errorAnswer("unauthorized");
    // 2. Rate limits per principal and per IP.
    const limited = this.#postLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], this.#now());
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    if (!this.#ready) return errorAnswer("admission_off");
    // 3. Ownership through the Router's own purchase-read rule; unknown and unauthorized alike.
    let facts: PurchaseFacts | "not_found" | "refused";
    try {
      facts = await this.#deps.facts.purchase(request.paymentId, caller);
    } catch (error) {
      const code = error instanceof RouterFactsUnavailable ? error.code : "error";
      this.#log("router_facts_unavailable", { code });
      // 409 from the facts read: the caller owns the purchase but it is not executable (T3b). An existing record is
      // still returned (step 4); a new admission is refused.
      if (!OWNED_REFUSALS.has(code)) return errorAnswer("final_order_unavailable");
      facts = "refused";
    }
    if (facts === "not_found" || (facts !== "refused" && facts.paymentId !== request.paymentId)) return errorAnswer("purchase_not_found");
    const owned = facts;
    // 4–12: one admission transaction per purchase.
    return this.#withLock(request.paymentId, () => this.#admit(request, owned, caller));
  }

  async #admit(request: ExecutionRequest, facts: PurchaseFacts | "refused", caller: Caller): Promise<Answer> {
    const { store, scheduler } = this.#deps;
    const principalId = caller.principalId;
    const now = this.#now();
    // 4. Existing execution: before any new-admission check (retries work while admission is off, the queue is
    //    full or the original signature has expired).
    const existing = store.read(request.paymentId);
    if (existing !== undefined) {
      this.#attachCaller(existing, caller);
      const view = this.#view(existing);
      const same = existing.idempotencyKey === request.idempotencyKey && existing.finalOrderSha256 === request.finalOrderSha256;
      return same ? { status: 200, body: view } : errorAnswer("execution_exists", { view });
    }
    if (facts === "refused") return errorAnswer("final_order_unavailable");
    // 5. Payer signature not expired (and at most 5 min ahead).
    if (!executionSignatureFresh(request.expiresAtMs, now)) return errorAnswer("signature_expired");
    // 6. Global admission switch.
    if (!this.admissionOn) return errorAnswer("admission_off");
    // 7. Purchase executable, session deadline far enough.
    //    The witness runs GET (X-9; the facts parser refuses any other method) in proxy TLS mode only.
    if (facts.status !== "awaiting_session" || facts.tlsMode !== "proxy") return errorAnswer("purchase_not_executable");
    if (facts.deadlines.sessionBy - now < MIN_SESSION_MS) return errorAnswer("deadline_too_close");
    // 8. Order and intent of this purchase.
    if (request.orderId !== facts.orderId || request.intentSha256 !== facts.intentSha256) return errorAnswer("order_mismatch");
    // 9. The payer: the EIP-191 signer of the 7.3 text the GATEWAY builds, equal to the purchase's inbound payer.
    //    A purchase without a recorded payer (bought before T3b) is refused, never matched against anything else.
    if (facts.payer === undefined) return errorAnswer("final_order_unavailable");
    let signer: string;
    try {
      signer = getAddress(await recoverMessageAddress({ message: executionRequestTextOf(request, this.#config.origin), signature: request.payerSignature as `0x${string}` }));
    } catch {
      return errorAnswer("payer_mismatch");
    }
    if (signer !== getAddress(facts.payer)) return errorAnswer("payer_mismatch");
    // 10. The final order from S's own purchase state, compared by digest; fail closed when unavailable.
    const order = this.#finalOrderOf(facts);
    if (order === undefined) return errorAnswer("final_order_unavailable");
    if (order.sha256 !== request.finalOrderSha256) return errorAnswer("final_order_mismatch");
    // (The bytes are dropped here; the session re-acquires them, 4.4.)
    // 11. Capacity: the caller's slot (bound to principal, profile, request id) or a free unit.
    let ticket: string;
    if (request.slotId !== undefined) {
      const slot = this.#slots.peek(request.slotId, now);
      if (slot === undefined || slot.principalId !== principalId || slot.profileId !== facts.profileId || slot.requestId !== facts.requestId) return errorAnswer("slot_mismatch");
      ticket = this.#slots.consume(request.slotId)!.ticket;
    } else {
      const reserved = scheduler.reserve("witness");
      if (reserved === "full") return errorAnswer("no_capacity", { retryAfterMs: 30_000 });
      ticket = reserved.ticket;
    }
    // 12. Publish the record (single file, atomic), then hand the ticket's job to the scheduler.
    const record: ExecutionRecord = {
      version: RECORD_VERSION,
      paymentId: request.paymentId,
      state: "admitted",
      idempotencyKey: request.idempotencyKey,
      finalOrderSha256: request.finalOrderSha256,
      orderId: facts.orderId,
      intentSha256: facts.intentSha256,
      sessionBy: facts.deadlines.sessionBy,
      ticket,
      createdAtMs: now,
    };
    try {
      store.write(record);
    } catch (error) {
      if (error instanceof PublishUncertain) {
        // The record may be visible and may survive: it is neither "nothing published" nor a usable admission.
        // Stop; restart recovery finds the record (or not) and decides. R's GET then answers authoritatively.
        this.#held.set(request.paymentId, ticket);
        this.#fatal("store_durability_unknown");
        return errorAnswer("admission_off");
      }
      // Nothing was published: the unit goes back, no signature is marked used, the caller may retry.
      scheduler.release(ticket);
      throw error;
    }
    this.#held.set(request.paymentId, ticket);
    this.#callers.set(request.paymentId, caller);
    scheduler.enqueue(ticket, () => this.#runExecution(request.paymentId));
    this.#log("admitted", { key: recordKey(request.paymentId).slice(0, 16) });
    return { status: 202, body: this.#view(record) };
  }

  /** The canonical final order from the facts read, checked against the purchase's order id and target. */
  #finalOrderOf(facts: PurchaseFacts): { readonly bytes: Buffer; readonly sha256: string } | undefined {
    if (facts.finalOrderB64 === undefined) return undefined;
    const raw = decodeCanonicalBase64(facts.finalOrderB64, MAX_FINAL_ORDER_BYTES);
    if (raw === undefined) return undefined;
    const canonical = canonicalFinalOrder(raw, "exact");
    if (!canonical.ok) return undefined;
    const { order } = canonical.value;
    if (order.order_id !== facts.orderId || order.target.host !== facts.target.host || order.target.path !== facts.target.path || order.target.port !== facts.target.port) return undefined;
    return { bytes: canonical.value.bytes, sha256: canonical.value.sha256 };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GET /v1/executions/{paymentId}
  // ---------------------------------------------------------------------------------------------------------------

  async getExecution(paymentId: string, headers: RequestHeaders, ip: string): Promise<Answer> {
    if (!ID.test(paymentId)) return errorAnswer("bad_request");
    const caller = callerOf(headers, true) as Caller | undefined;
    if (caller === undefined) return errorAnswer("unauthorized");
    const limited = this.#getLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], this.#now());
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    let owns: boolean;
    try {
      owns = await this.#deps.facts.owns(paymentId, caller);
    } catch (error) {
      this.#log("router_facts_unavailable", { code: error instanceof RouterFactsUnavailable ? error.code : "error" });
      return errorAnswer("final_order_unavailable");
    }
    if (!owns) return errorAnswer("purchase_not_found");
    const record = this.#deps.store.read(paymentId);
    // Authoritative: the caller owns the purchase and no record is published (5.2, 6.1).
    if (record === undefined) return errorAnswer("execution_not_found");
    this.#attachCaller(record, caller);
    return { status: 200, body: this.#view(record) };
  }

  /**
   * T3b's facts read is authorized by the CALLER's principal, token and owner key, and the gateway never stores those
   * (they are capabilities). So an `admitted` record recovered after a restart waits, holding its ticket, until its
   * owner's next authenticated POST or GET (R polls with GET, 6.1); then it is queued with those credentials, kept in
   * memory only. Past its session deadline it expires instead (`expireAwaiting`).
   */
  #attachCaller(record: ExecutionRecord, caller: Caller): void {
    if (record.state !== "admitted" || !this.#awaiting.has(record.paymentId) || this.#fatalReason !== undefined) return;
    const ticket = this.#held.get(record.paymentId);
    if (ticket === undefined) return;
    this.#awaiting.delete(record.paymentId);
    this.#callers.set(record.paymentId, caller);
    this.#deps.scheduler.enqueue(ticket, () => this.#runExecution(record.paymentId));
  }

  /** Recovered `admitted` records no owner came back for before the session deadline: `expired`, ticket released. */
  expireAwaiting(): void {
    const now = this.#now();
    for (const paymentId of [...this.#awaiting]) {
      const record = this.#deps.store.read(paymentId);
      if (record === undefined || record.state !== "admitted") {
        this.#awaiting.delete(paymentId);
        continue;
      }
      if (record.sessionBy - now < MIN_SESSION_MS) {
        this.#awaiting.delete(paymentId);
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // POST /v1/execution-slots (4.5, cut-able)
  // ---------------------------------------------------------------------------------------------------------------

  postSlot(body: Uint8Array, headers: RequestHeaders, ip: string): Answer {
    const json = parseJsonBody(body, MAX_GATEWAY_BODY_BYTES);
    if (!json.ok) return errorAnswer(json.reason === "body_too_large" ? "body_too_large" : "bad_request");
    const parsed = parseExecutionSlotRequest(json.value);
    if (!parsed.ok) return errorAnswer("bad_request");
    const caller = callerOf(headers, false);
    const principals = this.#config.slotPrincipals ?? {};
    const expected = caller === undefined ? undefined : principals[caller.principalId];
    if (caller === undefined || expected === undefined || Object.hasOwn(principals, caller.principalId) === false) return errorAnswer("unauthorized");
    if (!slotTokenMatches(caller.token, expected)) return errorAnswer("unauthorized");
    const now = this.#now();
    const limited = this.#postLimiter.take([`p:${caller.principalId}`, `ip:${ip}`], now);
    if (!limited.ok) return errorAnswer("rate_limited", { retryAfterMs: limited.retryAfterMs });
    if (!this.admissionOn) return errorAnswer("admission_off");
    if (this.#slots.hasOutstanding(caller.principalId, now)) return errorAnswer("no_capacity", { retryAfterMs: 10_000 });
    const reserved = this.#deps.scheduler.reserve("witness");
    if (reserved === "full") return errorAnswer("no_capacity", { retryAfterMs: 30_000 });
    const slot = this.#slots.add({ principalId: caller.principalId, profileId: parsed.value.profileId, requestId: parsed.value.requestId, ticket: reserved.ticket, expiresAtMs: now + (this.#config.slotTtlMs ?? 180_000) });
    return { status: 201, body: { slotId: slot.slotId, expiresAtMs: slot.expiresAtMs } };
  }

  /** Releases the tickets of expired slots (called by `startMaintenance` and by tests). */
  sweepSlots(): void {
    this.#slots.sweep(this.#now());
  }

  /**
   * Periodic upkeep while running: slot expiry every 5 s, retention (4.7) every `retentionEveryMs` (default hourly).
   * Returns the function that stops it. Whoever mounts the gateway (standalone server or the live service) calls it.
   */
  startMaintenance(retentionEveryMs = 3_600_000): () => void {
    const slots = setInterval(() => {
      this.sweepSlots();
      if (this.#fatalReason !== undefined) return;
      try {
        this.expireAwaiting();
      } catch {
        this.#fatal("store_durability_unknown");
      }
    }, 5_000);
    const retention = setInterval(() => {
      if (this.#fatalReason !== undefined) return;
      try {
        this.evict();
      } catch {
        this.#fatal("store_durability_unknown");
      }
    }, retentionEveryMs);
    slots.unref();
    retention.unref();
    return () => {
      clearInterval(slots);
      clearInterval(retention);
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // GET /v1/witness (4.1, Q-8)
  // ---------------------------------------------------------------------------------------------------------------

  describe(): Answer {
    const retention = this.#retention();
    return {
      status: 200,
      body: {
        version: WITNESS_DESCRIPTION_VERSION,
        origin: this.#config.origin,
        routerRecipient: this.#config.routerRecipient,
        executorVersion: this.#deps.runner.version,
        admission: this.admissionOn ? "on" : "off",
        catalogue: this.#config.catalogue,
        limits: {
          capacity: this.#config.capacity,
          proofsAtOnce: 1,
          maxRequestBytes: MAX_GATEWAY_BODY_BYTES,
          maxBundleBytes: MAX_BUNDLE_BYTES,
          signatureMaxAheadMs: MAX_EXECUTION_SIGNATURE_AHEAD_MS,
          minSessionMs: MIN_SESSION_MS,
          postsPerMinute: (this.#config.rate ?? { postsPerMinute: 30 }).postsPerMinute,
          slotTtlMs: this.#config.slotTtlMs ?? 180_000,
          method: "GET",
        },
        retention: { bundleDays: retention.bundleDays, bundleMaxBytes: retention.bundleMaxBytes, recordDays: retention.tombstoneDays, nonTerminalRecordsEvicted: false },
        disclosures: DISCLOSURES,
      },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Execution (4.4 session start, 4.6, 5.1)
  // ---------------------------------------------------------------------------------------------------------------

  #dirOf(paymentId: string): string {
    return path.join(this.#config.runDir, recordKey(paymentId));
  }

  /** Publishes a terminal state, releases the ticket and removes the execution directory, in that order. */
  #terminal(record: ExecutionRecord, patch: { readonly state: "bundle_ready" | "failed" | "expired"; readonly failure?: { readonly stage: ExecutionFailureStage; readonly reason: string }; readonly bundle?: { readonly sha256: string; readonly bytes: number } }): void {
    // Fatal: the record, its ticket and its directory (an executor group may still be alive in it) are left exactly
    // as they are for containment-checked restart recovery (5.3).
    if (this.#fatalReason !== undefined) return;
    const { ticket: _ticket, ...rest } = record;
    const next: ExecutionRecord = { ...rest, state: patch.state, endedAtMs: Math.max(this.#now(), record.createdAtMs), ...(patch.failure === undefined ? {} : { failure: patch.failure }), ...(patch.bundle === undefined ? {} : { bundle: patch.bundle }) };
    this.#write(next);
    this.#releaseHeld(record.paymentId);
    this.#deps.runner.remove(this.#dirOf(record.paymentId));
    this.#log("terminal", { key: recordKey(record.paymentId).slice(0, 16), state: patch.state, ...(patch.failure === undefined ? {} : { stage: patch.failure.stage, reason: patch.failure.reason }) });
  }

  #advance(record: ExecutionRecord, state: "started" | "session_done" | "proving"): ExecutionRecord {
    // No state change (and so no spawn after `started`) once fatal; `#guarded` then leaves everything as it is.
    if (this.#fatalReason !== undefined) throw new Error("fatal");
    const next: ExecutionRecord = { ...record, state, ...(state === "started" ? { startedAtMs: Math.max(this.#now(), record.createdAtMs) } : {}) };
    this.#write(next);
    return next;
  }

  /** A state write during execution. Any store failure is fatal: durability is unknown, recovery decides (5.3). */
  #write(record: ExecutionRecord): void {
    try {
      this.#deps.store.write(record);
    } catch (error) {
      this.#fatal("store_durability_unknown");
      throw error;
    }
  }

  /**
   * Any unexpected error ends the execution terminally (never leaves a ticket held or plaintext behind), unless the
   * gateway is in a fatal state: then the record and its directory are left exactly as they are for restart recovery.
   */
  async #guarded(paymentId: string, body: () => Promise<void>): Promise<void> {
    try {
      await body();
    } catch {
      this.#log("execution_error", { key: recordKey(paymentId).slice(0, 16) });
      if (this.#fatalReason !== undefined) return;
      try {
        const record = this.#deps.store.read(paymentId);
        if (record !== undefined && !isTerminal(record)) {
          const stage: ExecutionFailureStage = record.state === "admitted" ? "admission" : record.state === "started" ? "session" : "prove";
          this.#terminal(record, { state: "failed", failure: { stage, reason: "internal_error" } });
        } else {
          // Already terminal (or gone): the ticket this process holds still goes back.
          this.#releaseHeld(paymentId);
        }
      } catch {
        // The store itself fails: fatal; leave the record and the directory for recovery.
        this.#fatal("store_durability_unknown");
        return;
      }
      this.#deps.runner.remove(this.#dirOf(paymentId));
    }
  }

  #runExecution(paymentId: string): Promise<void> {
    return this.#guarded(paymentId, async () => {
      const { store, runner, facts: port } = this.#deps;
      let record = store.read(paymentId);
      if (record === undefined || record.state !== "admitted") return;
      const now = this.#now();
      if (record.sessionBy - now < MIN_SESSION_MS) {
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
        return;
      }
      // Session start (4.4): re-read the facts with the owner's credentials (memory only), re-check, re-acquire.
      const caller = this.#callers.get(paymentId);
      this.#callers.delete(paymentId);
      let facts: PurchaseFacts | "not_found" = "not_found";
      if (caller !== undefined) {
        try {
          facts = await port.purchase(paymentId, caller);
        } catch {
          facts = "not_found";
        }
      }
      if (facts === "not_found" || facts.status !== "awaiting_session" || facts.tlsMode !== "proxy" || facts.orderId !== record.orderId || facts.intentSha256 !== record.intentSha256) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "final_order_unavailable" } });
        return;
      }
      if (facts.deadlines.sessionBy - this.#now() < MIN_SESSION_MS) {
        this.#terminal(record, { state: "expired", failure: { stage: "deadline", reason: "session_deadline_passed" } });
        return;
      }
      const order = this.#finalOrderOf(facts);
      if (order === undefined || order.sha256 !== record.finalOrderSha256) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: "final_order_unavailable" } });
        return;
      }
      // A fatal stop may have happened while the facts read was pending: touch nothing, spawn nothing.
      if (this.#fatalReason !== undefined) return;
      const dir = this.#dirOf(paymentId);
      // Before `started` nothing ran: a leftover directory holds nothing of value.
      runner.remove(dir);
      const prepared = runner.prepare(dir, order.bytes);
      if (!prepared.ok) {
        this.#terminal(record, { state: "failed", failure: { stage: "admission", reason: prepared.reason } });
        return;
      }
      // The latch (X-4): "started" is durable BEFORE the executor is spawned.
      record = this.#advance(record, "started");
      const session = await runner.session(dir, facts, this.#now());
      // Cleanup failure (reported by the runner before it resolves) or any other fatal stop: leave everything.
      if (this.#fatalReason !== undefined) return;
      if (!session.ok) {
        this.#terminal(record, { state: "failed", failure: { stage: "session", reason: session.reason } });
        return;
      }
      this.#advance(record, "session_done");
      await this.#prove(paymentId);
    });
  }

  async #prove(paymentId: string): Promise<void> {
    const { store, runner } = this.#deps;
    let record = store.read(paymentId);
    if (record === undefined || (record.state !== "session_done" && record.state !== "proving")) return;
    if (record.state === "session_done") record = this.#advance(record, "proving");
    const proved = await runner.prove(this.#dirOf(paymentId));
    if (this.#fatalReason !== undefined) return;
    if (!proved.ok) {
      this.#terminal(record, { state: "failed", failure: { stage: "prove", reason: proved.reason } });
      return;
    }
    // Bundle and digest durable first, then the state, then the directory goes (4.6).
    let sha256: string;
    try {
      sha256 = store.writeBundle(paymentId, proved.bundle);
    } catch (error) {
      // Durability of the bundle unknown: recovery publishes it (complete digest) or re-proves (5.3).
      this.#fatal("store_durability_unknown");
      throw error;
    }
    this.#terminal(record, { state: "bundle_ready", bundle: { sha256, bytes: proved.bundle.length } });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Views, retention, locks
  // ---------------------------------------------------------------------------------------------------------------

  #view(record: ExecutionRecord): ExecutionView {
    let bundle: ExecutionView["bundle"];
    if (record.state === "bundle_ready" && record.bundle !== undefined) {
      if (record.bundle.evictedAtMs !== undefined) {
        bundle = { kept: false, sha256: record.bundle.sha256, bytes: record.bundle.bytes, evictedAtMs: record.bundle.evictedAtMs };
      } else {
        const stored = this.#deps.store.readBundle(record.paymentId);
        if (stored === undefined || stored.sha256 !== record.bundle.sha256) throw new Error("stored bundle does not match its record");
        bundle = { kept: true, sha256: stored.sha256, bytes: stored.bytes.length, b64: stored.bytes.toString("base64") };
      }
    }
    return {
      version: EXEC_VIEW_VERSION,
      paymentId: record.paymentId,
      state: record.state,
      idempotencyKey: record.idempotencyKey,
      finalOrderSha256: record.finalOrderSha256,
      createdAtMs: record.createdAtMs,
      ...(record.startedAtMs === undefined ? {} : { startedAtMs: record.startedAtMs }),
      ...(record.endedAtMs === undefined ? {} : { endedAtMs: record.endedAtMs }),
      ...(record.failure === undefined ? {} : { failure: record.failure }),
      ...(bundle === undefined ? {} : { bundle }),
      witness: { origin: this.#config.origin, routerRecipient: this.#config.routerRecipient, executorVersion: this.#deps.runner.version },
    };
  }

  #retention(): { readonly bundleDays: number; readonly bundleMaxBytes: number; readonly tombstoneDays: number } {
    return this.#config.retention ?? { bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, tombstoneDays: 90 };
  }

  /**
   * Retention (4.7): a terminal record's bundle is evicted after `bundleDays`, or oldest first while the kept bundles
   * exceed `bundleMaxBytes`. The record stays as a tombstone (the replay latch outlives the bundle); records are not
   * deleted by this code at all (so they outlive the stated minimum). Non-terminal records are never touched.
   */
  evict(): number {
    const { store } = this.#deps;
    const retention = this.#retention();
    const now = this.#now();
    const all = store.list().records;
    // Completes an eviction interrupted between the tombstone and the unlink (the tombstone is written first), and
    // removes bundle files of failed / expired records (a crash between the bundle and its digest publication).
    for (const record of all) {
      const orphan = record.bundle?.evictedAtMs !== undefined || record.state === "failed" || record.state === "expired";
      if (orphan && store.hasBundleFiles(record.paymentId)) store.removeBundle(record.paymentId);
    }
    const kept = all
      .filter((record) => record.state === "bundle_ready" && record.bundle !== undefined && record.bundle.evictedAtMs === undefined)
      .sort((a, b) => (a.endedAtMs ?? a.createdAtMs) - (b.endedAtMs ?? b.createdAtMs));
    let total = kept.reduce((sum, record) => sum + record.bundle!.bytes, 0);
    let evicted = 0;
    for (const record of kept) {
      const old = (record.endedAtMs ?? record.createdAtMs) + retention.bundleDays * DAY_MS <= now;
      if (!old && total <= retention.bundleMaxBytes) continue;
      // Tombstone first, then the bundle file: a crash in between leaves an orphan file, never a dangling view.
      store.write({ ...record, bundle: { sha256: record.bundle!.sha256, bytes: record.bundle!.bytes, evictedAtMs: now } });
      store.removeBundle(record.paymentId);
      total -= record.bundle!.bytes;
      evicted += 1;
    }
    return evicted;
  }

  /** The per-payment mutex of 4.2 (single owner process, 4.7). */
  async #withLock<T>(paymentId: string, body: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(paymentId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => mine);
    this.#locks.set(paymentId, chained);
    await previous;
    try {
      return await body();
    } finally {
      release();
      if (this.#locks.get(paymentId) === chained) this.#locks.delete(paymentId);
    }
  }
}

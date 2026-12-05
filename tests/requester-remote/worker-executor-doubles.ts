/**
 * Doubles for the requester's side of worker-executor mode (task WR1; reused by WE1). In-process, scripted, with every
 * counter OUTSIDE the code under test. Nothing here opens a socket and nothing sleeps.
 *
 * FROZEN BEHAVIOURS (a consumer may rely on these; change them only together with the tests that use them):
 *
 * `workerDouble` — a `WorkerExecutionPort` for one task, behaving as design 3.5's table for an honest worker:
 *  - `reserve(seq)`: the first call for a seq grants `{ reservationId, expiresAtMs = now + reservationMs }`; a repeat
 *    while live and unconsumed answers the SAME id and expiry; after consumption `reservation_consumed`; after expiry
 *    `reservation_expired`.
 *  - `execute(input)`: the replay lookup comes first — an execution for the seq with the same `handoverSha256` answers
 *    its current state, another digest `handover_conflict`. A first admission checks the reservation (unknown, expired)
 *    and `K_admit` (`deadline_too_close`), requires the order to be ALREADY canonical (`order_not_canonical`) with the
 *    grant's digest (`order_digest`), then consumes the reservation and answers `admitted`. It never checks a
 *    signature (the witness double does).
 *  - `state(seq)`: the execution's current state, or `execution_not_found`.
 *  - Retention runs from the TASK'S DEADLINE (`taskDeadlineAtMs`, default one hour after the double is made) plus the
 *    published intervals of `WORKER_EXECUTOR_BOUNDS_V1` (design 7.1); `bundleRetainMs` / `recordRetainMs` are explicit
 *    short overrides for boundary tests and count from the admission instead.
 *  - Retention is LOGICAL, evaluated at each request against the clock: past the bundle's bound the
 *    state is answered without `bundle`; past `recordRetainUntilMs`, and after `forget(seq)`, both `execute` and
 *    `state` answer `execution_not_found`. A seq whose reservation was consumed is NEVER admitted again — a gone
 *    execution leaves a tombstone, and an identical replay for it gets `execution_not_found`, not a second session.
 *  - Scripting: `lose.reserve|execute|state` is a queue of `"before"` (the request never arrives; `transport`) and
 *    `"after"` (it arrives and is acted on; the ANSWER is lost; `transport`); `refuse.reserve|execute` is a queue of
 *    refusal codes answered instead of acting; `hooks.*` run before the double acts (a test advances its clock or
 *    inspects R's record there); `finish`, `fail` and `forget` move an execution.
 *  - Counters: `counts` (arrivals per tool, lost-before included in `asked` only), `received` (every `execute_call`
 *    input that ARRIVED, in order), `admitted` (first admissions: the number of sessions an honest worker would run).
 *
 * `witnessDouble` — a `GrantWitnessAccess` behaving as design 3.3 for the two owner routes:
 *  - `register`: a first grant for a payment is checked (the signature recovers the configured payer over the 7.5
 *    text for THIS origin; the expiry is fresh) and stored without its signature; an identical grant is a retrieval
 *    with the CURRENT status, renewing nothing; a different one `409 grant_exists` with the view.
 *  - `view`: the current view, or `404 grant_not_found`.
 *  - Bodies are RAW strings in the protocol's exact byte form (`grantViewBody`, `grantErrorBody`).
 *  - Scripting: `lose.register|view` as above; `refuse.register` a queue of error codes; `claim(paymentId, claim)`
 *    sets what took the purchase's claim; `override.view` replaces the next answers of `view` (status and raw body).
 *  - Counters: `counts.describes|registers|views` (arrivals), `registered` (every grant that ARRIVED, in order), and
 *    `counts.attaches` / `counts.executions`, which stay 0: the access has no route for either, and a consumer that
 *    wires this double behind HTTP must count those paths into them.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { getAddress, recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { callDirFor, EXECUTION_RECORD_VERSION, executionFile, type TransportCall } from "../../agents/requester/src/transport-local.js";
import { WorkerExecutorTransport, type WorkerExecutorTransportDeps } from "../../agents/requester/src/transport-worker-executor.js";
import type { GrantWitnessAccess, WorkerExecutionPort, WorkerPortFailure } from "../../agents/requester/src/worker-execution-port.js";
import {
  canonicalFinalOrder,
  executionStatementText,
  grantErrorBody,
  grantExpiryFresh,
  grantSha256,
  grantTextOf,
  grantViewBody,
  GRANT_ERRORS,
  GRANT_VIEW_VERSION,
  handoverOrderOf,
  handoverSha256,
  parseGrantBody,
  grantBody,
  sha256Hex,
  WORKER_EXECUTOR_BOUNDS_V1,
  WORKER_EXECUTOR_THRESHOLDS,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateOk,
  type ExecutionStateOutput,
  type GrantError,
  type GrantView,
  type ReserveExecutionOutput,
  type WorkerFailureStage,
  type WorkerRefusalCode,
} from "../../packages/protocol/src/index.js";
import { privateDir, writePrivate, writePrivateJson } from "../../packages/runtime/src/fsutil.js";

export const ORIGIN = "https://witness.example";
/** An EIP-55 address that is nobody's key in these tests (the witness's Router recipient; "another address"). */
export const ROUTER_RECIPIENT: string = getAddress("0x9014000000000000000000000000000000006fe1");
export const TASK_ID = "task-we-1";
export const ACCEPTANCE_SHA256 = "ac".repeat(32);
/** Marks the payment credential (the final order's header value) in every search for a leak. */
export const HEADER_MARKER = "CREDENTIAL-MARKER-7c1e";
export const OWNER_KEY = "OWNER-KEY-MARKER-55aa";
const PORT_FAILURE: WorkerPortFailure = { ok: false, reason: "transport" };
type Loss = "before" | "after";

export interface Clock {
  ms: number;
  readonly now: () => number;
}
export function newClock(startMs = 1_000_000): Clock {
  const clock: Clock = { ms: startMs, now: () => clock.ms };
  return clock;
}

// ---------------------------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------------------------

interface Execution {
  readonly handoverSha256: string;
  readonly input: Omit<ExecuteCallInput, "taskId" | "taskSecret">;
  readonly bundleRetainUntilMs: number;
  state: ExecutionStateOk;
}

export interface WorkerDouble {
  readonly port: WorkerExecutionPort;
  readonly address: string;
  readonly counts: { reserve: number; execute: number; state: number; asked: number };
  readonly received: Omit<ExecuteCallInput, "taskId" | "taskSecret">[];
  admitted: number;
  readonly lose: { reserve: Loss[]; execute: Loss[]; state: Loss[] };
  readonly refuse: { reserve: (WorkerRefusalCode | { readonly reason: "no_capacity"; readonly retryAfterMs: number })[]; execute: WorkerRefusalCode[] };
  readonly hooks: { reserve?: (seq: number) => void; execute?: (input: Omit<ExecuteCallInput, "taskId" | "taskSecret">) => void; state?: (seq: number) => void };
  /** `bundle_ready` with these bytes and a 7.7 statement signed by this worker (or as `statement` overrides it). */
  finish(seq: number, bundle: Buffer, options?: { readonly statement?: "none" | { readonly text: string; readonly signer: string; readonly signature: string }; readonly withoutBundle?: boolean; readonly acceptanceSha256?: string; readonly taskId?: string }): Promise<void>;
  fail(seq: number, stage: WorkerFailureStage, reason: string): Promise<void>;
  /** Moves an admitted execution to another running state. */
  progress(seq: number, state: "attached" | "session_done" | "proving"): void;
  /** The execution is gone (its record expired, or the worker lost it). */
  forget(seq: number): void;
  /** Replaces the next answers of `state` verbatim (a hostile or broken worker). */
  readonly override: { state: unknown[] };
  /** Signs any text with the worker's key. */
  sign(text: string): Promise<string>;
}

export function workerDouble(clock: Clock, options: { readonly taskId?: string; readonly reservationMs?: number; readonly taskDeadlineAtMs?: number; readonly bundleRetainMs?: number; readonly recordRetainMs?: number } = {}): WorkerDouble {
  /** The task's deadline (design 7.1: both retention bounds run from it). Default: one hour after the double is made. */
  const taskDeadlineAtMs = options.taskDeadlineAtMs ?? clock.now() + 3_600_000;
  /** Seqs whose execution is gone (forgotten, or past its record retention): a consumed seq is never admitted again. */
  const gone = new Set<number>();
  /** Design 7.1: the task's deadline plus the published interval; an explicit override counts from the admission. */
  const retainUntil = (overrideMs: number | undefined, afterDeadlineMs: number): number => (overrideMs === undefined ? taskDeadlineAtMs + afterDeadlineMs : clock.now() + overrideMs);
  /** The execution of a seq as a request sees it NOW: logical expiry, evaluated at the request (design 3.5). */
  const live = (seq: number): Execution | undefined => {
    const execution = executions.get(seq);
    if (execution === undefined || gone.has(seq)) return undefined;
    if (clock.now() > execution.state.recordRetainUntilMs) {
      gone.add(seq);
      return undefined;
    }
    return execution;
  };
  const answerOf = (execution: Execution): ExecutionStateOk => {
    if (execution.state.bundle === undefined || clock.now() <= execution.bundleRetainUntilMs) return execution.state;
    const { bundle: _bundle, ...withoutBundle } = execution.state;
    return withoutBundle;
  };
  const taskId = options.taskId ?? TASK_ID;
  const account = privateKeyToAccount(generatePrivateKey());
  const reservations = new Map<number, { id: string; expiresAtMs: number; consumed: boolean }>();
  const executions = new Map<number, Execution>();
  let serial = 0;
  const lost = (queue: Loss[]): Loss | undefined => queue.shift();
  const double: WorkerDouble = {
    address: account.address,
    counts: { reserve: 0, execute: 0, state: 0, asked: 0 },
    received: [],
    admitted: 0,
    lose: { reserve: [], execute: [], state: [] },
    refuse: { reserve: [], execute: [] },
    hooks: {},
    override: { state: [] },
    sign: (text) => account.signMessage({ message: text }),
    port: {
      reserve: async (seq): Promise<ReserveExecutionOutput | WorkerPortFailure> => {
        double.counts.asked += 1;
        const loss = lost(double.lose.reserve);
        if (loss === "before") return PORT_FAILURE;
        double.counts.reserve += 1;
        double.hooks.reserve?.(seq);
        const refusal = double.refuse.reserve.shift();
        let answer: ReserveExecutionOutput;
        if (refusal !== undefined) answer = typeof refusal === "string" ? { ok: false, reason: refusal } : { ok: false, ...refusal };
        else {
          const existing = reservations.get(seq);
          if (existing === undefined) {
            serial += 1;
            const made = { id: `reservation-${String(serial).padStart(6, "0")}-${seq}`, expiresAtMs: clock.now() + (options.reservationMs ?? WORKER_EXECUTOR_BOUNDS_V1.reservationMs), consumed: false };
            reservations.set(seq, made);
            answer = { ok: true, reservationId: made.id, expiresAtMs: made.expiresAtMs };
          } else if (existing.consumed) answer = { ok: false, reason: "reservation_consumed" };
          else if (existing.expiresAtMs <= clock.now()) answer = { ok: false, reason: "reservation_expired" };
          else answer = { ok: true, reservationId: existing.id, expiresAtMs: existing.expiresAtMs };
        }
        return loss === "after" ? PORT_FAILURE : answer;
      },
      execute: async (input): Promise<ExecutionStateOutput | WorkerPortFailure> => {
        double.counts.asked += 1;
        const loss = lost(double.lose.execute);
        if (loss === "before") return PORT_FAILURE;
        double.counts.execute += 1;
        double.received.push(input);
        double.hooks.execute?.(input);
        const full: ExecuteCallInput = { ...input, taskId, taskSecret: "5e".repeat(32) };
        let answer: ExecutionStateOutput;
        let digest: string | undefined;
        try {
          digest = handoverSha256(full);
        } catch {
          digest = undefined;
        }
        const existing = live(input.seq);
        const tombstone = existing === undefined && (gone.has(input.seq) || reservations.get(input.seq)?.consumed === true);
        const refusal = digest === undefined || existing !== undefined || tombstone ? undefined : double.refuse.execute.shift();
        if (digest === undefined) answer = { ok: false, reason: "handover_invalid" };
        // An execution that existed and is gone never falls through to a first admission (design 3.5).
        else if (tombstone) answer = { ok: false, reason: "execution_not_found" };
        else if (existing !== undefined) answer = existing.handoverSha256 === digest ? answerOf(existing) : { ok: false, reason: "handover_conflict" };
        else if (refusal !== undefined) answer = { ok: false, reason: refusal };
        else {
          const reservation = reservations.get(input.seq);
          const order = handoverOrderOf(full);
          const left = Math.min(input.grant.expiresAtMs, input.deadlines.credentialExpiresAt, input.deadlines.sessionBy) - clock.now();
          if (reservation === undefined || reservation.id !== input.reservationId) answer = { ok: false, reason: "reservation_unknown" };
          else if (reservation.expiresAtMs <= clock.now()) answer = { ok: false, reason: "reservation_expired" };
          else if (left < WORKER_EXECUTOR_THRESHOLDS.tAdmitMs) answer = { ok: false, reason: "deadline_too_close" };
          else if (!order.ok) answer = { ok: false, reason: "order_not_canonical" };
          else if (order.value.sha256 !== input.grant.finalOrderSha256) answer = { ok: false, reason: "order_digest" };
          else {
            reservation.consumed = true;
            double.admitted += 1;
            const state: ExecutionStateOk = { ok: true, state: "admitted", handoverSha256: digest, recordRetainUntilMs: retainUntil(options.recordRetainMs, WORKER_EXECUTOR_BOUNDS_V1.recordRetainAfterDeadlineMs) };
            executions.set(input.seq, { handoverSha256: digest, input, state, bundleRetainUntilMs: retainUntil(options.bundleRetainMs, WORKER_EXECUTOR_BOUNDS_V1.bundleRetainAfterDeadlineMs) });
            answer = state;
          }
        }
        return loss === "after" ? PORT_FAILURE : answer;
      },
      state: async (seq): Promise<ExecutionStateOutput | WorkerPortFailure> => {
        double.counts.asked += 1;
        const loss = lost(double.lose.state);
        if (loss === "before") return PORT_FAILURE;
        double.counts.state += 1;
        double.hooks.state?.(seq);
        if (double.override.state.length > 0) return double.override.state.shift() as ExecutionStateOutput;
        const execution = live(seq);
        const answer: ExecutionStateOutput = execution === undefined ? { ok: false, reason: "execution_not_found" } : answerOf(execution);
        return loss === "after" ? PORT_FAILURE : answer;
      },
    },
    finish: async (seq, bundle, finishOptions = {}) => {
      const execution = executions.get(seq);
      if (execution === undefined) throw new Error("worker double: no execution to finish");
      const digest = sha256Hex(bundle);
      const text = executionStatementText({ acceptanceSha256: finishOptions.acceptanceSha256 ?? ACCEPTANCE_SHA256, taskId: finishOptions.taskId ?? taskId, seq, paymentId: execution.input.grant.paymentId, grantSha256: grantSha256(grantTextOf(execution.input.grant, ORIGIN)), outcome: "bundle", bundleSha256: digest });
      const statement = finishOptions.statement === "none" ? undefined : (finishOptions.statement ?? { text, signer: account.address, signature: await account.signMessage({ message: text }) });
      execution.state = {
        ok: true,
        state: "bundle_ready",
        handoverSha256: execution.handoverSha256,
        recordRetainUntilMs: execution.state.recordRetainUntilMs,
        ...(finishOptions.withoutBundle === true ? {} : { bundle: { sha256: digest, bytes: bundle.length, b64: bundle.toString("base64") } }),
        ...(statement === undefined ? {} : { statement }),
      };
    },
    fail: async (seq, stage, reason) => {
      const execution = executions.get(seq);
      if (execution === undefined) throw new Error("worker double: no execution to fail");
      const text = executionStatementText({ acceptanceSha256: ACCEPTANCE_SHA256, taskId, seq, paymentId: execution.input.grant.paymentId, grantSha256: grantSha256(grantTextOf(execution.input.grant, ORIGIN)), outcome: "failed", reason: `${stage}:${reason}` });
      execution.state = { ok: true, state: "failed", handoverSha256: execution.handoverSha256, recordRetainUntilMs: execution.state.recordRetainUntilMs, statement: { text, signer: account.address, signature: await account.signMessage({ message: text }) }, failure: { stage, reason } };
    },
    progress: (seq, state) => {
      const execution = executions.get(seq);
      if (execution === undefined) throw new Error("worker double: no execution");
      execution.state = { ok: true, state, handoverSha256: execution.handoverSha256, recordRetainUntilMs: execution.state.recordRetainUntilMs };
    },
    forget: (seq) => {
      // A tombstone, not a clean slate: the seq's reservation stays consumed and the seq is never admitted again.
      if (executions.has(seq)) gone.add(seq);
    },
  };
  return double;
}

// ---------------------------------------------------------------------------------------------------------------
// The witness
// ---------------------------------------------------------------------------------------------------------------

export interface WitnessDouble {
  readonly access: GrantWitnessAccess;
  /** What `describe()` resolves with; `undefined` makes it reject. */
  description: unknown;
  readonly counts: { describes: number; registers: number; views: number; asked: number; attaches: number; executions: number };
  readonly registered: ExecutionGrant[];
  /** The owner key each request carried, in order (to assert it goes nowhere else). */
  readonly ownerKeys: string[];
  readonly lose: { register: Loss[]; view: Loss[] };
  readonly refuse: { register: GrantError[] };
  readonly hooks: { describe?: () => void; register?: (grant: ExecutionGrant) => void; view?: (paymentId: string) => void };
  readonly override: { view: { readonly status: number; readonly body: unknown }[] };
  claim(paymentId: string, claim: NonNullable<GrantView["claim"]>): void;
  viewOf(paymentId: string): GrantView | undefined;
}

/** The description of a witness that offers the mode to everyone. */
export function offeringDescription(origin = ORIGIN): Record<string, unknown> {
  return { version: "subetha-witness-v1", origin, modes: ["witness-executor", "requester-executor", "worker-executor"], verifierGrants: { registrationsPerMinute: { perPayer: 10 } } };
}

export function witnessDouble(clock: Clock, payer: string, options: { readonly origin?: string } = {}): WitnessDouble {
  const origin = options.origin ?? ORIGIN;
  const records = new Map<string, { grant: Omit<ExecutionGrant, "payerSignature">; sha256: string; registeredAtMs: number; claim?: NonNullable<GrantView["claim"]> }>();
  const viewOf = (paymentId: string): GrantView | undefined => {
    const record = records.get(paymentId);
    if (record === undefined) return undefined;
    const status = record.claim !== undefined ? "claimed" : record.grant.expiresAtMs <= clock.now() ? "lapsed" : "registered";
    return { version: GRANT_VIEW_VERSION, paymentId, grantSha256: record.sha256, grantee: record.grant.grantee, expiresAtMs: record.grant.expiresAtMs, status, registeredAtMs: record.registeredAtMs, ...(record.claim === undefined ? {} : { claim: record.claim }), witness: { origin, routerRecipient: ROUTER_RECIPIENT } };
  };
  const error = (code: GrantError, view?: GrantView): { status: number; body: unknown } => ({ status: GRANT_ERRORS[code], body: grantErrorBody(code, { ...(GRANT_ERRORS[code] === 429 ? { retryAfterMs: 1_000 } : {}), ...(view === undefined ? {} : { view }) }) });
  const double: WitnessDouble = {
    description: offeringDescription(origin),
    counts: { describes: 0, registers: 0, views: 0, asked: 0, attaches: 0, executions: 0 },
    registered: [],
    ownerKeys: [],
    lose: { register: [], view: [] },
    refuse: { register: [] },
    hooks: {},
    override: { view: [] },
    claim: (paymentId, claim) => {
      const record = records.get(paymentId);
      if (record === undefined) throw new Error("witness double: no registration to claim");
      record.claim = claim;
    },
    viewOf,
    access: {
      origin,
      describe: async () => {
        double.counts.asked += 1;
        double.counts.describes += 1;
        double.hooks.describe?.();
        if (double.description === undefined) throw new Error("witness_unreachable");
        return double.description;
      },
      register: async (grant, ownerKey) => {
        double.counts.asked += 1;
        const loss = double.lose.register.shift();
        if (loss === "before") throw new Error("witness_unreachable");
        double.counts.registers += 1;
        double.ownerKeys.push(ownerKey);
        double.registered.push(grant);
        double.hooks.register?.(grant);
        let answer: { status: number; body: unknown };
        const refusal = double.refuse.register.shift();
        const parsed = parseGrantBody(grantBody(grant));
        const existing = records.get(grant.paymentId);
        if (refusal !== undefined) answer = error(refusal);
        else if (!parsed.ok) answer = error("grant_invalid");
        else {
          const digest = grantSha256(grantTextOf(grant, origin));
          if (existing !== undefined) answer = existing.sha256 === digest ? { status: 200, body: grantViewBody(viewOf(grant.paymentId)!) } : error("grant_exists", viewOf(grant.paymentId));
          else if (!grantExpiryFresh(grant.expiresAtMs, clock.now())) answer = error("signature_expired");
          else if ((await recoverMessageAddress({ message: grantTextOf(grant, origin), signature: grant.payerSignature as `0x${string}` })) !== payer) answer = error("payer_mismatch");
          else {
            const { payerSignature: _signature, ...fields } = grant;
            records.set(grant.paymentId, { grant: fields, sha256: digest, registeredAtMs: clock.now() });
            answer = { status: 201, body: grantViewBody(viewOf(grant.paymentId)!) };
          }
        }
        if (loss === "after") throw new Error("witness_unreachable");
        return answer;
      },
      view: async (paymentId, ownerKey) => {
        double.counts.asked += 1;
        const loss = double.lose.view.shift();
        if (loss === "before") throw new Error("witness_unreachable");
        double.counts.views += 1;
        double.ownerKeys.push(ownerKey);
        double.hooks.view?.(paymentId);
        if (loss === "after") throw new Error("witness_unreachable");
        const overridden = double.override.view.shift();
        if (overridden !== undefined) return overridden;
        const view = viewOf(paymentId);
        return view === undefined ? error("grant_not_found") : { status: 200, body: grantViewBody(view) };
      },
    },
  };
  return double;
}

/** A grantee claim as the witness records it. `end`: how the session ended, if it did. */
export function granteeClaim(grantSha: string, attachedBy: string, at: number, shape: "attached" | "closed" | "interrupted_after_dial" | "failed_before_dial" | "peer_closed" = "closed"): NonNullable<GrantView["claim"]> {
  const base = { path: "grantee" as const, grantSha256: grantSha, attachedBy, nonce: "ab".repeat(16) };
  if (shape === "attached") return { ...base, state: "attached", attachedAtMs: at };
  if (shape === "closed") return { ...base, state: "closed", attachedAtMs: at, endedAtMs: at + 5_000, bytes: { toVerifier: 1_000, fromVerifier: 2_000 }, end: { reason: "verifier_closed" } };
  if (shape === "peer_closed") return { ...base, state: "closed", attachedAtMs: at, endedAtMs: at + 10, bytes: { toVerifier: 0, fromVerifier: 0 }, end: { reason: "peer_closed" } };
  if (shape === "interrupted_after_dial") return { ...base, state: "failed", attachedAtMs: at, endedAtMs: at + 10, end: { reason: "interrupted" } };
  return { ...base, state: "failed", endedAtMs: at + 10, end: { reason: "verifier_unreachable" } };
}

// ---------------------------------------------------------------------------------------------------------------
// R's home with one finalized call, as `plan-call` leaves it immediately before `transport.start`
// ---------------------------------------------------------------------------------------------------------------

export interface PreparedCall {
  readonly call: TransportCall;
  readonly callDir: string;
  readonly ownerKey: string;
  /** The canonical final-order bytes (what `plan-call` passes as `ctx.finalOrder`). */
  readonly finalOrder: Buffer;
  readonly idempotencyKey: string;
}

export interface Bench {
  readonly root: string;
  readonly home: string;
  readonly clock: Clock;
  readonly worker: WorkerDouble;
  readonly witness: WitnessDouble;
  readonly payer: string;
  /** Every text the funding key signed. */
  readonly signedTexts: string[];
  /** Signs with the funding key and records the text (what a transport's default `signText` does). */
  signFunding(text: string): Promise<string>;
  /** Every pause `collect` asked for (each advances the clock by its length). */
  readonly sleeps: number[];
  /** A transport over this home; each call makes a NEW instance (a restarted process keeps only the files). */
  transport(overrides?: Partial<WorkerExecutorTransportDeps>): WorkerExecutorTransport;
  /** Writes `calls/<n>` for one paid and finalized call. Times are relative to the clock now. */
  prepare(options?: { readonly callNumber?: number; readonly credentialMs?: number; readonly sessionMs?: number; readonly returnMs?: number; readonly slotId?: string; readonly headerValue?: string }): PreparedCall;
  cleanup(): void;
}

export function newBench(options: { readonly worker?: Parameters<typeof workerDouble>[1] } = {}): Bench {
  const root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-worker-executor-"));
  const home = privateDir(path.join(root, "requester"));
  const clock = newClock();
  const fundingKey = generatePrivateKey();
  const funding = privateKeyToAccount(fundingKey);
  const worker = workerDouble(clock, options.worker);
  const witness = witnessDouble(clock, funding.address);
  const bench: Bench = {
    root,
    home,
    clock,
    worker,
    witness,
    payer: funding.address,
    signedTexts: [],
    signFunding: async (text) => {
      bench.signedTexts.push(text);
      return funding.signMessage({ message: text });
    },
    sleeps: [],
    transport: (overrides = {}) =>
      new WorkerExecutorTransport({
        port: worker.port,
        witness: witness.access,
        workerAddress: worker.address,
        payerAddress: funding.address,
        signText: (text) => bench.signFunding(text),
        home,
        now: clock.now,
        sleep: async (ms) => {
          bench.sleeps.push(ms);
          clock.ms += ms;
        },
        lockWaitMs: 0,
        // The digest of the hire's v2 acceptance, as the hire flow (WR3) supplies it.
        acceptanceSha256: ACCEPTANCE_SHA256,
        ...overrides,
      }),
    prepare: (options = {}) => {
      const callNumber = options.callNumber ?? 1;
      const callDir = privateDir(callDirFor(home, callNumber));
      const orderId = `${"0".repeat(32)}${String(callNumber).padStart(2, "0").repeat(16)}`;
      const order = {
        order_id: orderId,
        payer_pk: { x: "0a".repeat(32), y: "0b".repeat(32) },
        curve: "grumpkin",
        target: { host: "api.example.com", port: 443, path: "/v1/price" },
        request: { framing: "phase5-get-public-v1", method: "GET", content_type: "", body_len: 0, body_commitment_hex: "", executor_header: "", max_executor_value_len: 0, payment_header: { name: "PAYMENT-SIGNATURE", value: options.headerValue ?? `${HEADER_MARKER}-${callNumber}` } },
      };
      // As the lab writes it: pretty-printed. Its canonical bytes are another byte string with the same digest rule.
      writePrivate(path.join(callDir, "order_final.json"), JSON.stringify(order, null, 2));
      const canonical = canonicalFinalOrder(readFileSync(path.join(callDir, "order_final.json")), "lab");
      if (!canonical.ok) throw new Error(canonical.reason);
      const idempotencyKey = sha256Hex(`key-${callNumber}`).slice(0, 32);
      const now = clock.now();
      const sessionBy = now + (options.sessionMs ?? 180_000);
      const call = {
        version: "subetha-call-v1",
        taskId: TASK_ID,
        callNumber,
        orderId,
        intentSha256: sha256Hex(`intent-${callNumber}`),
        paymentId: `pay_${callNumber}_we`,
        api: { method: "GET" as const, host: "api.example.com", port: 443 as const, path: "/v1/price" },
        tls: { mode: "proxy" as const, trust: "mozilla" as const },
        finalOrderSha256: canonical.value.sha256,
        deadlines: { credentialExpiresAt: now + (options.credentialMs ?? 40_000), sessionBy, returnBundleBy: sessionBy + (options.returnMs ?? 590_000) },
        execution: { transport: "worker-executor", idempotencyKey, witnessOrigin: witness.access.origin },
      };
      writePrivateJson(path.join(callDir, "call.json"), call);
      writePrivateJson(path.join(callDir, "owner.json"), { ownerKey: OWNER_KEY });
      // What `plan-call` writes before `start` (its `startExecution`), for this transport kind.
      writePrivateJson(executionFile(callDir), { version: EXECUTION_RECORD_VERSION, transport: "worker-executor", witnessOrigin: witness.access.origin, idempotencyKey, ...(options.slotId === undefined ? {} : { slotId: options.slotId }), lastState: "requested", updatedAt: new Date(now).toISOString() });
      return { call: call as unknown as TransportCall, callDir, ownerKey: OWNER_KEY, finalOrder: canonical.value.bytes, idempotencyKey };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
  return bench;
}

/** Every file under `dir` (recursively) whose bytes contain `needle`. */
export function filesContaining(dir: string, needle: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current)) {
      const file = path.join(current, entry);
      if (statSync(file).isDirectory()) walk(file);
      else if (readFileSync(file).includes(needle)) found.push(path.relative(dir, file));
    }
  };
  walk(dir);
  return found.sort();
}

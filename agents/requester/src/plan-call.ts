import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, chmodSync } from "node:fs";
import path from "node:path";

import { ATTEMPT_NEUTRAL_SESSION_ERRORS, canonicalFinalOrder, deriveOrderId, MAX_FINAL_ORDER_BYTES, MIN_SESSION_MS, parseMandate, witnessRequestId, type Mandate, type TlsMode, type TransportStartResult, type Trust } from "../../../packages/protocol/src/index.js";
import { fsHooks, privateDir, readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { testPausePoint } from "../../../packages/runtime/src/test-pause.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { checkQuote, expiryRefusal, precheck, profileOf, type IntentFacts } from "./policy.js";
import type { Handover, PrivateQuote, RouterPort } from "./router.js";
import { EXECUTION_RECORD_VERSION, LocalHandoffTransport, localHandoffFile, readExecution, readLocalHandoff, updateExecution, writeExecution, type RequesterTransport } from "./transport-local.js";
import { RequesterExecutorTransport, resumeSession, SESSION_REFUSAL_MESSAGES } from "./transport-requester-executor.js";

/** What the requester tells the human before it signs anything (requirements FR-D9). */
export const DISCLOSURES: readonly string[] = Object.freeze([
  "No refund: once the payment is signed, the amount counts as spent whatever happens afterwards.",
  "The outcome can be 'unknown': the upstream API may or may not have been paid.",
  "Proxy TLS mode: the Router connects to the Provider and relays ciphertext; the claim trusts the network path between the Router and the Provider.",
  "The worker reads the API's plaintext response.",
  "The worker holds the released payment header; it could use it outside the verified session (the loss is bounded to this one call).",
]);

/**
 * The same, for a call executed by a witness (witness design: the witness's executor runs the TLS session; the worker
 * only names the API it wants). The first two lines are unchanged; the last three say who connects, who reads the
 * plaintext and who holds the payment header in this mode.
 */
export const WITNESS_DISCLOSURES: readonly string[] = Object.freeze([
  DISCLOSURES[0]!,
  DISCLOSURES[1]!,
  "Proxy TLS mode: the witness's Verifier connects to the Provider and relays ciphertext between the witness's executor and the Provider; the claim trusts the witness and its network path to the Provider.",
  "The witness's executor reads the API request and its plaintext response while it runs the session. The worker receives nothing during the session; it receives the response afterwards, once this requester has verified the proof and decrypted its own copy.",
  "The witness holds the released payment header for this one call; the worker never receives it.",
]);

/**
 * The same, for a call this requester executes itself (requester-executor design 8.1, verbatim): the requester runs
 * the TLS session and the proof on this machine, through SubEtha's Verifier. Lines 1 and 2 are unchanged.
 */
export const REQUESTER_EXECUTOR_DISCLOSURES: readonly string[] = Object.freeze([
  DISCLOSURES[0]!,
  DISCLOSURES[1]!,
  "Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between this requester's own TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The Provider sees SubEtha's address, not yours.",
  "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used, and the execution protocol does not disclose the response body to SubEtha's Verifier or front. The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header.",
  "The worker receives nothing during the session. Afterwards this requester supplies it the response of a verified call; whoever operates that worker, or the Provider, learns that data. SubEtha learns it if it operates either.",
  "This requester holds the released payment header for this one call. SubEtha's Router issued it and keeps the request, including that header, on the witness host; the worker never receives it.",
  "The session cannot be repeated: if the connection to SubEtha's Verifier drops, or this machine stops, after the attach was sent, the call ends not verified although the Provider may have been paid. On a slow connection (around 1 Mbit/s or below) the session can take longer than the payment credential lasts, with the same result. Nothing is refunded.",
]);

/** The disclosure lines of a transport kind: what is logged before anything is signed. */
export function disclosuresFor(kind: RequesterTransport["kind"]): readonly string[] {
  return kind === "requester-executor" ? REQUESTER_EXECUTOR_DISCLOSURES : kind === "witness" ? WITNESS_DISCLOSURES : DISCLOSURES;
}

/**
 * What the user is told when this data directory is quarantined (requirements E-5, as amended): something a previous
 * run started here could not be confirmed stopped. Logged whenever that state refuses or holds back a call.
 */
export const QUARANTINE_MESSAGE =
  "This data directory is quarantined: a process started by an earlier run here could not be confirmed stopped, so nothing of that run was deleted. Until a person has resolved it, no new paid call starts here, and no session or proof of a call already paid for is run; their deadlines keep running, so such a call can end paid, not verified and not refunded.";

/**
 * Requester-executor transport: where a call's session stands, from the transport's own durable state
 * (`execution.json` `session.state`, the authority), and until when (ms since epoch) that can still change by itself
 * or by a later attempt. After `until` nothing can verify the call any more.
 *  - `not_started` (no state, `prepared`, `supervised`, `attach_sent`, `unknown`, an attempt-neutral refusal): an
 *    attach may still be sent while both the credential and the session deadline are ahead (design 5.2 step 1);
 *  - `running` (`attached`, `gate_opened`): the binary may be running, here or under another process; its supervisor
 *    ends it at `sessionBy` plus a minute at the latest, and the state then becomes `session_done` or a failure;
 *  - `finished` (`session_done`): a proof may be run until the attest deadline `returnBundleBy`;
 *  - `published` (`bundle_ready`): the bundle exists and only has to be collected and attested; the Router takes an
 *    attest up to its own timeout, which `returnBundleBy` precedes by a minute;
 *  - `ended` (a terminal refusal or failure): nothing changes any more.
 */
export type SessionPhase = "not_started" | "running" | "finished" | "published" | "ended";
const neutralRefusal = (state: string): boolean => state.startsWith("refused:") && (ATTEMPT_NEUTRAL_SESSION_ERRORS as ReadonlySet<string>).has(state.slice("refused:".length));
/** After `sessionBy`: the supervisor's own grace for the binary (a minute) and the time stopping it may take. */
const SESSION_RUNNING_GRACE_MS = 90_000;
export function sessionPhase(callDir: string, deadlines: NonNullable<CallRecord["deadlines"]>): { readonly phase: SessionPhase; readonly until: number; readonly state: string | undefined } {
  const state = readExecution(callDir)?.session?.state;
  if (state === "bundle_ready") return { phase: "published", until: deadlines.returnBundleBy + ATTEST_MARGIN_MS, state };
  if (state === "session_done") return { phase: "finished", until: deadlines.returnBundleBy, state };
  if (state === "attached" || state === "gate_opened") return { phase: "running", until: deadlines.sessionBy + SESSION_RUNNING_GRACE_MS, state };
  if (state === undefined || state === "prepared" || state === "supervised" || state === "attach_sent" || state === "unknown" || neutralRefusal(state)) {
    return { phase: "not_started", until: Math.min(deadlines.credentialExpiresAt, deadlines.sessionBy), state };
  }
  return { phase: "ended", until: 0, state };
}

/** The requester's private record of one call. Holds no key and no bearer; `random16Hex` is the order_id preimage part. */
export interface CallRecord {
  readonly version: "subetha-call-v1";
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly random16Hex: string;
  readonly requestId: string;
  readonly api: { readonly method: "GET"; readonly host: string; readonly port: 443; readonly path: string };
  readonly intentSha256: string;
  readonly quoteId: string;
  readonly paymentId: string;
  readonly tls: { readonly mode: TlsMode; readonly trust: Trust };
  readonly amounts: { readonly total: string; readonly upstream: string; readonly routerFee: string; readonly asset: string; readonly network: string };
  readonly deadlines?: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
  /** sha256 of the canonical final-order bytes (design 4.4); set when the final order is published. */
  readonly finalOrderSha256?: string;
  readonly execution?: { readonly transport: "local" | "witness" | "requester-executor"; readonly idempotencyKey: string; readonly witnessOrigin?: string };
}

export interface PlanCallDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  /** Design 6.1. Default: the local hand-off to a worker on this machine (`options.handoffDir`). */
  readonly transport?: RequesterTransport;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
}

export interface PlanCallOptions {
  /** The requester's private home (0700): mandate.json, ledger.jsonl, calls/. */
  readonly home: string;
  /** The directory shared with the worker (local transport). */
  readonly handoffDir: string;
  readonly target: { readonly method: string; readonly host: string; readonly path: string };
  readonly trust: Trust;
  /** The hire orchestrator's persisted `planning.callNumber` (design 6.2): asserted under the plan lock before any reservation. */
  readonly expectCallNumber?: number;
  /**
   * Delegated mode only (specs/delegated-d.md DB-2, DB-5): the budget-tree check of this quoted call against every
   * ancestor and its fsynced `tree_reserved` line, in one synchronous call. It runs after the node's own `checkQuote`
   * and immediately before the per-home `call_reserved` (order: tree_reserved → call_reserved → sign). A refusal
   * ends the call before anything is reserved or signed; a throw (the journal could not be written or is corrupt)
   * propagates and nothing is signed. Absent: the default path, unchanged.
   */
  readonly treeReserve?: (call: { readonly callNumber: number; readonly orderId: string; readonly intentSha256: string; readonly quoteId: string; readonly paymentId: string; readonly total: string }) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

export type PlanCallStage = "mandate" | "lock" | "internal" | "policy" | "capacity" | "keygen" | "quote" | "sign" | "purchase" | "finalize" | "execution";

export type PlanCallResult =
  | { readonly ok: true; readonly callNumber: number; readonly paymentId: string; readonly handoffCallDir: string; readonly call: CallRecord; readonly execution: "started" | "exists" | "unknown" }
  | { readonly ok: false; readonly stage: PlanCallStage; readonly reason: string; readonly signed: boolean; readonly callNumber?: number; readonly paymentId?: string; /** What to tell the user, where the reason has a fixed text (requester-executor design 5.2). */ readonly message?: string };

const ATTEST_MARGIN_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadMandate(home: string): Mandate | undefined {
  const parsed = parseMandate(readJson(path.join(home, "mandate.json")));
  return parsed.ok ? parsed.value : undefined;
}

export function callDirOf(home: string, callNumber: number): string {
  return path.join(home, "calls", String(callNumber));
}

export function transportOf(deps: { readonly transport?: RequesterTransport }, options: { readonly home: string; readonly handoffDir: string }): RequesterTransport {
  return deps.transport ?? new LocalHandoffTransport({ home: options.home, handoffDir: options.handoffDir });
}

/** Takes the planner lock (exclusive creation; never taken over automatically). */
function takePlanLock(home: string): (() => void) | undefined {
  privateDir(home);
  const lockFile = path.join(home, "plan.lock");
  let lockFd: number;
  try {
    lockFd = openSync(lockFile, "wx", 0o600);
  } catch {
    return undefined;
  }
  return (): void => {
    closeSync(lockFd);
    try {
      unlinkSync(lockFile);
    } catch {
      // The lock file is only an in-use marker; a failed removal is reported by the next run.
    }
  };
}

/**
 * Steps 1–8 of one API call (design section 6, witness design 6.1): keygen, intent, capacity, quote, mandate check,
 * ledger reservation, signing the inbound payment, purchase, final order, execution start. Nothing is retried. After
 * the ledger reservation exists the amount stays spent on every path, and the purchase is never repeated.
 */
export async function planCall(deps: PlanCallDeps, options: PlanCallOptions): Promise<PlanCallResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const transport = transportOf(deps, options);
  const ledgerFile = path.join(options.home, "ledger.jsonl");

  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, stage: "mandate", reason: "mandate_missing_or_invalid", signed: false };

  // One planner at a time: reserve -> sign must not race another call on the same budget.
  const unlock = takePlanLock(options.home);
  if (unlock === undefined) return { ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false };

  try {
    // 0. Checks that need no I/O at all: expiry, the API allowlist, exhausted count or total.
    const before = summarize(readLedger(ledgerFile));
    const pre = precheck(mandate, before, options.target, now());
    if (!pre.ok) {
      appendLedger(ledgerFile, { type: "call_refused", reason: pre.reason, host: options.target.host, path: options.target.path }, now);
      log(`requester: refused before any payment: ${pre.reason}`);
      return { ok: false, stage: "policy", reason: pre.reason, signed: false };
    }
    const api = pre.api;
    const callNumber = before.calls + 1;
    if (options.expectCallNumber !== undefined && options.expectCallNumber !== callNumber) return { ok: false, stage: "internal", reason: "call_number_mismatch", signed: false };
    const callDir = privateDir(callDirOf(options.home, callNumber));
    const keys = path.join(callDir, "keys");
    const discard = (): void => rmSync(callDir, { recursive: true, force: true });

    // 1. Key generation with the task-bound order_id. The Grumpkin secret stays in `keys/` (written by the lab binary).
    const random16 = random(16);
    const orderId = deriveOrderId(mandate.taskId, callNumber, random16);
    const keygen = await deps.lab.run(["payer-keygen", "--payer-dir", keys, "--order-id", orderId, "--host", api.host, "--port", "443", "--path", api.path, "--method", "GET"], 60_000, path.join(callDir, "lab-keygen.log"));
    const order = keygen.code === 0 ? readJson(path.join(keys, "order.json")) : undefined;
    const payerPk = isRecord(order) && isRecord(order["payer_pk"]) ? order["payer_pk"] : undefined;
    if (!isRecord(order) || payerPk === undefined || typeof payerPk["x"] !== "string" || typeof payerPk["y"] !== "string" || order["order_id"] !== orderId) {
      discard();
      return { ok: false, stage: "keygen", reason: "payer_keygen_failed", signed: false };
    }

    // 2. Intent: the requester alone decides host, path, method and the amount limits.
    const intentBytes = deps.router.envelopeBytes(order, api.upstream, { network: mandate.inbound.network, asset: mandate.inbound.asset, maxTotal: mandate.perCallMaxTotal });
    const intentSha256 = sha256Hex(intentBytes);
    writePrivate(path.join(callDir, "intent.json"), intentBytes);
    // The witness principal is shared (C6) and the Router keys quotes by principal and request id: 128 random bits.
    const requestId = transport.kind !== "local" ? witnessRequestId(mandate.taskId, callNumber, random(16)) : `dlg-${mandate.taskId}-${callNumber}-${Buffer.from(random(4)).toString("hex")}`;
    const profileId = profileOf(mandate, api);

    // 2a. Executor capacity before buying (design 4.5). Nothing has been quoted or signed.
    // Requester-executor: before the capacity check (so before any quote), decided calls of this home that still hold
    // session output are cleaned. A busy lock there is skipped; it is never a reason to refuse this call.
    await sweepDecidedCalls(transport, options.home);
    const capacity = await transport.reserve({ profileId, requestId });
    if (!capacity.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: `execution_capacity:${capacity.reason}`, host: api.host, path: api.path }, now);
      const quarantined = transport.kind === "requester-executor" && capacity.reason === "cleanup_unconfirmed";
      if (quarantined) log(`requester: ${QUARANTINE_MESSAGE}`);
      return { ok: false, stage: "capacity", reason: `execution_capacity:${capacity.reason}`, signed: false, ...(quarantined ? { message: QUARANTINE_MESSAGE } : {}) };
    }

    // 3. Quote. The Router reads the upstream price without paying.
    const quoted = await deps.router.privateQuote({ profileId, requestId, intentB64: intentBytes.toString("base64") });
    if (!quoted.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: `quote_failed:${quoted.error}`, host: api.host, path: api.path }, now);
      return { ok: false, stage: "quote", reason: `quote_failed:${quoted.error}${quoted.reason === undefined ? "" : `:${quoted.reason}`}`, signed: false };
    }
    const quote: PrivateQuote = quoted.quote;

    // 4. Mandate check on the quote. Nothing has been signed; the Router has seen no payment.
    const facts: IntentFacts = { taskId: mandate.taskId, callNumber, random16, method: "GET", host: api.host, path: api.path, orderId, payerPk: { x: payerPk["x"], y: payerPk["y"] }, intentSha256, outboundMaxAmount: api.upstream.maxAmount, inboundMaxTotal: mandate.perCallMaxTotal };
    const decision = checkQuote(mandate, before, facts, quote, now());
    if (!decision.ok) {
      discard();
      appendLedger(ledgerFile, { type: "call_refused", reason: decision.reason, host: api.host, path: api.path }, now);
      log(`requester: refused before any payment: ${decision.reason}`);
      return { ok: false, stage: "policy", reason: decision.reason, signed: false };
    }
    for (const line of disclosuresFor(transport.kind)) log(`requester: disclosure: ${line}`);

    // The quote is kept without the ownerKey; the ownerKey gets its own 0600 file and is never handed over.
    const { ownerKey, ...subject } = quote;
    writePrivateJson(path.join(callDir, "quote.json"), subject);
    writePrivateJson(path.join(callDir, "owner.json"), { ownerKey });
    if (capacity.slotId !== undefined) writePrivateJson(path.join(callDir, "slot.json"), { slotId: capacity.slotId });
    const call: CallRecord = {
      version: "subetha-call-v1",
      taskId: mandate.taskId,
      callNumber,
      orderId,
      random16Hex: Buffer.from(random16).toString("hex"),
      requestId,
      api: { method: "GET", host: api.host, port: 443, path: api.path },
      intentSha256,
      quoteId: quote.quoteId,
      paymentId: quote.paymentId,
      tls: { mode: decision.tlsMode, trust: options.trust },
      amounts: { total: decision.total, upstream: decision.upstream, routerFee: decision.routerFee, asset: mandate.inbound.asset, network: mandate.inbound.network },
    };
    writePrivateJson(path.join(callDir, "call.json"), call);

    // 4a. Delegated mode: every ancestor's budget, checked and journaled in one synchronous step (DB-2).
    if (options.treeReserve !== undefined) {
      const tree = options.treeReserve({ callNumber, orderId, intentSha256, quoteId: quote.quoteId, paymentId: quote.paymentId, total: decision.total });
      if (!tree.ok) {
        discard();
        appendLedger(ledgerFile, { type: "call_refused", reason: tree.reason, host: api.host, path: api.path }, now);
        log(`requester: refused before any payment: ${tree.reason}`);
        return { ok: false, stage: "policy", reason: tree.reason, signed: false };
      }
      testPausePoint("after_tree_reserved");
    }

    // 5. Reserve in the ledger (durable) BEFORE signing. From here on the amount is spent.
    appendLedger(ledgerFile, { type: "call_reserved", callNumber, orderId, intentSha256, quoteId: quote.quoteId, paymentId: quote.paymentId, total: decision.total, upstream: decision.upstream, routerFee: decision.routerFee }, now);
    testPausePoint("after_call_reserved");

    // 6. Sign the inbound payment with the funding key (environment only) and purchase. No retry on any outcome.
    // The deadlines are read again here, as the last thing before the signer: time passed since the policy check
    // (disclosures, durable writes). A call stopped here was never signed, but its reservation stays consumed.
    const late = expiryRefusal(mandate, quote, now());
    if (late !== undefined) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed", reason: `${late}_before_signing` }, now);
      log(`requester: not signed: ${late} immediately before signing; the reserved amount stays spent`);
      return { ok: false, stage: "sign", reason: `${late}_before_signing`, signed: false, callNumber, paymentId: quote.paymentId };
    }
    let credential: string;
    try {
      credential = await deps.router.signInbound(quote.source.offer);
    } catch {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "not_signed" }, now);
      return { ok: false, stage: "sign", reason: "inbound_payment_not_signed", signed: false, callNumber, paymentId: quote.paymentId };
    }
    appendLedger(ledgerFile, { type: "call_signed", callNumber }, now);
    testPausePoint("after_call_signed");

    let handover: Handover;
    try {
      const purchased = await deps.router.privatePurchase({ quote, requestId, credential });
      if (purchased.outcome !== "awaiting_session" || !("handover" in purchased)) {
        const detail = "reason" in purchased && purchased.reason !== undefined ? purchased.reason : "error" in purchased && purchased.error !== undefined ? purchased.error : undefined;
        appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: purchased.outcome, ...(detail === undefined ? {} : { reason: detail }) }, now);
        return { ok: false, stage: "purchase", reason: `${purchased.outcome}${detail === undefined ? "" : `:${detail}`}`, signed: true, callNumber, paymentId: quote.paymentId };
      }
      handover = purchased.handover;
    } catch {
      // The response was lost: the Router may have settled the inbound payment. Not retried.
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "response_lost" }, now);
      return { ok: false, stage: "purchase", reason: "purchase_response_lost", signed: true, callNumber, paymentId: quote.paymentId };
    }

    testPausePoint("after_purchase_returned");

    // 6a. Hand-over artifacts first (each fsynced), and only then the ledger line (design 6.1 write order): the
    // Router returns the header and the Verifier address once (C8), so a resume must find them on disk.
    const policy = isRecord(quote.private["policy"]) ? quote.private["policy"] : {};
    const attestWindow = typeof policy["attestTimeoutMs"] === "number" && policy["attestTimeoutMs"] > ATTEST_MARGIN_MS ? policy["attestTimeoutMs"] - ATTEST_MARGIN_MS : 0;
    const deadlines = { credentialExpiresAt: handover.deadlines.credentialExpiresAt, sessionBy: handover.deadlines.sessionBy, returnBundleBy: handover.deadlines.sessionBy + attestWindow };
    writePrivate(path.join(callDir, "payment_header.json"), JSON.stringify(handover.headerFile));
    writePrivate(path.join(callDir, "release.json"), Buffer.from(handover.releaseB64, "base64"));
    writePrivateJson(localHandoffFile(callDir), { verifierAddress: handover.verifier.address, deadlines });
    const withDeadlines: CallRecord = { ...call, paymentId: handover.paymentId, deadlines };
    writePrivateJson(path.join(callDir, "call.json"), withDeadlines);
    appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "awaiting_session" }, now);
    testPausePoint("after_purchase");

    // 7. The requester builds the final order itself and publishes it atomically.
    const finalized = await finalizeOrder(deps.lab, callDir, withDeadlines);
    if (!finalized.ok) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "finalize_failed", reason: finalized.reason }, now);
      return { ok: false, stage: "finalize", reason: finalized.reason, signed: true, callNumber, paymentId: handover.paymentId };
    }

    // 8. Start the execution through the transport.
    return await startExecution({ transport, now, random, log, ledgerFile }, options, callDir, finalized.call, ownerKey, finalized.bytes, capacity.slotId);
  } finally {
    unlock();
  }
}

/**
 * Finalize through a staging file and publish atomically (design 6.1): the lab writes `order_final.staging.json`
 * (removed first: the lab refuses to overwrite); R checks the exit code, parses the output strictly, checks order id
 * and target against its own call, computes the canonical bytes and `finalOrderSha256` (4.4), renames the staging file
 * to `order_final.json` (fsync file and directory), then records the digest in `call.json`.
 */
export async function finalizeOrder(lab: Lab, callDir: string, call: CallRecord): Promise<{ ok: true; call: CallRecord; bytes: Buffer } | { ok: false; reason: string }> {
  const staging = path.join(callDir, "order_final.staging.json");
  const orderFinal = path.join(callDir, "order_final.json");
  rmSync(staging, { force: true });
  const finalize = await lab.run(["payer-finalize-order", "--intent", path.join(callDir, "intent.json"), "--payment-header-file", path.join(callDir, "payment_header.json"), "--out", staging], 60_000, path.join(callDir, "lab-finalize.log"));
  if (finalize.code !== 0 || !existsSync(staging)) {
    rmSync(staging, { force: true });
    return { ok: false, reason: "payer_finalize_order_failed" };
  }
  const checked = checkedFinalOrder(staging, call);
  if (!checked.ok) {
    rmSync(staging, { force: true });
    return checked;
  }
  chmodSync(staging, 0o600);
  const fd = openSync(staging, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(staging, orderFinal);
  fsHooks.fsyncDir(callDir);
  const updated: CallRecord = { ...call, finalOrderSha256: checked.sha256 };
  writePrivateJson(path.join(callDir, "call.json"), updated);
  return { ok: true, call: updated, bytes: checked.bytes };
}

/** The lab's output, parsed strictly and checked against R's own call record. */
function checkedFinalOrder(file: string, call: CallRecord): { ok: true; bytes: Buffer; sha256: string } | { ok: false; reason: string } {
  const raw = readBounded(file, MAX_FINAL_ORDER_BYTES + 1);
  if (raw === undefined) return { ok: false, reason: "final_order_unreadable" };
  const canonical = canonicalFinalOrder(raw, "lab");
  if (!canonical.ok) return { ok: false, reason: canonical.reason };
  const order = canonical.value.order;
  if (order.order_id !== call.orderId || order.target.host !== call.api.host || order.target.path !== call.api.path || order.target.port !== 443) return { ok: false, reason: "final_order_mismatch" };
  return { ok: true, bytes: canonical.value.bytes, sha256: canonical.value.sha256 };
}

/**
 * The published final order of a call (`order_final.json`, never the staging file), re-checked. If the digest is
 * missing from `call.json` (a crash between the rename and the record update) it is written now; a different digest
 * is refused.
 */
export function publishedFinalOrder(callDir: string, call: CallRecord): { ok: true; call: CallRecord; bytes: Buffer } | { ok: false; reason: string } {
  const orderFinal = path.join(callDir, "order_final.json");
  if (!existsSync(orderFinal)) return { ok: false, reason: "final_order_missing" };
  const checked = checkedFinalOrder(orderFinal, call);
  if (!checked.ok) return checked;
  if (call.finalOrderSha256 !== undefined && call.finalOrderSha256 !== checked.sha256) return { ok: false, reason: "final_order_digest_mismatch" };
  if (call.finalOrderSha256 === undefined) {
    const updated: CallRecord = { ...call, finalOrderSha256: checked.sha256 };
    writePrivateJson(path.join(callDir, "call.json"), updated);
    return { ok: true, call: updated, bytes: checked.bytes };
  }
  return { ok: true, call, bytes: checked.bytes };
}

interface ExecutionDeps {
  readonly transport: RequesterTransport;
  readonly now: () => number;
  readonly random: (size: number) => Uint8Array;
  readonly log: (line: string) => void;
  readonly ledgerFile: string;
}

/**
 * Builds and persists the execution request (`execution.json`, idempotency key chosen once) BEFORE anything is sent,
 * then starts (or re-finds) the one execution of this purchase. The witness transport records `call_execution`
 * ledger events (`requested` before sending, the outcome after); the local transport keeps `call_handed_over`.
 */
async function startExecution(deps: ExecutionDeps, options: { readonly home: string; readonly handoffDir: string }, callDir: string, callIn: CallRecord, ownerKey: string, finalOrder: Buffer, slotIdIn?: string): Promise<PlanCallResult> {
  const { transport, now, ledgerFile } = deps;
  let call = callIn;
  let record = readExecution(callDir);
  let resumed = false;
  if (record === undefined) {
    const idempotencyKey = Buffer.from(deps.random(16)).toString("hex");
    record = {
      version: EXECUTION_RECORD_VERSION,
      transport: transport.kind,
      ...(transport.witnessOrigin === undefined ? {} : { witnessOrigin: transport.witnessOrigin }),
      idempotencyKey,
      ...(slotIdIn === undefined ? {} : { slotId: slotIdIn }),
      lastState: "requested",
      updatedAt: new Date(now()).toISOString(),
    };
    call = { ...call, execution: { transport: transport.kind, idempotencyKey, ...(transport.witnessOrigin === undefined ? {} : { witnessOrigin: transport.witnessOrigin }) } };
    writePrivateJson(path.join(callDir, "call.json"), call);
    writeExecution(callDir, record);
  } else {
    // Found on resume: whatever happened before, the transport must read before it may send (6.1 row 5). The
    // requester-executor transport keeps its own durable progress (`session`) and is the only writer of its record.
    resumed = true;
    if (record.recovered !== true && record.transport !== "requester-executor") record = updateExecution(callDir, { recovered: true }, now);
    if (call.execution === undefined || call.execution.idempotencyKey !== record.idempotencyKey) {
      call = { ...call, execution: { transport: record.transport, idempotencyKey: record.idempotencyKey, ...(record.witnessOrigin === undefined ? {} : { witnessOrigin: record.witnessOrigin }) } };
      writePrivateJson(path.join(callDir, "call.json"), call);
    }
  }
  // Both remote kinds name the witness origin in what the payer signs: a record of another origin is not this transport's.
  if (record.transport !== transport.kind || (transport.kind !== "local" && record.witnessOrigin !== transport.witnessOrigin)) {
    return { ok: false, stage: "execution", reason: "execution_transport_mismatch", signed: true, callNumber: call.callNumber, paymentId: call.paymentId };
  }
  // `witness` here: the execution is requested from (witness-executor) or through (requester-executor) the witness, so
  // the ledger records the request before it is sent and its outcome after (`call_execution`).
  const witness = transport.kind !== "local";
  if (witness) appendLedger(ledgerFile, { type: "call_execution", callNumber: call.callNumber, outcome: "requested", idempotencyKey: record.idempotencyKey }, now);
  const local = readLocalHandoff(callDir);
  let started: TransportStartResult;
  try {
    if (resumed && transport instanceof RequesterExecutorTransport) {
      // Requester-executor design 5.5: the session's own resume table decides; nothing is attached again unless the
      // witness states that no claim exists.
      const outcome = await resumeSession(options.home, call.callNumber, transport);
      started = outcome === "verify" ? { outcome: "exists" } : { outcome: "refused", reason: outcome === "cleanup_unconfirmed" ? outcome : outcome.ended };
    } else {
      started = await transport.start(call, { ownerKey, finalOrder, idempotencyKey: record.idempotencyKey, ...(record.slotId === undefined ? {} : { slotId: record.slotId }), ...(local === undefined ? {} : { local }) });
    }
  } catch {
    // The transports never throw on ambiguity; anything thrown anyway is treated as ambiguous (GET later, never re-bought).
    started = { outcome: "unknown" as const };
  }
  if (transport.kind === "requester-executor" && started.outcome === "refused" && started.reason === "cleanup_unconfirmed") {
    deps.log(`requester: ${QUARANTINE_MESSAGE}`);
    // Not this call's own ending when its record does not say so: the data directory is quarantined because of
    // another run, and this call's session was only held back. Nothing is decided yet (requirements E-5).
    if (readExecution(callDir)?.session?.state !== "failed:cleanup_unconfirmed") started = { outcome: "unknown" };
  }
  if (witness) {
    appendLedger(ledgerFile, { type: "call_execution", callNumber: call.callNumber, outcome: started.outcome, idempotencyKey: record.idempotencyKey, ...(started.outcome === "refused" ? { reason: started.reason } : {}) }, now);
  } else {
    updateExecution(callDir, { lastState: started.outcome }, now);
  }
  if (started.outcome === "refused") {
    deps.log(`requester: call ${call.callNumber} execution refused: ${started.reason}`);
    const message = transport.kind === "requester-executor" ? (SESSION_REFUSAL_MESSAGES as Readonly<Record<string, string | undefined>>)[started.reason] : undefined;
    if (message !== undefined) deps.log(`requester: ${message}`);
    return { ok: false, stage: "execution", reason: `execution_refused:${started.reason}`, signed: true, callNumber: call.callNumber, paymentId: call.paymentId, ...(message === undefined ? {} : { message }) };
  }
  const handoffCallDir = transport instanceof LocalHandoffTransport ? transport.handoffCallDir(call.callNumber) : path.join(options.handoffDir, `call-${call.callNumber}`);
  if (!witness) {
    appendLedger(ledgerFile, { type: "call_handed_over", callNumber: call.callNumber }, now);
    log(deps, `requester: call ${call.callNumber} handed over (paymentId=${call.paymentId}, sessionBy=${call.deadlines === undefined ? "?" : new Date(call.deadlines.sessionBy).toISOString()})`);
  } else {
    log(deps, `requester: call ${call.callNumber} execution ${started.outcome} (paymentId=${call.paymentId})`);
  }
  return { ok: true, callNumber: call.callNumber, paymentId: call.paymentId, handoffCallDir, call, execution: started.outcome };
}

function log(deps: { readonly log: (line: string) => void }, line: string): void {
  deps.log(line);
}

/** Reads the requester's record of a call (used by `verify`). */
export function loadCall(home: string, callNumber: number): { call: CallRecord; ownerKey: string; dir: string } | undefined {
  const dir = callDirOf(home, callNumber);
  const call = readJson(path.join(dir, "call.json"));
  const owner = readJson(path.join(dir, "owner.json"));
  if (!isRecord(call) || call["version"] !== "subetha-call-v1" || !isRecord(owner) || typeof owner["ownerKey"] !== "string") return undefined;
  if (!existsSync(path.join(dir, "intent.json")) || sha256Hex(readFileSync(path.join(dir, "intent.json"))) !== call["intentSha256"]) return undefined;
  return { call: call as unknown as CallRecord, ownerKey: owner["ownerKey"], dir };
}

// ---------------------------------------------------------------------------------------------------------------
// Resume (design 6.1 table). The purchase is never repeated in any state.
// ---------------------------------------------------------------------------------------------------------------

/**
 * A decided call of the requester-executor transport can still have a run directory: its verdict was recorded when
 * time ran out while another process held a lock (so the transport could not end and clean the call), or the process
 * died between its last state write and the removal. Such a directory may hold the session's plaintext (requirements
 * E-6). Design 5.5, last row: once a call has a verdict, whatever its session left is removed — no proof is run for
 * a decided call, so there is nothing to retain it for. The transport's cleanup-only operation does that: under the
 * call's session lock, only after the recovery check confirmed every recorded process gone, without the home's prove
 * lock and without any request. A quarantined run is never deleted (the transport's own rule). The verdict is never
 * changed.
 *
 * It is asked for (a) when a verdict has just been recorded, (b) whenever a decided call is resumed, and (c) by the
 * sweep below. `busy` (another process owns the call's session right now) is left for the next of these.
 */
export async function cleanUpDecidedCall(transport: RequesterTransport, home: string, callNumber: number): Promise<"cleaned" | "nothing" | "busy" | "cleanup_unconfirmed" | "not_applicable"> {
  if (!(transport instanceof RequesterExecutorTransport)) return "not_applicable";
  const loaded = loadCall(home, callNumber);
  if (loaded === undefined || loaded.call.execution?.transport !== "requester-executor" || loaded.call.execution.witnessOrigin !== transport.witnessOrigin) return "not_applicable";
  try {
    return await transport.cleanupDecided(loaded.call);
  } catch {
    // Not possible now (a lock file could not be written, say): the next sweep asks again.
    return "busy";
  }
}

/**
 * The retry for (a) and (b): every decided call of this home that still has a run directory is asked to clean up.
 * It runs at the two moments this home is certainly being worked on — before the capacity check of every new call
 * (so before any quote) and at every resume — and never turns a busy lock, or anything else it meets, into a refusal
 * of the call at hand.
 *
 * What can still remain, and until when: the output of a decided call whose session lock was held by another process
 * at each of those moments, or whose home is not used again (no new call, no resume, no verification) — until the
 * next `planCall`, `resumeCall` or `verifyCall` of that call in this home; and the files of a quarantined run, until a
 * person has resolved the quarantine.
 */
export async function sweepDecidedCalls(transport: RequesterTransport, home: string): Promise<void> {
  if (!(transport instanceof RequesterExecutorTransport)) return;
  try {
    const decided = new Set<number>();
    for (const line of readLedger(path.join(home, "ledger.jsonl"))) if (line.type === "call_verdict") decided.add(line.callNumber);
    for (const callNumber of decided) {
      let leftover = false;
      try {
        leftover = readdirSync(callDirOf(home, callNumber)).some((entry) => entry.startsWith("executor-run-"));
      } catch {
        leftover = false;
      }
      if (leftover) await cleanUpDecidedCall(transport, home, callNumber);
    }
  } catch {
    // The sweep never stands in the way of the call at hand.
  }
}

export type ResumeOutcome =
  /** `call_verdict` present: nothing to do. */
  | { readonly action: "decided" }
  /** The call ended without an execution; `unverified` means the caller records a not-verified verdict with that reason. */
  | { readonly action: "ended"; readonly reason: string; readonly recordVerdict: boolean }
  /** An execution was started or re-found (or is ambiguous); the caller verifies next. */
  | { readonly action: "verify"; readonly execution: "started" | "exists" | "unknown" }
  /** The execution was refused; the caller verifies (which records a not-verified verdict). */
  | { readonly action: "verify"; readonly execution: "refused"; readonly reason: string }
  | { readonly action: "error"; readonly reason: string };

export interface ResumeDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly transport?: RequesterTransport;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
}

/**
 * Resumes one call after a crash, from the ledger and the files only (design 6.1 resume table). Runs under the plan
 * lock. Rows: reservation only → `not_signed (interrupted)`; signed without outcome → read the status and record
 * `uncertain`; confirmed but not finalized → finalize again locally (deterministic, no network); finalized without an
 * execution request → start it if the session deadline is still ahead; execution request present → GET, then POST the
 * same request on an authoritative `execution_not_found`; verdict present → nothing.
 */
export async function resumeCall(deps: ResumeDeps, options: { readonly home: string; readonly handoffDir: string; readonly callNumber: number }): Promise<ResumeOutcome> {
  const now = deps.now ?? Date.now;
  const random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const logLine = deps.log ?? (() => undefined);
  const transport = transportOf(deps, options);
  const ledgerFile = path.join(options.home, "ledger.jsonl");
  const unlock = takePlanLock(options.home);
  if (unlock === undefined) return { action: "error", reason: "another_call_is_being_planned" };
  try {
    // Requester-executor: decided calls of this home that still hold session output are cleaned first (retry).
    await sweepDecidedCalls(transport, options.home);
    const lines = readLedger(ledgerFile).filter((line) => "callNumber" in line && line.callNumber === options.callNumber);
    if (lines.some((line) => line.type === "call_verdict")) {
      await cleanUpDecidedCall(transport, options.home, options.callNumber);
      return { action: "decided" };
    }
    if (!lines.some((line) => line.type === "call_reserved")) return { action: "error", reason: "call_not_reserved" };
    const purchases = lines.filter((line): line is Extract<typeof line, { type: "call_purchase" }> => line.type === "call_purchase");
    const signed = lines.some((line) => line.type === "call_signed");

    if (!signed) {
      if (purchases.length === 0) appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "not_signed", reason: "interrupted" }, now);
      return { action: "ended", reason: "not_signed", recordVerdict: false };
    }
    const loaded = loadCall(options.home, options.callNumber);
    if (loaded === undefined) return { action: "error", reason: "call_record_missing_or_modified" };
    const { ownerKey, dir } = loaded;
    let call = loaded.call;

    if (purchases.length === 0) {
      // Signed, outcome unknown. The Router offers no re-read of the hand-over material (C8): never bought again.
      let seen = "status_unreadable";
      try {
        const status = await deps.router.status(call.paymentId, ownerKey);
        seen = status.found && isRecord(status.projection) && typeof status.projection["status"] === "string" ? status.projection["status"] : status.found ? "status_unreadable" : status.reason;
      } catch {
        seen = "status_unreadable";
      }
      appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "uncertain", reason: `interrupted:${seen}` }, now);
      return { action: "ended", reason: "payment_uncertain", recordVerdict: false };
    }
    if (!purchases.some((line) => line.outcome === "awaiting_session")) return { action: "ended", reason: `purchase_${purchases[purchases.length - 1]!.outcome}`, recordVerdict: false };
    if (purchases.some((line) => line.outcome === "finalize_failed") && !existsSync(path.join(dir, "order_final.json"))) return { action: "ended", reason: "payer_finalize_order_failed", recordVerdict: true };

    // Confirmed: the hand-over artifacts must be there (write order). A damaged directory ends uncertain.
    const artifacts = ["payment_header.json", "release.json", "local-handoff.json"].every((name) => existsSync(path.join(dir, name)));
    if (!artifacts || call.deadlines === undefined) return { action: "ended", reason: "handover_artifacts_missing", recordVerdict: true };

    let finalOrder: Buffer;
    const published = existsSync(path.join(dir, "order_final.json")) ? publishedFinalOrder(dir, call) : undefined;
    if (published === undefined) {
      const finalized = await finalizeOrder(deps.lab, dir, call);
      if (!finalized.ok) {
        appendLedger(ledgerFile, { type: "call_purchase", callNumber: options.callNumber, outcome: "finalize_failed", reason: finalized.reason }, now);
        return { action: "ended", reason: finalized.reason, recordVerdict: true };
      }
      call = finalized.call;
      finalOrder = finalized.bytes;
    } else if (!published.ok) {
      return { action: "ended", reason: published.reason, recordVerdict: true };
    } else {
      call = published.call;
      finalOrder = published.bytes;
    }

    const existing = readExecution(dir);
    if (existing === undefined && (call.deadlines === undefined || now() >= call.deadlines.sessionBy - MIN_SESSION_MS)) return { action: "ended", reason: "session_deadline_passed", recordVerdict: true };
    const slot = readJson(path.join(dir, "slot.json"));
    const slotId = isRecord(slot) && typeof slot["slotId"] === "string" ? slot["slotId"] : undefined;
    const started = await startExecution({ transport, now, random, log: logLine, ledgerFile }, options, dir, call, ownerKey, finalOrder, slotId);
    if (started.ok) return { action: "verify", execution: started.execution };
    if (started.stage === "execution") return { action: "verify", execution: "refused", reason: started.reason };
    return { action: "error", reason: started.reason };
  } finally {
    unlock();
  }
}

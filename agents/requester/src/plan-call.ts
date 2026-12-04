import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, copyFileSync, chmodSync, existsSync, openSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";

import { deriveOrderId, HANDOFF_VERSION, parseMandate, type HandoffPackage, type Mandate, type TlsMode, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { checkQuote, expiryRefusal, precheck, profileOf, type IntentFacts } from "./policy.js";
import type { Handover, PrivateQuote, RouterPort } from "./router.js";

/** What the requester tells the human before it signs anything (requirements FR-D9). */
export const DISCLOSURES: readonly string[] = Object.freeze([
  "No refund: once the payment is signed, the amount counts as spent whatever happens afterwards.",
  "The outcome can be 'unknown': the upstream API may or may not have been paid.",
  "Proxy TLS mode: the Router connects to the Provider and relays ciphertext; the claim trusts the network path between the Router and the Provider.",
  "The worker reads the API's plaintext response.",
  "The worker holds the released payment header; it could use it outside the verified session (the loss is bounded to this one call).",
]);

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
}

export interface PlanCallDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly log?: (line: string) => void;
}

export interface PlanCallOptions {
  /** The requester's private home (0700): mandate.json, ledger.jsonl, calls/. */
  readonly home: string;
  /** The directory shared with the worker. */
  readonly handoffDir: string;
  readonly target: { readonly method: string; readonly host: string; readonly path: string };
  readonly trust: Trust;
}

export type PlanCallResult =
  | { readonly ok: true; readonly callNumber: number; readonly paymentId: string; readonly handoffCallDir: string; readonly call: CallRecord }
  | { readonly ok: false; readonly stage: "mandate" | "lock" | "policy" | "keygen" | "quote" | "sign" | "purchase" | "finalize"; readonly reason: string; readonly signed: boolean; readonly callNumber?: number; readonly paymentId?: string };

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

/**
 * Steps 1–5 of one API call (design section 6): keygen, intent, quote, mandate check, ledger reservation, signing the
 * inbound payment, purchase, final order, hand-off package. Nothing is retried. After the ledger reservation exists
 * the amount stays spent on every path.
 */
export async function planCall(deps: PlanCallDeps, options: PlanCallOptions): Promise<PlanCallResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const random = deps.randomBytes ?? ((size: number) => nodeRandomBytes(size));
  const ledgerFile = path.join(options.home, "ledger.jsonl");

  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, stage: "mandate", reason: "mandate_missing_or_invalid", signed: false };

  // One planner at a time: reserve -> sign must not race another call on the same budget.
  privateDir(options.home);
  const lockFile = path.join(options.home, "plan.lock");
  let lockFd: number;
  try {
    lockFd = openSync(lockFile, "wx", 0o600);
  } catch {
    return { ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false };
  }
  const unlock = (): void => {
    closeSync(lockFd);
    try {
      unlinkSync(lockFile);
    } catch {
      // The lock file is only an in-use marker; a failed removal is reported by the next run.
    }
  };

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
    const requestId = `dlg-${mandate.taskId}-${callNumber}-${Buffer.from(random(4)).toString("hex")}`;

    // 3. Quote. The Router reads the upstream price without paying.
    const quoted = await deps.router.privateQuote({ profileId: profileOf(mandate, api), requestId, intentB64: intentBytes.toString("base64") });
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
    for (const line of DISCLOSURES) log(`requester: disclosure: ${line}`);

    // The quote is kept without the ownerKey; the ownerKey gets its own 0600 file and is never handed over.
    const { ownerKey, ...subject } = quote;
    writePrivateJson(path.join(callDir, "quote.json"), subject);
    writePrivateJson(path.join(callDir, "owner.json"), { ownerKey });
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

    // 5. Reserve in the ledger (durable) BEFORE signing. From here on the amount is spent.
    appendLedger(ledgerFile, { type: "call_reserved", callNumber, orderId, intentSha256, quoteId: quote.quoteId, paymentId: quote.paymentId, total: decision.total, upstream: decision.upstream, routerFee: decision.routerFee }, now);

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
    appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "awaiting_session" }, now);

    // 7. The requester builds the final order itself; the worker never sees the intent tooling or the release.
    const headerFile = path.join(callDir, "payment_header.json");
    const orderFinal = path.join(callDir, "order_final.json");
    writePrivate(headerFile, JSON.stringify(handover.headerFile));
    writePrivate(path.join(callDir, "release.json"), Buffer.from(handover.releaseB64, "base64"));
    const finalize = await deps.lab.run(["payer-finalize-order", "--intent", path.join(callDir, "intent.json"), "--payment-header-file", headerFile, "--out", orderFinal], 60_000, path.join(callDir, "lab-finalize.log"));
    if (finalize.code !== 0 || !existsSync(orderFinal)) {
      appendLedger(ledgerFile, { type: "call_purchase", callNumber, outcome: "finalize_failed" }, now);
      return { ok: false, stage: "finalize", reason: "payer_finalize_order_failed", signed: true, callNumber, paymentId: handover.paymentId };
    }
    chmodSync(orderFinal, 0o600);

    // 8. Hand-off package: the final order (with the bearer header), the Verifier address and the deadlines. Nothing else.
    const policy = isRecord(quote.private["policy"]) ? quote.private["policy"] : {};
    const attestWindow = typeof policy["attestTimeoutMs"] === "number" && policy["attestTimeoutMs"] > ATTEST_MARGIN_MS ? policy["attestTimeoutMs"] - ATTEST_MARGIN_MS : 0;
    const deadlines = { credentialExpiresAt: handover.deadlines.credentialExpiresAt, sessionBy: handover.deadlines.sessionBy, returnBundleBy: handover.deadlines.sessionBy + attestWindow };
    const handoffCallDir = privateDir(path.join(options.handoffDir, `call-${callNumber}`));
    const pkg: HandoffPackage = { version: HANDOFF_VERSION, taskId: mandate.taskId, callNumber, api: call.api, tls: call.tls, verifier: { address: handover.verifier.address }, finalOrderFile: "order_final.json", deadlines };
    copyFileSync(orderFinal, path.join(handoffCallDir, "order_final.json"));
    chmodSync(path.join(handoffCallDir, "order_final.json"), 0o600);
    writePrivateJson(path.join(handoffCallDir, "handoff.json"), pkg);
    const withDeadlines: CallRecord = { ...call, paymentId: handover.paymentId, deadlines };
    writePrivateJson(path.join(callDir, "call.json"), withDeadlines);
    appendLedger(ledgerFile, { type: "call_handed_over", callNumber }, now);
    log(`requester: call ${callNumber} handed over (paymentId=${handover.paymentId}, sessionBy=${new Date(deadlines.sessionBy).toISOString()})`);
    return { ok: true, callNumber, paymentId: handover.paymentId, handoffCallDir, call: withDeadlines };
  } finally {
    unlock();
  }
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

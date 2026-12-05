import {
  bundleFromView,
  EXEC_REQUEST_VERSION,
  EXEC_SLOT_REQUEST_VERSION,
  executionRequestText,
  finalOrderSha256,
  GATEWAY_ERRORS,
  HEADER_AUTHORIZATION,
  HEADER_OWNER_KEY,
  HEADER_PRINCIPAL,
  isSignatureHex,
  isWitnessOrigin,
  MAX_EXEC_VIEW_BYTES,
  MAX_EXECUTION_SIGNATURE_AHEAD_MS,
  parseExecutionSlot,
  parseExecutionView,
  parseJsonBody,
  type ExecutionRequest,
  type ExecutionView,
  type LocalHandoffInput,
  type TransportCollectResult,
  type TransportReserveResult,
  type TransportStartResult,
} from "../../../packages/protocol/src/index.js";
import { callDirFor, readExecution, updateExecution, type ExecutionRecord, type RequesterTransport, type TransportCall } from "./transport-local.js";

/**
 * Witness design 6.1 / 4: the HTTP client of the witness gateway.
 *
 * Spending safety: this transport never buys anything. It asks the gateway to run the session of a purchase R already
 * made, with a payer signature over the 7.3 text that R builds from its own call record only. On any ambiguous answer
 * (transport error, timeout, unexpected status) it only reads (`GET`); it re-sends the SAME persisted request (same
 * idempotency key, re-signed only when the signature expired) only after the gateway's authoritative
 * `404 execution_not_found`. Nothing here can repeat a purchase.
 */
export interface WitnessTransportOptions {
  /** R's private home (calls/<n>/execution.json lives there). */
  readonly home: string;
  /** The witness origin: the base URL of the gateway and the 7.3 `witness` line. */
  readonly witnessOrigin: string;
  /** The shared witness principal (admission and rate limit only, C6). */
  readonly access: { readonly principalId: string; readonly token: string };
  /** EIP-191 signature with the funding key that signed the purchase (the same signer module as `signInbound`). */
  readonly signText: (text: string) => Promise<string>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** First poll interval; doubles up to `maxPollMs`. */
  readonly pollMs?: number;
  readonly maxPollMs?: number;
  readonly requestTimeoutMs?: number;
  /** Signature lifetime; at most 5 minutes (4.2 step 5). */
  readonly signatureTtlMs?: number;
}

type HttpAnswer = { readonly kind: "answer"; readonly status: number; readonly body: unknown } | { readonly kind: "ambiguous" };

const GATEWAY_CODES = new Set(Object.keys(GATEWAY_ERRORS));
/** A signature is re-used only while it has at least this long to live (the gateway checks expiry on arrival). */
const SIGNATURE_MARGIN_MS = 30_000;
const MAX_REPOSTS_IN_COLLECT = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The gateway's fixed reason code from an error body (`{ error }` or `{ reason }`), only if it is a known code sent
 * with ITS HTTP status (4.2). Any other combination is not an answer R acts on: it stays ambiguous.
 */
function errorCodeOf(body: unknown, status: number): string | undefined {
  if (!isRecord(body)) return undefined;
  const code = typeof body["error"] === "string" ? body["error"] : typeof body["reason"] === "string" ? body["reason"] : undefined;
  if (code === undefined || !GATEWAY_CODES.has(code)) return undefined;
  return (GATEWAY_ERRORS as Record<string, number>)[code] === status ? code : undefined;
}

/**
 * Refusals that cannot change by asking again for the same purchase (the request, its payer or the purchase itself is
 * wrong). After one of them the request is never re-sent. `session_exists` (409) is one of them: the purchase's one
 * claim is held by a requester-executor session, and that never changes (requirements E-11). The others (`no_capacity`, `rate_limited`, `admission_off`,
 * `final_order_unavailable`) are transient: a later resume may send the same request again.
 */
const TERMINAL_REFUSALS = new Set(["bad_request", "unauthorized", "payer_mismatch", "purchase_not_found", "execution_exists", "session_exists", "purchase_not_executable", "deadline_too_close", "order_mismatch", "final_order_mismatch", "slot_mismatch", "body_too_large", "execution_view_unbound", "final_order_missing", "execution_text_invalid", "execution_signature_malformed"]);

function terminalRefusalOf(record: ExecutionRecord): string | undefined {
  if (!record.lastState.startsWith("refused:")) return undefined;
  const code = record.lastState.slice("refused:".length);
  return TERMINAL_REFUSALS.has(code) ? code : undefined;
}

/** Reads a response body up to `max` bytes; more (or a read error) cancels the stream and gives undefined. */
async function readLimited(response: Response, max: number): Promise<Uint8Array | undefined> {
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  return Buffer.concat(chunks);
}

/** A view without the bundle bytes, for the durable record. */
function viewSummary(view: ExecutionView): unknown {
  const { bundle, ...rest } = view;
  if (bundle === undefined) return rest;
  return { ...rest, bundle: bundle.kept ? { kept: true, sha256: bundle.sha256, bytes: bundle.bytes } : bundle };
}

export class WitnessTransport implements RequesterTransport {
  readonly kind = "witness" as const;
  readonly witnessOrigin: string;
  readonly #options: WitnessTransportOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: WitnessTransportOptions) {
    if (!isWitnessOrigin(options.witnessOrigin)) throw new Error("witness origin must be a serialized https origin (or http on loopback)");
    this.witnessOrigin = options.witnessOrigin;
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async #request(method: "GET" | "POST", path: string, body: unknown, ownerKey?: string): Promise<HttpAnswer> {
    const headers: Record<string, string> = { [HEADER_PRINCIPAL]: this.#options.access.principalId, [HEADER_AUTHORIZATION]: `Bearer ${this.#options.access.token}` };
    if (ownerKey !== undefined) headers[HEADER_OWNER_KEY] = ownerKey;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.#fetch(`${this.witnessOrigin}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(this.#options.requestTimeoutMs ?? 15_000),
      });
    } catch {
      return { kind: "ambiguous" };
    }
    const bytes = await readLimited(response, MAX_EXEC_VIEW_BYTES);
    if (bytes === undefined) return { kind: "ambiguous" };
    const parsed = parseJsonBody(bytes, MAX_EXEC_VIEW_BYTES);
    return { kind: "answer", status: response.status, body: parsed.ok ? parsed.value : undefined };
  }

  #callDir(call: TransportCall): string {
    return callDirFor(this.#options.home, call.callNumber);
  }

  /** The view, if it is a valid view of THIS purchase, request and witness. */
  #boundView(body: unknown, call: TransportCall, record: ExecutionRecord): ExecutionView | undefined {
    const parsed = parseExecutionView(body);
    if (!parsed.ok) return undefined;
    const view = parsed.value;
    if (view.paymentId !== call.paymentId || view.idempotencyKey !== record.idempotencyKey || view.finalOrderSha256 !== call.finalOrderSha256 || view.witness.origin !== this.witnessOrigin) return undefined;
    return view;
  }

  #record(call: TransportCall): ExecutionRecord | undefined {
    const record = readExecution(this.#callDir(call));
    if (record === undefined || record.transport !== "witness" || record.witnessOrigin !== this.witnessOrigin) return undefined;
    if (call.execution !== undefined && call.execution.idempotencyKey !== record.idempotencyKey) return undefined;
    return record;
  }

  async reserve(input: { readonly profileId: string; readonly requestId: string }): Promise<TransportReserveResult> {
    const answer = await this.#request("POST", "/v1/execution-slots", { version: EXEC_SLOT_REQUEST_VERSION, profileId: input.profileId, requestId: input.requestId });
    // Nothing has been quoted or bought: a failure here only means "do not buy now".
    if (answer.kind === "ambiguous") return { ok: false, reason: "witness_unreachable" };
    if (answer.status === 200 || answer.status === 201) {
      const slot = parseExecutionSlot(answer.body);
      return slot.ok ? { ok: true, slotId: slot.value.slotId } : { ok: false, reason: "slot_malformed" };
    }
    // The slots endpoint is cut-able (design 15): without it, capacity is taken at execution admission.
    if (answer.status === 404 && errorCodeOf(answer.body, answer.status) === undefined) return { ok: true };
    const code = errorCodeOf(answer.body, answer.status) ?? `http_${answer.status}`;
    const retry = isRecord(answer.body) && Number.isSafeInteger(answer.body["retryAfterMs"]) ? (answer.body["retryAfterMs"] as number) : undefined;
    return { ok: false, reason: code, ...(retry === undefined ? {} : { retryAfterMs: retry }) };
  }

  /** Signs (or re-uses a still-fresh signature over) the 7.3 text built from R's own call record. Persisted before use. */
  async #signedRequest(call: TransportCall, record: ExecutionRecord): Promise<{ ok: true; request: ExecutionRequest; record: ExecutionRecord } | { ok: false; reason: string }> {
    if (call.finalOrderSha256 === undefined) return { ok: false, reason: "final_order_missing" };
    const now = this.#now();
    let current = record;
    if (current.text === undefined || current.signature === undefined || current.expiresAtMs === undefined || current.expiresAtMs - now < SIGNATURE_MARGIN_MS) {
      const ttl = Math.min(this.#options.signatureTtlMs ?? 4 * 60_000, MAX_EXECUTION_SIGNATURE_AHEAD_MS);
      const expiresAtMs = now + ttl;
      let text: string;
      try {
        text = executionRequestText({ witnessOrigin: this.witnessOrigin, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256, idempotencyKey: current.idempotencyKey, expiresAtMs });
      } catch {
        return { ok: false, reason: "execution_text_invalid" };
      }
      let signature: string;
      try {
        signature = await this.#options.signText(text);
      } catch {
        return { ok: false, reason: "execution_not_signed" };
      }
      if (!isSignatureHex(signature)) return { ok: false, reason: "execution_signature_malformed" };
      current = updateExecution(this.#callDir(call), { text, signature, expiresAtMs }, this.#now);
    }
    return {
      ok: true,
      record: current,
      request: {
        version: EXEC_REQUEST_VERSION,
        paymentId: call.paymentId,
        orderId: call.orderId,
        intentSha256: call.intentSha256,
        finalOrderSha256: call.finalOrderSha256,
        idempotencyKey: current.idempotencyKey,
        ...(current.slotId === undefined ? {} : { slotId: current.slotId }),
        expiresAtMs: current.expiresAtMs!,
        payerSignature: current.signature!,
      },
    };
  }

  /** `POST /v1/executions` with the persisted request. One re-sign on `signature_expired`. */
  async #post(call: TransportCall, ownerKey: string, recordIn: ExecutionRecord): Promise<TransportStartResult> {
    let record = recordIn;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const signed = await this.#signedRequest(call, record);
      if (!signed.ok) {
        updateExecution(this.#callDir(call), { lastState: `refused:${signed.reason}` }, this.#now);
        return { outcome: "refused", reason: signed.reason };
      }
      record = updateExecution(this.#callDir(call), { sent: true }, this.#now);
      const answer = await this.#request("POST", "/v1/executions", signed.request, ownerKey);
      if (answer.kind === "ambiguous") {
        updateExecution(this.#callDir(call), { lastState: "unknown" }, this.#now);
        return { outcome: "unknown" };
      }
      // The gateway answers a new admission 202 and a matching retry 200 (witness/src/gateway.ts).
      if (answer.status === 200 || answer.status === 201 || answer.status === 202) {
        const view = this.#boundView(answer.body, call, record);
        if (view === undefined) {
          updateExecution(this.#callDir(call), { lastState: "unknown:view_unbound" }, this.#now);
          return { outcome: "unknown" };
        }
        updateExecution(this.#callDir(call), { lastState: view.state, lastView: viewSummary(view) }, this.#now);
        return { outcome: "started" };
      }
      // Only a known code with its own status is an answer (a 500 saying "signature_expired" is ambiguous).
      const code = errorCodeOf(answer.body, answer.status);
      if (code === "signature_expired" && attempt === 0) {
        // Our clock and the gateway's disagree, or the request sat too long: sign a fresh expiry, same key.
        record = updateExecution(this.#callDir(call), { expiresAtMs: 0 }, this.#now);
        continue;
      }
      if (code === undefined) {
        updateExecution(this.#callDir(call), { lastState: `unknown:http_${answer.status}` }, this.#now);
        return { outcome: "unknown" };
      }
      updateExecution(this.#callDir(call), { lastState: `refused:${code}` }, this.#now);
      return { outcome: "refused", reason: code };
    }
    return { outcome: "unknown" };
  }

  /** `GET /v1/executions/{paymentId}`. */
  async #get(call: TransportCall, ownerKey: string, record: ExecutionRecord): Promise<{ kind: "view"; view: ExecutionView } | { kind: "not_found" } | { kind: "refused"; reason: string } | { kind: "ambiguous" }> {
    const answer = await this.#request("GET", `/v1/executions/${encodeURIComponent(call.paymentId)}`, undefined, ownerKey);
    if (answer.kind === "ambiguous") return { kind: "ambiguous" };
    if (answer.status === 200) {
      const view = this.#boundView(answer.body, call, record);
      if (view === undefined) {
        updateExecution(this.#callDir(call), { lastState: "refused:execution_view_unbound" }, this.#now);
        return { kind: "refused", reason: "execution_view_unbound" };
      }
      updateExecution(this.#callDir(call), { lastState: view.state, lastView: viewSummary(view) }, this.#now);
      return { kind: "view", view };
    }
    const code = errorCodeOf(answer.body, answer.status);
    // Only this answer is authoritative "no record published" (design 4.2, 5.2).
    if (answer.status === 404 && code === "execution_not_found") return { kind: "not_found" };
    if (code === "purchase_not_found" || code === "unauthorized") {
      updateExecution(this.#callDir(call), { lastState: `refused:${code}` }, this.#now);
      return { kind: "refused", reason: code };
    }
    return { kind: "ambiguous" };
  }

  async start(call: TransportCall, ctx: { readonly ownerKey: string; readonly finalOrder: Buffer; readonly idempotencyKey: string; readonly slotId?: string; readonly local?: LocalHandoffInput }): Promise<TransportStartResult> {
    const record = this.#record(call);
    if (record === undefined || record.idempotencyKey !== ctx.idempotencyKey) return { outcome: "refused", reason: "execution_record_missing" };
    // The digest R signs must be the digest of the bytes R itself published (4.4).
    if (call.finalOrderSha256 === undefined || finalOrderSha256(ctx.finalOrder) !== call.finalOrderSha256) return { outcome: "refused", reason: "final_order_digest_mismatch" };
    const terminal = terminalRefusalOf(record);
    if (terminal !== undefined) return { outcome: "refused", reason: terminal };
    if (record.sent === true || record.text !== undefined || record.recovered === true) {
      // Recovery (a request was built before, and may have reached the gateway): read first, never guess. Only an
      // authoritative `execution_not_found` leads to sending the same request.
      const seen = await this.#get(call, ctx.ownerKey, record);
      if (seen.kind === "view") return { outcome: "exists" };
      if (seen.kind === "refused") return { outcome: "refused", reason: seen.reason };
      if (seen.kind === "ambiguous") return { outcome: "unknown" };
    }
    return this.#post(call, ctx.ownerKey, this.#record(call) ?? record);
  }

  async collect(call: TransportCall, ctx: { readonly ownerKey: string }): Promise<TransportCollectResult> {
    const record = this.#record(call);
    if (record === undefined) return { earlyReason: "execution_unreachable", detail: "execution_record_missing" };
    if (call.deadlines === undefined || call.finalOrderSha256 === undefined) return { earlyReason: "execution_unreachable", detail: "call_not_finalized" };
    // A definite refusal stays a refusal: nothing is sent again.
    const terminal = terminalRefusalOf(record);
    if (terminal !== undefined) return { earlyReason: "execution_failed", detail: terminal };
    const deadline = call.deadlines.returnBundleBy;
    let wait = this.#options.pollMs ?? 2_000;
    const maxWait = this.#options.maxPollMs ?? 15_000;
    let reposts = 0;
    let lastState: string | undefined;
    for (;;) {
      const current = this.#record(call) ?? record;
      const seen = await this.#get(call, ctx.ownerKey, current);
      if (seen.kind === "view") {
        lastState = seen.view.state;
        if (seen.view.state === "bundle_ready") {
          const bundle = bundleFromView(seen.view, { paymentId: call.paymentId, idempotencyKey: current.idempotencyKey, finalOrderSha256: call.finalOrderSha256, witnessOrigin: this.witnessOrigin });
          if (bundle.ok) return { bundle: bundle.value.bytes, bundleSha256: bundle.value.sha256 };
          return { earlyReason: "no_bundle", detail: bundle.reason };
        }
        if (seen.view.state === "failed" || seen.view.state === "expired") {
          return { earlyReason: "execution_failed", detail: seen.view.failure === undefined ? seen.view.state : `${seen.view.failure.stage}:${seen.view.failure.reason}` };
        }
      } else if (seen.kind === "refused") {
        return { earlyReason: "execution_failed", detail: seen.reason };
      } else if (seen.kind === "not_found") {
        // Authoritative: the request never arrived or failed before publication. Send the SAME request again.
        if (reposts >= MAX_REPOSTS_IN_COLLECT) return { earlyReason: "execution_failed", detail: "execution_not_found" };
        reposts += 1;
        const posted = await this.#post(call, ctx.ownerKey, current);
        if (posted.outcome === "refused") return { earlyReason: "execution_failed", detail: posted.reason };
      }
      if (this.#now() >= deadline) {
        return lastState === undefined ? { earlyReason: "execution_unreachable", detail: "deadline" } : { earlyReason: "no_bundle", detail: `deadline:${lastState}` };
      }
      await this.#sleep(Math.min(wait, Math.max(0, deadline - this.#now())));
      wait = Math.min(wait * 2, maxWait);
    }
  }
}

/**
 * The witness transport from the environment: `SUBETHA_WITNESS_ORIGIN`, the Router principal and token (the shared
 * witness principal), and the funding key's signer (read at signing time only).
 */
export function witnessTransportFromEnv(env: Readonly<Record<string, string | undefined>>, home: string, signText: (text: string) => Promise<string>): { ok: true; transport: WitnessTransport } | { ok: false; reason: string } {
  const origin = env["SUBETHA_WITNESS_ORIGIN"];
  const principalId = env["SUBETHA_ROUTER_PRINCIPAL"];
  const token = env["SUBETHA_ROUTER_TOKEN"];
  if (origin === undefined || principalId === undefined || token === undefined) return { ok: false, reason: "set SUBETHA_WITNESS_ORIGIN, SUBETHA_ROUTER_PRINCIPAL and SUBETHA_ROUTER_TOKEN" };
  if (!isWitnessOrigin(origin)) return { ok: false, reason: "SUBETHA_WITNESS_ORIGIN is not a serialized https origin" };
  return { ok: true, transport: new WitnessTransport({ home, witnessOrigin: origin, access: { principalId, token }, signText }) };
}

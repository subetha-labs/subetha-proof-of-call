/**
 * An HTTP test double of the witness gateway (design 4.1, 4.2, 5.2), on 127.0.0.1. It implements the parts of the
 * admission R's transport depends on (strict request, ownership by ownerKey, purchase latch, signature expiry, payer
 * signature recovered from the 7.3 text the GATEWAY builds, order and final-order digests, slots) and lets a test
 * misbehave on purpose (lost answers, refusals, a failed execution, a tampered or foreign view).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { recoverMessageAddress } from "viem";

import {
  EXEC_VIEW_VERSION,
  executionRequestTextOf,
  executionSignatureFresh,
  parseExecutionRequest,
  parseExecutionSlotRequest,
  sha256Hex,
  toChecksumAddress,
  type ExecutionView,
} from "../../packages/protocol/src/index.js";

export interface PurchaseFactsDouble {
  readonly ownerKey: string;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly payer: string;
  readonly finalOrderSha256: string;
}

export type ExecutionBehaviour = "bundle" | "fail_session" | "expire" | "tamper_digest" | "foreign_view" | "stay_admitted" | "wrong_key" | "wrong_digest" | "wrong_origin";

export interface GatewayDouble {
  readonly origin: string;
  readonly counts: { posts: number; gets: number; slots: number; admitted: number };
  /** Raw POST bodies as received. */
  readonly posted: unknown[];
  /** What the next POSTs do before (or after) admission. Consumed front to back; empty means "normal". */
  readonly postScript: ("drop_before_admit" | "drop_after_admit" | "expired_once" | "http500_signature_expired" | `refuse:${string}`)[];
  /** Execution requests in arrival order ("GET" / "POST"). */
  readonly sequence: string[];
  /** What the next GETs do. Consumed front to back; empty means "normal". */
  readonly getScript: ("drop" | "http_500")[];
  slotMode: "grant" | "full" | "cut";
  behaviour: ExecutionBehaviour;
  bundleBytes: Buffer;
  executions: Map<string, ExecutionView & { readonly slotId?: string }>;
  close(): Promise<void>;
}

const ROUTER_RECIPIENT = toChecksumAddress("0x5cb0000000000000000000000000000000dc3d00");

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function startGatewayDouble(options: {
  readonly facts: (paymentId: string) => PurchaseFactsDouble | undefined;
  readonly now: () => number;
  /** Called when an execution's session "ran" (the real Verifier then moves the purchase to attesting). */
  readonly onSession?: (paymentId: string) => void;
  readonly principal?: { readonly id: string; readonly token: string };
}): Promise<GatewayDouble> {
  const principal = options.principal ?? { id: "witness-judge", token: "witness-token" };
  let origin = "";
  const double: GatewayDouble = {
    origin: "",
    counts: { posts: 0, gets: 0, slots: 0, admitted: 0 },
    posted: [],
    sequence: [],
    postScript: [],
    getScript: [],
    slotMode: "grant",
    behaviour: "bundle",
    bundleBytes: Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa" })),
    executions: new Map(),
    close: async () => undefined,
  };
  const slots = new Map<string, { profileId: string; requestId: string; used: boolean }>();

  const authorized = (request: IncomingMessage): boolean => request.headers["x-router-principal"] === principal.id && request.headers["authorization"] === `Bearer ${principal.token}`;

  const view = (paymentId: string): ExecutionView | undefined => {
    const stored = double.executions.get(paymentId);
    if (stored === undefined) return undefined;
    const { slotId: _slot, ...rest } = stored;
    return rest;
  };

  /** The double's executor: the first GET after admission runs the session and the proof. */
  const advance = (paymentId: string): void => {
    const stored = double.executions.get(paymentId);
    if (stored === undefined || stored.state !== "admitted" || double.behaviour === "stay_admitted") return;
    const t = options.now();
    if (double.behaviour === "fail_session") {
      double.executions.set(paymentId, { ...stored, state: "failed", startedAtMs: t, endedAtMs: t, failure: { stage: "session", reason: "session_exit_1" } });
      return;
    }
    if (double.behaviour === "expire") {
      double.executions.set(paymentId, { ...stored, state: "expired", endedAtMs: t, failure: { stage: "deadline", reason: "session_deadline_passed" } });
      return;
    }
    options.onSession?.(paymentId);
    const bytes = double.bundleBytes;
    const sha = double.behaviour === "tamper_digest" ? "0".repeat(64) : sha256Hex(bytes);
    double.executions.set(paymentId, { ...stored, state: "bundle_ready", startedAtMs: t, endedAtMs: t, bundle: { kept: true, sha256: sha, bytes: bytes.length, b64: bytes.toString("base64") } });
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", origin);
      const raw = await bodyOf(request);
      if (!authorized(request)) return send(response, 401, { error: "unauthorized" });

      if (request.method === "POST" && url.pathname === "/v1/execution-slots") {
        double.counts.slots += 1;
        if (double.slotMode === "cut") return send(response, 404, { message: "not here" });
        if (double.slotMode === "full") return send(response, 429, { error: "no_capacity", retryAfterMs: 5_000 });
        const parsed = parseExecutionSlotRequest(JSON.parse(raw.toString("utf8")));
        if (!parsed.ok) return send(response, 400, { error: "bad_request" });
        const slotId = `slot-${String(double.counts.slots).padStart(12, "0")}`;
        slots.set(slotId, { profileId: parsed.value.profileId, requestId: parsed.value.requestId, used: false });
        return send(response, 200, { slotId, expiresAtMs: options.now() + 120_000 });
      }

      if (request.method === "POST" && url.pathname === "/v1/executions") {
        double.counts.posts += 1;
        let json: unknown;
        try {
          json = JSON.parse(raw.toString("utf8"));
        } catch {
          return send(response, 400, { error: "bad_request" });
        }
        double.posted.push(json);
        double.sequence.push("POST");
        const step = double.postScript.shift();
        if (step === "drop_before_admit") return request.socket.destroy();
        if (step === "http500_signature_expired") return send(response, 500, { error: "signature_expired" });
        if (step?.startsWith("refuse:") === true) {
          const code = step.slice("refuse:".length);
          return send(response, code === "no_capacity" ? 429 : code === "admission_off" ? 503 : code === "payer_mismatch" ? 403 : 409, { error: code });
        }
        const parsed = parseExecutionRequest(json);
        if (!parsed.ok) return send(response, 400, { error: "bad_request" });
        const req = parsed.value;
        const facts = options.facts(req.paymentId);
        if (facts === undefined || request.headers["x-router-owner-key"] !== facts.ownerKey) return send(response, 404, { error: "purchase_not_found" });
        const existing = double.executions.get(req.paymentId);
        if (existing !== undefined) {
          const same = existing.idempotencyKey === req.idempotencyKey && existing.finalOrderSha256 === req.finalOrderSha256;
          return send(response, same ? 200 : 409, same ? view(req.paymentId) : { error: "execution_exists", view: view(req.paymentId) });
        }
        if (step === "expired_once" || !executionSignatureFresh(req.expiresAtMs, options.now())) return send(response, 400, { error: "signature_expired" });
        if (req.orderId !== facts.orderId || req.intentSha256 !== facts.intentSha256) return send(response, 409, { error: "order_mismatch" });
        // 4.2 step 9: the GATEWAY builds the 7.3 text from the request fields and its own origin.
        const signer = await recoverMessageAddress({ message: executionRequestTextOf(req, origin), signature: req.payerSignature as `0x${string}` });
        if (signer !== facts.payer) return send(response, 403, { error: "payer_mismatch" });
        if (req.finalOrderSha256 !== facts.finalOrderSha256) return send(response, 409, { error: "final_order_mismatch" });
        if (req.slotId !== undefined) {
          const slot = slots.get(req.slotId);
          if (slot === undefined || slot.used) return send(response, 409, { error: "slot_mismatch" });
          slot.used = true;
        }
        double.counts.admitted += 1;
        const created: ExecutionView = {
          version: EXEC_VIEW_VERSION,
          paymentId: double.behaviour === "foreign_view" ? `${req.paymentId}-other` : req.paymentId,
          state: "admitted",
          idempotencyKey: double.behaviour === "wrong_key" ? "f".repeat(32) : req.idempotencyKey,
          finalOrderSha256: double.behaviour === "wrong_digest" ? "e".repeat(64) : req.finalOrderSha256,
          createdAtMs: options.now(),
          witness: { origin: double.behaviour === "wrong_origin" ? "https://other-witness.example" : origin, routerRecipient: ROUTER_RECIPIENT, executorVersion: "delivery-test" },
        };
        double.executions.set(req.paymentId, { ...created, ...(req.slotId === undefined ? {} : { slotId: req.slotId }) });
        if (step === "drop_after_admit") return request.socket.destroy();
        // The real gateway answers a new admission 202 (witness/src/gateway.ts) and a matching retry 200.
        return send(response, 202, view(req.paymentId));
      }

      const match = /^\/v1\/executions\/([^/]+)$/.exec(url.pathname);
      if (request.method === "GET" && match !== null) {
        double.counts.gets += 1;
        double.sequence.push("GET");
        const step = double.getScript.shift();
        if (step === "drop") return request.socket.destroy();
        if (step === "http_500") return send(response, 500, { message: "oops" });
        const paymentId = decodeURIComponent(match[1]!);
        const facts = options.facts(paymentId);
        if (facts === undefined || request.headers["x-router-owner-key"] !== facts.ownerKey) return send(response, 404, { error: "purchase_not_found" });
        advance(paymentId);
        const current = view(paymentId);
        if (current === undefined) return send(response, 404, { error: "execution_not_found" });
        return send(response, 200, current);
      }
      return send(response, 404, { message: "no route" });
    })().catch(() => {
      response.destroy();
    });
  });
  // No idle close from this side (Node's default is 5 s). Under heavy load a gap of more than 5 s between two requests
  // let this server close a pooled keep-alive socket in the same moment as the client (global fetch) sent its next
  // POST on it: ECONNRESET, read by the transport as `witness_unreachable`. The client still closes its idle sockets
  // itself, and `close()` below ends every connection.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  (double as { origin: string }).origin = origin;
  double.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return double;
}

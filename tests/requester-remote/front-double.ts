/**
 * A scripted double of the witness's front (requester-executor design 3 and 4), for the requester-side tests. It is
 * NOT the front's code: each answer to an attach is taken from a script the test writes, and the Verifier behind it is
 * a counting double that speaks the lines of `fake-executor.mjs`. Everything the tests assert about the witness side
 * (attach requests, view reads, Verifier accepts, bytes delivered to the Verifier) is counted here, outside the code
 * under test.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import {
  decodeSessionRequest,
  HEADER_SESSION_REQUEST,
  SESSION_PATH_PREFIX,
  SESSION_VIEW_VERSION,
  sessionErrorBody,
  sessionErrorHeaders,
  SESSION_ERRORS,
  SESSION_JSON_HEADERS,
  sessionViewBody,
  switchingProtocolsHead,
  type SessionEndReason,
  type SessionError,
  type VerifierSessionRequest,
  type VerifierSessionView,
} from "../../packages/protocol/src/index.js";
import { USDC } from "../helpers.js";

export type AttachStep =
  /** Claim the purchase, answer the exact `101`, and join the stream to the Verifier double. */
  | { readonly kind: "accept"; readonly before?: () => void | Promise<void>; readonly verifier?: "normal" | "drop_after_hello" }
  /** An error envelope of design 3.4. `claimFirst`: a claim is published before the refusal (an earlier attach of R's holds it). */
  | { readonly kind: "error"; readonly code: SessionError; readonly retryAfterMs?: number; readonly claimFirst?: boolean }
  /** Claim the purchase and the Verifier's one accept, then drop the connection without an answer (the `101` is lost). */
  | { readonly kind: "claim_then_drop" }
  /** These bytes as the whole answer, then the connection is closed. */
  | { readonly kind: "raw"; readonly bytes: Buffer | string }
  /** No answer at all. */
  | { readonly kind: "hang" };

export type ViewStep =
  | { readonly kind: "raw"; readonly bytes: Buffer | string }
  | { readonly kind: "error"; readonly code: SessionError; readonly retryAfterMs?: number }
  | { readonly kind: "hang" };

export interface FrontDouble {
  readonly origin: string;
  readonly port: number;
  /** Answers to the next attach requests, in order. Empty: `accept`. */
  readonly attachScript: AttachStep[];
  /** Answers to the next view reads, in order. Empty: the claim's view if a claim exists, else `404 session_not_found`. */
  readonly viewScript: ViewStep[];
  readonly counts: { attaches: number; views: number; accepts: number; bytesToVerifier: number; bytesFromVerifier: number; streamsOpen: number; bytesBefore101: number };
  /** Every request as it arrived. */
  readonly requests: { readonly kind: "attach" | "view" | "other"; readonly url: string; readonly rawHeaders: readonly string[]; readonly headLength: number; readonly request?: VerifierSessionRequest }[];
  /** What the Verifier double received, per accepted stream. */
  readonly received: string[];
  /** The one session record of the purchase, as its view; undefined: no claim exists. */
  claim: VerifierSessionView | undefined;
  now: () => number;
  close(): Promise<void>;
}

function rawAnswer(socket: Duplex, bytes: Buffer | string): void {
  socket.end(bytes);
}

function jsonAnswer(socket: Duplex, status: number, headers: Record<string, string>, body: string): void {
  const lines = [`HTTP/1.1 ${status} X`, ...Object.entries({ ...headers, "content-length": String(Buffer.byteLength(body)), connection: "close" }).map(([name, value]) => `${name}: ${value}`)];
  socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`);
}

export async function startFrontDouble(): Promise<FrontDouble> {
  const server: Server = createServer();
  const sockets = new Set<Duplex>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  const front: FrontDouble = {
    origin,
    port,
    attachScript: [],
    viewScript: [],
    counts: { attaches: 0, views: 0, accepts: 0, bytesToVerifier: 0, bytesFromVerifier: 0, streamsOpen: 0, bytesBefore101: 0 },
    requests: [],
    received: [],
    claim: undefined,
    now: Date.now,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const viewOf = (request: VerifierSessionRequest, state: VerifierSessionView["state"], extra: Partial<VerifierSessionView> = {}): VerifierSessionView => ({
    version: SESSION_VIEW_VERSION,
    paymentId: request.paymentId,
    nonce: request.nonce,
    finalOrderSha256: request.finalOrderSha256,
    state,
    createdAtMs: front.now(),
    ...extra,
    witness: { origin, routerRecipient: USDC },
  });
  const endClaim = (reason: SessionEndReason, bytes: { toVerifier: number; fromVerifier: number }): void => {
    const claim = front.claim;
    if (claim === undefined || claim.state !== "attached") return;
    front.claim = { ...claim, state: "closed", endedAtMs: Math.max(front.now(), claim.attachedAtMs ?? 0), bytes, end: { reason } };
  };
  const errorAnswer = (socket: Duplex, code: SessionError, retryAfterMs?: number): void => {
    const extra = { ...(retryAfterMs === undefined ? {} : { retryAfterMs }), ...(code === "session_exists" && front.claim !== undefined ? { view: front.claim } : {}) };
    jsonAnswer(socket, SESSION_ERRORS[code], sessionErrorHeaders(code, extra), sessionErrorBody(code, extra));
  };

  /** The Verifier double: one accept per stream, counting what reaches it. */
  const serveVerifier = (socket: Duplex, mode: "normal" | "drop_after_hello"): void => {
    front.counts.accepts += 1;
    front.counts.streamsOpen += 1;
    const index = front.received.push("") - 1;
    const bytes = { toVerifier: 0, fromVerifier: 0 };
    let welcomed = false;
    let ended: SessionEndReason = "peer_closed";
    const send = (text: string): void => {
      bytes.fromVerifier += Buffer.byteLength(text);
      front.counts.bytesFromVerifier += Buffer.byteLength(text);
      socket.write(text);
    };
    socket.on("data", (chunk: Buffer) => {
      bytes.toVerifier += chunk.length;
      front.counts.bytesToVerifier += chunk.length;
      front.received[index] += chunk.toString("utf8");
      const text = front.received[index]!;
      if (!welcomed && text.includes("\n")) {
        if (mode === "drop_after_hello") {
          ended = "verifier_closed";
          socket.destroy();
          return;
        }
        welcomed = true;
        send("WELCOME\n");
      }
      if (welcomed && text.includes("DONE\n")) {
        ended = "verifier_closed";
        socket.end();
      }
    });
    socket.on("end", () => socket.destroy());
    socket.on("close", () => {
      front.counts.streamsOpen -= 1;
      endClaim(ended, bytes);
    });
  };

  const paymentIdOf = (url: string): string => (url.startsWith(SESSION_PATH_PREFIX) ? url.slice(SESSION_PATH_PREFIX.length) : "");

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    front.counts.attaches += 1;
    // Anything the client sends after its request head and before the 101 is counted (the real front refuses it).
    front.counts.bytesBefore101 += head.length;
    const early = (chunk: Buffer): void => void (front.counts.bytesBefore101 += chunk.length);
    socket.on("data", early);
    const url = req.url ?? "";
    const decoded = decodeSessionRequest(req.headers[HEADER_SESSION_REQUEST], paymentIdOf(url));
    front.requests.push({ kind: "attach", url, rawHeaders: [...req.rawHeaders], headLength: head.length, ...(decoded.ok ? { request: decoded.value } : {}) });
    void (async () => {
      if (!decoded.ok) return errorAnswer(socket, "session_request_invalid");
      const request = decoded.value;
      const step: AttachStep = front.attachScript.shift() ?? { kind: "accept" };
      if (step.kind === "hang") return;
      if (step.kind === "raw") return rawAnswer(socket, step.bytes);
      if (step.kind === "error") {
        if (step.claimFirst === true && front.claim === undefined) front.claim = viewOf(request, "attaching");
        return errorAnswer(socket, step.code, step.retryAfterMs);
      }
      // From here on the purchase is claimed: a later attach is answered `session_exists` whatever the script says.
      if (front.claim !== undefined) return errorAnswer(socket, "session_exists");
      const createdAtMs = front.now();
      if (step.kind === "claim_then_drop") {
        front.claim = viewOf(request, "attached", { createdAtMs, attachedAtMs: createdAtMs });
        front.counts.accepts += 1;
        endClaim("peer_closed", { toVerifier: 0, fromVerifier: 0 });
        socket.destroy();
        return;
      }
      front.claim = viewOf(request, "attached", { createdAtMs, attachedAtMs: createdAtMs });
      await step.before?.();
      socket.removeListener("data", early);
      socket.write(switchingProtocolsHead(request.nonce));
      serveVerifier(socket, step.verifier ?? "normal");
    })();
  });

  server.on("request", (req, res) => {
    const url = req.url ?? "";
    const socket = res.socket!;
    const isAttachShaped = req.headers[HEADER_SESSION_REQUEST] !== undefined;
    front.requests.push({ kind: isAttachShaped || !url.startsWith(SESSION_PATH_PREFIX) ? "other" : "view", url, rawHeaders: [...req.rawHeaders], headLength: 0 });
    if (isAttachShaped || !url.startsWith(SESSION_PATH_PREFIX)) return jsonAnswer(socket, 404, { ...SESSION_JSON_HEADERS }, JSON.stringify({ error: "not_found" }));
    front.counts.views += 1;
    const step = front.viewScript.shift();
    if (step?.kind === "hang") return;
    if (step?.kind === "raw") return rawAnswer(socket, step.bytes);
    if (step?.kind === "error") return errorAnswer(socket, step.code, step.retryAfterMs);
    if (front.claim === undefined) return errorAnswer(socket, "session_not_found");
    jsonAnswer(socket, 200, { ...SESSION_JSON_HEADERS }, sessionViewBody(front.claim));
  });

  return front;
}

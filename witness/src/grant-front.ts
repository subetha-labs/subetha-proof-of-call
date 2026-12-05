/**
 * The grant front of the worker-executor mode (specs/worker-executor-design.md 3.3, 3.4, 5): the wire side of
 *
 *   POST /v1/verifier-grants                       registration, by the purchase's owner
 *   GET  /v1/verifier-grants/{paymentId}           the grant view, for the purchase's owner
 *   GET  /v1/verifier-grants/{paymentId}/session   the grantee's attach: an HTTP/1.1 Upgrade to the same opaque byte
 *                                                  stream as the payer's session route, towards the same Verifier
 *
 * As `verifier-front.ts`, this file decides nothing about who may register, read or attach: it classifies the raw
 * request by the protocol's fixed precedence (`classifyGrantRequest`), hands it to the gateway (`registerGrant`,
 * `readGrant`, `attachGrantee`), writes the exact answer in the grant path family's own wire form, and — for an
 * admitted attach — starts the SAME relay behind the grant stream's `101`.
 *
 * A grantee attach that carries any Router credential header never reaches the gateway (the classifier refuses it),
 * and no credential of the request is read on that route. From the end of the header block until the `101` is flushed
 * the client socket is only watched: a close (a FIN included) or any byte sent early cancels the attach. Nothing
 * here logs a header, a body or a payload byte.
 */
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import {
  classifyGrantRequest,
  GRANT_ERRORS,
  GRANT_NOT_REGISTERED_BODY,
  GRANT_PATH,
  grantErrorBody,
  grantErrorHeaders,
  grantSwitchingProtocolsHead,
  grantViewBody,
  HEADER_GRANT_SESSION_REQUEST,
  MAX_GRANT_BODY_BYTES,
  type GrantError,
  type GrantView,
} from "../../packages/protocol/src/execution-grant.js";
import { SESSION_JSON_HEADERS } from "../../packages/protocol/src/verifier-session.js";
import { HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_PRINCIPAL } from "../../packages/protocol/src/witness.js";
import { ATTACH_DESTROYED, type Answer, type AttachSessionResult, type RequestHeaders, type WitnessGateway } from "./gateway.js";
import type { WitnessHttpOptions } from "./http.js";
import { startSession, watchClient } from "./verifier-front.js";

/** One JSON answer of the grant path family as it goes on the wire: the protocol's exact body and headers. */
export interface GrantWireAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const INTERNAL: GrantWireAnswer = Object.freeze({ status: GRANT_ERRORS.internal, headers: Object.freeze(grantErrorHeaders("internal")), body: grantErrorBody("internal") });

/** Whether a request target belongs to the grant path family (the path itself, or anything below it). */
export function isGrantPath(target: string | undefined): boolean {
  const path = target ?? "";
  return path === GRANT_PATH || path.startsWith(`${GRANT_PATH}/`) || path.startsWith(`${GRANT_PATH}?`);
}

/**
 * The wire form of an answer of the grant path family. Rule: a `200` or `201` is the canonical grant view body; an
 * error is the protocol's envelope for a code of this path family arriving with its own status (`retryAfterMs` and
 * `view` exactly where the protocol requires them); `404 grant_not_registered` is ALWAYS the protocol's one constant
 * body, byte for byte; `404 not_found` is the answer for "not this path family". Anything else — an unknown code, a
 * wrong status, an envelope or a view the protocol's builders refuse — becomes `500 internal`, never a body of
 * another shape.
 */
export function grantWireAnswer(answer: Answer): GrantWireAnswer {
  try {
    if (answer.status === 200 || answer.status === 201) return { status: answer.status, headers: SESSION_JSON_HEADERS, body: grantViewBody(answer.body as GrantView) };
    const body = answer.body;
    const code = isRecord(body) ? body["error"] : undefined;
    if (code === "not_found" && answer.status === 404) return { status: 404, headers: SESSION_JSON_HEADERS, body: '{"error":"not_found"}' };
    if (isRecord(body) && typeof code === "string" && Object.hasOwn(GRANT_ERRORS, code) && GRANT_ERRORS[code as GrantError] === answer.status) {
      const known = code as GrantError;
      if (known === "grant_not_registered") return { status: answer.status, headers: grantErrorHeaders(known), body: GRANT_NOT_REGISTERED_BODY };
      const extra = {
        ...(typeof body["retryAfterMs"] === "number" ? { retryAfterMs: body["retryAfterMs"] } : {}),
        ...(body["view"] === undefined ? {} : { view: body["view"] as GrantView }),
      };
      return { status: answer.status, headers: grantErrorHeaders(known, extra), body: grantErrorBody(known, extra) };
    }
  } catch {
    // A builder refused the combination: fall through to the fixed answer.
  }
  return INTERNAL;
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function credentialsOf(req: IncomingMessage): RequestHeaders {
  return { principal: headerOf(req, HEADER_PRINCIPAL), authorization: headerOf(req, HEADER_AUTHORIZATION), ownerKey: headerOf(req, HEADER_OWNER_KEY) };
}

function send(res: ServerResponse, answer: Answer): void {
  const wire = grantWireAnswer(answer);
  const body = Buffer.from(wire.body, "utf8");
  res.writeHead(wire.status, { ...wire.headers, "content-length": String(body.length) });
  res.end(body);
}

/** Writes one JSON answer on a raw (upgrade) socket and closes it. The connection is never reused. */
function writeAnswer(socket: Duplex, answer: Answer): void {
  if (socket.destroyed) return;
  const wire = grantWireAnswer(answer);
  const body = Buffer.from(wire.body, "utf8");
  const lines = [`HTTP/1.1 ${wire.status} ${STATUS_CODES[wire.status] ?? "Error"}`];
  for (const [name, value] of Object.entries(wire.headers)) lines.push(`${name}: ${value}`);
  lines.push(`content-length: ${body.length}`, "connection: close", "", "");
  socket.end(Buffer.concat([Buffer.from(lines.join("\r\n"), "latin1"), body]));
  // Whatever the client still sends is discarded; the socket is closed for good shortly after the answer.
  socket.resume();
  const timer = setTimeout(() => socket.destroy(), 1_000);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

/**
 * Reads a registration body: at most `MAX_GRANT_BODY_BYTES` (the classifier has already required a `content-length`
 * within it and no `transfer-encoding`). `undefined` when more arrives; the rest is then not kept.
 */
function readGrantBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_GRANT_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        resolve(undefined);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/**
 * The request handler of the grant path family (registration and the view read), mounted by `http.ts` for every
 * request target under `GRANT_PATH`. The precedence is the classifier's: the Host allowlist first, then the route,
 * the bounds, and the credentials' shape; only then is a body read or the gateway asked.
 */
export function grantRequestHandler(gateway: WitnessGateway, options: WitnessHttpOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const clientIp = options.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? "unknown");
  return async (req, res) => {
    const receivedAt = performance.now();
    try {
      const route = classifyGrantRequest(req.method ?? "", req.url ?? "", req.rawHeaders, 0, options.allowedHosts);
      if (route.route === "refuse") {
        send(res, { status: route.status, body: { error: route.code } });
        return;
      }
      if (route.route === "view") {
        send(res, await gateway.readGrant({ paymentId: route.paymentId, headers: credentialsOf(req), ip: clientIp(req) }));
        return;
      }
      if (route.route === "register") {
        const body = await readGrantBody(req);
        if (body === undefined) {
          send(res, { status: GRANT_ERRORS.grant_invalid, body: { error: "grant_invalid" } });
          return;
        }
        send(res, await gateway.registerGrant({ body, headers: credentialsOf(req), ip: clientIp(req), receivedAt }));
        return;
      }
      // An attach is served by the listener's `upgrade` event only; here nothing can be attached.
      send(res, { status: GRANT_ERRORS.internal, body: { error: "internal" } });
    } catch {
      // Never the error itself: it may name a path or carry a value.
      if (!res.headersSent) send(res, { status: GRANT_ERRORS.internal, body: { error: "internal" } });
      else res.destroy();
    }
  };
}

/**
 * The listener of the HTTP server's `upgrade` event for request targets under `GRANT_PATH` (`http.ts` routes them
 * here; every other upgrade request stays with the session route's handler). Only the grantee's attach is an
 * upgrade: the two owner routes refuse an `upgrade` header (after their credential check), by the classifier.
 */
export function grantUpgradeHandler(gateway: WitnessGateway, options: WitnessHttpOptions): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  const clientIp = options.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? "unknown");
  const now = options.now ?? Date.now;
  return (req, socket, head) => {
    const receivedAt = performance.now();
    // An error on the socket must never be an unhandled event.
    socket.pause();
    socket.on("error", () => undefined);
    let session: Extract<AttachSessionResult, { ok: true }> | undefined;
    void (async () => {
      try {
        // Step G1 of design 5.3: exactly 3.4's precedence, the Host allowlist first; a request with any Router
        // credential header is refused here.
        const route = classifyGrantRequest(req.method ?? "", req.url ?? "", req.rawHeaders, head.length, options.allowedHosts);
        if (route.route === "refuse") {
          writeAnswer(socket, { status: route.status, body: { error: route.code } });
          return;
        }
        if (route.route !== "attach") {
          // The classifier refuses an upgrade on the owner routes; answered all the same.
          writeAnswer(socket, { status: GRANT_ERRORS.grant_invalid, body: { error: "grant_invalid" } });
          return;
        }
        const ip = clientIp(req);
        // From here until the 101 the client is watched: a close (a FIN included) or any early byte cancels the
        // attach at once, so a grantee that has gone gets no claim and consumes no Verifier accept.
        let answered = false;
        const watch = watchClient(socket, (why) => {
          answered = true;
          // Bytes before the 101 are a malformed request (nothing after the header block); a closed client gets
          // nothing. Neither answer depends on any purchase.
          if (why === "early_bytes") writeAnswer(socket, { status: GRANT_ERRORS.session_request_invalid, body: { error: "session_request_invalid" } });
          else socket.destroy();
        });
        const result = await gateway.attachGrantee({
          paymentId: route.paymentId,
          grantRequestHeader: headerOf(req, HEADER_GRANT_SESSION_REQUEST),
          ip,
          clientAlive: () => !watch.gone() && socket.writable,
          cancelled: () => watch.gone(),
          receivedAt,
          // Still the turn in which the upgrade request was accepted (nothing above awaited): the request is counted
          // as an admission in progress, and the pause file is read, before any other event can observe the gateway.
          admission: gateway.beginSessionAdmission(),
        });
        if (!result.ok) {
          watch.release();
          if (answered) return;
          // The failure rows that end without any response.
          if (result.answer === ATTACH_DESTROYED) socket.destroy();
          else writeAnswer(socket, result.answer);
          return;
        }
        session = result;
        if (watch.gone()) {
          // The client left while the Verifier was being dialed: the accept is consumed; nothing is forwarded.
          watch.release();
          socket.destroy();
          result.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
          return;
        }
        watch.release();
        // The same relay as the payer's session, behind the grant stream's own 101.
        startSession(socket, result, now, grantSwitchingProtocolsHead);
      } catch {
        // Never the error itself. A session already handed over is ended (its Verifier socket destroyed, its record
        // made terminal, its capacity returned); `onEnd` acts once.
        socket.destroy();
        session?.onEnd("internal_error", { toVerifier: 0, fromVerifier: 0 });
      }
    })();
  };
}

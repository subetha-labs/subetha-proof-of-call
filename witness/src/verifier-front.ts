/**
 * The Verifier front (specs/requester-executor-design.md 4): `GET /v1/verifier-sessions/{paymentId}` with an HTTP/1.1
 * Upgrade to a raw byte stream between the purchase's payer and the purchase's loopback Verifier.
 *
 * This file is the wire side only: it classifies the raw request by the protocol's fixed precedence (design 3.6,
 * `classifySessionRequest`), hands an attach to the gateway (`WitnessGateway.attachSession`, design 4.2 steps 2 to
 * 12c), writes the exact answer, and relays bytes after the `101`. It decides nothing about who may attach.
 *
 * From the end of the header block until the `101` is flushed nothing the client sends is kept or forwarded, and
 * nothing is written to the Verifier: the socket is only watched, so that a client that closes (a FIN included) or
 * sends a byte early cancels its attach. Nothing here logs a header, a body or a payload byte (F-7).
 */
import { STATUS_CODES, type IncomingMessage } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

import { HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_PRINCIPAL } from "../../packages/protocol/src/witness.js";
import {
  classifySessionRequest,
  HEADER_SESSION_REQUEST,
  MAX_SESSION_BYTES_EACH_WAY,
  SESSION_ERRORS,
  SESSION_IDLE_MS,
  SESSION_JSON_HEADERS,
  sessionErrorBody,
  sessionErrorHeaders,
  sessionViewBody,
  switchingProtocolsHead,
  type SessionEndReason,
  type SessionError,
  type VerifierSessionView,
} from "../../packages/protocol/src/verifier-session.js";
import { ATTACH_DESTROYED, MAX_SESSION_RETAINED_BYTES, type Answer, type AttachSessionResult, type RequestHeaders, type WitnessGateway } from "./gateway.js";
import type { WitnessHttpOptions } from "./http.js";

/** One JSON answer of the session route as it goes on the wire: the protocol's exact body and headers. */
export interface SessionWireAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The wire form of an answer of the session route. Rule: a `200` is the canonical view body; an error is the
 * protocol's envelope for a code of design 3.4 arriving with its own status (with `retryAfterMs` and `view` exactly
 * where the protocol requires them); `404 not_found` is the answer for "not this route". Anything else — a code the
 * protocol does not know, a wrong status, an envelope its builders refuse — becomes `500 internal`, never a body of
 * another shape.
 */
export function sessionWireAnswer(answer: Answer): SessionWireAnswer {
  try {
    if (answer.status === 200) return { status: 200, headers: SESSION_JSON_HEADERS, body: sessionViewBody(answer.body as VerifierSessionView) };
    const body = answer.body;
    const code = isRecord(body) ? body["error"] : undefined;
    if (code === "not_found" && answer.status === 404) return { status: 404, headers: SESSION_JSON_HEADERS, body: '{"error":"not_found"}' };
    if (isRecord(body) && typeof code === "string" && Object.hasOwn(SESSION_ERRORS, code) && SESSION_ERRORS[code as SessionError] === answer.status) {
      const extra = {
        ...(typeof body["retryAfterMs"] === "number" ? { retryAfterMs: body["retryAfterMs"] } : {}),
        ...(body["view"] === undefined ? {} : { view: body["view"] as VerifierSessionView }),
      };
      return { status: answer.status, headers: sessionErrorHeaders(code as SessionError, extra), body: sessionErrorBody(code as SessionError, extra) };
    }
  } catch {
    // A builder refused the combination: fall through to the fixed answer.
  }
  return { status: SESSION_ERRORS.internal, headers: sessionErrorHeaders("internal"), body: sessionErrorBody("internal") };
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function credentialsOf(req: IncomingMessage): RequestHeaders {
  return { principal: headerOf(req, HEADER_PRINCIPAL), authorization: headerOf(req, HEADER_AUTHORIZATION), ownerKey: headerOf(req, HEADER_OWNER_KEY) };
}

/** Writes one JSON answer on a raw (upgrade) socket and closes it. The connection is never reused. */
function writeAnswer(socket: Duplex, answer: Answer): void {
  if (socket.destroyed) return;
  const wire = sessionWireAnswer(answer);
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

export interface RelayOptions {
  /** The forwarding deadline (the purchase's `sessionBy`), ms since epoch. No byte is forwarded at or after it. */
  readonly sessionBy: number;
  readonly now: () => number;
  /**
   * Bytes forwarded per direction, at most (design 3.5). Default and ceiling: `MAX_SESSION_BYTES_EACH_WAY`; a lower
   * value may be passed, a higher one is ignored.
   */
  readonly maxBytesEachWay?: number;
  /**
   * The idle timeout, ms: no byte received from either leg and no write to either leg completed for this long ends
   * the session `idle_timeout`. A destination that takes nothing is therefore idle too. Default: `SESSION_IDLE_MS`.
   */
  readonly idleMs?: number;
  /**
   * The longest the relay forwards, ms, counted from this call on the process's own timer (not on `now`): the
   * session ends `deadline` at `sessionBy` or after this, whichever comes first. Default: no bound besides `sessionBy`.
   */
  readonly maxLifetimeMs?: number;
  /** Called exactly once, after both legs are destroyed, with the fixed reason and the bytes forwarded each way. */
  readonly onEnd: (reason: SessionEndReason, bytes: { toVerifier: number; fromVerifier: number }) => void;
}

/** F-5 as amended (256 KiB retained per direction). Defined next to the other published limits, in `gateway.ts`. */
export { MAX_SESSION_RETAINED_BYTES };

/** What a running relay retains right now, per direction: the source's read buffer plus the destination's pending writes. */
export interface RelayHandle {
  retained(): { toVerifier: number; fromVerifier: number };
}

/**
 * The relay of design 4.3: opaque bytes both ways, no reframing. Rules:
 *
 *  - one chunk per direction is in flight at a time: the source is paused while its chunk is being written to the
 *    other leg and resumed when that write has completed, so a destination that does not drain stops its source;
 *  - what is retained per direction is therefore: the one chunk in flight (one socket read), plus what the paused
 *    source still reads before its buffer reaches its high-water mark (less than the mark plus one more socket read).
 *    Node reads at most 64 KiB per socket read, so with the legs' 32 KiB mark (`SESSION_SOCKET_HIGH_WATER_MARK`) that
 *    is below 160 KiB. The 64 KiB read size is Node's behaviour, not an API guarantee, so the bound of F-5 is also
 *    ENFORCED: a direction found retaining more than `MAX_SESSION_RETAINED_BYTES` ends the session
 *    (`internal_error`) instead of growing;
 *  - a count is the number of bytes whose write to the other leg completed; a chunk that would take a direction past
 *    the cap is not forwarded at all and the session ends `byte_cap`;
 *  - nothing is forwarded at or after `sessionBy`: a timer ends the session there, and a chunk arriving at or after
 *    it is dropped (`deadline`);
 *  - end, close or error of either leg destroys both at once (no half-close): `peer_closed` when the client's leg
 *    went first, `verifier_closed` when the Verifier's did.
 *
 *  - no byte moving either way for `idleMs` ends the session `idle_timeout`.
 */
export function relaySession(client: Duplex, verifier: Duplex, options: RelayOptions): RelayHandle {
  const cap = Math.min(MAX_SESSION_BYTES_EACH_WAY, options.maxBytesEachWay ?? MAX_SESSION_BYTES_EACH_WAY);
  const bytes = { toVerifier: 0, fromVerifier: 0 };
  const idleMs = options.idleMs ?? SESSION_IDLE_MS;
  let ended = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const handle: RelayHandle = {
    retained: () => ({ toVerifier: client.readableLength + verifier.writableLength, fromVerifier: verifier.readableLength + client.writableLength }),
  };

  const finish = (reason: SessionEndReason): void => {
    if (ended) return;
    ended = true;
    clearTimeout(deadline);
    clearTimeout(idle);
    client.destroy();
    verifier.destroy();
    options.onEnd(reason, { toVerifier: bytes.toVerifier, fromVerifier: bytes.fromVerifier });
  };

  /** Restarted by every byte that moves: a chunk received from a leg, a write to a leg completed. */
  const touch = (): void => {
    if (ended) return;
    clearTimeout(idle);
    idle = setTimeout(() => finish("idle_timeout"), idleMs);
    idle.unref();
  };

  const forward = (source: Duplex, destination: Duplex, direction: "toVerifier" | "fromVerifier"): void => {
    source.on("data", (chunk: Buffer) => {
      if (ended) return;
      touch();
      if (options.now() >= options.sessionBy) {
        finish("deadline");
        return;
      }
      if (bytes[direction] + chunk.length > cap) {
        finish("byte_cap");
        return;
      }
      // This chunk, what the source has buffered behind it, and what the destination has not yet taken.
      if (chunk.length + source.readableLength + destination.writableLength > MAX_SESSION_RETAINED_BYTES) {
        finish("internal_error");
        return;
      }
      source.pause();
      destination.write(chunk, (error) => {
        // A failed write is the destination's end; its own handlers below give the reason.
        if (error !== undefined && error !== null) return;
        bytes[direction] += chunk.length;
        touch();
        if (!ended) source.resume();
      });
    });
  };

  for (const [leg, reason] of [
    [client, "peer_closed"],
    [verifier, "verifier_closed"],
  ] as const) {
    leg.on("end", () => finish(reason));
    leg.on("close", () => finish(reason));
    leg.on("error", () => finish(reason));
  }
  if (client.destroyed) {
    finish("peer_closed");
    return handle;
  }
  if (verifier.destroyed) {
    finish("verifier_closed");
    return handle;
  }
  const remaining = options.sessionBy - options.now();
  if (remaining <= 0) {
    finish("deadline");
    return handle;
  }
  deadline = setTimeout(() => finish("deadline"), options.maxLifetimeMs === undefined ? remaining : Math.min(remaining, Math.max(0, options.maxLifetimeMs)));
  deadline.unref();
  touch();
  forward(client, verifier, "toVerifier");
  forward(verifier, client, "fromVerifier");
  client.resume();
  verifier.resume();
  return handle;
}

/**
 * Watches the client socket between the end of the header block and the `101`: it is read, and nothing read is
 * kept or forwarded. A client that closes (also gracefully: a FIN on an otherwise idle socket) or that sends any byte
 * before it was told the attach succeeded is `gone` from that moment. Bounded: the first early chunk is dropped and
 * the socket is paused again. Exported for the grant stream's front (`grant-front.ts`), which watches its client the
 * same way.
 */
export function watchClient(socket: Duplex, onGone: (why: "closed" | "early_bytes") => void): { gone(): boolean; release(): void } {
  let gone = false;
  const leave = (why: "closed" | "early_bytes"): void => {
    if (gone) return;
    gone = true;
    onGone(why);
  };
  const onData = (): void => {
    socket.pause();
    leave("early_bytes");
  };
  const onEnd = (): void => leave("closed");
  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  socket.resume();
  return {
    gone: () => gone || socket.destroyed,
    release: () => {
      socket.pause();
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
    },
  };
}

/**
 * Writes the `101`, and only once it is flushed starts the relay. A client that is gone ends the session unforwarded.
 * `head` builds the `101` header block from the session's nonce: the session route's own by default; the grant
 * stream's front passes its sibling (`grantSwitchingProtocolsHead`). Exported for `grant-front.ts`.
 */
export function startSession(client: Duplex, session: Extract<AttachSessionResult, { ok: true }>, now: () => number, head: (nonce: string) => string = switchingProtocolsHead): void {
  const zero = { toVerifier: 0, fromVerifier: 0 };
  if (client.destroyed || !client.writable) {
    session.onEnd("peer_closed", zero);
    return;
  }
  if (client instanceof net.Socket) client.setNoDelay(true);
  client.write(head(session.nonce), "latin1", (error) => {
    if ((error !== undefined && error !== null) || client.destroyed) {
      client.destroy();
      session.onEnd("peer_closed", zero);
      return;
    }
    relaySession(client, session.verifier, { sessionBy: session.sessionBy, now, maxLifetimeMs: session.maxLifetimeMs, idleMs: session.idleMs, maxBytesEachWay: session.maxBytesEachWay, onEnd: session.onEnd });
  });
}

/**
 * The listener of the HTTP server's `upgrade` event. Every upgrade request to this listener arrives here; a path that
 * is not the session route is answered `404 not_found`, as design 3.6 orders it.
 */
export function verifierUpgradeHandler(gateway: WitnessGateway, options: WitnessHttpOptions): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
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
        // Step 1 of design 4.2: exactly 3.6's precedence, the Host allowlist first.
        const route = classifySessionRequest(req.method ?? "", req.url ?? "", req.rawHeaders, head.length, options.allowedHosts);
        if (route.route === "refuse") {
          writeAnswer(socket, { status: route.status, body: { error: route.code } });
          return;
        }
        const ip = clientIp(req);
        if (route.route === "view") {
          // An upgrade event without an `upgrade` header does not happen with Node's parser; answered all the same.
          writeAnswer(socket, await gateway.getSession(route.paymentId, credentialsOf(req), ip));
          return;
        }
        // From here until the 101 the client is watched: a close (a FIN included) or any early byte cancels the
        // attach at once, so a requester that has gone gets no claim and consumes no Verifier accept.
        let answered = false;
        const watch = watchClient(socket, (why) => {
          answered = true;
          // Bytes before the 101 are a malformed request (3.2: nothing after the header block); a closed client
          // gets nothing.
          if (why === "early_bytes") writeAnswer(socket, { status: SESSION_ERRORS.session_request_invalid, body: { error: "session_request_invalid" } });
          else socket.destroy();
        });
        const result = await gateway.attachSession({
          paymentId: route.paymentId,
          sessionRequestHeader: headerOf(req, HEADER_SESSION_REQUEST),
          headers: credentialsOf(req),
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
          // The failure rows of 4.3 that end without any response.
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
        startSession(socket, result, now);
      } catch {
        // Never the error itself: it may name a path or carry a value. A session already handed over is ended
        // (its Verifier socket destroyed, its record made terminal, its capacity returned); `onEnd` acts once.
        socket.destroy();
        session?.onEnd("internal_error", { toVerifier: 0, fromVerifier: 0 });
      }
    })();
  };
}

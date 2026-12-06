/**
 * HTTP surface of the witness gateway (design 4.1): four routes under the witness origin, JSON only, bodies at most
 * 64 KiB, no redirects. Requests whose Host is not on the allowlist are refused (a second listener of the live service
 * on D1-A has its own Host allowlist). Nothing here logs a header or a body.
 *
 * Plus the session route of the Verifier front (specs/requester-executor-design.md 3, 4):
 * `GET /v1/verifier-sessions/{paymentId}` — the view read is answered here, the attach (an HTTP/1.1 Upgrade) by the
 * listener's `upgrade` event (`verifier-front.ts`). Both follow the protocol's fixed precedence and wire form.
 *
 * Plus the grant path family of the worker-executor mode (specs/worker-executor-design.md 3.3, 3.4):
 * `POST /v1/verifier-grants`, `GET /v1/verifier-grants/{paymentId}` and the grantee's attach
 * `GET /v1/verifier-grants/{paymentId}/session` (an Upgrade), all served by `grant-front.ts`. No new listener.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { HEADER_AUTHORIZATION, HEADER_OWNER_KEY, HEADER_PRINCIPAL, MAX_GATEWAY_BODY_BYTES } from "../../packages/protocol/src/witness.js";
import { classifySessionRequest, SESSION_ERRORS, SESSION_PATH_PREFIX } from "../../packages/protocol/src/verifier-session.js";
import { SESSION_SOCKET_HIGH_WATER_MARK, type Answer, type RequestHeaders, type WitnessGateway } from "./gateway.js";
import { grantRequestHandler, grantUpgradeHandler, isGrantPath } from "./grant-front.js";
import { sessionWireAnswer, verifierUpgradeHandler } from "./verifier-front.js";

export interface WitnessHttpOptions {
  /** Host header values accepted (e.g. `witness.subethalabs.com`, `127.0.0.1:8790`). Empty: every request refused. */
  readonly allowedHosts: readonly string[];
  /** The client address used for the per-IP limit. Default: the socket's remote address. */
  readonly clientIp?: (req: IncomingMessage) => string;
  /** The clock of the Verifier front's forwarding deadline (ms since epoch). Default: `Date.now`. */
  readonly now?: () => number;
}

/** A JSON answer of the session route: the protocol's exact body and headers (requester-executor design 3.3). */
function sendSession(res: ServerResponse, answer: Answer): void {
  const wire = sessionWireAnswer(answer);
  const body = Buffer.from(wire.body, "utf8");
  res.writeHead(wire.status, { ...wire.headers, "content-length": String(body.length) });
  res.end(body);
}

function send(res: ServerResponse, answer: Answer): void {
  const body = Buffer.from(JSON.stringify(answer.body));
  const retry = typeof answer.body === "object" && answer.body !== null ? (answer.body as { retryAfterMs?: unknown }).retryAfterMs : undefined;
  res.writeHead(answer.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(typeof retry === "number" ? { "retry-after": String(Math.max(1, Math.ceil(retry / 1000))) } : {}),
  });
  res.end(body);
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

function headersOf(req: IncomingMessage): RequestHeaders {
  return { principal: headerOf(req, HEADER_PRINCIPAL), authorization: headerOf(req, HEADER_AUTHORIZATION), ownerKey: headerOf(req, HEADER_OWNER_KEY) };
}

/** Reads the body up to the limit; `undefined` when it is larger (the rest is not read). */
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_GATEWAY_BODY_BYTES) {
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

export function witnessHandler(gateway: WitnessGateway, options: WitnessHttpOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const clientIp = options.clientIp ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? "unknown");
  const notFound: Answer = { status: 404, body: { error: "not_found" } };
  const grants = grantRequestHandler(gateway, options);
  return (req, res) => {
    void (async () => {
      try {
        // The grant path family of the worker-executor mode (specs/worker-executor-design.md 3.3): registration and
        // the view read, in that family's own precedence and wire form (`grant-front.ts`). It never throws.
        if (isGrantPath(req.url)) {
          await grants(req, res);
          return;
        }
        // The session route's view read (requester-executor design 3.6): the same fixed precedence as the attach,
        // the Host allowlist first, answered in the session route's own wire form.
        if ((req.url ?? "").startsWith(SESSION_PATH_PREFIX)) {
          try {
            const route = classifySessionRequest(req.method ?? "", req.url ?? "", req.rawHeaders, 0, options.allowedHosts);
            if (route.route === "refuse") sendSession(res, { status: route.status, body: { error: route.code } });
            else if (route.route === "view") sendSession(res, await gateway.getSession(route.paymentId, headersOf(req), clientIp(req)));
            // An attach is served by the listener's `upgrade` event only; here nothing can be attached.
            else sendSession(res, { status: SESSION_ERRORS.internal, body: { error: "internal" } });
          } catch {
            if (!res.headersSent) sendSession(res, { status: SESSION_ERRORS.internal, body: { error: "internal" } });
            else res.destroy();
          }
          return;
        }
        const host = headerOf(req, "host");
        if (host === undefined || !options.allowedHosts.includes(host)) {
          send(res, { status: 421, body: { error: "host_not_allowed" } });
          return;
        }
        const url = new URL(req.url ?? "/", "http://witness.invalid");
        if (url.search !== "") {
          send(res, { status: 400, body: { error: "bad_request" } });
          return;
        }
        const ip = clientIp(req);
        if (req.method === "GET" && url.pathname === "/v1/witness") {
          send(res, gateway.describe());
          return;
        }
        const one = /^\/v1\/executions\/([^/]+)$/.exec(url.pathname);
        if (req.method === "GET" && one !== null) {
          let paymentId: string;
          try {
            paymentId = decodeURIComponent(one[1]!);
          } catch {
            send(res, { status: 400, body: { error: "bad_request" } });
            return;
          }
          send(res, await gateway.getExecution(paymentId, headersOf(req), ip));
          return;
        }
        if (req.method === "POST" && (url.pathname === "/v1/executions" || url.pathname === "/v1/execution-slots")) {
          const type = headerOf(req, "content-type") ?? "";
          if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(type)) {
            send(res, { status: 400, body: { error: "bad_request" } });
            return;
          }
          const body = await readBody(req);
          if (body === undefined) {
            send(res, { status: 413, body: { error: "body_too_large" } });
            return;
          }
          send(res, url.pathname === "/v1/executions" ? await gateway.postExecution(body, headersOf(req), ip) : gateway.postSlot(body, headersOf(req), ip));
          return;
        }
        send(res, notFound);
      } catch {
        // Never the error itself: it may name a path or carry a value.
        if (!res.headersSent) send(res, { status: 500, body: { error: "internal" } });
        else res.destroy();
      }
    })();
  };
}

/** A standalone listener (tests, D1-B); on D1-A the live service mounts `witnessHandler` on its second listener. */
export function startWitnessServer(gateway: WitnessGateway, options: WitnessHttpOptions & { readonly port: number; readonly host: string }): Promise<Server> {
  // The sockets' high-water mark bounds what a Verifier session's client leg buffers (requester-executor design 4.3).
  const server = createServer({ highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK }, witnessHandler(gateway, options));
  // The Verifier front: `GET /v1/verifier-sessions/{paymentId}` with an Upgrade. An upgraded socket is no longer the
  // HTTP server's: its request and header timeouts do not apply to the stream.
  // The grantee's attach of the worker-executor mode (`GET /v1/verifier-grants/{paymentId}/session`) is the one other
  // upgrade: request targets under the grant path go to its handler, every other one stays with the session route's
  // (which answers `404 not_found` for what is not its route, as before).
  const sessionUpgrade = verifierUpgradeHandler(gateway, options);
  const grantUpgrade = grantUpgradeHandler(gateway, options);
  server.on("upgrade", (req, socket, head) => (isGrantPath(req.url) ? grantUpgrade : sessionUpgrade)(req, socket, head));
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  const stopMaintenance = gateway.startMaintenance();
  server.on("close", stopMaintenance);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}

/**
 * The grantee's attach (specs/worker-executor-design.md 3.4, 6 "Where W connects"; requirement WW-2): the ONE kind of
 * outbound connection the worker's executor makes.
 *
 * `attachGrantee` opens exactly one connection to the witness origin it is given, sends one `GET
 * /v1/verifier-grants/{paymentId}/session` with the upgrade headers of the protocol module, and answers with the
 * upgraded stream or with a fixed code. Rules:
 *
 * - **One connection, one request.** A fresh connection per call (`agent: false`), never reused, never retried here.
 * - **The allow-listed origin only.** The origin must be a witness origin (`isWitnessOrigin`): `https` at the
 *   origin's host on port 443, or — for local development and tests — a loopback origin (`http` or `https`, any port).
 *   Nothing in the request can name another host: the path is built from the payment id by the protocol module.
 * - **No redirect is followed.** Node's client follows none; any `3xx` is the failed attach `redirect`, and its
 *   `location` is never read.
 * - **Certificate verification is not weakened.** `rejectUnauthorized: true` is passed explicitly, so not even a
 *   `NODE_TLS_REJECT_UNAUTHORIZED=0` in the service's environment turns it off; the trust store is the runtime's.
 *   HTTP/1.1 only (ALPN): an Upgrade does not exist in HTTP/2.
 * - **Nothing is sent after the request head until the `101`.** The request has no body; this module writes nothing
 *   else to the socket, and hands the socket over only after `parseGrantSwitchingProtocols` accepted the answer
 *   (status 101, the grant upgrade token, the request's own nonce). Bytes the witness sent with the `101` are put
 *   back at the head of the stream.
 * - **Bounded.** One wait of `timeoutMs` for the answer; a response head of at most 8 KiB; an error body of at most
 *   16 KiB, read with `parseGrantJson` then `parseGrantError`.
 *
 * Codes: a `GrantError` code when the witness answered one with its own status; `redirect` for any `3xx`;
 * `witness_origin_invalid` / `request_invalid` when nothing was sent; `outcome_unknown` for everything else — no
 * answer, a broken connection, a timeout, an interim response, an answer that is not understood (an invalid `101`
 * included: the claim may have been consumed). The worker makes ONE attempt per call (design 7.3 step 4): the caller
 * never calls this twice for one execution.
 *
 * Nothing here logs; no header value, body or error text is returned.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { Duplex } from "node:stream";

import { granteeAttachHeaders, grantSessionPath, parseGrantError, parseGrantJson, parseGrantSwitchingProtocols, type GranteeSessionRequest } from "../../../packages/protocol/src/execution-grant.js";
import { MAX_SESSION_HEADER_BYTES, MAX_SESSION_RESPONSE_BYTES } from "../../../packages/protocol/src/verifier-session.js";
import { isWitnessOrigin } from "../../../packages/protocol/src/witness.js";

export type AttachResult = { readonly ok: true; readonly socket: Duplex } | { readonly ok: false; readonly code: string };

export interface AttachOptions {
  /** The witness origin of the grant: on the operator's allow-list and equal to the acceptance's (checked by the caller). */
  readonly origin: string;
  readonly paymentId: string;
  readonly request: GranteeSessionRequest;
  /** The one bounded wait for the answer's header block (and, for an error, its body), ms. */
  readonly timeoutMs: number;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `https` on port 443, or a loopback origin on any port (development and tests). */
function connectableOrigin(origin: string): URL | undefined {
  if (!isWitnessOrigin(origin)) return undefined;
  const url = new URL(origin);
  if (LOOPBACK.has(url.hostname)) return url;
  return url.protocol === "https:" && url.port === "" ? url : undefined;
}

export function attachGrantee(options: AttachOptions): Promise<AttachResult> {
  return new Promise((resolve) => {
    const origin = connectableOrigin(options.origin);
    if (origin === undefined) return resolve({ ok: false, code: "witness_origin_invalid" });
    let headers: Record<string, string>;
    let target: URL;
    try {
      headers = granteeAttachHeaders(options.request);
      target = new URL(grantSessionPath(options.paymentId), origin);
    } catch {
      return resolve({ ok: false, code: "request_invalid" });
    }
    // The path is the protocol module's and cannot leave the origin; this is a second guard.
    if (target.origin !== origin.origin || options.request.paymentId !== options.paymentId || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      return resolve({ ok: false, code: "request_invalid" });
    }

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let headBytes = 0;
    let matched = 0;
    let headDone = false;
    let overflow = false;
    const finish = (result: AttachResult): void => {
      if (settled) {
        if (result.ok) result.socket.destroy();
        return;
      }
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    let req: ReturnType<typeof httpsRequest>;
    try {
      // `ALPNProtocols` and `rejectUnauthorized` reach `tls.connect`; plain HTTP (loopback only) ignores both.
      const requestOptions = { method: "GET", headers, agent: false, ALPNProtocols: ["http/1.1"], rejectUnauthorized: true } as RequestOptions;
      req = origin.protocol === "http:" ? httpRequest(target, requestOptions) : httpsRequest(target, requestOptions);
    } catch {
      return resolve({ ok: false, code: "outcome_unknown" });
    }
    const giveUp = (code = "outcome_unknown"): void => {
      req.destroy();
      finish({ ok: false, code });
    };
    timer = setTimeout(() => giveUp(), options.timeoutMs);

    /** Counts the response head on the wire, ahead of the parser, through the empty line that ends it. */
    const count = (chunk: Buffer): void => {
      if (headDone || overflow) return;
      for (const byte of chunk) {
        headBytes += 1;
        if (byte === 13) matched = matched === 2 ? 3 : 1;
        else if (byte === 10) matched = matched === 1 ? 2 : matched === 3 ? 4 : 0;
        else matched = 0;
        if (headBytes > MAX_SESSION_HEADER_BYTES) {
          overflow = true;
          giveUp();
          return;
        }
        if (matched === 4) {
          headDone = true;
          return;
        }
      }
    };
    req.on("socket", (socket) => {
      socket.prependListener("data", count);
      socket.once("close", () => socket.removeListener("data", count));
    });
    req.on("information", () => giveUp());
    req.on("error", () => finish({ ok: false, code: "outcome_unknown" }));
    req.on("upgrade", (response: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.removeListener("data", count);
      socket.on("error", () => undefined);
      if (settled || overflow || !headDone || !parseGrantSwitchingProtocols(response.statusCode ?? 0, response.headers, response.rawHeaders, options.request.nonce)) {
        socket.destroy();
        finish({ ok: false, code: "outcome_unknown" });
        return;
      }
      // What arrived together with the `101` belongs to the stream.
      if (head.length > 0) socket.unshift(head);
      finish({ ok: true, socket });
    });
    req.on("response", (response: IncomingMessage) => {
      if (overflow || !headDone) return giveUp();
      const status = response.statusCode ?? 0;
      // Never followed, never read further: a redirect is a failed attach.
      if (status >= 300 && status < 400) return giveUp("redirect");
      const declared = response.headers["content-length"];
      if (typeof declared === "string" && (!/^[0-9]{1,6}$/.test(declared) || Number(declared) > MAX_SESSION_RESPONSE_BYTES)) return giveUp();
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_SESSION_RESPONSE_BYTES) return giveUp();
        chunks.push(chunk);
      });
      response.on("end", () => {
        const parsed = parseGrantJson(Buffer.concat(chunks));
        const error = parsed.ok ? parseGrantError(status, parsed.value) : undefined;
        req.destroy();
        finish({ ok: false, code: error === undefined ? "outcome_unknown" : error.code });
      });
      response.on("error", () => giveUp());
      response.on("close", () => finish({ ok: false, code: "outcome_unknown" }));
    });
    // The request head and nothing else: no body is ever written.
    req.end();
  });
}

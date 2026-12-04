/**
 * HTTP front of the live demo. Plain `node:http`, no framework. Every body is checked by the output guard before
 * it is sent; every response carries the security headers; request sizes are capped.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { LiveConfig } from "./config.js";
import { apiDoc, llmsTxt, WHAT_VERIFIED_MEANS, WHO_IS_TRUSTED } from "./guide.js";
import type { OutputGuard } from "./guard.js";
import type { QueueView, RunRecord } from "./model.js";
import { isRunId, type CreateInput, type LiveService } from "./service.js";

const MAX_URL = 2048;
const MAX_BODY = 2048;
const MAX_STREAMS = 200;
const STREAM_LIMIT_MS = 10 * 60_000;

const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** The report is a static page with one inline style sheet and no script. */
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface ServerDeps {
  readonly config: LiveConfig;
  readonly service: LiveService;
  readonly guard: OutputGuard;
  /** Directory of the static page files. */
  readonly publicDir: string;
  readonly log?: (line: string) => void;
}

function linksOf(id: string, hasReport: boolean): Record<string, string> {
  return { self: `/api/runs/${id}`, page: `/runs/${id}`, events: `/api/runs/${id}/events`, ...(hasReport ? { report: `/runs/${id}/report` } : {}) };
}

/** What a client gets for one run. */
export function runView(record: RunRecord, queue: QueueView): unknown {
  const done = record.state === "done";
  return {
    id: record.id,
    state: record.state,
    run: record,
    ...(done ? {} : { queue }),
    links: linksOf(record.id, record.result?.reportPath !== undefined),
    ...(done
      ? {
          checkItYourself:
            record.result?.outcome === "refused_before_payment"
              ? "No transaction exists for this run: the mandate check refused the call before the Router was asked for anything."
              : "Open result.inboundTxUrl (requester -> Router) and, if present, result.outboundTxUrl (the Router's credential -> the API) on the block explorer. The zkTLS checks themselves are the Router's statement; see whatVerifiedMeans.",
          whatVerifiedMeans: WHAT_VERIFIED_MEANS,
          whoIsTrusted: WHO_IS_TRUSTED,
        }
      : { next: `Read /api/runs/${record.id} again until state is "done".` }),
  };
}

function summaryOf(record: RunRecord): unknown {
  return { id: record.id, scenario: record.scenario, api: record.api.key, createdAt: record.createdAt, state: record.state, ...(record.result === undefined ? {} : { outcome: record.result.outcome }), links: linksOf(record.id, record.result?.reportPath !== undefined) };
}

export function createLiveServer(deps: ServerDeps): Server {
  const { config, service, guard } = deps;
  const log = deps.log ?? (() => undefined);
  const statics = new Map<string, { readonly type: string; readonly body: string }>();
  for (const [route, file, type] of [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/style.css", "style.css", "text/css; charset=utf-8"],
  ] as const) {
    statics.set(route, { type, body: readFileSync(path.join(deps.publicDir, file), "utf8") });
  }
  let streams = 0;

  const send = (response: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void => {
    let out = body;
    let code = status;
    let contentType = type;
    if (!guard.clean(out)) {
      // Should be impossible (records are built from fixed fields). Withhold rather than leak.
      log("live: a response was withheld by the output guard");
      code = 500;
      contentType = "application/json; charset=utf-8";
      out = `${JSON.stringify({ error: "withheld", detail: "The service withheld this response." })}\n`;
    }
    response.writeHead(code, {
      "content-type": contentType,
      "content-length": Buffer.byteLength(out),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": contentType.startsWith("text/html") ? (extra["x-report"] === "1" ? REPORT_CSP : PAGE_CSP) : "default-src 'none'; frame-ancestors 'none'",
      "cache-control": "no-store",
      ...Object.fromEntries(Object.entries(extra).filter(([name]) => name !== "x-report")),
    });
    response.end(out);
  };
  const json = (response: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void => send(response, status, "application/json; charset=utf-8", `${JSON.stringify(value, null, 2)}\n`, extra);
  const fail = (response: ServerResponse, status: number, error: string, detail: string, extra: Record<string, string> = {}): void => json(response, status, { error, detail }, extra);

  const addressOf = (request: IncomingMessage): string => {
    if (config.trustProxy) {
      const forwarded = request.headers["x-forwarded-for"];
      const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "").pop();
      if (last !== undefined && last.length <= 64) return last;
    }
    return request.socket.remoteAddress ?? "unknown";
  };

  const readBody = (request: IncomingMessage): Promise<string | undefined> =>
    new Promise((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      let settled = false;
      const finish = (value: string | undefined): void => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          // Answer 413 first (the caller sees why); the rest of the body is read and dropped, bounded by the
          // server's request timeout, and the connection is closed after the answer.
          finish(undefined);
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
      request.on("error", () => finish(undefined));
    });

  const start = (response: ServerResponse, input: CreateInput, address: string): void => {
    const created = service.create(input, address);
    if (!created.ok) {
      fail(response, created.status, created.error, created.detail, created.retryAfterSeconds === undefined ? {} : { "retry-after": String(created.retryAfterSeconds) });
      return;
    }
    json(response, 202, runView(created.record, created.queue));
  };

  const stream = (request: IncomingMessage, response: ServerResponse, id: string): void => {
    const found = service.get(id);
    if (found === undefined) return fail(response, 404, "not_found", "No such run.");
    if (streams >= MAX_STREAMS) return fail(response, 503, "too_many_streams", "Too many open event streams; read /api/runs/{id} instead.");
    streams += 1;
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-accel-buffering": "no", connection: "keep-alive" });
    let open = true;
    const write = (record: RunRecord): void => {
      if (!open) return;
      const current = service.get(record.id);
      const body = JSON.stringify(runView(record, current?.queue ?? { position: 0, etaSeconds: 0 }));
      if (!guard.clean(body)) return;
      response.write(`event: run\ndata: ${body}\n\n`);
      if (record.state === "done") close();
    };
    const unsubscribe = service.subscribe(id, write);
    const beat = setInterval(() => open && response.write(": keep-alive\n\n"), 15_000);
    const limit = setTimeout(() => close(), STREAM_LIMIT_MS);
    const close = (): void => {
      if (!open) return;
      open = false;
      streams -= 1;
      clearInterval(beat);
      clearTimeout(limit);
      unsubscribe();
      response.end();
    };
    request.on("close", close);
    write(found.record);
  };

  return createServer((request, response) => {
    void (async () => {
      const method = request.method ?? "GET";
      const raw = request.url ?? "/";
      if (raw.length > MAX_URL) return fail(response, 414, "url_too_long", "The address is too long.");
      let url: URL;
      try {
        url = new URL(raw, "http://live.invalid");
      } catch {
        return fail(response, 400, "bad_url", "The address could not be read.");
      }
      const route = url.pathname;

      if (route === "/api/runs" && method === "POST") {
        if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return fail(response, 415, "json_only", "Send content-type: application/json.");
        const body = await readBody(request);
        if (body === undefined) return fail(response, 413, "body_too_large", `The request body may be at most ${MAX_BODY} bytes.`, { connection: "close" });
        let input: unknown;
        try {
          input = JSON.parse(body) as unknown;
        } catch {
          return fail(response, 400, "bad_json", "The request body is not JSON.");
        }
        if (typeof input !== "object" || input === null || Array.isArray(input)) return fail(response, 400, "bad_json", "The request body must be a JSON object.");
        return start(response, input as CreateInput, addressOf(request));
      }

      if (method !== "GET" && method !== "HEAD") return fail(response, 405, "method_not_allowed", "Use GET, or POST /api/runs.", { allow: "GET, HEAD, POST" });

      const page = statics.get(route);
      if (page !== undefined) return send(response, 200, page.type, page.body);
      if (route === "/healthz") return json(response, 200, { ok: true });
      if (route === "/robots.txt") return send(response, 200, "text/plain; charset=utf-8", "User-agent: *\nDisallow: /api/start\n");
      if (route === "/llms.txt") {
        // Without a configured public origin, the commands in the guide use the host the reader asked for (shape-checked).
        const host = request.headers.host ?? "";
        return send(response, 200, "text/plain; charset=utf-8", llmsTxt(config, /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host) ? `http://${host}` : undefined));
      }
      if (route === "/api") return json(response, 200, apiDoc(config));
      if (route === "/api/status") return json(response, 200, service.status());
      if (route === "/api/runs") return json(response, 200, { runs: service.list(30).map(summaryOf) });

      if (route === "/api/start") {
        // GET with an effect, for assistants that can only fetch a URL. Not for other web pages: a browser says
        // where a request comes from, and a request another site caused is refused.
        if ((request.headers["sec-fetch-site"] ?? "same-origin") === "cross-site") return fail(response, 403, "cross_site", "Start runs from this site or from your own tool, not from another web page.");
        if (url.searchParams.get("confirm") !== "yes") return fail(response, 400, "confirm_missing", "Add confirm=yes to start a run with GET. See /llms.txt.");
        const param = (name: string): string | undefined => url.searchParams.get(name) ?? undefined;
        return start(response, { scenario: param("scenario"), api: param("api"), ...(param("askHost") === undefined ? {} : { askHost: param("askHost") }), ...(param("askPath") === undefined ? {} : { askPath: param("askPath") }) }, addressOf(request));
      }

      const apiRun = /^\/api\/runs\/([0-9a-f]{12})(\/events)?$/.exec(route);
      if (apiRun !== null) {
        const id = apiRun[1]!;
        if (apiRun[2] !== undefined) return stream(request, response, id);
        const found = service.get(id);
        return found === undefined ? fail(response, 404, "not_found", "No such run.") : json(response, 200, runView(found.record, found.queue));
      }

      const pageRun = /^\/runs\/([0-9a-f]{12})(\/report)?$/.exec(route);
      if (pageRun !== null && isRunId(pageRun[1]!)) {
        const id = pageRun[1]!;
        if (service.get(id) === undefined) return fail(response, 404, "not_found", "No such run.");
        if (pageRun[2] === undefined) return send(response, 200, "text/html; charset=utf-8", statics.get("/")!.body);
        const report = service.report(id);
        return report === undefined ? fail(response, 404, "no_report", "This run has no report (yet).") : send(response, 200, "text/html; charset=utf-8", report, { "x-report": "1" });
      }

      return fail(response, 404, "not_found", "Nothing here. See /llms.txt or /api.");
    })().catch(() => {
      if (!response.headersSent) fail(response, 500, "internal", "The service could not answer.");
      else response.end();
    });
  });
}

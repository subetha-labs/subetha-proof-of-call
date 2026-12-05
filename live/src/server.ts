/**
 * HTTP front of the live demo. Plain `node:http`, no framework. Every body is checked by the output guard before
 * it is sent; every response carries the security headers; request sizes are capped.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";

import { FEE_NOTE, RELAYER_NOTE } from "../../agents/requester/src/report.js";
import { NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { isTaskId, type AgentTasks } from "./agent-tasks.js";
import { rateLimitsOf, type LiveConfig } from "./config.js";
import { apiDoc, llmsTxt, WHAT_VERIFIED_MEANS, WHO_IS_TRUSTED, type HireGuide } from "./guide.js";
import type { OutputGuard } from "./guard.js";
import { independentEnsCommands } from "./hire-directory.js";
import { hireNoscript, isHireId, recentNoscript, VERIFICATION_RULE, type HireDesk } from "./hire.js";
import { handleMcp, mcpAccessOf, mcpRefusal } from "./mcp.js";
import type { QueueView, RunRecord } from "./model.js";
import { isRunId, type CreateInput, type LiveService } from "./service.js";

const MAX_URL = 2048;
const MAX_BODY = 2048;
/** An MCP message (a tool call with an answer and claims) is larger than a run request, and still small. */
const MAX_MCP_BODY = 16 * 1024;
const MAX_STREAMS = 200;
/** Event streams one address may hold open at a time. */
export const MAX_STREAMS_PER_ADDRESS = 4;
const STREAM_LIMIT_MS = 10 * 60_000;
/** Open connections the service accepts at a time; further ones are closed at once. */
export const MAX_CONNECTIONS = 256;
/** Requests one address may have in progress at a time (event streams and unfinished uploads included). */
export const MAX_REQUESTS_PER_ADDRESS = 8;
/** How long a request body (at most 2 KB) may take to arrive. */
export const BODY_DEADLINE_MS = 5000;

function isLoopback(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

/**
 * The address a request is counted under.
 *
 * `X-Forwarded-For` is believed only when the operator said a reverse proxy is in front (`trustProxy`) AND the
 * connection itself comes from this host (loopback), i.e. from that proxy. Then the LAST entry is used: it is the one
 * the proxy wrote from the connection it accepted (the documented Caddy configuration replaces the header with exactly
 * that address). Anything the visitor put in the header is to the left of it, or gone, and cannot change the result.
 * In every other case the connection's own address is used.
 */
export function clientAddressOf(peer: string | undefined, forwarded: string | readonly string[] | undefined, trustProxy: boolean): string {
  const own = peer ?? "unknown";
  if (!trustProxy || peer === undefined || !isLoopback(peer)) return own;
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded as string | undefined) ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "").pop();
  return last !== undefined && isIP(last) !== 0 ? last : own;
}

const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** The report is a static page with one inline style sheet and no script. */
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface ServerDeps {
  readonly config: LiveConfig;
  readonly service: LiveService;
  readonly guard: OutputGuard;
  /** Agent tasks over MCP ("bring your own agent"). Absent: `/mcp` and `/tasks/...` answer 404. */
  readonly tasks?: AgentTasks;
  /** Directory of the static page files. */
  readonly publicDir: string;
  /**
   * Test seam: whether the pages and guides speak of connected agents. In the service this is never set, and they do
   * so exactly when `tasks` is present (so a service started with LIVE_AGENT_TASKS=0 does not advertise `/mcp`).
   */
  readonly advertiseAgentTasks?: boolean;
  /** Directory of the pinned showcase records (`<slug>/record.json`, `<slug>/report.html`). Default: `showcase/` of the repository. */
  readonly showcaseDir?: string;
  readonly log?: (line: string) => void;
  /** Test seam: the deadline for a request body. */
  readonly bodyDeadlineMs?: number;
  /** `/hire` (the sponsored requester hiring an agent by ENS name). Absent (HIRE_ENABLED is not 1): `/hire` answers 404 and no page mentions it. */
  readonly hire?: HireDesk;
}

/** Where the server puts the no-JavaScript view of a hire in `hire.html`. */
export const HIRE_NOSCRIPT_MARK = "<!--hire-noscript-->";

/** The page without the parts marked as being about `/hire` (`<!--hire:start-->…<!--hire:end-->`). */
export function withoutHireParts(html: string): string {
  return html.replace(/<!--hire:start-->[\s\S]*?<!--hire:end-->/g, "");
}

function linksOf(id: string, hasReport: boolean, hasResponse = false): Record<string, string> {
  return { self: `/api/runs/${id}`, page: `/runs/${id}`, events: `/api/runs/${id}/events`, ...(hasReport ? { report: `/runs/${id}/report` } : {}), ...(hasResponse ? { response: `/runs/${id}/response` } : {}) };
}

const escapeText = (value: unknown): string => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * The essential result of a run as plain HTML, for a reader without JavaScript (the page's script renders the full
 * view). Every value is escaped; links are this service's own paths and the fixed explorer links of the record.
 */
export function runNoscript(record: RunRecord): string {
  const result = record.result;
  const rows: string[] = [];
  const row = (label: string, html: string): void => void rows.push(`<li><strong>${escapeText(label)}:</strong> ${html}</li>`);
  row("Scenario", escapeText(record.scenario));
  row("Mandate names", `<code>GET https://${escapeText(record.api.host)}${escapeText(record.api.path)}</code>`);
  if (record.askedApi !== undefined) row("The worker asked for", `<code>GET https://${escapeText(record.askedApi.host)}${escapeText(record.askedApi.path)}</code>`);
  row("State", escapeText(record.state));
  if (result !== undefined) {
    row("Result", `<strong>${escapeText(result.headline)}</strong>${result.reason === undefined ? "" : ` (recorded reason <code>${escapeText(result.reason)}</code>)`}`);
    row("Requester's payment", escapeText(result.payment));
    for (const [title, checks] of [["Checked by the Router's zkTLS Verifier", result.routerChecks], ["Checked by the requester itself", result.requesterChecks]] as const) {
      if (checks !== undefined) row(title, checks.map((check) => `${escapeText(check.name)}: ${check.evaluated === false ? "not evaluated — no proof bundle" : check.pass ? "PASS" : "FAIL"}`).join("; "));
    }
    const link = (url: string | undefined, text: string): string | undefined => (url !== undefined && /^https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-fA-F]{64}$/.test(url) ? `<a href="${url}" rel="noopener noreferrer">${escapeText(text)}</a>` : undefined);
    const inbound = link(result.inboundTxUrl, "Requester → Router transaction");
    const outbound = link(result.outboundTxUrl, "Router's credential → API transaction");
    if (inbound !== undefined || outbound !== undefined) row("Transactions", [inbound, outbound].filter((entry) => entry !== undefined).join(" · "));
    if (result.responseSha256 !== undefined) row("Proven response", `${escapeText(result.responseBytes ?? "?")} bytes, sha256 <code>${escapeText(result.responseSha256)}</code>`);
    if (result.reportPath !== undefined) row("Report", `<a href="/runs/${record.id}/report">the requester's report page</a>`);
    if (result.responsePath !== undefined) row("Proven response body", `<a href="/runs/${record.id}/response">the exact bytes the requester decrypted</a>`);
  }
  row("As JSON", `<a href="/api/runs/${record.id}">/api/runs/${record.id}</a>`);
  return `<noscript><section class="panel"><h2>Run ${record.id}</h2><p>This page updates itself with JavaScript. Without it, this is the run as the service has it right now (reload to see it change):</p><ul>${rows.join("")}</ul></section></noscript>`;
}

/** What a client gets for one run. */
export function runView(record: RunRecord, queue: QueueView, parties?: LiveConfig["parties"]): unknown {
  const done = record.state === "done";
  return {
    id: record.id,
    state: record.state,
    run: record,
    ...(done ? {} : { queue }),
    links: linksOf(record.id, record.result?.reportPath !== undefined, record.result?.responsePath !== undefined),
    ...(done
      ? {
          // What this verdict does not say, with every finished run (the same list the report prints).
          nonClaims: NON_CLAIMS,
          parties: { ...(parties ?? {}), howToReadTheInboundTransaction: RELAYER_NOTE },
          ...(record.result?.amounts === undefined ? {} : { routerFee: FEE_NOTE }),
          ...(record.result?.responsePath === undefined ? {} : { checkTheResponseYourself: `Fetch ${record.result.responsePath} (the exact bytes the requester decrypted) and compute its SHA-256: it must equal result.responseSha256.` }),
          checkItYourself:
            record.result?.outcome === "refused_before_payment"
              ? "No transaction exists for this run: the mandate check refused the call before the Router was asked for anything."
              : "result.payment says what is known about the requester's payment. Open result.inboundTxUrl (requester -> Router) and result.outboundTxUrl (the Router's credential -> the API) on the block explorer when they are present. When one is absent, no transaction reference was obtained for it: that payment's status is unknown here, which is not a statement that it did not happen. The zkTLS checks themselves are the Router's statement; see whatVerifiedMeans.",
          whatVerifiedMeans: WHAT_VERIFIED_MEANS,
          whoIsTrusted: WHO_IS_TRUSTED,
        }
      : { next: `Read /api/runs/${record.id} again until state is "done".` }),
  };
}

function summaryOf(record: RunRecord): unknown {
  return { id: record.id, scenario: record.scenario, api: record.api.key, createdAt: record.createdAt, state: record.state, ...(record.result === undefined ? {} : { outcome: record.result.outcome }), links: linksOf(record.id, record.result?.reportPath !== undefined) };
}

/** Where the server puts the no-JavaScript view of a run in the page. On the run page itself it stays an inert comment. */
export const NOSCRIPT_MARK = "<!--run-noscript-->";

/**
 * The body tag of `showcase.html` as it is in the file (so the file also works opened from disk), and the one the
 * service sends instead: record pages under `/showcase/<slug>/report`, the run form at `/run`, and the MCP command
 * with the configured public origin (empty: the page uses the address it was loaded from).
 */
export const SHOWCASE_BODY_FILE = '<body data-report-base="../../showcase/" data-fresh-run-href="./" data-mcp-origin="https://demo.subethalabs.com">';
export function showcaseBodyServed(publicOrigin: string | undefined): string {
  const origin = publicOrigin !== undefined && /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(publicOrigin) ? publicOrigin : "";
  return `<body data-report-base="/showcase/" data-report-suffix="/report" data-fresh-run-href="/run" data-mcp-origin="${origin}">`;
}

/** Anchors of `showcase.html` as they are in the file (they work from disk), and as the service sends them. */
export const SHOWCASE_LINKS: readonly (readonly [string, string])[] = [
  ['<a class="primary" id="fresh-link" href="./">', '<a class="primary" id="fresh-link" href="/run">'],
  ['<a id="refused-link" href="#">', '<a id="refused-link" href="/showcase/refused-before-payment/report">'],
];

/** The page without the parts marked as being about connected agents (`<!--agent:start-->…<!--agent:end-->`). */
export function withoutAgentParts(html: string): string {
  return html.replace(/<!--agent:start-->[\s\S]*?<!--agent:end-->/g, "");
}

/** `http://<host>` when the Host header names this machine itself (`127.0.0.1`, `localhost`, with an optional port); otherwise nothing. */
export function localOriginOf(host: string | undefined): string | undefined {
  return host !== undefined && /^(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$/.test(host) ? `http://${host}` : undefined;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,59}$/;
export interface PinnedRecord {
  readonly json: string;
  readonly report: string;
}
/**
 * The pinned showcase records, read once at start. Only directories whose name is a plain slug and that hold both
 * files are taken; a request can only ever name a key of this map, never a path.
 */
export function loadPinnedRecords(dir: string): ReadonlyMap<string, PinnedRecord> {
  const out = new Map<string, PinnedRecord>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (!SLUG.test(name)) continue;
    try {
      const json = readFileSync(path.join(dir, name, "record.json"), "utf8");
      const report = readFileSync(path.join(dir, name, "report.html"), "utf8");
      if (json.length > 512 * 1024 || report.length > 512 * 1024) continue;
      const parsed = JSON.parse(json) as { slug?: unknown };
      if (parsed.slug === name) out.set(name, { json: `${JSON.stringify(parsed, null, 2)}\n`, report });
    } catch {
      // not a record directory
    }
  }
  return out;
}

export function createLiveServer(deps: ServerDeps): Server {
  const { config, service, guard } = deps;
  const log = deps.log ?? (() => undefined);
  const statics = new Map<string, { readonly type: string; readonly body: string }>();
  // `/` is the showcase (recorded runs, no request needed to understand it); the run form lives at `/run`.
  for (const [route, file, type] of [
    ["/", "showcase.html", "text/html; charset=utf-8"],
    ["/run", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/style.css", "style.css", "text/css; charset=utf-8"],
    ["/showcase.css", "showcase.css", "text/css; charset=utf-8"],
    ["/showcase.js", "showcase.js", "text/javascript; charset=utf-8"],
    ["/showcase-data.js", "showcase-data.js", "text/javascript; charset=utf-8"],
  ] as const) {
    statics.set(route, { type, body: readFileSync(path.join(deps.publicDir, file), "utf8") });
  }
  {
    const page = statics.get("/")!;
    // The links of the page are right in the HTML that is sent, not only after its script ran: a reader without
    // JavaScript (or whose script failed) still gets to the run form and to the recorded refusal.
    let body = page.body;
    for (const [inFile, served] of [[SHOWCASE_BODY_FILE, showcaseBodyServed(config.publicOrigin)], ...SHOWCASE_LINKS] as const) {
      if (!body.includes(inFile)) throw new Error("live: showcase.html does not carry an expected tag");
      body = body.replace(inFile, served);
    }
    statics.set("/", { type: page.type, body });
  }
  // A service without agent tasks (LIVE_AGENT_TASKS=0) answers 404 on /mcp, so its pages do not offer it either.
  const agentTasksOn = deps.advertiseAgentTasks ?? deps.tasks !== undefined;
  if (!agentTasksOn) for (const route of ["/", "/run"]) statics.set(route, { type: statics.get(route)!.type, body: withoutAgentParts(statics.get(route)!.body) });
  // `/hire` only exists when it is configured on (HIRE_ENABLED=1); otherwise no page links to it.
  const hire = deps.hire;
  if (hire === undefined) for (const route of ["/", "/run"]) statics.set(route, { type: statics.get(route)!.type, body: withoutHireParts(statics.get(route)!.body) });
  const hireGuide: HireGuide | undefined =
    hire === undefined
      ? undefined
      : {
          defaultName: hire.config.defaultName,
          maxApis: hire.config.maxApis,
          maxCalls: hire.config.maxCalls,
          totalMaxAtomic: hire.config.totalMaxAtomic.toString(),
          ...(hire.config.noCallName === undefined ? {} : { noCallName: hire.config.noCallName }),
          ...(hire.directoryParent === undefined ? {} : { directoryParent: hire.directoryParent }),
          ensAddressCommand: independentEnsCommands(hire.config.defaultName)?.cast.address ?? "",
          ensViemCommand: independentEnsCommands(hire.config.defaultName)?.viem ?? "",
          // The nested option is documented only on a service that has it enabled.
          ...(hire.config.delegated === undefined ? {} : { nested: { rootNames: hire.config.delegated.rootNames, childNames: hire.config.delegated.childNames } }),
        };
  const hirePages =
    hire === undefined
      ? undefined
      : {
          page: { type: "text/html; charset=utf-8", body: agentTasksOn ? readFileSync(path.join(deps.publicDir, "hire.html"), "utf8") : withoutAgentParts(readFileSync(path.join(deps.publicDir, "hire.html"), "utf8")) },
          script: { type: "text/javascript; charset=utf-8", body: readFileSync(path.join(deps.publicDir, "hire.js"), "utf8") },
        };
  const pinned = loadPinnedRecords(deps.showcaseDir ?? path.join(deps.publicDir, "..", "..", "showcase"));
  let streams = 0;
  const streamsBy = new Map<string, number>();
  const inFlight = new Map<string, number>();
  const bodyDeadlineMs = deps.bodyDeadlineMs ?? BODY_DEADLINE_MS;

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

  const addressOf = (request: IncomingMessage): string => clientAddressOf(request.socket.remoteAddress, request.headers["x-forwarded-for"], config.trustProxy);

  /** The body as text, or why not: `too_large`, or `too_slow` (it did not arrive within the deadline). */
  const readBody = (request: IncomingMessage, limit: number = MAX_BODY): Promise<{ readonly text: string } | "too_large" | "too_slow"> =>
    new Promise((resolve) => {
      let size = 0;
      const chunks: Buffer[] = [];
      let settled = false;
      const finish = (value: { readonly text: string } | "too_large" | "too_slow"): void => {
        if (!settled) {
          settled = true;
          clearTimeout(deadline);
          resolve(value);
        }
      };
      // A body of at most 2 KB arrives at once from an honest client; one that trickles in is cut off here, long
      // before the server's general request timeout, so it cannot hold a connection for that long.
      const deadline = setTimeout(() => finish("too_slow"), bodyDeadlineMs);
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          // Answer 413 first (the caller sees why); the connection is closed after the answer.
          finish("too_large");
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => finish({ text: Buffer.concat(chunks).toString("utf8") }));
      request.on("error", () => finish("too_slow"));
    });

  const start = (response: ServerResponse, input: CreateInput, address: string): void => {
    const created = service.create(input, address);
    if (!created.ok) {
      // The wait is in the body as well as in the Retry-After header: a client that reads only the JSON sees it.
      const retry = created.retryAfterSeconds;
      json(response, created.status, { error: created.error, detail: created.detail, ...(retry === undefined ? {} : { retryAfterSeconds: retry }) }, retry === undefined ? {} : { "retry-after": String(retry) });
      return;
    }
    json(response, 202, runView(created.record, created.queue, config.parties));
  };

  const stream = (request: IncomingMessage, response: ServerResponse, id: string): void => {
    const found = service.get(id);
    if (found === undefined) return fail(response, 404, "not_found", "No such run.");
    const address = addressOf(request);
    const mine = streamsBy.get(address) ?? 0;
    if (streams >= MAX_STREAMS || mine >= MAX_STREAMS_PER_ADDRESS) return fail(response, 503, "too_many_streams", "Too many open event streams; read /api/runs/{id} instead.", { "retry-after": "10" });
    streams += 1;
    streamsBy.set(address, mine + 1);
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-accel-buffering": "no", connection: "keep-alive" });
    let open = true;
    const write = (record: RunRecord): void => {
      if (!open) return;
      const current = service.get(record.id);
      const body = JSON.stringify(runView(record, current?.queue ?? { position: 0, etaSeconds: 0 }, config.parties));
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
      const left = (streamsBy.get(address) ?? 1) - 1;
      if (left <= 0) streamsBy.delete(address);
      else streamsBy.set(address, left);
      clearInterval(beat);
      clearTimeout(limit);
      unsubscribe();
      response.end();
    };
    request.on("close", close);
    write(found.record);
  };

  const server = createServer((request, response) => {
    void (async () => {
      // Requests in progress per address (event streams and unfinished uploads included). The address is known as
      // soon as the headers are in, before any body, so one address cannot fill the service with slow requests.
      const from = addressOf(request);
      const busy = (inFlight.get(from) ?? 0) + 1;
      inFlight.set(from, busy);
      response.once("close", () => {
        const left = (inFlight.get(from) ?? 1) - 1;
        if (left <= 0) inFlight.delete(from);
        else inFlight.set(from, left);
      });
      if (busy > MAX_REQUESTS_PER_ADDRESS) {
        fail(response, 429, "too_many_requests", "Too many requests from this address are in progress. Wait for them to finish.", { "retry-after": "5", connection: "close" });
        request.destroy();
        return;
      }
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
        if (body === "too_large") return fail(response, 413, "body_too_large", `The request body may be at most ${MAX_BODY} bytes.`, { connection: "close" });
        if (body === "too_slow") {
          fail(response, 408, "body_too_slow", "The request body did not arrive in time.", { connection: "close" });
          // Nothing more is read from this connection.
          request.destroy();
          return;
        }
        let input: unknown;
        try {
          input = JSON.parse(body.text) as unknown;
        } catch {
          return fail(response, 400, "bad_json", "The request body is not JSON.");
        }
        if (typeof input !== "object" || input === null || Array.isArray(input)) return fail(response, 400, "bad_json", "The request body must be a JSON object.");
        return start(response, input as CreateInput, addressOf(request));
      }

      if ((route === "/api/hire" || route === "/api/hire/resolve") && method === "POST") {
        if (hire === undefined) return fail(response, 404, "not_found", "/hire is not enabled on this service.");
        // A visitor's browser may be made to send this from another site; it would spend the team's funds. Refused
        // (a JSON body already needs a CORS preflight, which this service never grants).
        if ((request.headers["sec-fetch-site"] ?? "same-origin") === "cross-site") return fail(response, 403, "cross_site", "Start a hire from this site's /hire page or with curl.");
        if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return fail(response, 415, "json_only", "Send content-type: application/json.");
        const body = await readBody(request);
        if (body === "too_large") return fail(response, 413, "body_too_large", `The request body may be at most ${MAX_BODY} bytes.`, { connection: "close" });
        if (body === "too_slow") {
          fail(response, 408, "body_too_slow", "The request body did not arrive in time.", { connection: "close" });
          request.destroy();
          return;
        }
        let input: unknown;
        try {
          input = JSON.parse(body.text) as unknown;
        } catch {
          return fail(response, 400, "bad_json", "The request body is not JSON.");
        }
        const answer = route === "/api/hire" ? await hire.start(input, addressOf(request)) : await hire.resolve(input, addressOf(request));
        if (answer.ok) return json(response, answer.status, answer.body);
        const retry = answer.retryAfterSeconds;
        return json(response, answer.status, { error: answer.error, detail: answer.detail, ...(retry === undefined ? {} : { retryAfterSeconds: retry }), ...(answer.watch === undefined ? {} : { watch: answer.watch }) }, retry === undefined ? {} : { "retry-after": String(retry) });
      }

      if (route === "/mcp") {
        // Streamable HTTP, stateless: every message is one POST with a JSON answer. No server-to-client stream.
        if (deps.tasks === undefined) return fail(response, 404, "not_found", "Agent tasks are not enabled on this service.");
        if (method !== "POST") return fail(response, 405, "method_not_allowed", "The MCP endpoint takes POST only (Streamable HTTP, stateless).", { allow: "POST" });
        // Who may call: only a request addressed to this service's own names, and — when a browser says where its
        // page came from — only this service's own origin. A page that reached the service through a rebound DNS
        // name carries that name in Host and Origin and stops here, before any tool can run or pay.
        const access = mcpAccessOf(config, request.socket.localPort);
        const refusal = mcpRefusal(request.headers, access);
        if (refusal !== undefined) return fail(response, 403, refusal, refusal === "host_not_allowed" ? "This endpoint answers only under its own host name." : "Another web page may not call this endpoint. Connect an MCP client to it.");
        if ((request.headers["sec-fetch-site"] ?? "same-origin") === "cross-site") return fail(response, 403, "cross_site", "Connect an MCP client to this address; another web page may not call it.");
        if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return fail(response, 415, "json_only", "Send content-type: application/json.");
        const body = await readBody(request, MAX_MCP_BODY);
        if (body === "too_large") return fail(response, 413, "body_too_large", `The request body may be at most ${MAX_MCP_BODY} bytes.`, { connection: "close" });
        if (body === "too_slow") {
          fail(response, 408, "body_too_slow", "The request body did not arrive in time.", { connection: "close" });
          request.destroy();
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(body.text) as unknown;
        } catch {
          return fail(response, 400, "bad_json", "The request body is not JSON.");
        }
        return await handleMcp(request, response, message, { tasks: deps.tasks, guard, address: addressOf(request), access });
      }

      if (method !== "GET" && method !== "HEAD") return fail(response, 405, "method_not_allowed", "Use GET to read, or POST /api/runs (JSON) to start a run.", { allow: "GET, HEAD, POST" });
      // From here on nothing changes anything: GET and HEAD only read. A run is started with POST /api/runs alone,
      // so a link scanner, a prefetcher or a crawler that fetches an address can never start (or pay for) a run.

      const page = statics.get(route);
      if (page !== undefined) return send(response, 200, page.type, page.body);
      if (route === "/healthz") return json(response, 200, { ok: true });
      if (route === "/robots.txt") return send(response, 200, "text/plain; charset=utf-8", "User-agent: *\nDisallow: /api/\n");
      if (route === "/llms.txt") {
        // Without a configured public origin, the commands in the guide use the address the reader asked for only when
        // that is this machine itself (local use). Any other Host is a name the sender chose: it is never written into
        // a command someone may copy, and the guide then says "<this site's address>". X-Forwarded-Host is not read.
        return send(response, 200, "text/plain; charset=utf-8", llmsTxt(config, localOriginOf(request.headers.host), service.typicalPaidSeconds(), agentTasksOn, hireGuide));
      }
      if (route === "/api") return json(response, 200, apiDoc(config, service.typicalPaidSeconds(), agentTasksOn, hireGuide));
      if (route === "/api/status") return json(response, 200, { ...service.status(), rateLimits: rateLimitsOf(config), parties: { ...(config.parties ?? {}), howToReadTheInboundTransaction: RELAYER_NOTE }, routerFee: FEE_NOTE });
      if (route === "/api/runs") return json(response, 200, { runs: service.list(30).map(summaryOf) });

      if (route === "/hire" || route === "/hire.js" || route === "/api/hire" || route === "/api/hires" || route.startsWith("/hire/") || route.startsWith("/api/hire/")) {
        if (hire === undefined || hirePages === undefined) return fail(response, 404, "not_found", "/hire is not enabled on this service.");
        if (route === "/hire") return send(response, 200, hirePages.page.type, hirePages.page.body.replace(HIRE_NOSCRIPT_MARK, () => recentNoscript(hire.recent(10))));
        if (route === "/hire.js") return send(response, 200, hirePages.script.type, hirePages.script.body);
        if (route === "/api/hire") return json(response, 200, await hire.info());
        if (route === "/api/hires") return json(response, 200, { hires: hire.recent(10), note: "The latest hires of this page, newest first (at most 10): public fields only. Open links.page to watch one. result.reservedCalls, result.paidCalls and result.verifiedCalls count the WHOLE hire. For a nested hire (nested: true) that includes its sub-workers' calls, each verified by the requester itself: the same figures are under result.tree, and the hired worker's own calls (it may make none) are under result.own. result.badge / result.allCallsVerified is the server's decision, not a count.", badgeRule: VERIFICATION_RULE });
        if (route === "/api/hire/directory") return json(response, 200, await hire.directoryView());
        if (route === "/api/hire/resolve") return fail(response, 405, "post_only", "Resolve with POST /api/hire/resolve and a JSON body {\"name\": ...}.", { allow: "POST" });
        const apiHire = /^\/api\/hire\/([0-9a-f]{24})$/.exec(route);
        if (apiHire !== null && isHireId(apiHire[1]!)) {
          const view = hire.view(apiHire[1]!);
          return view === undefined ? fail(response, 404, "not_found", "No such hire.") : json(response, 200, view);
        }
        const pageHire = /^\/hire\/([0-9a-f]{24})$/.exec(route);
        if (pageHire !== null && isHireId(pageHire[1]!)) {
          const view = hire.view(pageHire[1]!);
          if (view === undefined) return fail(response, 404, "not_found", "No such hire.");
          return send(response, 200, hirePages.page.type, hirePages.page.body.replace(HIRE_NOSCRIPT_MARK, () => hireNoscript(view)));
        }
        return fail(response, 404, "not_found", "Nothing here. See /llms.txt.");
      }

      if (route === "/api/start") return fail(response, 405, "post_only", "Runs are started with POST /api/runs and a JSON body, never with GET. See /llms.txt.", { allow: "POST" });

      const apiRun = /^\/api\/runs\/([0-9a-f]{12})(\/events)?$/.exec(route);
      if (apiRun !== null) {
        const id = apiRun[1]!;
        if (apiRun[2] !== undefined) return method === "GET" ? stream(request, response, id) : fail(response, 405, "method_not_allowed", "The event stream is read with GET.", { allow: "GET" });
        const found = service.get(id);
        return found === undefined ? fail(response, 404, "not_found", "No such run.") : json(response, 200, runView(found.record, found.queue, config.parties));
      }

      const pageRun = /^\/runs\/([0-9a-f]{12})(\/report|\/response)?$/.exec(route);
      if (pageRun !== null && isRunId(pageRun[1]!)) {
        const id = pageRun[1]!;
        const found = service.get(id);
        if (found === undefined) return fail(response, 404, "not_found", "No such run.");
        // The page's script draws the run; a reader without JavaScript gets the essential result in the page itself.
        if (pageRun[2] === undefined) return send(response, 200, "text/html; charset=utf-8", statics.get("/run")!.body.replace(NOSCRIPT_MARK, () => runNoscript(found.record)));
        if (pageRun[2] === "/response") {
          // The exact bytes the requester decrypted, so that anyone can recompute the hash. Served as plain text
          // that no browser may interpret (nosniff, no script, no framing), whatever the API sent.
          const bytes = service.responseBody(id);
          if (bytes === undefined || !guard.clean(bytes.toString("utf8")) || !guard.clean(bytes.toString("latin1"))) return fail(response, 404, "no_response", "This run has no published response body.");
          response.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": bytes.length,
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
            "cross-origin-resource-policy": "same-origin",
            "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
            "content-disposition": "inline; filename=\"response.txt\"",
            "cache-control": "no-store",
          });
          return void response.end(method === "HEAD" ? undefined : bytes);
        }
        const report = service.report(id);
        return report === undefined ? fail(response, 404, "no_report", "This run has no report (yet).") : send(response, 200, "text/html; charset=utf-8", report, { "x-report": "1" });
      }

      // Pinned records of earlier testnet runs (the showcase). Read-only; the slug is looked up in a map, never used as a path.
      if (route === "/showcase" || route === "/showcase/") return json(response, 200, { records: [...pinned.keys()].map((slug) => ({ slug, record: `/showcase/${slug}`, report: `/showcase/${slug}/report` })), note: "Records of earlier testnet runs, arranged to show one thing each. Nothing here is live." });
      const pinnedRoute = /^\/showcase\/([a-z0-9][a-z0-9-]{0,59})(\/report(?:\.html)?)?$/.exec(route);
      if (pinnedRoute !== null) {
        const record = pinned.get(pinnedRoute[1]!);
        if (record === undefined) return fail(response, 404, "not_found", "No such pinned record.");
        return pinnedRoute[2] === undefined ? send(response, 200, "application/json; charset=utf-8", record.json) : send(response, 200, "text/html; charset=utf-8", record.report, { "x-report": "1" });
      }

      const taskRoute = /^\/tasks\/([0-9a-f]{24})(\/report)?$/.exec(route);
      if (taskRoute !== null && deps.tasks !== undefined && isTaskId(taskRoute[1]!)) {
        if (taskRoute[2] !== undefined) {
          const report = deps.tasks.report(taskRoute[1]!);
          return report === undefined ? fail(response, 404, "no_report", "This task has no report.") : send(response, 200, "text/html; charset=utf-8", report, { "x-report": "1" });
        }
        const record = deps.tasks.record(taskRoute[1]!);
        return record === undefined ? fail(response, 404, "not_found", "No such closed task.") : json(response, 200, record);
      }

      return fail(response, 404, "not_found", "Nothing here. See /llms.txt or /api.");
    })().catch(() => {
      if (!response.headersSent) fail(response, 500, "internal", "The service could not answer.");
      else response.end();
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

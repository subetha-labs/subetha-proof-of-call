/**
 * The live demo over HTTP, with the test doubles behind the steps: the page, the guides, starting and reading runs
 * the way a browser, curl or an assistant's fetch tool would, the event stream, the request limits, the security
 * headers and the output guard. Also the environments the real steps give to the requester and the worker.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apisOf, ConfigError, configOf, shutdownLimitMs } from "../live/src/config.js";
import { llmsTxt } from "../live/src/guide.js";
import { forbiddenValuesOf, outputGuard } from "../live/src/guard.js";
import { initializeBudget } from "../live/src/limits.js";
import { clientAddressOf, createLiveServer, MAX_CONNECTIONS, MAX_REQUESTS_PER_ADDRESS, MAX_STREAMS_PER_ADDRESS } from "../live/src/server.js";
import { LiveService } from "../live/src/service.js";
import { cliSteps, nodeExec, type Exec, type RunDirs } from "../live/src/steps.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock } from "./live-doubles.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "live", "public");
let root: string;
let clock: Clock;
let server: Server;
let base: string;
let live: LiveService;
let fake: ReturnType<typeof doubles>;

async function boot(overrides: Parameters<typeof testConfig>[1] = {}, forbidden: readonly string[] = [], sleep: (ms: number) => Promise<void> = async (ms) => void (clock.ms += ms)): Promise<void> {
  fake = doubles(clock);
  const config = testConfig(root, overrides);
  live = new LiveService({ config, steps: fake.steps, now: () => clock.ms, sleep });
  server = createLiveServer({ config, service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, ...forbidden]), publicDir, advertiseAgentTasks: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${base}${route}`, { headers });
const post = (body: string, type = "application/json"): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": type }, body });
async function finished(id: string): Promise<any> {
  await live.idle();
  return (await get(`/api/runs/${id}`)).json();
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-live-http-"));
  initializeBudget(root, Date.UTC(2026, 11, 4, 12, 0, 5));
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
});
afterEach(async () => {
  await live?.idle();
  // Tests that start no server (the step runner, the configuration) leave nothing to close.
  if (server?.listening === true) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  rmSync(root, { recursive: true, force: true });
});

describe("pages and guides", () => {
  it("serves the page, its script and style, the plain-text guide and the JSON guide with the security headers", async () => {
    await boot();
    const page = await get("/run");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain("Run it now");
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect(html).not.toMatch(/ on[a-z]+=/);
    expect((await get("/app.js")).headers.get("content-type")).toContain("javascript");
    expect((await get("/style.css")).headers.get("content-type")).toContain("text/css");
    const guide = await (await get("/llms.txt")).text();
    expect(guide).toContain(`curl -s -X POST ${base}/api/runs -H 'content-type: application/json' -d '{"scenario":"verified","api":"eth-snapshot"}'`);
    expect(guide).toContain(`-d '{"scenario":"refused","api":"eth-snapshot","askHost":"api.example.org","askPath":"/v1/price"}'`);
    expect(guide).not.toContain("/api/start");
    expect(guide).not.toContain("confirm=yes");
    expect(llmsTxt(testConfig(root))).toContain("curl -s -X POST <this site's address>/api/runs");
    expect(guide).toContain("GET https://api.example.com/v1/price");
    const doc = (await (await get("/api")).json()) as { scenarios: Record<string, string>; apis: { key: string }[]; whatVerifiedMeans: string };
    expect(Object.keys(doc.scenarios)).toEqual(["refused", "verified", "skipped-api"]);
    expect(doc.apis.map((api) => api.key)).toEqual(["eth-snapshot", "hello"]);
    expect(doc.whatVerifiedMeans).toContain("witnessed");
    expect(await (await get("/healthz")).json()).toEqual({ ok: true });
    expect(await (await get("/robots.txt")).text()).toContain("Disallow: /api/");
    expect(server.maxConnections).toBe(MAX_CONNECTIONS);
    expect(JSON.stringify(doc)).not.toContain("/api/start");
  });

  it("the page and the guides never state that nothing was paid to the API or the Router unless that is established", async () => {
    await boot();
    const script = await (await get("/app.js")).text();
    const guide = await (await get("/llms.txt")).text();
    const page = await (await get("/run")).text();
    for (const text of [script, guide, page]) {
      expect(text).not.toContain("the API was not paid");
      expect(text).not.toContain("the API was never paid");
    }
    // The page names every payment status and words the missing outbound transaction as "not recorded".
    // A missing transaction is worded as missing knowledge, never as a statement about what the Router or the API did.
    for (const text of [script, guide, page, JSON.stringify(await (await get("/api")).json())]) {
      expect(text).not.toMatch(/Router (reports|records|recorded) no payment/);
    }
    for (const phrase of ["settlement_confirmed", "unknown: the run broke before this could be established", "No transaction reference was obtained; settlement status unknown", "No transaction reference was obtained; payment status unknown"]) expect(script).toContain(phrase);
    // What the page says about the requester's payment in a not-verified run depends on result.payment.
    for (const phrase of ["The requester signed no payment.", "The requester signed a payment for the Router (no transaction reference was obtained for it)", "The requester's payment to the Router was settled, but nothing shows", "Whether the requester's payment went through could not be established"]) expect(script).toContain(phrase);
    expect(script).not.toContain("The requester's payment went to the Router, but nothing shows");
    for (const status of ["none", "signed", "settlement_confirmed", "unknown"]) expect(guide).toMatch(new RegExp(`^  ${status}\\s`, "m"));
    expect(guide.replace(/\s+/g, " ")).toContain("no transaction reference for a payment to the API was obtained: that payment's status is unknown");
    expect(guide).toContain("It is not a statement that no payment was");
  });

  it("the guide uses the public origin when one is configured, and never a secret", () => {
    const text = llmsTxt(testConfig(root, { publicOrigin: "https://demo.example.org" }));
    expect(text).toContain("curl -s https://demo.example.org/api/runs/<id>");
    expect(text).not.toContain("<this site>");
  });
});

describe("running a scenario over HTTP", () => {
  it("POST starts a run, the run can be read until done, and its page and report are served", async () => {
    await boot();
    const started = await post(JSON.stringify({ scenario: "verified", api: "eth-snapshot" }));
    expect(started.status).toBe(202);
    const accepted = (await started.json()) as { id: string; state: string; queue: { position: number }; links: Record<string, string>; next: string };
    expect(accepted.state).toBe("queued");
    expect(accepted.queue.position).toBe(1);
    expect(accepted.links).toEqual({ self: `/api/runs/${accepted.id}`, page: `/runs/${accepted.id}`, events: `/api/runs/${accepted.id}/events` });
    const done = await finished(accepted.id);
    expect(done.state).toBe("done");
    expect(done.run.result.outcome).toBe("verified");
    expect(done.links.report).toBe(`/runs/${accepted.id}/report`);
    expect(done.checkItYourself).toContain("inboundTxUrl");
    expect(done.whoIsTrusted).toContain("trusts the Router");
    expect(done.queue).toBeUndefined();
    const page = await get(`/runs/${accepted.id}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Run it now");
    const report = await get(`/runs/${accepted.id}/report`);
    expect(report.status).toBe(200);
    expect(report.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(await report.text()).toContain("Proof of Call report");
    const recent = (await (await get("/api/runs")).json()) as { runs: { id: string; outcome: string }[] };
    expect(recent.runs[0]).toMatchObject({ id: accepted.id, outcome: "verified", scenario: "verified" });
  });

  it("GET and HEAD never start a run or spend anything: only POST /api/runs with a JSON body does", async () => {
    await boot();
    const before = (await (await get("/api/status")).json()) as { remainingTodayAtomic: string };
    // What a link scanner, a prefetcher, a crawler or a careless assistant would send.
    const probes: [string, string][] = [
      ["GET", "/api/start?scenario=verified&api=eth-snapshot&confirm=yes"],
      ["HEAD", "/api/start?scenario=verified&api=eth-snapshot&confirm=yes"],
      ["GET", "/api/runs?scenario=verified&api=eth-snapshot&confirm=yes"],
      ["HEAD", "/api/runs?scenario=verified"],
      ["HEAD", "/"],
      ["HEAD", "/api/status"],
      ["GET", "/?scenario=verified&confirm=yes"],
    ];
    for (const [method, route] of probes) {
      const answer = await fetch(`${base}${route}`, { method, headers: { "sec-fetch-site": "same-origin" } });
      expect([method, route, route.startsWith("/api/start") ? 405 : 200]).toEqual([method, route, answer.status]);
    }
    expect(((await (await get("/api/start?scenario=refused&confirm=yes")).json()) as { error: string }).error).toBe("post_only");
    // A POST that is not JSON starts nothing either (a cross-site HTML form cannot send application/json).
    expect((await post("scenario=verified", "application/x-www-form-urlencoded")).status).toBe(415);
    expect((await fetch(`${base}/api/runs`, { method: "POST", body: JSON.stringify({ scenario: "verified" }) })).status).toBe(415);
    await live.idle();
    expect((await (await get("/api/runs")).json()) as { runs: unknown[] }).toEqual({ runs: [] });
    expect(fake.trace.names).toEqual([]);
    expect(fake.router.counts).toEqual({ quote: 0, sign: 0, purchase: 0, attest: 0, record: 0, status: 0 });
    expect(((await (await get("/api/status")).json()) as { remainingTodayAtomic: string }).remainingTodayAtomic).toBe(before.remainingTodayAtomic);
    expect(JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8"))).toMatchObject({ spentToday: "0", spentLifetime: "0", reservations: {} });
    // HEAD on an event stream opens nothing.
    const started = await post(JSON.stringify({ scenario: "refused", askHost: "api.example.org", askPath: "/v1/price" }));
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    expect((await fetch(`${base}/api/runs/${id}/events`, { method: "HEAD" })).status).toBe(405);
    const done = await finished(id);
    expect(done.run.result).toMatchObject({ outcome: "refused_before_payment", reason: "api_not_allowed", paid: false, payment: "none" });
    expect(done.run.askedApi).toEqual({ method: "GET", host: "api.example.org", path: "/v1/price" });
    expect(done.checkItYourself).toContain("No transaction exists");
  });

  it("streams the run as server-sent events until it is done", async () => {
    await boot();
    const { id } = (await (await post(JSON.stringify({ scenario: "skipped-api" }))).json()) as { id: string };
    const response = await get(`/api/runs/${id}/events`);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    const events = text.split("\n\n").filter((block) => block.startsWith("event: run")).map((block) => JSON.parse(block.split("\ndata: ")[1]!) as { state: string; run: { result?: { outcome: string } } });
    expect(events.length).toBeGreaterThan(3);
    expect(["queued", "running"]).toContain(events[0]!.state);
    expect(events.at(-1)!.state).toBe("done");
    expect(events.at(-1)!.run.result?.outcome).toBe("not_verified");
  });

  it("says which limit refused a run, with the right status and Retry-After", async () => {
    await boot({ freePerIpPerHour: 1, dailyBudget: 5_000n });
    const budget = await post(JSON.stringify({ scenario: "verified" }));
    expect(budget.status).toBe(503);
    expect(((await budget.json()) as { error: string }).error).toBe("budget_exhausted_today");
    expect((await post(JSON.stringify({ scenario: "refused" }))).status).toBe(202);
    const limited = await post(JSON.stringify({ scenario: "refused" }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(3500);
    // The wait is in the JSON body too, and the refusal says what the limit is.
    const limitedBody = (await limited.json()) as { error: string; detail: string; retryAfterSeconds: number };
    expect(limitedBody.error).toBe("rate_limited_address");
    expect(limitedBody.retryAfterSeconds).toBe(Number(limited.headers.get("retry-after")));
    expect(limitedBody.detail).toContain("1 an hour");
    const status = (await (await get("/api/status")).json()) as { paidRunsPossible: boolean; acceptingRuns: boolean };
    expect(status).toMatchObject({ acceptingRuns: true, paidRunsPossible: true });
  });
});

describe("request limits and unknown addresses", () => {
  it("refuses oversized bodies, other content types, bad JSON, other methods, long URLs and unknown routes", async () => {
    await boot();
    expect((await post(JSON.stringify({ scenario: "refused", pad: "x".repeat(4000) }))).status).toBe(413);
    expect((await post("scenario=refused", "application/x-www-form-urlencoded")).status).toBe(415);
    expect((await post("scenario=refused", "text/plain")).status).toBe(415);
    expect((await post("{not json")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect((await fetch(`${base}/api/runs/aaaaaaaaaaaa`, { method: "DELETE" })).status).toBe(405);
    expect((await get(`/api/status?${"a".repeat(3000)}`)).status).toBe(414);
    for (const route of ["/api/runs/aaaaaaaaaaaa", "/runs/aaaaaaaaaaaa", "/runs/aaaaaaaaaaaa/report", "/runs/..%2f..%2fetc", "/api/runs/../../budget.json", "/budget.json", "/runs/"]) {
      expect((await get(route)).status, route).toBe(404);
    }
    expect((await (await get("/api/runs")).json()) as { runs: unknown[] }).toEqual({ runs: [] });
  });

  it("takes the caller's address from the last X-Forwarded-For hop only when told to trust the proxy", async () => {
    await boot({ freePerIpPerHour: 1, trustProxy: true });
    const from = (address: string): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.99, ${address}` }, body: JSON.stringify({ scenario: "refused" }) });
    expect((await from("198.51.100.1")).status).toBe(202);
    expect((await from("198.51.100.1")).status).toBe(429);
    expect((await from("198.51.100.2")).status).toBe(202);
  });

  it("a made-up X-Forwarded-For cannot change the address a caller is counted under", async () => {
    // What the proxy on this host wrote last wins; what the visitor sent (to the left of it) does not matter.
    expect(clientAddressOf("127.0.0.1", "1.2.3.4, 198.51.100.7", true)).toBe("198.51.100.7");
    expect(clientAddressOf("::ffff:127.0.0.1", ["9.9.9.9", "198.51.100.7"], true)).toBe("198.51.100.7");
    expect(clientAddressOf("::1", "2001:db8::1", true)).toBe("2001:db8::1");
    // A connection that does not come from this host is never believed, whatever it says.
    expect(clientAddressOf("203.0.113.5", "198.51.100.7", true)).toBe("203.0.113.5");
    expect(clientAddressOf("10.0.0.8", "127.0.0.1", true)).toBe("10.0.0.8");
    // Not told to trust a proxy: the header is ignored even from loopback.
    expect(clientAddressOf("127.0.0.1", "198.51.100.7", false)).toBe("127.0.0.1");
    // A last hop that is not an address is ignored (no free text becomes a rate-limit key).
    expect(clientAddressOf("127.0.0.1", "198.51.100.7, not-an-address", true)).toBe("127.0.0.1");
    expect(clientAddressOf("127.0.0.1", "x".repeat(500), true)).toBe("127.0.0.1");
    expect(clientAddressOf("127.0.0.1", undefined, true)).toBe("127.0.0.1");
    expect(clientAddressOf(undefined, "198.51.100.7", true)).toBe("unknown");

    // Over HTTP, without the proxy setting: rotating the header does not get a second run past the limit.
    await boot({ freePerIpPerHour: 1 });
    const from = (address: string): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": address }, body: JSON.stringify({ scenario: "refused" }) });
    expect((await from("198.51.100.1")).status).toBe(202);
    expect((await from("198.51.100.2")).status).toBe(429);
    expect((await from("198.51.100.3, 198.51.100.4")).status).toBe(429);
  });

  it("one address may hold only a few event streams open at a time", async () => {
    const second = Math.floor(clock.ms / 1000);
    // The run waits for the Router's quote limit and never gets there: its stream stays open.
    writeFileSync(path.join(root, "router-usage.log"), `${second - 3} quote\n${second - 2} quote\n${second - 1} quote\n`);
    await boot({}, [], () => new Promise(() => undefined));
    const { id } = (await (await post(JSON.stringify({ scenario: "verified" }))).json()) as { id: string };
    const controllers: AbortController[] = [];
    const open = async (): Promise<number> => {
      const controller = new AbortController();
      controllers.push(controller);
      return (await fetch(`${base}/api/runs/${id}/events`, { signal: controller.signal })).status;
    };
    for (let index = 0; index < MAX_STREAMS_PER_ADDRESS; index += 1) expect(await open()).toBe(200);
    expect(await open()).toBe(503);
    // Reading the run still works, and closing a stream frees a slot.
    expect((await get(`/api/runs/${id}`)).status).toBe(200);
    controllers[0]!.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await open()).toBe(200);
    for (const controller of controllers) controller.abort();
    live.stop();
  });
});

describe("one address cannot fill the service with slow or unfinished requests", () => {
  /** Opens a connection and sends the head of a POST with a body that never arrives in full. */
  function slowPost(port: number): Promise<{ readonly socket: Socket; readonly answer: Promise<string> }> {
    return new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write("POST /api/runs HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{\"scen");
        let data = "";
        const answer = new Promise<string>((done) => {
          socket.on("data", (chunk) => (data += chunk.toString("utf8")));
          socket.on("close", () => done(data));
          socket.on("error", () => done(data));
        });
        resolve({ socket, answer });
      });
    });
  }

  it("a body that trickles in is cut off after a short deadline with 408, long before the general request timeout", async () => {
    await boot();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const config = testConfig(root);
    server = createLiveServer({ config, service: live, guard: outputGuard([]), publicDir, bodyDeadlineMs: 300 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const started = Date.now();
    const { answer } = await slowPost(port);
    const text = await answer;
    expect(text).toContain("HTTP/1.1 408");
    expect(text).toContain("body_too_slow");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(fake.trace.names).toEqual([]);
  });

  it("only a few requests of one address may be in progress at once; the next one is answered 429 at once and other addresses are not affected", async () => {
    await boot({ trustProxy: true });
    const port = (server.address() as AddressInfo).port;
    const held = [];
    for (let index = 0; index < MAX_REQUESTS_PER_ADDRESS; index += 1) held.push(await slowPost(port));
    // The next request from the same (loopback) address is refused before its body is waited for.
    const refused = await slowPost(port);
    const text = await refused.answer;
    expect(text).toContain("HTTP/1.1 429");
    expect(text).toContain("too_many_requests");
    // Another address, as the proxy would report it, is served.
    expect((await get("/api/status", { "x-forwarded-for": "198.51.100.77" })).status).toBe(200);
    for (const { socket } of held) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await get("/api/status")).status).toBe(200);
  });
});

describe("the output guard", () => {
  it("withholds a response that contains a forbidden value instead of sending it", async () => {
    await boot({}, ["refused before any payment"]);
    const guide = await get("/llms.txt");
    expect(guide.status).toBe(500);
    expect(await guide.json()).toEqual({ error: "withheld", detail: "The service withheld this response." });
    expect((await get("/healthz")).status).toBe(200);
  });

  it("is built from the values of the secret variables and the local paths, and ignores values too short to be secrets", () => {
    const values = forbiddenValuesOf({ SUBETHA_ROUTER_TOKEN: "token-canary-123", SUBETHA_PAYER_PRIVATE_KEY: `0x${"ab".repeat(32)}`, OTHER: "not-listed-value" }, ["SUBETHA_ROUTER_TOKEN", "SUBETHA_PAYER_PRIVATE_KEY", "MISSING"], ["/srv/live", "", "/"]);
    expect(values).toEqual(["token-canary-123", `0x${"ab".repeat(32)}`, "ab".repeat(32), "/srv/live"]);
    const guard = outputGuard([...values, "p"]);
    expect(guard.clean("a page with the letter p")).toBe(true);
    expect(guard.clean(`key ${"ab".repeat(32)}`)).toBe(false);
    expect(guard.clean("see /srv/live/runs")).toBe(false);
  });
});

describe("the real steps: what each process is given", () => {
  const dirs: RunDirs = { root: "/run", requesterHome: "/run/requester", workerHome: "/run/worker", handoffDir: "/run/handoff" };
  const env = { PATH: "/usr/bin", SUBETHA_ROUTER_DIR: "/router", SUBETHA_ROUTER_URL: "http://127.0.0.1:8510", SUBETHA_ROUTER_PRINCIPAL: "principal", SUBETHA_ROUTER_TOKEN: CANARY.principalToken, SUBETHA_PAYER_PRIVATE_KEY: CANARY.fundingKey, SUBETHA_ZKTLS_SRS_DAT: "/srs", SUBETHA_ZKTLS_DELIVERY_BIN: "/delivery", UNRELATED_SECRET: "unrelated-secret" };
  function recorded(): { calls: { args: readonly string[]; env: Record<string, string> }[]; exec: Exec } {
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    return { calls, exec: async (_file, args, options) => (calls.push({ args, env: options.env }), { code: 0, stdout: "{}" }) };
  }

  it("the worker process gets the lab variables only: no Router credential, no funding key, nothing else from the service", async () => {
    const { calls, exec } = recorded();
    await cliSteps({ repoRoot: "/repo", env, timeoutMs: 1000, exec }).work(dirs, 1, true);
    expect(calls[0]!.args.slice(2)).toEqual(["/repo/agents/worker/src/cli.ts", "work", "--call", "1", "--skip-api"]);
    expect(Object.keys(calls[0]!.env).sort()).toEqual(["AGENT_HANDOFF_DIR", "AGENT_WORKER_HOME", "HOME", "PATH", "SUBETHA_ZKTLS_DELIVERY_BIN", "SUBETHA_ZKTLS_SRS_DAT"]);
  });

  it("the call that must be refused runs with no funding key, placeholder credentials and an unreachable Router address", async () => {
    const { calls, exec } = recorded();
    const steps = cliSteps({ repoRoot: "/repo", env, timeoutMs: 1000, exec });
    await steps.planCall(dirs, "mozilla", { method: "GET", host: "evil.example.org", path: "/x" }, { offline: true });
    await steps.planCall(dirs, "mozilla");
    expect(calls[0]!.args.slice(3)).toEqual(["plan-call", "--trust", "mozilla", "--api", "GET:evil.example.org/x"]);
    expect(calls[0]!.env["SUBETHA_PAYER_PRIVATE_KEY"]).toBeUndefined();
    expect(calls[0]!.env["SUBETHA_ROUTER_URL"]).toBe("http://127.0.0.1:9");
    expect(calls[0]!.env["SUBETHA_ROUTER_TOKEN"]).toBe("offline");
    expect(JSON.stringify(calls[0]!.env)).not.toContain(CANARY.principalToken);
    expect(calls[1]!.args.slice(3)).toEqual(["plan-call", "--trust", "mozilla"]);
    expect(calls[1]!.env["SUBETHA_PAYER_PRIVATE_KEY"]).toBe(CANARY.fundingKey);
    for (const call of calls) expect(call.env["UNRELATED_SECRET"]).toBeUndefined();
  });

  it("a tool that times out takes everything it started with it, before the step returns", async () => {
    const pidFile = path.join(root, "grandchild.pid");
    // The tool starts a long-lived child of its own (as the worker starts the native prover) and then hangs.
    const script = `const { spawn } = require("node:child_process"); const child = spawn("sleep", ["300"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
    const started = Date.now();
    const result = await nodeExec(process.execPath, ["-e", script], { cwd: root, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, timeoutMs: 600, killGraceMs: 300 });
    expect(result).toEqual({ code: 124, stdout: "" });
    expect(Date.now() - started).toBeLessThan(5000);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(grandchild).toBeGreaterThan(1);
    // Signal 0 only asks whether the process exists.
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  it("a tool that exits normally but leaves a child behind does not leave it running, and its output is kept", async () => {
    const pidFile = path.join(root, "left-behind.pid");
    const script = `const { spawn } = require("node:child_process"); const child = spawn("sleep", ["300"], { stdio: "ignore" }); child.unref(); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); console.log(JSON.stringify({ ok: true }));`;
    const result = await nodeExec(process.execPath, ["-e", script], { cwd: root, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, timeoutMs: 10_000, killGraceMs: 300 });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
  });

  it("in an ordinary step, and in a timeout the supervisor handles itself, the service signals no process group", async () => {
    const signalled: string[] = [];
    const spy = (pgid: number, signal: NodeJS.Signals): void => {
      signalled.push(signal);
      process.kill(-pgid, signal);
    };
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
    expect((await nodeExec(process.execPath, ["-e", "console.log('{}')"], { cwd: root, env, timeoutMs: 10_000, signalGroup: spy })).code).toBe(0);
    expect((await nodeExec(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: root, env, timeoutMs: 300, killGraceMs: 200, signalGroup: spy })).code).toBe(124);
    // Nothing was sent from here: the group's own leader stopped it, and after its exit nobody signals its id.
    expect(signalled).toEqual([]);
  });

  it("a supervisor that does not stop is killed by the backstop while it is still there; if even that cannot be confirmed, the step ends and the caller is told", async () => {
    const pidFile = path.join(root, "stuck.pid");
    // Stands in for a supervisor that never finishes its cleanup.
    const stuck = path.join(root, "stuck-supervisor.mjs");
    writeFileSync(stuck, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
    let failures = 0;
    // 1. The backstop works: SIGKILL to the group, the supervisor is gone, no failure is reported.
    const started = Date.now();
    const killed = await nodeExec("unused", [], { cwd: root, env, timeoutMs: 200, killGraceMs: 100, cleanupLimitMs: 2000, supervisor: stuck, onCleanupFailure: () => void (failures += 1) });
    expect(killed).toEqual({ code: 1, stdout: "" });
    expect(failures).toBe(0);
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
    // 2. The signal has no effect (as with processes this service cannot stop): the wait is bounded, the step
    //    ends as failed, and the caller is told so that it can stop the service.
    const unstoppable = await nodeExec("unused", [], { cwd: root, env, timeoutMs: 200, killGraceMs: 100, cleanupLimitMs: 300, supervisor: stuck, signalGroup: () => undefined, onCleanupFailure: () => void (failures += 1) });
    expect(unstoppable).toEqual({ code: 124, stdout: "" });
    expect(failures).toBe(1);
    expect(Date.now() - started).toBeLessThan(15_000);
    // The stand-in is still alive (that is the point); the test removes it by its exact id.
    const left = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(left, 0)).not.toThrow();
    process.kill(left, "SIGKILL");
  });

  it("a supervisor that is killed while its tool lives has confirmed nothing: the step fails and the caller is told", async () => {
    const pidFile = path.join(root, "survivor.pids");
    // The tool notes its own id and its supervisor's, ignores SIGTERM and stays.
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + process.ppid); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
    let failures = 0;
    const running = nodeExec(process.execPath, ["-e", script], { cwd: root, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, timeoutMs: 20_000, killGraceMs: 300, onCleanupFailure: () => void (failures += 1) });
    for (let waited = 0; waited < 5000 && !existsSync(pidFile); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    const [tool, supervisor] = readFileSync(pidFile, "utf8").split(" ").map(Number) as [number, number];
    // Something outside kills the supervisor alone (as an out-of-memory kill would).
    process.kill(supervisor, "SIGKILL");
    const result = await running;
    try {
      expect(result).toEqual({ code: 124, stdout: "" });
      expect(failures).toBe(1);
      // The point: the tool is still alive, and the service did not pretend otherwise.
      expect(() => process.kill(tool, 0)).not.toThrow();
    } finally {
      process.kill(tool, "SIGKILL");
    }
  });

  it("an ordinary step, a timed-out step and a step with a leftover child all end with the supervisor's acknowledgement, not as cleanup failures", async () => {
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
    let failures = 0;
    const onCleanupFailure = (): void => void (failures += 1);
    expect((await nodeExec(process.execPath, ["-e", "console.log('{}')"], { cwd: root, env, timeoutMs: 10_000, onCleanupFailure })).code).toBe(0);
    expect((await nodeExec(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { cwd: root, env, timeoutMs: 300, killGraceMs: 200, onCleanupFailure })).code).toBe(124);
    expect((await nodeExec(process.execPath, ["-e", "require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' }).unref(); console.log('{}')"], { cwd: root, env, timeoutMs: 10_000, killGraceMs: 200, onCleanupFailure })).code).toBe(0);
    expect((await nodeExec(path.join(root, "no-such-program"), [], { cwd: root, env, timeoutMs: 10_000, onCleanupFailure })).code).not.toBe(0);
    expect(failures).toBe(0);
  });

  it("the step runner passes the cleanup-failure callback to every tool it starts", async () => {
    const seen: boolean[] = [];
    const steps = cliSteps({ repoRoot: "/repo", env, timeoutMs: 1000, onCleanupFailure: () => undefined, exec: async (_file, _args, options) => (seen.push(typeof options.onCleanupFailure === "function"), { code: 0, stdout: "{}" }) });
    await steps.ledger(dirs);
    await steps.work(dirs, 1, false);
    expect(seen).toEqual([true, true]);
  });

  it("a tool's exit status and output are reported as they are, and a missing program is a failed step", async () => {
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
    expect(await nodeExec(process.execPath, ["-e", "console.log('{\"a\":1}'); process.exit(3)"], { cwd: root, env, timeoutMs: 10_000 })).toEqual({ code: 3, stdout: '{"a":1}\n' });
    expect((await nodeExec(path.join(root, "no-such-program"), [], { cwd: root, env, timeoutMs: 10_000 })).code).not.toBe(0);
  });

  it("a tool that prints no JSON, or exits non-zero, is a failed step without a value", async () => {
    const steps = cliSteps({ repoRoot: "/repo", env, timeoutMs: 1000, exec: async () => ({ code: 1, stdout: "Traceback in /srv/app/secret" }) });
    expect(await steps.ledger(dirs)).toEqual({ ok: false });
  });
});

describe("configuration", () => {
  it("has safe defaults, reads the caps, and refuses malformed values", () => {
    const config = configOf({}, "/repo");
    expect(config).toMatchObject({ host: "127.0.0.1", port: 8600, disabled: false, trustProxy: false, trust: "mozilla", dailyBudget: 600_000n, lifetimeBudget: 3_000_000n, dataDir: "/repo/runtime/live" });
    expect(configOf({ LIVE_DISABLED: "1", LIVE_DAILY_BUDGET_ATOMIC: "50000", LIVE_PUBLIC_ORIGIN: "https://demo.example.org" }, "/repo")).toMatchObject({ disabled: true, dailyBudget: 50_000n, publicOrigin: "https://demo.example.org" });
    expect(() => configOf({ LIVE_DAILY_BUDGET_ATOMIC: "1e6" }, "/repo")).toThrow(ConfigError);
    expect(() => configOf({ LIVE_PORT: "99999" }, "/repo")).toThrow(ConfigError);
    expect(() => configOf({ LIVE_PUBLIC_ORIGIN: "https://demo.example.org/path" }, "/repo")).toThrow(ConfigError);
    expect(() => configOf({ LIVE_TRUST: "anything" }, "/repo")).toThrow(ConfigError);
    // Behind a proxy the service must not also be reachable directly.
    expect(() => configOf({ LIVE_TRUST_PROXY: "1", LIVE_HOST: "0.0.0.0" }, "/repo")).toThrow(ConfigError);
    expect(configOf({ LIVE_TRUST_PROXY: "1" }, "/repo")).toMatchObject({ trustProxy: true, host: "127.0.0.1" });
    // The pacing notes are the service's own file under its data directory; the launcher's variable does not move it.
    expect(configOf({ LIVE_DATA_DIR: "/data", DEMO_USAGE_FILE: "/shared/router-usage.log" }, "/repo").usageFile).toBe("/data/router-usage.log");
    expect(configOf({ LIVE_USAGE_FILE: "/own/usage.log" }, "/repo").usageFile).toBe("/own/usage.log");
    expect(configOf({}, "/repo").ambiguousLimit).toBe(3);
    expect(configOf({ LIVE_AMBIGUOUS_LIMIT: "0" }, "/repo").ambiguousLimit).toBe(1);
    // The stop deadline covers the steps a run can still have in front of it once it may have paid.
    expect(shutdownLimitMs({ stepTimeoutMs: 150_000 })).toBe(5 * 160_000 + 10_000);
    expect(shutdownLimitMs(configOf({ LIVE_STEP_TIMEOUT_SECONDS: "60" }, "/repo"))).toBe(360_000);
  });

  it("offers exactly two APIs, each with a cap that covers its price", () => {
    const apis = apisOf({ LIVE_PROFILE_HELLO: "other-profile" });
    expect(apis.map((api) => [api.key, api.profileId])).toEqual([["eth-snapshot", "priv-a-x402-get"], ["hello", "other-profile"]]);
    for (const api of apis) expect(BigInt(api.perCallMax)).toBeGreaterThan(BigInt(api.upstreamMax));
  });
});

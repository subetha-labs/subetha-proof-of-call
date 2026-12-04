/**
 * The live demo over HTTP, with the test doubles behind the steps: the page, the guides, starting and reading runs
 * the way a browser, curl or an assistant's fetch tool would, the event stream, the request limits, the security
 * headers and the output guard. Also the environments the real steps give to the requester and the worker.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apisOf, ConfigError, configOf } from "../live/src/config.js";
import { llmsTxt } from "../live/src/guide.js";
import { forbiddenValuesOf, outputGuard } from "../live/src/guard.js";
import { createLiveServer } from "../live/src/server.js";
import { LiveService } from "../live/src/service.js";
import { cliSteps, type Exec, type RunDirs } from "../live/src/steps.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock } from "./live-doubles.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "live", "public");
let root: string;
let clock: Clock;
let server: Server;
let base: string;
let live: LiveService;

async function boot(overrides: Parameters<typeof testConfig>[1] = {}, forbidden: readonly string[] = []): Promise<void> {
  const fake = doubles(clock);
  const config = testConfig(root, overrides);
  live = new LiveService({ config, steps: fake.steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) });
  server = createLiveServer({ config, service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, ...forbidden]), publicDir });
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
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
});
afterEach(async () => {
  await live?.idle();
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  rmSync(root, { recursive: true, force: true });
});

describe("pages and guides", () => {
  it("serves the page, its script and style, the plain-text guide and the JSON guide with the security headers", async () => {
    await boot();
    const page = await get("/");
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
    expect(guide).toContain(`curl -s '${base}/api/start?scenario=verified&api=eth-snapshot&confirm=yes'`);
    expect(llmsTxt(testConfig(root))).toContain("curl -s '<this site>/api/start?");
    expect(guide).toContain("GET https://api.example.com/v1/price");
    const doc = (await (await get("/api")).json()) as { scenarios: Record<string, string>; apis: { key: string }[]; whatVerifiedMeans: string };
    expect(Object.keys(doc.scenarios)).toEqual(["refused", "verified", "skipped-api"]);
    expect(doc.apis.map((api) => api.key)).toEqual(["eth-snapshot", "hello"]);
    expect(doc.whatVerifiedMeans).toContain("witnessed");
    expect(await (await get("/healthz")).json()).toEqual({ ok: true });
    expect(await (await get("/robots.txt")).text()).toContain("Disallow: /api/start");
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

  it("GET /api/start works for a tool that can only fetch a URL, needs confirm=yes, and is refused when another site caused it", async () => {
    await boot();
    expect((await get("/api/start?scenario=refused&api=eth-snapshot")).status).toBe(400);
    const cross = await get("/api/start?scenario=refused&confirm=yes", { "sec-fetch-site": "cross-site" });
    expect(cross.status).toBe(403);
    const started = await get("/api/start?scenario=refused&api=eth-snapshot&askHost=api.example.org&askPath=/v1/price&confirm=yes");
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    const done = await finished(id);
    expect(done.run.result).toMatchObject({ outcome: "refused_before_payment", reason: "api_not_allowed", paid: false });
    expect(done.run.askedApi).toEqual({ method: "GET", host: "api.example.org", path: "/v1/price" });
    expect(done.checkItYourself).toContain("No transaction exists");
    expect((await get("/api/runs")).status).toBe(200);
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
    await boot({ perIpPerHour: 1, dailyBudget: 5_000n });
    const budget = await post(JSON.stringify({ scenario: "verified" }));
    expect(budget.status).toBe(503);
    expect(((await budget.json()) as { error: string }).error).toBe("budget_exhausted_today");
    expect((await post(JSON.stringify({ scenario: "refused" }))).status).toBe(202);
    const limited = await post(JSON.stringify({ scenario: "refused" }));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(3500);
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
    await boot({ perIpPerHour: 1, trustProxy: true });
    const from = (address: string): Promise<Response> => fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.99, ${address}` }, body: JSON.stringify({ scenario: "refused" }) });
    expect((await from("198.51.100.1")).status).toBe(202);
    expect((await from("198.51.100.1")).status).toBe(429);
    expect((await from("198.51.100.2")).status).toBe(202);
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
  });

  it("offers exactly two APIs, each with a cap that covers its price", () => {
    const apis = apisOf({ LIVE_PROFILE_HELLO: "other-profile" });
    expect(apis.map((api) => [api.key, api.profileId])).toEqual([["eth-snapshot", "priv-a-x402-get"], ["hello", "other-profile"]]);
    for (const api of apis) expect(BigInt(api.perCallMax)).toBeGreaterThan(BigInt(api.upstreamMax));
  });
});

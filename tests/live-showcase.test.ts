/**
 * The presentation as served: the showcase is the front page, the run form lives at /run, the pinned records are
 * served read-only, and every page speaks the same visual language (three marks with fixed meanings, no green).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { markAnswer, RECORDED_BANNER, renderTaskReport } from "../agents/requester/src/task-report.js";
import { decideTaskVerdict, tokenAt } from "../agents/requester/src/task-verdict.js";
import { escapeHtml, STYLE } from "../agents/requester/src/report.js";
import { outputGuard } from "../live/src/guard.js";
import { AGENT_PROMPT, AGENT_ROLE, agentParts, apiDoc, CHATGPT_NOTE, llmsTxt, PINNED, WITNESS_CLAIM } from "../live/src/guide.js";
import { initializeBudget } from "../live/src/limits.js";
import { createLiveServer, loadPinnedRecords, localOriginOf, SHOWCASE_BODY_FILE, SHOWCASE_LINKS, showcaseBodyServed, withoutAgentParts } from "../live/src/server.js";
import { LiveService, RECENT_PAID_RUNS } from "../live/src/service.js";
import type { ShowcaseRecord } from "../showcase/tools/record.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock } from "./live-doubles.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(repo, "live", "public");
let root: string;
let clock: Clock;
let server: Server;
let base: string;
let live: LiveService;

let fake: ReturnType<typeof doubles>;
async function boot(overrides: Parameters<typeof testConfig>[1] = {}, showcaseDir?: string, forbidden: readonly string[] = [], advertiseAgentTasks: boolean | "as-in-service" = true): Promise<void> {
  fake = doubles(clock);
  const config = testConfig(root, overrides);
  live = new LiveService({ config, steps: fake.steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) });
  server = createLiveServer({ config, service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, ...forbidden]), publicDir, ...(showcaseDir === undefined ? {} : { showcaseDir }), ...(advertiseAgentTasks === "as-in-service" ? {} : { advertiseAgentTasks }) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-showcase-"));
  initializeBudget(root, Date.UTC(2026, 11, 4, 12, 0, 5));
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
});
afterEach(async () => {
  await live?.idle();
  if (server?.listening === true) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  rmSync(root, { recursive: true, force: true });
});

/** Greens of the usual pass/OK kind: a colour whose green channel clearly leads. */
function greens(css: string): string[] {
  const out: string[] = [];
  for (const match of css.matchAll(/#([0-9a-f]{6})\b/gi)) {
    const [r, g, b] = [0, 2, 4].map((at) => parseInt(match[1]!.slice(at, at + 2), 16)) as [number, number, number];
    if (g > r + 40 && g > b + 40) out.push(match[0]);
  }
  // The colour by name, outside comments (the style sheets say in a comment that green is not used).
  if (/\bgreen\b/i.test(css.replace(/\/\*[\s\S]*?\*\//g, ""))) out.push("green");
  return out;
}

describe("routes of the presentation", () => {
  it("the front page is the showcase, with the served record paths, the run link and the MCP origin", async () => {
    await boot();
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain("Your agent says it checked.");
    expect(html).toContain("Receipts for paid API calls.");
    expect(html).toContain("Reveal the evidence");
    expect(html).toContain("Same answer. Different evidence.");
    expect(html).toContain("Call verification trusts the Router as witness and, in proxy mode, the Router-to-provider network path. Answer correctness is not checked.");
    expect(html).not.toContain(SHOWCASE_BODY_FILE);
    expect(html).toContain('data-report-base="/showcase/" data-report-suffix="/report" data-fresh-run-href="/run"');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    for (const [route, type] of [["/showcase.css", "text/css"], ["/showcase.js", "javascript"], ["/showcase-data.js", "javascript"]] as const) {
      const asset = await get(route);
      expect([route, asset.status]).toEqual([route, 200]);
      expect(asset.headers.get("content-type")).toContain(type);
    }
    // The page's own script links to the records with the served suffix, and to nothing outside the service.
    const script = readFileSync(path.join(publicDir, "showcase.js"), "utf8");
    expect(script).toContain('getAttribute("data-report-suffix")');
  });

  it("the page carries the tested prompt for a connected agent, word for word, and marks other clients as untested", async () => {
    await boot();
    const html = await (await get("/")).text();
    expect(html).toContain(AGENT_PROMPT.replace(/"/g, '"'));
    expect(html).toContain("If a call is pending, poll task_status; do not run shell commands.");
    expect(html).toContain("Not tested by us.");
    expect(showcaseBodyServed("https://demo.example.org")).toContain('data-mcp-origin="https://demo.example.org"');
    // An origin that is not a plain origin is not written into the page: the script then uses the address it was loaded from.
    expect(showcaseBodyServed('https://x" onload="alert(1)')).toContain('data-mcp-origin=""');
    expect(showcaseBodyServed(undefined)).toContain('data-mcp-origin=""');
  });

  it("the run form lives at /run, still offers the three scenarios, and links back to the front page", async () => {
    await boot();
    const page = await get("/run");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Run a fresh API call");
    for (const scenario of ["verified", "skipped-api", "refused"]) expect(html).toContain(`name="scenario" value="${scenario}"`);
    expect(html).toContain('<a href="/">SubEtha Proof of Call</a>');
    expect(html).toContain('href="/#try"');
    expect(html).toContain("Receipts for paid API calls.");
    // The three scenarios still run from here: the page posts to the same endpoint as before.
    expect(readFileSync(path.join(publicDir, "app.js"), "utf8")).toContain('fetch("/api/runs", { method: "POST"');
    for (const scenario of ["refused", "verified", "skipped-api"]) {
      const started = await fetch(`${base}/api/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario, api: "eth-snapshot" }) });
      expect([scenario, started.status]).toEqual([scenario, 202]);
      await live.idle();
    }
    const runs = ((await (await get("/api/runs")).json()) as { runs: { id: string; outcome: string }[] }).runs;
    expect(runs.map((run) => run.outcome).sort()).toEqual(["not_verified", "refused_before_payment", "verified"]);
    // A run's page is the run page (not the showcase), with its result for a reader without JavaScript.
    const runPage = await (await get(`/runs/${runs[0]!.id}`)).text();
    expect(runPage).toContain("Run a fresh API call");
    expect(runPage).toContain(`<h2>Run ${runs[0]!.id}</h2>`);
  });
});

describe("pinned records", () => {
  it("are listed, and served as JSON and as report pages under their slug", async () => {
    await boot();
    const list = (await (await get("/showcase")).json()) as { records: { slug: string; record: string; report: string }[] };
    expect(list.records.map((entry) => entry.slug)).toEqual(Object.values(PINNED).slice().sort());
    for (const entry of list.records) {
      const json = await get(entry.record);
      expect([entry.slug, json.status]).toEqual([entry.slug, 200]);
      expect(json.headers.get("content-type")).toContain("application/json");
      expect(((await json.json()) as ShowcaseRecord).slug).toBe(entry.slug);
      const report = await get(entry.report);
      expect(report.status).toBe(200);
      expect(report.headers.get("content-type")).toContain("text/html");
      // A report page: one inline style sheet, no script allowed at all.
      expect(report.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      expect(report.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await report.text()).toBe(readFileSync(path.join(repo, "showcase", entry.slug, "report.html"), "utf8"));
      // The file name the page uses when opened from disk works too.
      expect((await get(`${entry.report}.html`)).status).toBe(200);
    }
  });

  it("a request can only name a loaded record: no path reaches the file system", async () => {
    const dir = path.join(root, "pinned");
    mkdirSync(path.join(dir, "good-one"), { recursive: true });
    writeFileSync(path.join(dir, "good-one", "record.json"), JSON.stringify({ slug: "good-one" }));
    writeFileSync(path.join(dir, "good-one", "report.html"), "<!doctype html><title>ok</title>");
    // Not records: a wrong slug inside, a missing report, a name that is not a slug.
    mkdirSync(path.join(dir, "liar-slug"), { recursive: true });
    writeFileSync(path.join(dir, "liar-slug", "record.json"), JSON.stringify({ slug: "something-else" }));
    writeFileSync(path.join(dir, "liar-slug", "report.html"), "x");
    mkdirSync(path.join(dir, "no-report"), { recursive: true });
    writeFileSync(path.join(dir, "no-report", "record.json"), JSON.stringify({ slug: "no-report" }));
    mkdirSync(path.join(dir, "Bad_Name"), { recursive: true });
    writeFileSync(path.join(root, "secret.txt"), "outside");
    expect([...loadPinnedRecords(dir).keys()]).toEqual(["good-one"]);
    expect([...loadPinnedRecords(path.join(root, "does-not-exist")).keys()]).toEqual([]);
    await boot({}, dir);
    expect((await get("/showcase/good-one")).status).toBe(200);
    for (const route of ["/showcase/liar-slug", "/showcase/no-report", "/showcase/Bad_Name", "/showcase/..%2Fsecret.txt", "/showcase/good-one/..%2F..%2Fsecret.txt", "/showcase/good-one/report/extra", "/showcase/good-one%2Freport", "/showcase/%2e%2e/secret.txt", "/showcase/tools"]) {
      const answer = await get(route);
      expect([route, answer.status]).toEqual([route, 404]);
      expect(await answer.text()).not.toContain("outside");
    }
    // Reading only: nothing but GET and HEAD.
    expect((await fetch(`${base}/showcase/good-one`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(405);
  });
});

describe("one visual language, and no green", () => {
  it("no style sheet the service sends, and no report style, uses a green", async () => {
    await boot();
    for (const route of ["/showcase.css", "/style.css"]) expect([route, greens(await (await get(route)).text())]).toEqual([route, []]);
    expect(greens(STYLE)).toEqual([]);
    for (const slug of Object.values(PINNED)) expect([slug, greens(readFileSync(path.join(repo, "showcase", slug, "report.html"), "utf8"))]).toEqual([slug, []]);
    expect(greens(readFileSync(path.join(repo, "evidence", "report-testnet-full-20261204.html"), "utf8"))).toEqual([]);
    expect(greens("a{color:#1f7a3d}")).toEqual(["#1f7a3d"]);
  });

  it("the three marks have fixed texts on every page, and none of the pages calls an answer right", async () => {
    await boot();
    const front = await (await get("/")).text();
    for (const text of ["Call verified", "Quote matched", "Not checked"]) expect(front).toContain(text);
    const app = await (await get("/app.js")).text();
    for (const text of ["CALL VERIFIED", "CALL NOT VERIFIED", "PAYMENT RECORDED", "REFUSED BEFORE PAYMENT"]) expect(app).toContain(text);
    expect(app).toContain("It does not say the worker's report is right.");
    const verified = readFileSync(path.join(repo, "showcase", PINNED.pairVerified, "report.html"), "utf8");
    const noProof = readFileSync(path.join(repo, "showcase", PINNED.pairNoProof, "report.html"), "utf8");
    expect(verified).toContain("CALL VERIFIED");
    expect(verified).toContain("QUOTE MATCHED");
    expect(verified).toContain("PAYMENT RECORDED");
    expect(noProof).toContain("CALL NOT VERIFIED");
    expect(noProof).toContain("PAYMENT RECORDED");
    expect(noProof).toContain("QUOTE NOT MATCHED");
    for (const html of [verified, noProof]) expect(html).toContain("Sentence meaning and reasoning not checked.");
    const single = readFileSync(path.join(repo, "evidence", "report-testnet-full-20261204.html"), "utf8");
    for (const text of ["CALL VERIFIED", "CALL NOT VERIFIED", "REFUSED BEFORE PAYMENT", "Receipts for paid API calls."]) expect(single).toContain(text);
    const all = `${front}\n${app}\n${verified}\n${noProof}\n${single}\n${await (await get("/run")).text()}`.toLowerCase();
    for (const phrase of ["answer is correct", "the answer is true", "proves the answer", "liar", "lying", "trustless"]) expect([phrase, all.includes(phrase)]).toEqual([phrase, false]);
  });
});

describe("the task report: the answer and its evidence first", () => {
  const record = JSON.parse(readFileSync(path.join(repo, "showcase", PINNED.inspect, "record.json"), "utf8")) as ShowcaseRecord;
  const html = renderTaskReport({ mandate: record.mandate, verdict: record.verdict, instruction: record.instruction, trace: record.trace, annotations: (record.annotations ?? []).map((note) => ({ claimIndex: note.claimIndex, text: note.text })) });

  it("orders the page: answer and quotes, then the paid calls from the ledger, then the mandate", () => {
    const at = (text: string): number => {
      const index = html.indexOf(text);
      expect([text, index >= 0]).toEqual([text, true]);
      return index;
    };
    const order = [at("The answer, and which of its quotes matched"), at("Not checked:"), at('<p class="answer">'), at("Each submitted quote, and where it was found"), at("API calls the requester paid for"), at("<h2>Budget</h2>"), at("<h2>The mandate</h2>"), at("What this proves")];
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(html).not.toMatch(/<script|<link|<img| on[a-z]+=/);
  });

  it("marks each matched quote inside the answer as a link to its own block, and underlines sentences without one", () => {
    const answer = /<p class="answer">([\s\S]*?)<\/p>/.exec(html)![1]!;
    const matched = record.verdict.claims.filter((claim) => claim.status === "backed");
    expect(matched.length).toBeGreaterThan(1);
    record.verdict.claims.forEach((claim, index) => {
      if (claim.status !== "backed") return;
      expect(answer).toContain(`<a class="q" href="#claim-${index + 1}">${claim.quote}</a>`);
      expect(html).toContain(`id="claim-${index + 1}"`);
    });
    expect((answer.match(/class="q"/g) ?? []).length).toBe(matched.length);
    expect(record.verdict.uncheckedSentences.length).toBeGreaterThan(0);
    for (const sentence of record.verdict.uncheckedSentences) expect(answer).toContain(`<span class="unq">${sentence}</span>`);
  });

  it("each quote's block says where it was found, what the call cost, and that meaning is not checked; the demonstrator's note is labelled", () => {
    const block = (number: number): string => new RegExp(`<section class="claim[^"]*" id="claim-${number}">([\\s\\S]*?)</section>`).exec(html)![1]!;
    const first = block(1);
    expect(first).toContain("QUOTE MATCHED");
    expect(first).toContain("CALL VERIFIED");
    expect(first).toContain("NOT CHECKED");
    expect(first).toContain("Sentence meaning and reasoning not checked.");
    expect(first).toContain(`<code>${record.verdict.claims[0]!.where[0]}</code>`);
    expect(first).toContain("Recorded cost of call 1");
    expect(first).toContain("(the whole call, not this value)");
    expect(first).toContain(`https://sepolia.basescan.org/tx/${record.verdict.calls[0]!.inboundTxRef}`);
    const flagged = record.annotations![0]!;
    const noted = block(flagged.claimIndex + 1);
    expect(noted).toContain("Note from the demonstration");
    expect(noted).toContain("false on purpose");
    expect(noted).toContain("QUOTE MATCHED");
    expect(block(1)).not.toContain("Note from the demonstration");
  });

  it("marks a quote only where it stands as a whole value, once, and escapes everything around it", () => {
    const verdict = { ...record.verdict, answer: { present: true, text: 'Price 11550.7 then 1550.7 & <b>1550.7</b>. Unquoted "one".' }, claims: [{ ...record.verdict.claims[0]!, quote: "1550.7" }], uncheckedSentences: ['Unquoted "one".'] };
    const marked = markAnswer(verdict.answer.text, verdict);
    expect(marked).toBe('Price 11550.7 then <a class="q" href="#claim-1">1550.7</a> &amp; &lt;b&gt;1550.7&lt;/b&gt;. <span class="unq">Unquoted &quot;one&quot;.</span>');
  });
});

describe("the guides start with the story and name the records and the experiments", () => {
  it("/llms.txt and /api", async () => {
    await boot();
    const guide = await (await get("/llms.txt")).text();
    const story = guide.indexOf("## The 30-second story");
    expect(story).toBeGreaterThan(0);
    expect(story).toBeLessThan(guide.indexOf("## How to run one"));
    expect(guide.startsWith("# SubEtha Proof of Call: receipts for paid API calls\n\nYour agent says it checked. Did it?")).toBe(true);
    for (const slug of Object.values(PINNED)) expect(guide).toContain(slug);
    expect(guide).toContain(`/showcase/${PINNED.pairVerified}/report`);
    expect(guide).toContain("## Test the boundaries");
    expect(guide).toContain("This one succeeds on purpose.");
    expect(guide).toContain(AGENT_PROMPT);
    expect(guide).not.toMatch(/honest worker|liar/i);
    const api = (await (await get("/api")).json()) as ReturnType<typeof apiDoc> & { story: string[]; recordedExamples: Record<string, unknown>; testTheBoundaries: unknown[]; bringYourOwnAgent: { testedPrompt: string } };
    expect(api.story).toHaveLength(4);
    expect(api.testTheBoundaries).toHaveLength(3);
    expect(api.bringYourOwnAgent.testedPrompt).toBe(AGENT_PROMPT);
    // Every record the guides name is one the service really serves.
    for (const slug of Object.values(PINNED)) expect([slug, (await get(`/showcase/${slug}/report`)).status]).toEqual([slug, 200]);
    expect(llmsTxt(testConfig(root), "http://127.0.0.1:1")).toContain("http://127.0.0.1:1/showcase/");
  });
});

describe("a service without agent tasks does not offer them", () => {
  it("no page and no guide names the MCP endpoint or 'Connect your agent' when the service has no agent tasks", async () => {
    // As main.ts builds the server with LIVE_AGENT_TASKS=0: no `tasks`, and nothing said about advertising.
    await boot({}, undefined, [], "as-in-service");
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    const front = await (await get("/")).text();
    const run = await (await get("/run")).text();
    const guide = await (await get("/llms.txt")).text();
    const api = JSON.stringify(await (await get("/api")).json());
    for (const [name, text] of [["front", front], ["run", run], ["guide", guide], ["api", api]] as const) {
      for (const phrase of ["/mcp", "claude mcp add", "Connect your agent", "Bring your own agent", "bringYourOwnAgent", "call_paid_api", "start_task", "proof-of-call tools"]) expect([name, phrase, text.includes(phrase)]).toEqual([name, phrase, false]);
    }
    // What does not depend on agent tasks is still there: the recorded pair, the fresh run, the free boundary test.
    expect(front).toContain("Reveal the evidence");
    expect(front).toContain('href="/run"');
    expect(guide).toContain("## The 30-second story");
    expect(guide).toContain("(Connecting your own agent is switched off on this service.)");
    expect(guide).toContain("## Test the boundaries");
    expect(guide).toContain('"askHost":"api.coingecko.com"');
    expect(guide).toContain("Per address: 100 paid runs an hour");
    expect(guide).not.toMatch(/\[\[\/?(no)?agent\]\]/);
    expect((JSON.parse(api) as { testTheBoundaries: unknown[]; timing: Record<string, unknown> }).testTheBoundaries).toHaveLength(1);
    expect((JSON.parse(api) as { timing: Record<string, unknown> }).timing).not.toHaveProperty("agentTask");
  });

  it("with agent tasks, the same pages and guides do offer them, and no marker is left in the text", async () => {
    await boot();
    const guide = await (await get("/llms.txt")).text();
    expect(guide).toContain("## Bring your own agent (MCP)");
    expect(guide).toContain("Per address: 100 paid runs or agent tasks an hour");
    expect(guide).not.toMatch(/\[\[\/?(no)?agent\]\]/);
    expect(guide).not.toContain("switched off on this service");
    expect(await (await get("/")).text()).toContain("Connect your agent");
    expect(agentParts("a\n[[agent]]\nx\n[[/agent]]\n[[noagent]]\ny\n[[/noagent]]\nb\n", true)).toBe("a\nx\nb\n");
    expect(agentParts("a\n[[agent]]\nx\n[[/agent]]\n[[noagent]]\ny\n[[/noagent]]\nb\n", false)).toBe("a\ny\nb\n");
    expect(withoutAgentParts("a<!--agent:start-->x<!--agent:end-->b<!--agent:start-->y\n<!--agent:end-->c")).toBe("abc");
  });

  it("says honestly which clients were tried", async () => {
    await boot();
    const guide = await (await get("/llms.txt")).text();
    expect(CHATGPT_NOTE).toBe("Not tested. On the account we looked at, Settings showed no way to add a custom MCP server; it likely needs developer mode.");
    expect(guide).toContain(CHATGPT_NOTE);
    expect(guide).toContain("Steps as in Anthropic's help article; not run by us.");
    const run = await (await get("/run")).text();
    expect(run).toContain("it likely needs developer mode");
    expect(run).toContain("not run by us");
    expect(await (await get("/")).text()).toContain("it likely needs developer mode");
  });
});

describe("the measured duration follows the host as it is now", () => {
  it("is the median of the last few verified runs only: older, slower runs drop out", async () => {
    await boot();
    expect(RECENT_PAID_RUNS).toBe(5);
    expect(live.typicalPaidSeconds()).toBeUndefined();
    for (let index = 0; index < 8; index += 1) live.notePaidDuration(72_000);
    expect(live.typicalPaidSeconds()).toBe(72);
    // The host got faster: after as many fast runs as the window holds, the old figure is gone entirely.
    for (let index = 0; index < 2; index += 1) live.notePaidDuration(26_000);
    expect(live.typicalPaidSeconds()).toBe(72);
    live.notePaidDuration(26_000);
    expect(live.typicalPaidSeconds()).toBe(26);
    for (let index = 0; index < 2; index += 1) live.notePaidDuration(24_000);
    expect(live.typicalPaidSeconds()).toBe(26);
    expect(await (await get("/llms.txt")).text()).toContain("about 26 seconds on this host (the median of its last few verified runs)");
  });
});

describe("a task without any claim", () => {
  const record = JSON.parse(readFileSync(path.join(repo, "showcase", PINNED.pairVerified, "record.json"), "utf8")) as ShowcaseRecord;

  it("is 'none submitted', not 'none matched', in the verdict and in the report headline", () => {
    const call = record.verdict.calls[0]!;
    const calls = [{ callNumber: call.callNumber, api: call.api, paymentId: "pay-1", total: call.total, verified: true, unverifiedReason: null, response: Buffer.from(record.responses[0]!.text, "utf8") }];
    const answerOf = (answer: string, claims: { text: string; callNumber: number; quote: string }[]) => ({ version: "subetha-agent-answer-v1" as const, taskId: record.mandate.taskId, answer, claims });
    const none = decideTaskVerdict({ mandate: record.mandate, ledger: [], calls, answer: answerOf("ETH is fine.", []) });
    expect(none.summary.quotes).toBe("none_submitted");
    expect(none.summary.claims).toBe(0);
    const html = renderTaskReport({ mandate: record.mandate, verdict: none, instruction: "x", trace: [] });
    expect(html).toContain("The worker submitted no quote: nothing in the answer was compared with a proven API response");
    expect(html).not.toContain("None of the submitted quotes matched");
    // No answer at all is the same case: nothing was submitted.
    expect(decideTaskVerdict({ mandate: record.mandate, ledger: [], calls }).summary.quotes).toBe("none_submitted");
    // Quotes submitted and none matching stays its own case.
    const wrong = decideTaskVerdict({ mandate: record.mandate, ledger: [], calls, answer: answerOf("ETH is 9999.99.", [{ text: "ETH is 9999.99", callNumber: call.callNumber, quote: "9999.99" }]) });
    expect(wrong.summary.quotes).toBe("none_matched");
    expect(renderTaskReport({ mandate: record.mandate, verdict: wrong, instruction: "x", trace: [] })).toContain("None of the submitted quotes matched a proven API response");
  });
});

describe("a mark never covers part of a longer value (the verdict's own token rule)", () => {
  const base1 = JSON.parse(readFileSync(path.join(repo, "showcase", PINNED.inspect, "record.json"), "utf8")) as ShowcaseRecord;
  const claim = base1.verdict.claims[0]!;
  const withAnswer = (text: string, quote: string, unchecked: string[]) => ({ ...base1.verdict, answer: { present: true, text }, claims: [{ ...claim, quote }], uncheckedSentences: unchecked });

  it("decimal continuation, sign and word boundaries: nothing partial is marked, and such a sentence keeps its not-checked underline", () => {
    for (const [text, quote] of [["ETH is at 1550.7 today.", "1550"], ["The change is -1.21 percent.", "1.21"], ["It said helloworld to me.", "hello"], ["Price 11550.7 now.", "1550.7"], ["Version 1550.75 now.", "1550.7"]] as const) {
      const marked = markAnswer(text, withAnswer(text, quote, [text]));
      expect([quote, marked.includes('class="q"')]).toEqual([quote, false]);
      expect(marked).toBe(`<span class="unq">${text}</span>`);
    }
    // A whole value is marked, also at the end of a sentence, in brackets and with its own sign.
    expect(markAnswer("ETH is at 1550.7.", withAnswer("ETH is at 1550.7.", "1550.7", []))).toBe('ETH is at <a class="q" href="#claim-1">1550.7</a>.');
    expect(markAnswer("Change (-1.21) percent", withAnswer("Change (-1.21) percent", "-1.21", []))).toBe('Change (<a class="q" href="#claim-1">-1.21</a>) percent');
    expect(markAnswer("Say hello, world", withAnswer("Say hello, world", "hello", []))).toBe('Say <a class="q" href="#claim-1">hello</a>, world');
    // The first occurrence is partial, a later one is whole: the later one is marked.
    expect(markAnswer("1550.75 and 1550.7", withAnswer("1550.75 and 1550.7", "1550.7", []))).toBe('1550.75 and <a class="q" href="#claim-1">1550.7</a>');
  });

  it("the page's script uses the same rule as the verdict, case by case", () => {
    const script = readFileSync(path.join(publicDir, "showcase.js"), "utf8");
    const source = /\/\* tokenAt:start \*\/([\s\S]*?)\/\* tokenAt:end \*\//.exec(script);
    expect(source).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const pageTokenAt = new Function(`${source![1]!}; return tokenAt;`)() as (haystack: string, needle: string, from: number) => number;
    const cases: [string, string][] = [["1550.7", "1550"], ["-1.21", "1.21"], ["helloworld", "hello"], ["x 1550.7.", "1550.7"], ["(-1.21)", "-1.21"], ["11550.7", "1550.7"], ["a1.5", "1.5"], ["1.5b", "1.5"], ["+0.17 percent", "0.17"], ["+0.17 percent", "+0.17"], ["v1.2.3", "1.2"], ["is 67.042, then", "67.042"], ["", "x"], ["abc", ""], ["1550.75 and 1550.7", "1550.7"]];
    for (const [haystack, needle] of cases) expect([haystack, needle, pageTokenAt(haystack, needle, 0)]).toEqual([haystack, needle, tokenAt(haystack, needle, 0)]);
    expect(pageTokenAt("1550.7", "1550", 0)).toBe(-1);
    expect(pageTokenAt("-1.21", "1.21", 0)).toBe(-1);
    expect(pageTokenAt("helloworld", "hello", 0)).toBe(-1);
    // The old, weaker test of the neighbours is gone from the script.
    expect(script).not.toContain("var whole = !/");
  });
});

describe("a pinned report says that it is a recording", () => {
  it("every served pinned report opens with the banner and the record's note, before the answer", async () => {
    await boot();
    for (const slug of Object.values(PINNED)) {
      const record = JSON.parse(readFileSync(path.join(repo, "showcase", slug, "record.json"), "utf8")) as ShowcaseRecord;
      const html = await (await get(`/showcase/${slug}/report`)).text();
      const when = `${record.recordedAt.slice(0, 10)} ${record.recordedAt.slice(11, 16)} UTC`;
      const banner = RECORDED_BANNER(when);
      expect(banner).toBe(`Recorded controlled demonstration · ${when} · Base Sepolia testnet · scripted worker; not live.`);
      expect([slug, html.includes(banner)]).toEqual([slug, true]);
      expect([slug, html.includes(escapeHtml(record.note))]).toEqual([slug, true]);
      expect(html.indexOf(banner)).toBeLessThan(html.indexOf("The answer, and which of its quotes matched"));
    }
    const pair = await (await get(`/showcase/${PINNED.pairNoProof}/report`)).text();
    expect(pair).toContain("word for word");
    expect(await (await get(`/showcase/${PINNED.inspect}/report`)).text()).toContain("false on purpose");
  });

  it("the note is escaped, and a report of a live task has no such banner", () => {
    const record = JSON.parse(readFileSync(path.join(repo, "showcase", PINNED.pairVerified, "record.json"), "utf8")) as ShowcaseRecord;
    const input = { mandate: record.mandate, verdict: record.verdict, instruction: record.instruction, trace: record.trace };
    const noted = renderTaskReport({ ...input, recorded: { at: record.recordedAt, note: 'A <b>note</b> & "more"' } });
    expect(noted).toContain("A &lt;b&gt;note&lt;/b&gt; &amp; &quot;more&quot;");
    expect(noted).not.toContain("<b>note</b>");
    expect(renderTaskReport(input)).not.toContain("Recorded controlled demonstration");
  });
});

describe("who executes the calls of a connected agent, and what a verified call establishes", () => {
  it("the page, the run page, the guides and the documents say it the same way", async () => {
    await boot();
    const front = await (await get("/")).text();
    const run = await (await get("/run")).text();
    const guide = await (await get("/llms.txt")).text();
    const api = JSON.stringify(await (await get("/api")).json());
    expect(AGENT_ROLE).toBe("Your agent selects APIs and submits its answer. This service approves, pays for and executes the calls on its behalf.");
    expect(WITNESS_CLAIM).toBe("The requester checks whether the named API call was witnessed; this does not establish who ran it.");
    for (const text of [front, run, guide, api]) expect(text).toContain(AGENT_ROLE);
    expect(guide).toContain(WITNESS_CLAIM);
    const docs = `${readFileSync(path.join(repo, "README.md"), "utf8")}\n${readFileSync(path.join(repo, "live", "README.md"), "utf8")}\n${readFileSync(path.join(repo, "live", "DEPLOY.md"), "utf8")}`;
    for (const text of [front, run, guide, api, docs]) {
      expect(text).not.toMatch(/really called that API|can tell whether the\s+worker/);
      expect(text).not.toMatch(/[Yy]our (own )?(model|agent) (plays|can be|be) the worker/);
    }
  });
});

describe("the page works before its script runs", () => {
  it("the served HTML itself links the run form and the recorded refusal", async () => {
    await boot();
    const html = await (await get("/")).text();
    expect(html).toContain('<a class="primary" id="fresh-link" href="/run">Run a fresh API call</a>');
    expect(html).toContain('<a id="refused-link" href="/showcase/refused-before-payment/report">');
    expect(html).not.toContain('id="fresh-link" href="./"');
    expect(html).not.toContain('id="refused-link" href="#"');
    expect(html).toContain('<a href="llms.txt">');
    for (const [inFile] of SHOWCASE_LINKS) expect(readFileSync(path.join(publicDir, "showcase.html"), "utf8")).toContain(inFile);
    expect((await get("/showcase/refused-before-payment/report")).status).toBe(200);
  });
});

describe("the showcase only reads", () => {
  const budgetFile = (): string => readFileSync(path.join(root, "budget.json"), "utf8");
  const raw = (route: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const address = server.address() as AddressInfo;
      const request = httpRequest({ host: "127.0.0.1", port: address.port, path: route, method, headers }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on("error", reject);
      request.end();
    });

  it("GET and HEAD on the showcase leave the budget, the runs and the tools untouched", async () => {
    await boot();
    const before = { budget: budgetFile(), status: JSON.stringify(live.status()), runs: live.list(30).length, trace: fake.trace.names.length, offline: fake.offline.calls };
    for (const route of ["/", "/showcase", "/showcase.css", "/showcase.js", "/showcase-data.js", ...Object.values(PINNED).flatMap((slug) => [`/showcase/${slug}`, `/showcase/${slug}/report`])]) {
      for (const method of ["GET", "HEAD"]) expect([route, method, (await fetch(`${base}${route}`, { method })).status]).toEqual([route, method, 200]);
    }
    await live.idle();
    expect({ budget: budgetFile(), status: JSON.stringify(live.status()), runs: live.list(30).length, trace: fake.trace.names.length, offline: fake.offline.calls }).toEqual(before);
  });

  it("what is served was read at start: changing or adding pinned files afterwards changes nothing", async () => {
    const dir = path.join(root, "pinned");
    mkdirSync(path.join(dir, "one"), { recursive: true });
    writeFileSync(path.join(dir, "one", "record.json"), JSON.stringify({ slug: "one", v: 1 }));
    writeFileSync(path.join(dir, "one", "report.html"), "<!doctype html><title>first</title>");
    await boot({}, dir);
    const json = await (await get("/showcase/one")).text();
    const report = await (await get("/showcase/one/report")).text();
    writeFileSync(path.join(dir, "one", "record.json"), JSON.stringify({ slug: "one", v: 2 }));
    writeFileSync(path.join(dir, "one", "report.html"), "<!doctype html><title>second</title>");
    mkdirSync(path.join(dir, "two"), { recursive: true });
    writeFileSync(path.join(dir, "two", "record.json"), JSON.stringify({ slug: "two" }));
    writeFileSync(path.join(dir, "two", "report.html"), "x");
    expect(await (await get("/showcase/one")).text()).toBe(json);
    expect(await (await get("/showcase/one/report")).text()).toBe(report);
    expect((await get("/showcase/two")).status).toBe(404);
    expect(((await (await get("/showcase")).json()) as { records: unknown[] }).records).toHaveLength(1);
  });

  it("a Host or X-Forwarded-Host chosen by the sender reaches neither the page nor a command of the guide", async () => {
    await boot();
    for (const headers of [{ host: "evil.example.com" }, { host: "evil.example.com:8080" }, { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, "x-forwarded-host": "evil.example.com" }, { host: 'x"><script>alert(1)</script>' }]) {
      const guide = await raw("/llms.txt", headers);
      expect(guide.status).toBe(200);
      expect(guide.body).not.toContain("evil.example.com");
      expect(guide.body).not.toContain("<script>");
      const page = await raw("/", headers);
      expect(page.body).not.toContain("evil.example.com");
      expect(page.body).toContain('data-mcp-origin=""');
      expect((await raw("/api", headers)).body).not.toContain("evil.example.com");
    }
    // No public origin configured and a foreign Host: the commands carry a placeholder, not that name.
    const foreign = await raw("/llms.txt", { host: "evil.example.com" });
    expect(foreign.body).toContain("claude mcp add --transport http proof-of-call <this site's address>/mcp");
    expect(foreign.body).toContain("curl -s -X POST <this site's address>/api/runs");
    // Asked for under this machine's own address, the commands can be copied as they are.
    const local = await raw("/llms.txt", { host: "127.0.0.1:8612" });
    expect(local.body).toContain("claude mcp add --transport http proof-of-call http://127.0.0.1:8612/mcp");
    expect(localOriginOf("localhost:3000")).toBe("http://localhost:3000");
    for (const host of [undefined, "evil.example.com", "127.0.0.1.evil.example.com", "127.0.0.1:80@evil", "localhost.evil.example.com", ""]) expect([host, localOriginOf(host)]).toEqual([host, undefined]);
  });

  it("with a configured public origin, that origin is the one in the page and in the guide whatever the Host says", async () => {
    await boot({ publicOrigin: "https://demo.example.org" });
    const guide = await raw("/llms.txt", { host: "evil.example.com" });
    expect(guide.body).toContain("claude mcp add --transport http proof-of-call https://demo.example.org/mcp");
    expect(guide.body).not.toContain("evil.example.com");
    expect((await raw("/", { host: "evil.example.com" })).body).toContain('data-mcp-origin="https://demo.example.org"');
  });

  it("pinned JSON, pinned reports and the page's data go through the output guard like everything else", async () => {
    const record = JSON.parse(readFileSync(path.join(repo, "showcase", PINNED.pairVerified, "record.json"), "utf8")) as ShowcaseRecord;
    // Pretend a value that is in the pinned record were one this service must never send.
    await boot({}, undefined, [record.verdict.taskId]);
    for (const route of [`/showcase/${PINNED.pairVerified}`, `/showcase/${PINNED.pairVerified}/report`, "/showcase-data.js"]) {
      const answer = await get(route);
      expect([route, answer.status]).toEqual([route, 500]);
      const body = await answer.text();
      expect(body).toContain("withheld");
      expect(body).not.toContain(record.verdict.taskId);
    }
    // A record that does not hold the value is still served.
    expect((await get(`/showcase/${PINNED.refused}`)).status).toBe(200);
  });
});

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/**
 * Browser checks, in headless Chrome when it is installed. Chrome is given one harness page from a small relay in
 * front of the service (same origin, so the harness can look into the frames it opens); each frame is 320 px wide.
 * The harness writes what it measured into the page, and the test reads the dumped DOM.
 */
describe.skipIf(!existsSync(CHROME))("in a browser: keyboard after the reveal, inspection controls, and no overflow at 320 px", () => {
  let relay: Server;
  afterEach(async () => {
    if (relay?.listening === true) await new Promise<void>((resolve) => relay.close(() => resolve()));
  });

  const HARNESS = `<!doctype html><meta charset="utf-8"><title>harness</title><body>
<iframe id="front" width="320" height="700" src="/?still=1"></iframe>
<iframe id="task" width="320" height="700" src="/showcase/two-calls-quotes/report"></iframe>
<iframe id="single" width="320" height="700" src="/__evidence-report"></iframe>
<iframe id="run" width="320" height="700" src="/run"></iframe>
<pre id="out"></pre>
<script>
function widthOf(id) { var d = document.getElementById(id).contentDocument; var wide = []; d.querySelectorAll("*").forEach(function (n) { var r = n.getBoundingClientRect(); var hidden = n.className === "sr-only"; if (!hidden && ((r.right > 321 && r.width > 0) || n.scrollWidth > n.clientWidth + 2 && n.clientWidth > 0 && r.left + n.scrollWidth > 321)) wide.push(n.tagName + "." + n.className + "#" + n.id + ":" + n.scrollWidth + "/" + n.clientWidth); }); return { scroll: d.documentElement.scrollWidth, client: d.documentElement.clientWidth, wide: wide.slice(0, 8) }; }
function tabbable(d) { return Array.prototype.filter.call(d.querySelectorAll("a[href], button, [tabindex]"), function (n) { return n.tabIndex >= 0 && n.getClientRects().length > 0; }); }
window.addEventListener("load", function () { setTimeout(function () {
  var out = {};
  var d = document.getElementById("front").contentDocument;
  var button = d.getElementById("reveal");
  out.before = { expanded: button.getAttribute("aria-expanded"), evidenceHidden: d.getElementById("pair-a-evidence").hidden };
  button.focus(); button.click();
  var active = d.activeElement;
  var order = tabbable(d);
  // The next stops of Tab after the focused (not itself tabbable) heading: the tabbable elements that follow it in the page.
  var after = order.filter(function (n) { return active.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING; });
  out.revealed = { expanded: button.getAttribute("aria-expanded"), focusId: active.id, focusInA: d.getElementById("pair-a-evidence").contains(active), status: d.getElementById("reveal-status").textContent, live: d.getElementById("reveal-status").getAttribute("aria-live"),
    next: after.slice(0, 8).map(function (n) { return (d.getElementById("pair-a-evidence").contains(n) ? "A:" : d.getElementById("pair-b-evidence").contains(n) ? "B:" : n.id === "reveal" ? "reveal" : "other:") + (n.id === "reveal" ? "" : n.textContent.slice(0, 12)); }),
    linksInA: d.getElementById("pair-a-evidence").querySelectorAll("a[href]").length, linksInB: d.getElementById("pair-b-evidence").querySelectorAll("a[href]").length };
  out.frontRevealedWidth = widthOf("front");
  button.click();
  out.collapsed = { expanded: button.getAttribute("aria-expanded"), focusId: d.activeElement.id, evidenceHidden: d.getElementById("pair-a-evidence").hidden, status: d.getElementById("reveal-status").textContent };
  var quotes = d.querySelectorAll("button.quote");
  out.inspect = { quotes: quotes.length, unquoted: d.querySelectorAll("button.unquoted-button").length };
  quotes[0].click();
  out.inspect.pressed = quotes[0].getAttribute("aria-pressed"); out.inspect.detail = !d.getElementById("detail-body").hidden; out.inspect.value = d.querySelector(".detail-value").textContent; out.inspect.first = quotes[0].textContent;
  button.click();
  out.frontWidth = widthOf("front");
  out.taskWidth = widthOf("task"); out.singleWidth = widthOf("single"); out.runWidth = widthOf("run");
  document.getElementById("out").textContent = "RESULT" + JSON.stringify(out) + "END";
  document.title = "done";
}, 1200); });
</script>`;

  it("reveal moves the focus into the evidence, Tab continues through its links, collapse returns it; a value can be inspected; nothing is wider than 320 px", async () => {
    await boot();
    relay = createServer((request, response) => {
      void (async () => {
        if (request.url === "/__harness") return void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HARNESS);
        if (request.url === "/__evidence-report") return void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(path.join(repo, "evidence", "report-testnet-full-20261204.html"), "utf8"));
        const upstream = await fetch(`${base}${request.url ?? "/"}`);
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" }).end(Buffer.from(await upstream.arrayBuffer()));
      })().catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const profile = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-chrome-"));
    let dom: string;
    try {
      dom = await new Promise<string>((resolve, reject) =>
        execFile(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${profile}`, "--virtual-time-budget=6000", "--window-size=1500,900", "--dump-dom", `http://127.0.0.1:${(relay.address() as AddressInfo).port}/__harness`], { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
      );
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
    const found = /RESULT(\{.*\})END<\/pre>/s.exec(dom);
    expect([dom.slice(0, 300), found !== null]).toEqual([dom.slice(0, 300), true]);
    const out = JSON.parse(found![1]!.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")) as Record<string, any>;
    expect(out["before"]).toEqual({ expanded: "false", evidenceHidden: true });
    expect(out["revealed"].expanded).toBe("true");
    expect(out["revealed"].focusId).toBe("pair-a-evidence-head");
    expect(out["revealed"].focusInA).toBe(true);
    expect(out["revealed"].live).toBe("polite");
    expect(out["revealed"].status).toContain("Evidence revealed");
    // After the reveal, Tab goes through every link of panel A, then panel B, and only then reaches the button again.
    const next = out["revealed"].next as string[];
    expect(out["revealed"].linksInA).toBeGreaterThanOrEqual(3);
    expect(next.slice(0, out["revealed"].linksInA).every((entry) => entry.startsWith("A:"))).toBe(true);
    expect(next.slice(out["revealed"].linksInA, out["revealed"].linksInA + out["revealed"].linksInB).every((entry) => entry.startsWith("B:"))).toBe(true);
    expect(next[out["revealed"].linksInA + out["revealed"].linksInB]).toBe("reveal");
    expect(out["collapsed"]).toEqual({ expanded: "false", focusId: "reveal", evidenceHidden: true, status: "Evidence hidden." });
    expect(out["inspect"].quotes).toBeGreaterThanOrEqual(4);
    expect(out["inspect"].unquoted).toBeGreaterThanOrEqual(1);
    expect(out["inspect"]).toMatchObject({ pressed: "true", detail: true });
    expect(out["inspect"].value).toBe(out["inspect"].first);
    for (const key of ["frontRevealedWidth", "frontWidth", "taskWidth", "singleWidth", "runWidth"]) expect(`${key}: scroll ${out[key].scroll <= out[key].client ? "fits" : out[key].scroll}, wider than 320: ${JSON.stringify(out[key].wide)}`).toBe(`${key}: scroll fits, wider than 320: []`);
  }, 90_000);
});

/**
 * The same reveal, driven by real key presses (Chrome DevTools protocol `Input.dispatchKeyEvent`), not by `.click()`
 * and document order: Tab until the button has the focus, Enter to reveal, Tab through the revealed links of both
 * panels back to the button, Space to collapse.
 */
describe.skipIf(!existsSync(CHROME))("in a browser, with the keyboard only: reveal, Tab through the evidence, collapse", () => {
  type Cdp = { send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, any>>; close: () => void };

  async function connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("devtools socket error")), { once: true });
    });
    let next = 0;
    let closed: Error | undefined;
    const waiting = new Map<number, { resolve: (value: Record<string, any>) => void; reject: (error: Error) => void }>();
    const failAll = (error: Error): void => {
      closed ??= error;
      for (const pending of waiting.values()) pending.reject(error);
      waiting.clear();
    };
    socket.addEventListener("close", () => failAll(new Error("devtools socket closed")));
    socket.addEventListener("error", () => failAll(new Error("devtools socket error")));
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: Record<string, any>; error?: { message?: string } };
      if (message.id === undefined) return;
      const pending = waiting.get(message.id);
      if (pending === undefined) return;
      waiting.delete(message.id);
      if (message.error !== undefined) pending.reject(new Error(`devtools error: ${message.error.message ?? "unknown"}`));
      else pending.resolve(message.result ?? {});
    });
    return {
      send: (method, params = {}) =>
        new Promise((resolve, reject) => {
          if (closed !== undefined) return reject(closed);
          next += 1;
          waiting.set(next, { resolve, reject });
          socket.send(JSON.stringify({ id: next, method, params }));
        }),
      close: () => socket.close(),
    };
  }

  const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
    Tab: { key: "Tab", code: "Tab", keyCode: 9 },
    Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
    Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  };

  it("Enter reveals and moves the focus into panel A, Tab reaches the links of A then B then the button, Space collapses", async () => {
    await boot();
    const profile = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-chrome-keys-"));
    const { spawn } = await import("node:child_process");
    const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1440,900", "about:blank"], { stdio: "ignore" });
    let cdp: Cdp | undefined;
    try {
      const portFile = path.join(profile, "DevToolsActivePort");
      // Chrome creates the port file and writes it afterwards: a file that exists may still be empty or hold a partial
      // first line. Poll until its first line is a whole port number (and a newline follows it), or Chrome exits, or
      // the bound passes. 30 s: Chrome took over 10 s to write the file on a loaded machine.
      const portWaitMs = 30_000;
      const portWaitStarted = Date.now();
      let port: number | undefined;
      let lastSeen = "(no file)";
      while (port === undefined) {
        if (chrome.exitCode !== null || chrome.signalCode !== null) throw new Error(`Chrome exited (${chrome.exitCode ?? chrome.signalCode}) before writing ${portFile}`);
        if (Date.now() - portWaitStarted > portWaitMs) throw new Error(`no valid DevTools port in ${portFile} within ${portWaitMs} ms; last content: ${JSON.stringify(lastSeen)}`);
        try {
          lastSeen = readFileSync(portFile, "utf8");
        } catch {
          lastSeen = "(no file)";
        }
        const first = /^(\d{1,5})\n/.exec(lastSeen)?.[1];
        if (first !== undefined && Number(first) > 0 && Number(first) <= 65_535) port = Number(first);
        else await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
      const page = targets.find((target) => target.type === "page");
      if (page === undefined) throw new Error(`no page target among ${JSON.stringify(targets.map((target) => target.type))}`);
      cdp = await connect(page.webSocketDebuggerUrl);
      const evaluate = async (expression: string): Promise<any> => (await cdp!.send("Runtime.evaluate", { expression, returnByValue: true })).result?.value;
      const press = async (name: string): Promise<void> => {
        const k = KEYS[name]!;
        await cdp!.send("Input.dispatchKeyEvent", { type: "keyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, ...(k.text === undefined ? {} : { text: k.text }) });
        await cdp!.send("Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode });
        await new Promise((resolve) => setTimeout(resolve, 30));
      };
      const where = `(function () { var a = document.activeElement; if (!a) return "none"; if (a.id === "reveal") return "reveal"; if (document.getElementById("pair-a-evidence").contains(a)) return "A:" + a.tagName; if (document.getElementById("pair-b-evidence").contains(a)) return "B:" + a.tagName; return "other:" + a.tagName + "#" + a.id; })()`;

      await cdp.send("Page.enable");
      await cdp.send("Page.navigate", { url: `${base}/?still=1` });
      for (let i = 0; i < 100 && (await evaluate(`document.readyState === "complete" && document.getElementById("reveal") !== null`)) !== true; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));

      // Tab from the top of the page until the button has the focus.
      let reached = false;
      for (let i = 0; i < 60 && !reached; i += 1) {
        await press("Tab");
        reached = (await evaluate(where)) === "reveal";
      }
      expect(reached).toBe(true);
      expect(await evaluate(`document.getElementById("reveal").getAttribute("aria-expanded")`)).toBe("false");

      // Enter reveals: the focus lands on panel A's heading and the polite status announces it.
      await press("Enter");
      expect(await evaluate(`document.getElementById("reveal").getAttribute("aria-expanded")`)).toBe("true");
      expect(await evaluate(`document.activeElement.id`)).toBe("pair-a-evidence-head");
      expect(await evaluate(`document.getElementById("reveal-status").textContent`)).toContain("Evidence revealed");

      // Tab walks the revealed links: A's first, then B's, then the button again.
      const visited: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        await press("Tab");
        const at = (await evaluate(where)) as string;
        visited.push(at);
        if (at === "reveal") break;
      }
      const firstB = visited.findIndex((at) => at.startsWith("B:"));
      expect(visited[0]?.startsWith("A:"), visited.join(", ")).toBe(true);
      expect(firstB, visited.join(", ")).toBeGreaterThan(0);
      expect(visited.slice(0, firstB).every((at) => at.startsWith("A:")), visited.join(", ")).toBe(true);
      expect(visited.at(-1), visited.join(", ")).toBe("reveal");
      expect(visited.slice(firstB, -1).every((at) => at.startsWith("B:")), visited.join(", ")).toBe(true);

      // Space on the button collapses: the evidence is hidden and the focus stays on the button.
      await press("Space");
      expect(await evaluate(`document.getElementById("reveal").getAttribute("aria-expanded")`)).toBe("false");
      expect(await evaluate(`document.getElementById("pair-a-evidence").hidden && document.getElementById("pair-b-evidence").hidden`)).toBe(true);
      expect(await evaluate(where)).toBe("reveal");
      expect(await evaluate(`document.getElementById("reveal-status").textContent`)).toBe("Evidence hidden.");
    } finally {
      cdp?.close();
      // Wait for Chrome to be gone before its profile is removed.
      const exited = chrome.exitCode !== null || chrome.signalCode !== null ? Promise.resolve(true) : new Promise<boolean>((resolve) => chrome.once("exit", () => resolve(true)));
      chrome.kill("SIGKILL");
      const gone = await Promise.race([exited, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000))]);
      // If Chrome did not exit, its profile is kept (it may still be in use) and the test fails with a cleanup error.
      if (!gone) throw new Error(`cleanup: Chrome did not exit within 10 s; its profile was kept at ${profile}`);
      rmSync(profile, { recursive: true, force: true });
    }
  }, 90_000);
});

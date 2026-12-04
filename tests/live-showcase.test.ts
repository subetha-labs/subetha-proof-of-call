/**
 * The presentation as served: the showcase is the front page, the run form lives at /run, the pinned records are
 * served read-only, and every page speaks the same visual language (three marks with fixed meanings, no green).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { markAnswer, renderTaskReport } from "../agents/requester/src/task-report.js";
import { STYLE } from "../agents/requester/src/report.js";
import { outputGuard } from "../live/src/guard.js";
import { AGENT_PROMPT, apiDoc, llmsTxt, PINNED } from "../live/src/guide.js";
import { initializeBudget } from "../live/src/limits.js";
import { createLiveServer, loadPinnedRecords, SHOWCASE_BODY_FILE, showcaseBodyServed } from "../live/src/server.js";
import { LiveService } from "../live/src/service.js";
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

async function boot(overrides: Parameters<typeof testConfig>[1] = {}, showcaseDir?: string): Promise<void> {
  const fake = doubles(clock);
  const config = testConfig(root, overrides);
  live = new LiveService({ config, steps: fake.steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) });
  server = createLiveServer({ config, service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken]), publicDir, ...(showcaseDir === undefined ? {} : { showcaseDir }) });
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
    expect(html).toContain("Call verification trusts the Router as witness. Answer correctness is not checked.");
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

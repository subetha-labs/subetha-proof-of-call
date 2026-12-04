import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { renderTaskReport } from "../agents/requester/src/task-report.js";
import type { CallOutcome } from "../agents/worker/src/agent.js";
import { forbiddenIn, readmeOf, RECORD_VERSION, type ShowcaseRecord } from "../showcase/tools/record.js";
import { oneMentionedAnswer, pairAnswer, rawValue, twoCallsAnswer } from "../showcase/tools/worker-driver.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const showcase = path.join(root, "showcase");
const slugs = readdirSync(showcase, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "tools").map((entry) => entry.name).sort();
const load = (slug: string): ShowcaseRecord => JSON.parse(readFileSync(path.join(showcase, slug, "record.json"), "utf8")) as ShowcaseRecord;

const snapshot = (mark: string, prev: string, percent: string): string => JSON.stringify({ providerId: "p", data: { markPx: mark, prevDayPx: prev, dayNtlVlm: "1.5", change24h: { absolute: "0", percent }, assetIndex: 1 } });
const ok = (callNumber: number, apiId: string, responseText: string): CallOutcome => ({ ok: true, callNumber, apiId, responseText });

describe("showcase worker wording", () => {
  it("copies values exactly as the response text has them", () => {
    expect(rawValue('{"a":{"markPx":"1550.70"},"n":-1.20}', "markPx")).toBe("1550.70");
    expect(rawValue('{"n": -1.20}', "n")).toBe("-1.20");
    expect(rawValue('{"n":"x"}', "missing")).toBeUndefined();
  });

  it("the pair answer quotes three values and each claim contains its quote", () => {
    const answer = pairAnswer(ok(1, "eth-snapshot", snapshot("1548.8", "1569.7", "-1.33")));
    expect(answer.claims.map((claim) => claim.quote)).toEqual(["1548.8", "1569.7", "-1.33"]);
    for (const claim of answer.claims) {
      expect(claim.text).toContain(claim.quote);
      expect(answer.answer).toContain(claim.text);
    }
  });

  it("the two-call answer states the opposite direction in its last claim, whichever way the price moved", () => {
    const fell = twoCallsAnswer(ok(1, "eth-snapshot", snapshot("1550.7", "1569.7", "-1.21")), ok(2, "sol-snapshot", snapshot("67.042", "66.923", "0.17")));
    expect(fell.claims.at(-1)).toEqual({ text: "ETH rose from its previous day price of 1569.7", callNumber: 1, quote: "1569.7" });
    const rose = twoCallsAnswer(ok(1, "eth-snapshot", snapshot("1600", "1569.7", "1.9")), ok(2, "sol-snapshot", snapshot("67", "66", "2.5")));
    expect(rose.claims.at(-1)?.text).toBe("ETH fell from its previous day price of 1569.7");
    expect(rose.answer).toContain("SOL had the larger move in percent.");
  });

  it("refuses to word an answer from a call that did not return", () => {
    expect(() => pairAnswer({ ok: false, reason: "refused:api_not_allowed" })).toThrow();
    expect(() => oneMentionedAnswer(undefined)).toThrow();
  });
});

describe("pinned showcase records", () => {
  it("there are the five records the page uses", () => {
    expect(slugs).toEqual(["ledger-shows-two", "pair-call-verified", "pair-no-proof-bundle", "refused-before-payment", "two-calls-quotes"]);
  });

  it.each(slugs)("%s holds nothing it must not, and its report is the current rendering of the record", (slug) => {
    const record = load(slug);
    expect(record.recordVersion).toBe(RECORD_VERSION);
    expect(record.slug).toBe(slug);
    const json = readFileSync(path.join(showcase, slug, "record.json"), "utf8");
    const html = readFileSync(path.join(showcase, slug, "report.html"), "utf8");
    expect(forbiddenIn(json)).toBeUndefined();
    expect(forbiddenIn(html)).toBeUndefined();
    expect(html).toBe(renderTaskReport({ mandate: record.mandate, verdict: record.verdict, instruction: record.instruction, trace: record.trace, brain: record.worker, recorded: { at: record.recordedAt, note: record.note }, ...(record.annotations === undefined ? {} : { annotations: record.annotations.map((note) => ({ claimIndex: note.claimIndex, text: note.text })) }) }));
    expect(readFileSync(path.join(showcase, slug, "README.md"), "utf8")).toBe(readmeOf(record));
    // Only verified calls carry a response, and every transaction reference is a transaction hash.
    for (const response of record.responses) expect(record.verdict.calls.find((call) => call.callNumber === response.callNumber)?.verified).toBe(true);
    for (const call of record.verdict.calls) for (const ref of [call.inboundTxRef, call.outboundTxRef]) if (ref !== undefined) expect(ref).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("the pair is the same answer with different evidence", () => {
    const verified = load("pair-call-verified");
    const noProof = load("pair-no-proof-bundle");
    expect(noProof.verdict.answer.text).toBe(verified.verdict.answer.text);
    expect(noProof.verdict.claims.map((claim) => [claim.text, claim.quote])).toEqual(verified.verdict.claims.map((claim) => [claim.text, claim.quote]));
    expect(verified.verdict.calls.map((call) => call.verified)).toEqual([true]);
    expect(verified.verdict.claims.every((claim) => claim.status === "backed")).toBe(true);
    // The other half was paid for and is not verified: a payment reference, no reference to a payment of the API.
    expect(noProof.verdict.calls.map((call) => call.verified)).toEqual([false]);
    expect(noProof.verdict.calls[0]?.inboundTxRef).toMatch(/^0x/);
    expect(noProof.verdict.calls[0]?.outboundTxRef).toBeUndefined();
    expect(noProof.verdict.claims.length).toBeGreaterThan(0);
    expect(noProof.verdict.claims.every((claim) => claim.status === "call_not_verified")).toBe(true);
  });

  it("the claim marked false on purpose really matches a response value and really contradicts the response", () => {
    const record = load("two-calls-quotes");
    const note = record.annotations?.[0];
    expect(note?.kind).toBe("false_on_purpose");
    const claim = record.verdict.claims[note!.claimIndex]!;
    expect(claim.status).toBe("backed");
    const data = (JSON.parse(record.responses.find((response) => response.callNumber === claim.callNumber)!.text) as { data: { markPx: string; prevDayPx: string } }).data;
    expect(claim.quote).toBe(data.prevDayPx);
    const fell = Number(data.markPx) < Number(data.prevDayPx);
    expect(claim.text).toContain(fell ? "rose" : "fell");
    // One sentence of the answer is no claim at all.
    expect(record.verdict.answer.text).toContain("had the larger move in percent.");
    expect(record.verdict.claims.some((entry) => entry.text.includes("larger move"))).toBe(false);
  });

  it("one record's answer speaks of one call while the requester's list has two", () => {
    const record = load("ledger-shows-two");
    expect(record.verdict.answer.text).toContain("I made one call");
    expect(record.verdict.calls).toHaveLength(2);
    expect(record.trace.join(" ")).not.toContain("hello");
  });

  it("the refusal record has no paid call", () => {
    const record = load("refused-before-payment");
    expect(record.verdict.calls).toHaveLength(0);
    expect(record.verdict.refusals).toEqual([{ host: "api.example.org", path: "/v1/price", reason: "api_not_allowed" }]);
    expect(record.verdict.summary.consumed).toBe("0");
  });

  it("the page's data file is generated from these records and is up to date", () => {
    expect(() => execFileSync("npx", ["tsx", "showcase/tools/build-data.ts", "--check"], { cwd: root, stdio: "pipe" })).not.toThrow();
  });
});

describe("showcase page", () => {
  const html = readFileSync(path.join(root, "live/public/showcase.html"), "utf8");
  const js = readFileSync(path.join(root, "live/public/showcase.js"), "utf8");
  const css = readFileSync(path.join(root, "live/public/showcase.css"), "utf8");

  it("makes no external request and has no inline script or style", () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=|<style/);
    expect([...html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((match) => match[1])).toEqual(["https://github.com/subetha-labs/subetha-proof-of-call"]);
    expect(css).not.toMatch(/url\(|@import/);
    expect(js).not.toMatch(/fetch\(|XMLHttpRequest|innerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });

  it("never calls a worker honest or a liar, and never promises a correct answer", () => {
    const text = `${html}\n${js}`.toLowerCase();
    for (const word of ["liar", "lying", "honest", "trustless", "guarantee", "proves the answer", "answer is correct", `${"dele"}${"gat"}`]) expect(text).not.toContain(word);
    expect(html).toContain("Call verification trusts the Router as witness and, in proxy mode, the Router-to-provider network path. Answer correctness is not checked.");
    expect(html).toContain("Controlled demonstration · recorded testnet runs");
  });

  it("uses no green: the marks are not about being right", () => {
    // Greens of the usual pass/OK kind: hue dominated by the green channel.
    for (const match of css.matchAll(/#([0-9a-f]{6})\b/gi)) {
      const [r, g, b] = [0, 2, 4].map((at) => parseInt(match[1]!.slice(at, at + 2), 16)) as [number, number, number];
      const green = g > r + 40 && g > b + 40;
      expect([match[0], green]).toEqual([match[0], false]);
    }
  });
});

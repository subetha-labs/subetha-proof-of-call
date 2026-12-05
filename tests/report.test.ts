import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { escapeHtml, FEE_NOTE, formatUnits6, partiesFromEnv, percent, RELAYER_NOTE, renderReport, reportInputFromEvidence, reportInputFromHome, reportNonClaims, VERIFIED_HEADLINE, VERIFIED_LEAD, type ReportInput } from "../agents/requester/src/report.js";
import { NON_CLAIMS, WITNESS_CALL_NON_CLAIMS, WITNESS_NON_CLAIMS } from "../packages/protocol/src/index.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const TX_IN = `0x${"a1".repeat(32)}`;
const TX_OUT = `0x${"b2".repeat(32)}`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function verdict(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "subetha-verdict-v1",
    taskId: "task-1",
    callNumber: 1,
    orderId: "0".repeat(64),
    paymentId: "pay-1",
    verified: true,
    router: { status: "delivered_private", intentMatches: true, targetMatches: true, requestLineMatches: true, status200: true, receiptRecorded: true, deliveryProof: true, tlsMode: "proxy", tlsModeMatches: true, inboundTxRef: TX_IN, outboundTxRef: TX_OUT },
    local: { decryptOk: true, verifiedBundleBeforeDecrypt: true, responseSha256: "cd".repeat(32), responseBytes: 326 },
    deliverable: { present: true, referencesResponse: true },
    amounts: { upstream: "1000", routerFee: "1000", workerReward: "0", asset: USDC, network: "eip155:84532" },
    unverifiedReason: null,
    nonClaims: [],
    ...overrides,
  };
}

function input(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    taskId: "task-1",
    mandate: { allow: ["GET https://api.example.com/v1/price"], totalMax: "6000", maxCalls: 3 },
    verdicts: [verdict()],
    ledger: { consumed: "2000", totalMax: "6000", calls: 1, maxCalls: 3, verifiedCalls: 1, events: [{ at: "2026-12-04T04:08:17.212Z", type: "mandate_created" }] },
    ...overrides,
  };
}

describe("report helpers", () => {
  it("escapes the five HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;");
  });

  it("formats six-decimal amounts and rejects anything that is not a plain decimal", () => {
    expect(formatUnits6("2000")).toBe("0.002");
    expect(formatUnits6("1000000")).toBe("1");
    expect(formatUnits6("20099000")).toBe("20.099");
    expect(formatUnits6("0")).toBe("0");
    expect(formatUnits6("-1")).toBeUndefined();
    expect(formatUnits6("1e3")).toBeUndefined();
    expect(formatUnits6("01")).toBeUndefined();
  });

  it("computes bar widths from integers, clamps at 100 and treats bad input as 0", () => {
    expect(percent("4000", "6000")).toBe(66.6);
    expect(percent(1, 2)).toBe(50);
    expect(percent("9000", "6000")).toBe(100);
    expect(percent("1", "0")).toBe(0);
    expect(percent("1", undefined)).toBe(0);
    expect(percent("x", "10")).toBe(0);
  });
});

describe("renderReport: call states", () => {
  it("verified call: headline, every check PASS, amounts, explorer links for both legs", () => {
    const html = renderReport(input());
    expect(html).toContain(`<span class="state">Verified</span>: ${escapeHtml(VERIFIED_HEADLINE)}`);
    expect(html).not.toContain('<span class="badge fail">');
    expect(html).toContain("0.002 test USDC");
    expect(html).toContain(`href="https://sepolia.basescan.org/tx/${TX_IN}"`);
    expect(html).toContain(`href="https://sepolia.basescan.org/tx/${TX_OUT}"`);
    expect(html).toContain("Paid for this call");
    expect(html).toContain("326 bytes");
  });

  it("prints the local non-claims for local verdicts and the witness list when a verdict carries the witness lines", () => {
    const local = renderReport(input());
    for (const line of NON_CLAIMS) expect(local).toContain(`<li>${escapeHtml(line)}</li>`);
    for (const line of WITNESS_NON_CLAIMS) expect(local).not.toContain(escapeHtml(line));
    expect(reportNonClaims([verdict({ nonClaims: [...NON_CLAIMS] })])).toBe(NON_CLAIMS);
    const witness = renderReport(input({ verdicts: [verdict({ nonClaims: [...WITNESS_CALL_NON_CLAIMS] })] }));
    for (const line of WITNESS_CALL_NON_CLAIMS) expect(witness).toContain(`<li>${escapeHtml(line)}</li>`);
  });

  it("unverified call: headline, the reason in words and as recorded, the amount stays counted, failed checks are FAIL", () => {
    const html = renderReport(
      input({
        verdicts: [verdict({ verified: false, unverifiedReason: "no_bundle", local: undefined, deliverable: { present: true, referencesResponse: false }, router: { status: "awaiting_session", intentMatches: true, targetMatches: false, requestLineMatches: false, status200: false, receiptRecorded: false, deliveryProof: false, tlsMode: "proxy", tlsModeMatches: true, inboundTxRef: TX_IN } })],
        ledger: { consumed: "2000", totalMax: "6000", calls: 1, maxCalls: 3, verifiedCalls: 0, events: [] },
      }),
    );
    expect(html).toContain('<span class="state">Not verified</span>');
    expect(html).not.toContain(escapeHtml(VERIFIED_HEADLINE));
    expect(html).toContain("The worker returned no proof bundle");
    expect(html).toContain("<code>no_bundle</code>");
    expect(html).toContain("Counted against the budget");
    // What the Router states about the purchase is a fact, and it failed; the checks of a session that never
    // happened are not shown as passes or fails.
    expect(html).toContain('The Router reports the purchase as delivered <span class="dim">status <code>awaiting_session</code></span></td><td class="result"><span class="badge fail">FAIL</span>');
    expect(html.match(/<span class="badge fail">FAIL<\/span>/g)?.length).toBe(1);
    expect(html).not.toContain('<span class="badge pass">PASS</span>');
    expect(html.match(/NOT EVALUATED/g)?.length).toBe(10);
    expect(html).toContain("no proof bundle");
    // No outbound leg: no second explorer link.
    expect(html.match(/sepolia\.basescan\.org\/tx\//g)?.length).toBe(1);
  });

  it("refused call: its own card, the reason, and the API that was asked for when the ledger has it", () => {
    const html = renderReport(input({ verdicts: [], ledger: { consumed: "0", totalMax: "6000", calls: 0, maxCalls: 3, verifiedCalls: 0, events: [{ at: "2026-12-04T04:08:18.534Z", type: "call_refused", reason: "api_not_allowed", api: "https://not-allowed.example.com/v1/anything" }] } }));
    expect(html).toContain('<span class="state">Refused before any payment</span>');
    expect(html).toContain("The API is not the one named in the mandate.");
    expect(html).toContain("https://not-allowed.example.com/v1/anything");
    expect(html).toContain("1 call was refused before any payment");
  });

  it("a paid call without a saved verdict is shown as pending, not as verified or failed", () => {
    const html = renderReport(input({ verdicts: [{ callNumber: 2, pending: true }] }));
    expect(html).toContain('<span class="state">No verdict yet</span>');
    expect(html).not.toContain('<span class="state">Verified</span>');
  });

  it("a verdict whose `verified` is not exactly true is never rendered as verified", () => {
    for (const value of ["true", 1, undefined, null]) {
      expect(renderReport(input({ verdicts: [verdict({ verified: value })] }))).not.toContain(escapeHtml(VERIFIED_HEADLINE));
    }
  });

  it("budget bars: widths follow consumed/cap and verified/paid calls", () => {
    const html = renderReport(input({ ledger: { consumed: "4000", totalMax: "6000", calls: 2, maxCalls: 3, verifiedCalls: 1, events: [] } }));
    expect(html).toContain('class="fill spend" style="width:66.6%"');
    expect(html).toContain('class="fill good" style="width:50.0%"');
    expect(html).toContain("1 verified of 2 paid calls");
  });
});

describe("renderReport: untrusted input and secrets", () => {
  const ATTACK = `"><script>alert(1)</script><img src=x onerror=alert(2)>`;

  it("escapes every value: no markup from the mandate, the ledger or a verdict survives", () => {
    const html = renderReport(
      input({
        taskId: ATTACK,
        mandate: { allow: [ATTACK], worker: ATTACK, totalMax: ATTACK, perCallMaxTotal: ATTACK, expiresAt: ATTACK, tlsModes: [ATTACK] },
        verdicts: [verdict({ paymentId: ATTACK, unverifiedReason: ATTACK, verified: false, router: { status: ATTACK, tlsMode: ATTACK, inboundTxRef: ATTACK, outboundTxRef: `javascript:alert(3)` }, local: { decryptOk: true, verifiedBundleBeforeDecrypt: true, responseSha256: ATTACK }, amounts: { upstream: ATTACK, routerFee: ATTACK, asset: ATTACK, network: ATTACK } })],
        ledger: { consumed: ATTACK, totalMax: ATTACK, calls: 1, verifiedCalls: 0, events: [{ at: ATTACK, type: ATTACK, reason: ATTACK, outcome: ATTACK }, { at: ATTACK, type: "call_refused", reason: ATTACK, api: ATTACK }] },
      }),
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/href="(?!https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}")/);
    expect(html).toContain("&lt;script&gt;");
  });

  it("a settlement reference becomes a link only when it is a 32-byte hash on Base Sepolia", () => {
    const other = renderReport(input({ verdicts: [verdict({ amounts: { upstream: "1000", routerFee: "1000", asset: USDC, network: "eip155:1" } })] }));
    expect(other).not.toContain("basescan");
  });

  it("the page loads nothing: no script, no external stylesheet, image, font or frame", () => {
    const html = renderReport(input());
    expect(html).not.toMatch(/<script|<link|<img|<iframe|@import|url\(|src=/i);
  });

  it("fields the evidence does not publish are not rendered, even if a verdict or event carries them", () => {
    const CANARY = "CANARY-SECRET-7f3a";
    const html = renderReport(
      input({
        verdicts: [verdict({ ownerKey: CANARY, bearer: CANARY, paymentHeader: CANARY, body: CANARY, orderPreimage: CANARY, router: { status: "delivered_private", intentMatches: true, targetMatches: true, requestLineMatches: true, status200: true, receiptRecorded: true, deliveryProof: true, tlsMode: "proxy", tlsModeMatches: true, token: CANARY, receiptSha256: CANARY }, local: { decryptOk: true, verifiedBundleBeforeDecrypt: true, plaintext: CANARY }, deliverable: { present: true, referencesResponse: true, text: CANARY } })],
      }),
    );
    expect(html).not.toContain(CANARY);
  });

  it("is deterministic: the same input gives the same bytes", () => {
    expect(renderReport(input())).toBe(renderReport(input()));
  });
});

describe("report input", () => {
  it("from a home: reads mandate, ledger lines and saved verdicts only; never the private call files; prints no path", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-report-"));
    dirs.push(home);
    const CANARY = "CANARY-OWNER-KEY-91c2";
    mkdirSync(path.join(home, "calls", "1"), { recursive: true });
    mkdirSync(path.join(home, "calls", "2"), { recursive: true });
    writeFileSync(path.join(home, "calls", "1", "verdict.json"), JSON.stringify(verdict()));
    writeFileSync(path.join(home, "calls", "1", "owner.json"), JSON.stringify({ ownerKey: CANARY }));
    writeFileSync(path.join(home, "calls", "1", "intent.json"), JSON.stringify({ secret: CANARY }));
    const mandate = { taskId: "task-1", worker: "agent-b", allow: [{ method: "GET", host: "api.example.com", path: "/v1/price" }], perCallMaxTotal: "2000", totalMax: "6000", maxCalls: 3, acceptTlsModes: ["proxy"], expiresAtMs: Date.UTC(2026, 11, 4, 5, 0, 0) };
    const lines = [
      { at: "2026-12-04T04:08:17.212Z", type: "mandate_created", taskId: "task-1" },
      { at: "2026-12-04T04:08:18.534Z", type: "call_refused", reason: "api_not_allowed", host: "other.example.com", path: "/x" },
      { at: "2026-12-04T04:08:20.098Z", type: "call_reserved", callNumber: 1, orderId: "0".repeat(64), quoteId: CANARY, intentSha256: "ab".repeat(32), paymentId: "pay-1", total: "2000" },
      { at: "2026-12-04T04:08:38.724Z", type: "call_reserved", callNumber: 2, orderId: "1".repeat(64), quoteId: CANARY, paymentId: "pay-2", total: "2000" },
    ];
    const built = reportInputFromHome(home, mandate, lines, { consumed: 4000n, calls: 2, verifiedCalls: 1 });
    expect(built.mandate).toMatchObject({ allow: ["GET https://api.example.com/v1/price"], worker: "agent-b", perCallMaxTotal: "2000", totalMax: "6000", maxCalls: 3, expiresAt: "2026-12-04T05:00:00.000Z" });
    expect(built.verdicts).toHaveLength(2);
    expect(built.verdicts[1]).toEqual({ callNumber: 2, pending: true });
    const html = renderReport(built);
    expect(html).not.toContain(CANARY);
    expect(html).not.toContain(home);
    expect(html).toContain("https://other.example.com/x");
    expect(html).toContain("No verdict yet");
    expect(html).toContain("Expires");
  });

  it("from an evidence file: calls in order, ledger and API taken as written; anything else is rejected", () => {
    const built = reportInputFromEvidence({ api: "GET https://api.example.com/v1/price", call2: verdict({ callNumber: 2 }), call1: verdict(), call3: null, ledger: { taskId: "task-1", consumed: "4000", totalMax: "6000", calls: 2, maxCalls: 3, verifiedCalls: 2, events: [] } });
    expect(built?.verdicts.map((item) => (item as { callNumber: number }).callNumber)).toEqual([1, 2]);
    expect(built?.mandate.allow).toEqual(["GET https://api.example.com/v1/price"]);
    expect(reportInputFromEvidence({ api: "x" })).toBeUndefined();
    expect(reportInputFromEvidence("nope")).toBeUndefined();
  });

  it("the committed sample report is exactly what its evidence file renders to", () => {
    const evidence = JSON.parse(readFileSync(path.join(repo, "evidence", "testnet-full-20261204T040842Z.json"), "utf8")) as unknown;
    const built = reportInputFromEvidence(evidence);
    expect(built).toBeDefined();
    const html = renderReport(built!);
    expect(html).toBe(readFileSync(path.join(repo, "evidence", "report-testnet-full-20261204.html"), "utf8"));
    expect(html).toContain("Refused before any payment");
    expect(html).toContain(escapeHtml(VERIFIED_HEADLINE));
    expect(html).toContain("Not verified");
  });
});

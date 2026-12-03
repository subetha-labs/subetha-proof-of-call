import { describe, expect, it } from "vitest";

import { checkQuote, expectedRouteBinding, precheck, type IntentFacts, type LedgerSummary, type QuoteForPolicy } from "../agents/requester/src/policy.js";
import { deriveOrderId, parseMandate, type Mandate } from "../packages/protocol/src/index.js";
import { mandateDoc } from "./helpers.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = "0x9014000000000000000000000000000000006fE1";
const ROUTER_PAY_TO = "0x5cb0000000000000000000000000000000DC3d00";
const OTHER_RECIPIENT = "0x00000000000000000000000000000000000a77ac";
const NOW = 100_000;
const binding = (edit: Partial<{ kind: string; profile: string; method: string; url: string; digest: string }> = {}): string =>
  [edit.kind ?? "private", edit.profile ?? "priv-a-x402-get", edit.method ?? "GET", edit.url ?? "https://api.example.com/v1/price", edit.digest ?? "ab".repeat(32)].map(encodeURIComponent).join("|");

function mandate(overrides: Record<string, unknown> = {}): Mandate {
  const parsed = parseMandate(mandateDoc(overrides));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}
const random16 = new Uint8Array(16).fill(3);
function intent(overrides: Partial<IntentFacts> = {}): IntentFacts {
  return {
    taskId: "task-1",
    callNumber: 1,
    random16,
    method: "GET",
    host: "api.example.com",
    path: "/v1/price",
    orderId: deriveOrderId("task-1", 1, random16),
    payerPk: { x: "11".repeat(32), y: "22".repeat(32) },
    intentSha256: "ab".repeat(32),
    outboundMaxAmount: "10000",
    inboundMaxTotal: "12000",
    ...overrides,
  };
}
const emptyLedger: LedgerSummary = { consumed: 0n, calls: 0, usedOrderIds: new Set() };

/** A quote the Router would return for `intent()`: upstream 10000 + fee 1000 = 11000, proxy mode. */
function quote(edit: (q: Record<string, any>) => void = () => undefined): QuoteForPolicy {
  const facts = intent();
  const q: Record<string, any> = {
    routeId: "priv-a-x402-get",
    source: { offer: { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo: ROUTER_PAY_TO, extra: { routeBinding: expectedRouteBinding("priv-a-x402-get", "GET", facts.host, facts.path, facts.intentSha256) } } },
    pricing: { total: "11000", fee: "1000" },
    approval: { required: true, boundTo: "x", deadlineMs: NOW + 60_000 },
    private: {
      intentSha256: facts.intentSha256,
      orderId: facts.orderId,
      payerPk: { ...facts.payerPk },
      target: { host: facts.host, port: 443, path: facts.path },
      method: "GET",
      outbound: { rail: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, amount: "10000" },
      inbound: { rail: "x402", network: "eip155:84532", asset: USDC, payTo: ROUTER_PAY_TO, total: "11000", fee: "1000" },
      tls: { mode: "proxy" },
    },
  };
  edit(q);
  return q as QuoteForPolicy;
}

describe("policy: the mandate check on the Router's quote", () => {
  it("accepts a quote inside the mandate and reports the three amounts", () => {
    const decision = checkQuote(mandate(), emptyLedger, intent(), quote(), NOW);
    expect(decision).toMatchObject({ ok: true, total: "11000", upstream: "10000", routerFee: "1000", tlsMode: "proxy" });
  });

  it("compares addresses case-insensitively", () => {
    const decision = checkQuote(mandate(), emptyLedger, intent(), quote((q) => {
      q.private.outbound.payTo = PAY_TO.toLowerCase();
      q.private.inbound.asset = USDC.toLowerCase();
    }), NOW);
    expect(decision.ok).toBe(true);
  });

  const refusals: Array<[string, string, () => ReturnType<typeof checkQuote>]> = [
    ["mandate expired", "mandate_expired", () => checkQuote(mandate(), emptyLedger, intent(), quote(), 601_000)],
    ["quote expired", "quote_expired", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.approval.deadlineMs = NOW; }), NOW)],
    ["other host", "api_not_allowed", () => checkQuote(mandate(), emptyLedger, intent({ host: "evil.example.com" }), quote(), NOW)],
    ["other path", "api_not_allowed", () => checkQuote(mandate(), emptyLedger, intent({ path: "/v1/other" }), quote(), NOW)],
    ["other method", "api_not_allowed", () => checkQuote(mandate(), emptyLedger, intent({ method: "POST" }), quote(), NOW)],
    ["order_id not derived from the task", "order_id_not_bound", () => checkQuote(mandate(), emptyLedger, intent({ orderId: `${"0".repeat(32)}${"f".repeat(32)}` }), quote(), NOW)],
    ["order_id derived for another task", "order_id_not_bound", () => checkQuote(mandate(), emptyLedger, intent({ taskId: "task-2", orderId: deriveOrderId("task-2", 1, random16) }), quote(), NOW)],
    ["order_id already used", "order_id_reused", () => checkQuote(mandate(), { ...emptyLedger, usedOrderIds: new Set([intent().orderId]) }, intent(), quote(), NOW)],
    ["quote for another intent digest", "quote_not_for_intent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.intentSha256 = "cd".repeat(32); }), NOW)],
    ["quote for another host", "quote_not_for_intent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.target.host = "evil.example.com"; }), NOW)],
    ["quote for another path", "quote_not_for_intent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.target.path = "/v1/other"; }), NOW)],
    ["quote with another payer key", "quote_not_for_intent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.payerPk.x = "33".repeat(32); }), NOW)],
    ["quote with a non-443 port", "quote_not_for_intent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.target.port = 8443; }), NOW)],
    ["another Router profile", "profile_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.routeId = "priv-other"; }), NOW)],
    ["inbound asset differs", "inbound_asset_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.inbound.asset = PAY_TO; }), NOW)],
    ["inbound network differs", "inbound_asset_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.inbound.network = "eip155:1"; }), NOW)],
    ["offer asset differs from the subject", "inbound_asset_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.asset = PAY_TO; }), NOW)],
    ["offer amount differs from the subject total", "inbound_total_inconsistent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.amount = "11001"; }), NOW)],
    ["pricing total differs from the subject total", "inbound_total_inconsistent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.pricing.total = "10999"; }), NOW)],
    ["offer recipient differs from the declared inbound recipient", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.payTo = OTHER_RECIPIENT; }), NOW)],
    ["declared inbound recipient differs from the offer's", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.inbound.payTo = OTHER_RECIPIENT; }), NOW)],
    ["offer without a recipient", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { delete q.source.offer.payTo; }), NOW)],
    ["quote without a declared inbound recipient", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { delete q.private.inbound.payTo; }), NOW)],
    ["both recipients missing", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { delete q.source.offer.payTo; delete q.private.inbound.payTo; }), NOW)],
    ["non-address recipients that differ only in case", "inbound_recipient_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.payTo = "RecipientA"; q.private.inbound.payTo = "recipienta"; }), NOW)],
    ["offer without a route binding", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { delete q.source.offer.extra; }), NOW)],
    ["route binding of another kind (dynamic)", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ kind: "dynamic" }); }), NOW)],
    ["route binding for another profile", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ profile: "priv-other" }); }), NOW)],
    ["route binding for another method", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ method: "POST" }); }), NOW)],
    ["route binding for another host", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ url: "https://evil.example.com/v1/price" }); }), NOW)],
    ["route binding for another path", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ url: "https://api.example.com/v1/other" }); }), NOW)],
    ["route binding for another intent digest", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = binding({ digest: "cd".repeat(32) }); }), NOW)],
    ["route binding with an extra element", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = `${binding()}|x`; }), NOW)],
    ["route binding that is not URI-encoded", "route_binding_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.extra.routeBinding = `private|priv-a-x402-get|GET|https://api.example.com/v1/price|${"ab".repeat(32)}`; }), NOW)],
    ["total above the per-call cap", "per_call_cap_exceeded", () => checkQuote(mandate({ perCallMaxTotal: "10999" }), emptyLedger, intent(), quote(), NOW)],
    ["total above the intent's inbound limit", "per_call_cap_exceeded", () => checkQuote(mandate(), emptyLedger, intent({ inboundMaxTotal: "10999" }), quote(), NOW)],
    ["upstream recipient differs", "outbound_terms_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.outbound.payTo = USDC; }), NOW)],
    ["upstream network differs", "outbound_terms_mismatch", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.outbound.network = "eip155:1"; }), NOW)],
    ["upstream amount above the allowed cap", "upstream_cap_exceeded", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.outbound.amount = "10001"; q.private.inbound.total = "11001"; q.pricing.total = "11001"; q.source.offer.amount = "11001"; }), NOW)],
    ["total below the upstream amount", "inbound_total_inconsistent", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.inbound.total = "9000"; q.pricing.total = "9000"; q.source.offer.amount = "9000"; }), NOW)],
    ["MPC mode when only proxy is accepted", "tls_mode_not_accepted", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { delete q.private.tls; }), NOW)],
    ["unknown TLS mode", "tls_mode_unknown", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.tls = { mode: "direct" }; }), NOW)],
    ["total cap exceeded with earlier spending", "total_cap_exceeded", () => checkQuote(mandate(), { consumed: 20_000n, calls: 1, usedOrderIds: new Set() }, intent({ callNumber: 2, orderId: deriveOrderId("task-1", 2, random16) }), quote((q) => { q.private.orderId = deriveOrderId("task-1", 2, random16); }), NOW)],
    ["call count exceeded", "max_calls_exceeded", () => checkQuote(mandate({ maxCalls: 1 }), { consumed: 0n, calls: 1, usedOrderIds: new Set() }, intent({ callNumber: 2, orderId: deriveOrderId("task-1", 2, random16) }), quote((q) => { q.private.orderId = deriveOrderId("task-1", 2, random16); }), NOW)],
    ["non-decimal amount", "quote_malformed", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private.inbound.total = "1e4"; }), NOW)],
    ["missing private section", "quote_malformed", () => checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.private = null; }), NOW)],
  ];
  for (const [name, reason, run] of refusals) {
    it(`refuses: ${name}`, () => {
      expect(run()).toEqual({ ok: false, reason });
    });
  }

  it("builds the route binding in the Router's form: five URI-encoded elements joined by '|'", () => {
    expect(expectedRouteBinding("priv-a-x402-get", "GET", "api.example.com", "/v1/price", "ab".repeat(32))).toBe(`private|priv-a-x402-get|GET|https%3A%2F%2Fapi.example.com%2Fv1%2Fprice|${"ab".repeat(32)}`);
    expect(expectedRouteBinding("p|q", "GET", "api.example.com", "/a b", "00")).toBe("private|p%7Cq|GET|https%3A%2F%2Fapi.example.com%2Fa%20b|00");
  });

  it("accepts an offer recipient that differs from the declared one only in address letter case", () => {
    const decision = checkQuote(mandate(), emptyLedger, intent(), quote((q) => { q.source.offer.payTo = ROUTER_PAY_TO.toLowerCase(); }), NOW);
    expect(decision.ok).toBe(true);
  });

  it("accepts MPC mode when the mandate lists it", () => {
    const decision = checkQuote(mandate({ acceptTlsModes: ["proxy", "mpc"] }), emptyLedger, intent(), quote((q) => { delete q.private.tls; }), NOW);
    expect(decision).toMatchObject({ ok: true, tlsMode: "mpc" });
  });

  it("allows spending exactly up to the total cap and not one unit more", () => {
    const second = intent({ callNumber: 2, orderId: deriveOrderId("task-1", 2, random16) });
    const q = quote((x) => { x.private.orderId = second.orderId; });
    expect(checkQuote(mandate(), { consumed: 19_000n, calls: 1, usedOrderIds: new Set() }, second, q, NOW).ok).toBe(true);
    expect(checkQuote(mandate(), { consumed: 19_001n, calls: 1, usedOrderIds: new Set() }, second, q, NOW)).toEqual({ ok: false, reason: "total_cap_exceeded" });
  });
});

describe("policy: checks before any I/O", () => {
  const target = { method: "GET", host: "api.example.com", path: "/v1/price" };

  it("passes an allowed API inside the mandate", () => {
    expect(precheck(mandate(), emptyLedger, target, NOW).ok).toBe(true);
  });
  it("refuses an API outside the mandate", () => {
    expect(precheck(mandate(), emptyLedger, { ...target, host: "other.example.com" }, NOW)).toEqual({ ok: false, reason: "api_not_allowed" });
  });
  it("refuses an expired mandate, an exhausted count and an exhausted total", () => {
    expect(precheck(mandate(), emptyLedger, target, 601_000)).toEqual({ ok: false, reason: "mandate_expired" });
    expect(precheck(mandate(), { consumed: 0n, calls: 3, usedOrderIds: new Set() }, target, NOW)).toEqual({ ok: false, reason: "max_calls_exceeded" });
    expect(precheck(mandate(), { consumed: 30_000n, calls: 2, usedOrderIds: new Set() }, target, NOW)).toEqual({ ok: false, reason: "total_cap_exceeded" });
  });
});

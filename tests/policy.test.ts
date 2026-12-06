import { describe, expect, it } from "vitest";

import { checkQuote, expectedRouteBinding, precheck, type IntentFacts, type LedgerSummary, type QuoteForPolicy } from "../agents/requester/src/policy.js";
import { deriveOrderId, inboundAssetOf, parseMandate, ZUSDC_PIN, type Mandate } from "../packages/protocol/src/index.js";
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

// ---------------------------------------------------------------------------------------------------------------
// zUSDC inbound (requester-executor design 14.3, ZT-2): the mandate chooses the asset; the pin is part of the check
// ---------------------------------------------------------------------------------------------------------------

const ZUSDC = ZUSDC_PIN.assetAddress;
/** A per-order receiving address (no relation to the Router recipient the USDC tests pin). */
const ORDER_ADDRESS = "0xff4FD910304D0D282895Ce5607Deb554424E7596";
const QUOTE_ID = `0x${"5b".repeat(32)}`;
/** The offer's validity in Unix SECONDS: 120 s after `NOW` (which is in milliseconds). */
const EXPIRES_AT = NOW / 1000 + 120;

/** `quote()` as the Router returns it for a zUSDC profile: the members and forms of the recorded quote fixture. */
function zusdcQuote(edit: (q: Record<string, any>) => void = () => undefined): QuoteForPolicy {
  return quote((q) => {
    const routeBinding = q.source.offer.extra.routeBinding as string;
    q.quoteId = QUOTE_ID;
    q.source = {
      rail: "subetha-exact",
      amount: "11000",
      asset: ZUSDC,
      decimals: 6,
      network: "eip155:84532",
      payTo: ORDER_ADDRESS,
      expiresAt: EXPIRES_AT,
      offer: { scheme: "exact", network: "eip155:84532", asset: ZUSDC, amount: "11000", payTo: ORDER_ADDRESS, maxTimeoutSeconds: 150, extra: { name: "zERC20 USD Coin", version: "1", challengeNonce: QUOTE_ID, expiresAt: EXPIRES_AT, routeBinding, fundsMoveOnCredential: false } },
    };
    q.pricing = { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000", sourceDecimals: 6, destinationDecimals: 6 };
    q.approval = { required: true, boundTo: QUOTE_ID, deadlineMs: EXPIRES_AT * 1000 };
    q.private.inbound = { rail: "subetha-exact", network: "eip155:84532", asset: ZUSDC, payTo: ORDER_ADDRESS, total: "11000", fee: "1000" };
    q.disclosures = { fundsMoveOnCredential: false };
    edit(q);
  });
}
const zusdcMandate = (overrides: Record<string, unknown> = {}): Mandate => mandate({ inbound: { network: "eip155:84532", asset: ZUSDC }, ...overrides });

describe("policy: a mandate that pays in zUSDC (the pin of design 14.3 is part of the mandate check)", () => {
  it("accepts a zUSDC quote in the recorded form and reports the three amounts", () => {
    expect(inboundAssetOf(zusdcMandate().inbound)?.asset).toBe("zusdc");
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), zusdcQuote(), NOW)).toMatchObject({ ok: true, total: "11000", upstream: "10000", routerFee: "1000", tlsMode: "proxy" });
  });

  it("never mixes the assets: a USDC quote under a zUSDC mandate, and a zUSDC quote under a USDC mandate, are refused", () => {
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), quote(), NOW)).toEqual({ ok: false, reason: "inbound_asset_mismatch" });
    expect(checkQuote(mandate(), emptyLedger, intent(), zusdcQuote(), NOW)).toEqual({ ok: false, reason: "inbound_asset_mismatch" });
    // A zUSDC quote whose three asset members all say USDC is not paid under a zUSDC mandate either.
    const relabelled = zusdcQuote((q) => {
      for (const part of [q.source, q.source.offer, q.private.inbound]) part.asset = USDC;
    });
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), relabelled, NOW)).toEqual({ ok: false, reason: "inbound_asset_mismatch" });
  });

  const rows: readonly (readonly [string, (q: Record<string, any>) => void, string])[] = [
    ["the rail of the quote's source", (q) => void (q.source.rail = "x402"), "inbound_rail_mismatch"],
    ["the rail of the quote's inbound leg", (q) => void (q.private.inbound.rail = "x402"), "inbound_rail_mismatch"],
    ["the network of the quote's source", (q) => void (q.source.network = "eip155:8453"), "inbound_asset_mismatch"],
    ["the token of the quote's source", (q) => void (q.source.asset = USDC), "inbound_asset_mismatch"],
    ["the decimals of the source", (q) => void (q.source.decimals = 18), "inbound_decimals_mismatch"],
    ["the decimals the pricing converts from", (q) => void (q.pricing.sourceDecimals = 18), "inbound_decimals_mismatch"],
    ["the decimals the pricing converts to", (q) => void (q.pricing.destinationDecimals = 18), "inbound_decimals_mismatch"],
    ["the offer's scheme", (q) => void (q.source.offer.scheme = "upto"), "inbound_scheme_mismatch"],
    ["the EIP-712 domain name", (q) => void (q.source.offer.extra.name = "USD Coin"), "inbound_domain_mismatch"],
    ["the EIP-712 domain version", (q) => void (q.source.offer.extra.version = "2"), "inbound_domain_mismatch"],
    ["the nonce (another order's id)", (q) => void (q.source.offer.extra.challengeNonce = `0x${"5c".repeat(32)}`), "inbound_nonce_mismatch"],
    ["the quote id (the nonce no longer equals it)", (q) => void (q.quoteId = `0x${"5c".repeat(32)}`), "inbound_nonce_mismatch"],
    ["a quote without an id", (q) => void delete q.quoteId, "inbound_nonce_mismatch"],
    ["a validity one millisecond past the quote's deadline", (q) => void (q.approval.deadlineMs = EXPIRES_AT * 1000 - 1), "inbound_validity_mismatch"],
    ["a quote deadline given in seconds (compared as milliseconds, never converted silently)", (q) => void (q.approval.deadlineMs = EXPIRES_AT + 100_000), "inbound_validity_mismatch"],
    ["a source expiry that differs from the offer's", (q) => void (q.source.expiresAt = EXPIRES_AT + 1), "inbound_validity_mismatch"],
    ["a validity of 151 s (a widened Router window)", (q) => void [(q.source.offer.extra.expiresAt = EXPIRES_AT + 31), (q.source.expiresAt = EXPIRES_AT + 31), (q.approval.deadlineMs = (EXPIRES_AT + 31) * 1000)], "inbound_validity_too_long"],
    ["a validity given in milliseconds", (q) => void (q.source.offer.extra.expiresAt = EXPIRES_AT * 1000), "inbound_validity_too_long"],
    ["a validity given as a string", (q) => void (q.source.offer.extra.expiresAt = String(EXPIRES_AT)), "inbound_validity_too_long"],
    ["a source amount that differs from the offer's", (q) => void (q.source.amount = "10999"), "inbound_total_inconsistent"],
    ["a recipient of the quote's source that differs from the offer's", (q) => void (q.source.payTo = OTHER_RECIPIENT), "inbound_recipient_mismatch"],
    ["an offer recipient that differs from the quote's", (q) => void (q.source.offer.payTo = OTHER_RECIPIENT), "inbound_recipient_mismatch"],
    ["funds that move when the credential is made", (q) => void (q.source.offer.extra.fundsMoveOnCredential = true), "inbound_funds_move_on_credential"],
    ["no statement about when funds move", (q) => void delete q.source.offer.extra.fundsMoveOnCredential, "inbound_funds_move_on_credential"],
    ["the quote's disclosure that funds move on the credential", (q) => void (q.disclosures.fundsMoveOnCredential = true), "inbound_funds_move_on_credential"],
  ];
  it.each(rows)("refuses a zUSDC quote with %s changed", (_name, edit, reason) => {
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), zusdcQuote(edit), NOW)).toEqual({ ok: false, reason });
  });

  it("holds the total to the mandate's per-call cap AND to the rail's cap of 20,000 base units, each with its own refusal", () => {
    const priced = (total: string) =>
      zusdcQuote((q) => {
        for (const part of [q.source, q.source.offer]) part.amount = total;
        q.pricing.total = total;
        q.private.inbound.total = total;
      });
    // The mandate's own cap (12,000 here) comes first and is the existing refusal.
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), priced("12001"), NOW)).toEqual({ ok: false, reason: "per_call_cap_exceeded" });
    // A mandate that allows more than the rail does: the rail's cap refuses, at exactly one unit above it.
    const wide = { perCallMaxTotal: "25000", totalMax: "60000" };
    expect(checkQuote(zusdcMandate(wide), emptyLedger, intent({ inboundMaxTotal: "25000" }), priced("20000"), NOW)).toMatchObject({ ok: true, total: "20000" });
    expect(checkQuote(zusdcMandate(wide), emptyLedger, intent({ inboundMaxTotal: "25000" }), priced("20001"), NOW)).toEqual({ ok: false, reason: "rail_cap_exceeded" });
    // The same 20,001 under a USDC mandate is not refused by a rail cap: USDC has none (unchanged).
    const usdcPriced = quote((q) => {
      q.source.offer.amount = "20001";
      q.pricing.total = "20001";
      q.private.inbound.total = "20001";
    });
    expect(checkQuote(mandate(wide), emptyLedger, intent({ inboundMaxTotal: "25000" }), usdcPriced, NOW)).toMatchObject({ ok: true, total: "20001" });
  });

  it("applies the lifetime bound on the requester's clock: 150.000 s and 10.000 s accepted, 150.001 s and 9.999 s refused", () => {
    const expiresMs = EXPIRES_AT * 1000;
    const at = (nowMs: number) => checkQuote(zusdcMandate(), emptyLedger, intent(), zusdcQuote(), nowMs);
    expect(at(expiresMs - 150_000)).toMatchObject({ ok: true });
    expect(at(expiresMs - 150_001)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
    expect(at(expiresMs - 10_000)).toMatchObject({ ok: true });
    expect(at(expiresMs - 9_999)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
  });

  it("compares the recipient with the quote and with nothing else: any per-order address the quote and the offer agree on is accepted", () => {
    for (const address of [OTHER_RECIPIENT, ROUTER_PAY_TO, "0x00000000000000000000000000000000000000Aa"]) {
      const q = zusdcQuote((edited) => {
        for (const part of [edited.source, edited.source.offer, edited.private.inbound]) part.payTo = address;
      });
      expect(checkQuote(zusdcMandate(), emptyLedger, intent(), q, NOW), address).toMatchObject({ ok: true });
    }
    // A recipient that is not an address is refused even when all three members agree on it.
    const named = zusdcQuote((edited) => {
      for (const part of [edited.source, edited.source.offer, edited.private.inbound]) part.payTo = "router";
    });
    expect(checkQuote(zusdcMandate(), emptyLedger, intent(), named, NOW)).toEqual({ ok: false, reason: "inbound_recipient_mismatch" });
  });

  it("leaves a USDC mandate's check exactly as it was: none of the zUSDC rows is read for it", () => {
    // The USDC quote of this file has no rail, decimals, domain, nonce, validity or funds statement at all.
    expect(checkQuote(mandate(), emptyLedger, intent(), quote(), NOW)).toEqual({ ok: true, api: mandate().allow[0], total: "11000", upstream: "10000", routerFee: "1000", tlsMode: "proxy" });
    // And values a zUSDC pin would refuse do not refuse a USDC quote.
    const odd = quote((q) => {
      q.source.rail = "subetha-exact";
      q.source.decimals = 18;
      q.source.offer.extra.name = "anything";
      q.source.offer.extra.expiresAt = "soon";
      q.source.offer.extra.fundsMoveOnCredential = true;
      q.quoteId = "quote-1";
    });
    expect(checkQuote(mandate(), emptyLedger, intent(), odd, NOW)).toMatchObject({ ok: true, total: "11000" });
    // The pinned-recipient rule of USDC is the offer-equals-quote rule plus the signer's pin (tested with the signer).
    expect(checkQuote(mandate(), emptyLedger, intent(), quote((q) => void (q.source.offer.payTo = OTHER_RECIPIENT)), NOW)).toEqual({ ok: false, reason: "inbound_recipient_mismatch" });
  });
});

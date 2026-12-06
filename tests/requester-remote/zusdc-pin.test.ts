/**
 * ZT-2, ZT-3 (requester-executor design 14.3, 14.7; requirements Z-6, Z-7, Z-8, T-18): what the requester pins for a
 * payment in zUSDC, at the three places it is enforced —
 *   A. `checkInboundPin` on the Router's RECORDED quote (the fixture handed over by the Router repository, byte for
 *      byte: `fixtures/zusdc-quote.json`): every row mutated gives its refusal;
 *   B. the signer of the toolkit's Router port (`routerFromAccess` with `ZUSDC_PIN`): the same rows, each refused
 *      BEFORE the funding key is read (counted outside the code under test), with the signer's own clock;
 *   C. the planner (`planCall`): nothing is reserved for a quote the policy refuses, nothing is signed for a quote
 *      that lapsed or left the lifetime bound between the policy check and the signer, and the two assets are never
 *      exchanged for one another.
 * No network and no funds: the Router is a double, and the key is a fixed test value that holds nothing.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readLedger, summarize } from "../../agents/requester/src/ledger.js";
import { callDirOf, planCall, ZUSDC_DISCLOSURES, WITNESS_DISCLOSURES } from "../../agents/requester/src/plan-call.js";
import { checkInboundPin } from "../../agents/requester/src/policy.js";
import { routerFromAccess, type PrivateQuote } from "../../agents/requester/src/router.js";
import { inboundAssetOf, MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS, MIN_ZUSDC_AUTHORIZATION_REMAINING_MS, parseMandate, ZUSDC_PIN, type UsdcPin } from "../../packages/protocol/src/index.js";
import { createX402Payer } from "../../packages/router-client/src/index.js";
import { writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { mandateDoc } from "../helpers.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

const FIXTURE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "zusdc-quote.json");
const FIXTURE_BYTES = readFileSync(FIXTURE_FILE);
type Quote = Record<string, any>;
const recorded = (edit: (q: Quote) => void = () => undefined): PrivateQuote => {
  const q = JSON.parse(FIXTURE_BYTES.toString("utf8")) as Quote;
  edit(q);
  return q as unknown as PrivateQuote;
};
/** The recorded offer's validity, Unix SECONDS, and the same instant in the requester's milliseconds. */
const EXPIRES_AT_S: number = (recorded() as unknown as Quote).source.offer.extra.expiresAt;
const EXPIRES_AT_MS = EXPIRES_AT_S * 1000;
/** A requester clock 120 s before the recorded offer ends (the Router's normal window). */
const AT = EXPIRES_AT_MS - 120_000;

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const OTHER = "0x00000000000000000000000000000000000a77ac";
const OTHER_ID = `0x${"5c".repeat(32)}`;

/**
 * One changed row of design 14.3. `reason`: what `checkInboundPin` answers. `planned`: what `planCall` answers when
 * an earlier, existing check of the mandate meets the change first (absent: the same code).
 */
interface Row {
  readonly name: string;
  readonly edit: (q: Quote) => void;
  readonly reason: string;
  readonly planned?: string;
}
const all = (q: Quote): Quote[] => [q.source, q.source.offer, q.private.inbound];
const ROWS: readonly Row[] = [
  // rail
  { name: "source.rail", edit: (q) => void (q.source.rail = "x402"), reason: "inbound_rail_mismatch" },
  { name: "private.inbound.rail", edit: (q) => void (q.private.inbound.rail = "x402"), reason: "inbound_rail_mismatch" },
  { name: "source.rail removed", edit: (q) => void delete q.source.rail, reason: "inbound_rail_mismatch" },
  // chain
  { name: "source.network", edit: (q) => void (q.source.network = "eip155:8453"), reason: "inbound_asset_mismatch" },
  { name: "private.inbound.network", edit: (q) => void (q.private.inbound.network = "eip155:8453"), reason: "inbound_asset_mismatch" },
  { name: "offer.network", edit: (q) => void (q.source.offer.network = "eip155:8453"), reason: "inbound_asset_mismatch" },
  { name: "every network (another chain throughout)", edit: (q) => void all(q).forEach((part) => void (part.network = "eip155:8453")), reason: "inbound_asset_mismatch" },
  // token contract
  { name: "source.asset", edit: (q) => void (q.source.asset = USDC), reason: "inbound_asset_mismatch" },
  { name: "private.inbound.asset", edit: (q) => void (q.private.inbound.asset = USDC), reason: "inbound_asset_mismatch" },
  { name: "offer.asset", edit: (q) => void (q.source.offer.asset = USDC), reason: "inbound_asset_mismatch" },
  { name: "every asset (USDC throughout, on the zUSDC rail)", edit: (q) => void all(q).forEach((part) => void (part.asset = USDC)), reason: "inbound_asset_mismatch" },
  { name: "every asset (an unknown token throughout)", edit: (q) => void all(q).forEach((part) => void (part.asset = OTHER)), reason: "inbound_asset_mismatch" },
  // decimals
  { name: "source.decimals", edit: (q) => void (q.source.decimals = 18), reason: "inbound_decimals_mismatch" },
  { name: "source.decimals removed", edit: (q) => void delete q.source.decimals, reason: "inbound_decimals_mismatch" },
  { name: "pricing.sourceDecimals", edit: (q) => void (q.pricing.sourceDecimals = 18), reason: "inbound_decimals_mismatch" },
  { name: "pricing.destinationDecimals", edit: (q) => void (q.pricing.destinationDecimals = 8), reason: "inbound_decimals_mismatch" },
  // scheme
  { name: "offer.scheme", edit: (q) => void (q.source.offer.scheme = "upto"), reason: "inbound_scheme_mismatch" },
  { name: "offer.scheme removed", edit: (q) => void delete q.source.offer.scheme, reason: "inbound_scheme_mismatch" },
  // EIP-712 domain
  { name: "extra.name (USDC's domain name)", edit: (q) => void (q.source.offer.extra.name = "USDC"), reason: "inbound_domain_mismatch" },
  { name: "extra.name removed", edit: (q) => void delete q.source.offer.extra.name, reason: "inbound_domain_mismatch" },
  { name: "extra.version", edit: (q) => void (q.source.offer.extra.version = "2"), reason: "inbound_domain_mismatch" },
  { name: "extra.version as a number", edit: (q) => void (q.source.offer.extra.version = 1), reason: "inbound_domain_mismatch" },
  // nonce
  { name: "extra.challengeNonce (another order)", edit: (q) => void (q.source.offer.extra.challengeNonce = OTHER_ID), reason: "inbound_nonce_mismatch" },
  { name: "quoteId (the nonce stays)", edit: (q) => void (q.quoteId = OTHER_ID), reason: "inbound_nonce_mismatch" },
  { name: "extra.challengeNonce in another letter case", edit: (q) => void (q.source.offer.extra.challengeNonce = `0x${String(q.quoteId).slice(2).toUpperCase()}`), reason: "inbound_nonce_mismatch" },
  { name: "extra.challengeNonce without 0x", edit: (q) => void [(q.source.offer.extra.challengeNonce = String(q.quoteId).slice(2)), (q.quoteId = String(q.quoteId).slice(2))], reason: "inbound_nonce_mismatch" },
  { name: "a quote id that is not bytes32 (the nonce equal to it)", edit: (q) => void [(q.quoteId = "quote-1"), (q.source.offer.extra.challengeNonce = "quote-1")], reason: "inbound_nonce_mismatch" },
  { name: "extra.challengeNonce removed", edit: (q) => void delete q.source.offer.extra.challengeNonce, reason: "inbound_nonce_mismatch" },
  // validity against the quote
  { name: "approval.deadlineMs one millisecond before the validity", edit: (q) => void (q.approval.deadlineMs = q.source.offer.extra.expiresAt * 1000 - 1), reason: "inbound_validity_mismatch" },
  { name: "source.expiresAt differs from the offer's", edit: (q) => void (q.source.expiresAt = q.source.offer.extra.expiresAt - 1), reason: "inbound_validity_mismatch" },
  { name: "approval.deadlineMs as a string", edit: (q) => void (q.approval.deadlineMs = String(q.approval.deadlineMs)), reason: "inbound_validity_mismatch", planned: "quote_malformed" },
  // lifetime: the value itself
  { name: "extra.expiresAt in milliseconds", edit: (q) => void (q.source.offer.extra.expiresAt = q.source.offer.extra.expiresAt * 1000), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt a float", edit: (q) => void (q.source.offer.extra.expiresAt = q.source.offer.extra.expiresAt + 0.5), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt a string", edit: (q) => void (q.source.offer.extra.expiresAt = String(q.source.offer.extra.expiresAt)), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt 0", edit: (q) => void (q.source.offer.extra.expiresAt = 0), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt negative", edit: (q) => void (q.source.offer.extra.expiresAt = -q.source.offer.extra.expiresAt), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt 2^53", edit: (q) => void (q.source.offer.extra.expiresAt = 2 ** 53), reason: "inbound_validity_too_long" },
  { name: "extra.expiresAt removed", edit: (q) => void delete q.source.offer.extra.expiresAt, reason: "inbound_validity_too_long" },
  // amount
  { name: "offer.amount alone", edit: (q) => void (q.source.offer.amount = "11001"), reason: "inbound_total_inconsistent" },
  { name: "source.amount alone", edit: (q) => void (q.source.amount = "10999"), reason: "inbound_total_inconsistent" },
  // Each of these two is compared inside the pin itself (parts A and B call it without the mandate check before it).
  { name: "pricing.total alone", edit: (q) => void (q.pricing.total = "10999"), reason: "inbound_total_inconsistent" },
  { name: "private.inbound.total alone", edit: (q) => void (q.private.inbound.total = "10999"), reason: "inbound_total_inconsistent" },
  { name: "offer.amount not a decimal string", edit: (q) => void (q.source.offer.amount = 11000), reason: "quote_malformed", planned: "inbound_total_inconsistent" },
  // recipient: the quote's, and nothing else
  { name: "offer.payTo alone", edit: (q) => void (q.source.offer.payTo = OTHER), reason: "inbound_recipient_mismatch" },
  { name: "private.inbound.payTo alone", edit: (q) => void (q.private.inbound.payTo = OTHER), reason: "inbound_recipient_mismatch" },
  { name: "source.payTo alone", edit: (q) => void (q.source.payTo = OTHER), reason: "inbound_recipient_mismatch" },
  { name: "a recipient that is not an address (throughout)", edit: (q) => void all(q).forEach((part) => void (part.payTo = "the-router")), reason: "inbound_recipient_mismatch" },
  // funds move on the credential
  { name: "extra.fundsMoveOnCredential true", edit: (q) => void (q.source.offer.extra.fundsMoveOnCredential = true), reason: "inbound_funds_move_on_credential" },
  { name: "extra.fundsMoveOnCredential removed", edit: (q) => void delete q.source.offer.extra.fundsMoveOnCredential, reason: "inbound_funds_move_on_credential" },
  { name: "disclosures.fundsMoveOnCredential true", edit: (q) => void (q.disclosures.fundsMoveOnCredential = true), reason: "inbound_funds_move_on_credential" },
];
/** The total in every place the quote states it. */
const priced = (total: string) => (q: Quote): void => {
  q.source.amount = total;
  q.source.offer.amount = total;
  q.pricing.total = total;
  q.private.inbound.total = total;
};

describe("A. the pin on the Router's recorded zUSDC quote (checkInboundPin)", () => {
  it("the fixture is the file the Router repository handed over, unchanged", () => {
    // sha256 of the bytes copied from the Router worktree (tests/fixtures/private-subetha-exact/private-quote.json).
    expect(createHash("sha256").update(FIXTURE_BYTES).digest("hex")).toBe("bf47539c9c47ff73b66b5bcb8585b76f38a5e0337a4cfb4f60629005e5a13cac");
  });

  it("freezes the forms the Router really sends: nonce = quote id as one bytes32 string, validity in seconds, deadline in milliseconds", () => {
    const q = recorded() as unknown as Quote;
    expect(q.quoteId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(q.source.offer.extra.challengeNonce).toBe(q.quoteId);
    expect(q.approval.boundTo).toBe(q.quoteId);
    // Seconds on the offer, milliseconds on the approval: the same instant, three orders of magnitude apart.
    expect(Number.isSafeInteger(q.source.offer.extra.expiresAt)).toBe(true);
    expect(q.source.offer.extra.expiresAt).toBe(1796469048);
    expect(q.source.expiresAt).toBe(q.source.offer.extra.expiresAt);
    expect(q.approval.deadlineMs).toBe(q.source.offer.extra.expiresAt * 1000);
    expect(q.source).toMatchObject({ rail: ZUSDC_PIN.rail, network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress, decimals: 6 });
    expect(q.source.offer).toMatchObject({ scheme: "exact", network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress });
    expect(q.source.offer.extra).toMatchObject({ name: ZUSDC_PIN.domain.name, version: ZUSDC_PIN.domain.version, fundsMoveOnCredential: false });
    expect(q.private.inbound.payTo).toBe(q.source.offer.payTo);
    expect(inboundAssetOf({ network: q.source.network, asset: q.source.asset })?.asset).toBe("zusdc");
  });

  it("accepts the recorded quote inside the Router's window", () => {
    expect(checkInboundPin(ZUSDC_PIN, recorded(), AT)).toEqual({ ok: true });
  });

  it.each(ROWS)("refuses the recorded quote with $name changed: $reason", (row) => {
    expect(checkInboundPin(ZUSDC_PIN, recorded(row.edit), AT)).toEqual({ ok: false, reason: row.reason });
  });

  it("the lifetime bound, in the Router's real format: 150.000 s and 10.000 s accepted; 150.001 s and 9.999 s refused; expired refused", () => {
    expect(MAX_ZUSDC_AUTHORIZATION_LIFETIME_MS).toBe(150_000);
    expect(MIN_ZUSDC_AUTHORIZATION_REMAINING_MS).toBe(10_000);
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_MS - 150_000)).toEqual({ ok: true });
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_MS - 150_001)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_MS - 10_000)).toEqual({ ok: true });
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_MS - 9_999)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_MS)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
    // A requester clock given in seconds (a unit mistake on this side) is 56 years early: refused, never signed.
    expect(checkInboundPin(ZUSDC_PIN, recorded(), EXPIRES_AT_S - 120)).toEqual({ ok: false, reason: "inbound_validity_too_long" });
    // A quote deadline given in seconds is compared as milliseconds: the validity lies far past it.
    expect(checkInboundPin(ZUSDC_PIN, recorded((q) => void (q.approval.deadlineMs = EXPIRES_AT_S)), AT)).toEqual({ ok: false, reason: "inbound_validity_mismatch" });
  });

  it("the rail's cap: 20,000 base units accepted, 20,001 refused, whatever a mandate would allow", () => {
    expect(ZUSDC_PIN.maxAmount).toBe(20000n);
    expect(checkInboundPin(ZUSDC_PIN, recorded(priced("20000")), AT)).toEqual({ ok: true });
    expect(checkInboundPin(ZUSDC_PIN, recorded(priced("20001")), AT)).toEqual({ ok: false, reason: "rail_cap_exceeded" });
  });

  it("there is no pinned recipient: any address the quote and its offer agree on passes, also the USDC Router recipient", () => {
    for (const address of [OTHER, "0x5cb0000000000000000000000000000000DC3d00", "0x00000000000000000000000000000000000000Bb"]) {
      const q = recorded((edited) => void all(edited).forEach((part) => void (part.payTo = address)));
      expect(checkInboundPin(ZUSDC_PIN, q, AT), address).toEqual({ ok: true });
    }
    // Hex case alone is not a difference.
    expect(checkInboundPin(ZUSDC_PIN, recorded((q) => void (q.source.offer.payTo = String(q.source.offer.payTo).toLowerCase())), AT)).toEqual({ ok: true });
  });

  it("the USDC pin is the triple it always was: the pinned recipient, network and token; the zUSDC quote never satisfies it", () => {
    const pin: UsdcPin = { asset: "usdc", network: "eip155:84532", assetAddress: USDC, payTo: "0x5cb0000000000000000000000000000000DC3d00" };
    const usdcQuote = (payTo: string, edit: (offer: Quote) => void = () => undefined): PrivateQuote => {
      const offer: Quote = { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo, extra: {} };
      edit(offer);
      return { source: { offer }, pricing: {}, private: {}, approval: {} } as unknown as PrivateQuote;
    };
    expect(checkInboundPin(pin, usdcQuote(pin.payTo), AT)).toEqual({ ok: true });
    expect(checkInboundPin(pin, usdcQuote(pin.payTo.toLowerCase()), AT)).toEqual({ ok: true });
    expect(checkInboundPin(pin, usdcQuote(OTHER), AT)).toEqual({ ok: false, reason: "inbound_recipient_mismatch" });
    expect(checkInboundPin(pin, usdcQuote(pin.payTo, (offer) => void (offer.network = "eip155:8453")), AT)).toEqual({ ok: false, reason: "inbound_asset_mismatch" });
    expect(checkInboundPin(pin, recorded(), AT)).toEqual({ ok: false, reason: "inbound_asset_mismatch" });
    // And the reverse: a USDC quote under the zUSDC pin.
    expect(checkInboundPin(ZUSDC_PIN, usdcQuote(pin.payTo), AT).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// B. The signer
// ---------------------------------------------------------------------------------------------------------------

/** A fixed test key (thirty-two bytes of 0x01): it holds nothing anywhere. Built here, never a literal in a file. */
const TEST_KEY = `0x${"01".repeat(32)}`;
const ACCESS = { baseUrl: "https://router.invalid", principalId: "p", token: "t" };

function signer(pin: Parameters<typeof routerFromAccess>[2], clock: () => number) {
  const counter = { keyReads: 0 };
  const router = routerFromAccess(
    ACCESS,
    () => {
      counter.keyReads += 1;
      return TEST_KEY;
    },
    pin,
    clock,
  );
  return { router, counter };
}
const decoded = (credential: string): Quote => JSON.parse(Buffer.from(credential, "base64").toString("utf8")) as Quote;

describe("B. the signer with the zUSDC pin (routerFromAccess): every row again, before the key is read", () => {
  it("signs the recorded offer with its quote: the recipient, value, nonce and validity signed are the offer's, validity unchanged in seconds", async () => {
    const { router, counter } = signer(ZUSDC_PIN, () => AT);
    const quote = recorded();
    const credential = decoded(await router.signInbound(quote.source.offer, { quote }));
    expect(counter.keyReads).toBe(1);
    const q = quote as unknown as Quote;
    expect(credential.payload.authorization).toMatchObject({ to: q.source.offer.payTo, value: "11000", validAfter: "0", validBefore: String(EXPIRES_AT_S), nonce: q.quoteId });
    expect(credential.payload.challengeNonce).toBe(q.quoteId);
    expect(credential.accepted).toEqual(q.source.offer);
  });

  it.each(ROWS)("signs nothing and reads no key with $name changed", async (row) => {
    const { router, counter } = signer(ZUSDC_PIN, () => AT);
    const quote = recorded(row.edit);
    await expect(router.signInbound(quote.source.offer, { quote })).rejects.toThrow();
    expect(counter.keyReads).toBe(0);
  });

  it("signs a zUSDC offer only with the quote it belongs to: no quote, another quote's offer, or an offer altered after the check", async () => {
    const { router, counter } = signer(ZUSDC_PIN, () => AT);
    const quote = recorded();
    await expect(router.signInbound(quote.source.offer)).rejects.toThrow(/only with the quote it belongs to/);
    // The offer handed to the signer pays someone else than the quote that was checked.
    const altered = { ...(quote.source.offer as Quote), payTo: OTHER };
    await expect(router.signInbound(altered, { quote })).rejects.toThrow(/only with the quote it belongs to/);
    const widened = { ...(quote.source.offer as Quote), amount: "20000" };
    await expect(router.signInbound(widened, { quote })).rejects.toThrow(/only with the quote it belongs to/);
    expect(counter.keyReads).toBe(0);
  });

  it("what is checked is what is signed: an offer or a quote whose terms are inherited, computed on reading or not plain data signs nothing, and no key is read", async () => {
    const { router, counter } = signer(ZUSDC_PIN, () => AT);
    const valid = recorded();
    const validOffer = valid.source.offer as Quote;
    const refused = async (offer: unknown, quote: unknown, name: string): Promise<void> => {
      await expect(router.signInbound(offer, { quote: quote as PrivateQuote }), name).rejects.toThrow();
      expect(counter.keyReads, name).toBe(0);
    };
    // The review's reproduction: both objects have no own member, so they compare equal as own data — the quote's
    // offer inherits the valid terms that are checked, the offer to sign inherits 999,999 units (above the cap).
    const inheritedValid = Object.create(validOffer) as Quote;
    const inheritedOverCap = Object.create({ ...validOffer, amount: "999999" }) as Quote;
    await refused(inheritedOverCap, { ...(valid as unknown as Quote), source: { ...(valid.source as Quote), offer: inheritedValid } }, "inherited terms on both");
    // The offer to sign inherits everything from the valid offer and overrides nothing visibly.
    await refused(Object.create(validOffer), valid, "an offer that only inherits");
    // An over-cap amount hidden behind the prototype of an otherwise equal own-data offer.
    const shadowed = Object.assign(Object.create({ amount: "999999" }) as Quote, { ...validOffer }) as Quote;
    delete shadowed.amount;
    await refused(shadowed, valid, "an inherited amount above the cap");
    // A term computed on reading: valid when checked, another value when signed.
    let reads = 0;
    const flipping = { ...validOffer } as Quote;
    Object.defineProperty(flipping, "amount", { enumerable: true, get: () => ((reads += 1) <= 1 ? "11000" : "999999") });
    await refused(flipping, valid, "an accessor on the offer");
    const flippingQuote = recorded() as unknown as Quote;
    Object.defineProperty(flippingQuote.source.offer, "payTo", { enumerable: true, get: () => OTHER });
    await refused(flippingQuote.source.offer, flippingQuote, "an accessor inside the quote");
    // Not plain data at all: a class instance, a quote that inherits its members, a non-enumerable term.
    class Offer {
      constructor(from: Quote) {
        Object.assign(this, from);
      }
    }
    await refused(new Offer(validOffer), valid, "a class instance");
    await refused(validOffer, Object.create(valid as unknown as object), "a quote that only inherits");
    const hidden = { ...validOffer } as Quote;
    Object.defineProperty(hidden, "payTo", { enumerable: false, value: validOffer.payTo });
    await refused(hidden, valid, "a non-enumerable term");
    expect(reads).toBeLessThanOrEqual(1);

    // The signer signs the values of its own copy: changing the caller's objects after the call started changes nothing.
    const quote = recorded();
    const signing = router.signInbound(quote.source.offer, { quote });
    (quote.source.offer as Quote).amount = "999999";
    (quote.source.offer as Quote).payTo = OTHER;
    const credential = decoded(await signing);
    expect(credential.payload.authorization).toMatchObject({ to: validOffer.payTo, value: "11000" });
    expect(counter.keyReads).toBe(1);
  });

  it("the pin itself refuses a quote that is not plain data (checkInboundPin)", () => {
    const valid = recorded() as unknown as Quote;
    expect(checkInboundPin(ZUSDC_PIN, Object.create(valid) as PrivateQuote, AT)).toEqual({ ok: false, reason: "quote_malformed" });
    const inheritedOffer = { ...valid, source: { ...valid.source, offer: Object.create(valid.source.offer) } };
    expect(checkInboundPin(ZUSDC_PIN, inheritedOffer as unknown as PrivateQuote, AT).ok).toBe(false);
    const computed = recorded() as unknown as Quote;
    Object.defineProperty(computed.source.offer, "amount", { enumerable: true, get: () => "11000" });
    expect(checkInboundPin(ZUSDC_PIN, computed as unknown as PrivateQuote, AT)).toEqual({ ok: false, reason: "quote_malformed" });
  });

  it("a pin of the USDC form never signs a zUSDC offer: mislabelled pins (the triple and the discriminated form), and no pin at all", async () => {
    const zusdcToken = ZUSDC_PIN.assetAddress;
    const quote = recorded();
    const offer = quote.source.offer as Quote;
    const overCap = recorded(priced("999999"));
    const mislabelled = [
      { name: "the earlier triple naming the zUSDC token", pin: { payTo: offer.payTo as string, network: "eip155:84532", asset: zusdcToken } },
      { name: "the triple in lower case", pin: { payTo: offer.payTo as string, network: "eip155:84532", asset: zusdcToken.toLowerCase() } },
      { name: "the discriminated USDC pin naming the zUSDC token", pin: { asset: "usdc" as const, network: "eip155:84532", assetAddress: zusdcToken, payTo: offer.payTo as string } },
      { name: "no pin", pin: undefined },
    ];
    for (const { name, pin } of mislabelled) {
      const { router, counter } = signer(pin, () => AT);
      // Without the quote (the review's reproduction), with it, and an offer above the rail's cap.
      await expect(router.signInbound(offer), name).rejects.toThrow(/zUSDC/);
      await expect(router.signInbound(offer, { quote }), name).rejects.toThrow(/zUSDC/);
      await expect(router.signInbound(overCap.source.offer), name).rejects.toThrow(/zUSDC/);
      await expect(router.signInbound(overCap.source.offer, { quote: overCap }), name).rejects.toThrow(/zUSDC/);
      // A mislabelled pin signs nothing at all, not a USDC offer either.
      if (pin !== undefined) await expect(router.signInbound({ ...offer, asset: USDC }), name).rejects.toThrow();
      expect(counter.keyReads, name).toBe(0);
    }
    // A port without a pin still signs a USDC offer, as it always did (the local flow).
    const unpinned = signer(undefined, () => AT);
    const usdcOffer = { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo: OTHER, extra: { name: "USDC", version: "2", challengeNonce: OTHER_ID, expiresAt: EXPIRES_AT_S } };
    expect(decoded(await unpinned.router.signInbound(usdcOffer)).payload.authorization.value).toBe("11000");
    expect(unpinned.counter.keyReads).toBe(1);
  });

  it("every port signs ONE plain copy of the offer: a token that answers USDC to the check and zUSDC to the signature is refused, no key read (no pin, and the USDC pin)", async () => {
    const recipient = "0x5cb0000000000000000000000000000000DC3d00";
    const plainUsdc = { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo: recipient, extra: { name: "USDC", version: "2", challengeNonce: OTHER_ID, expiresAt: EXPIRES_AT_S } };
    const ports = [
      { name: "no pin", pin: undefined },
      { name: "the USDC pin", pin: { asset: "usdc" as const, network: "eip155:84532", assetAddress: USDC, payTo: recipient } },
      { name: "the earlier triple", pin: { payTo: recipient, network: "eip155:84532", asset: USDC } },
    ];
    for (const { name, pin } of ports) {
      const { router, counter } = signer(pin, () => AT);
      // `asset` answers USDC the first times it is read and the zUSDC token afterwards; the amount is above the cap.
      for (const flipAfter of [0, 1, 2, 3]) {
        let reads = 0;
        const flipping: Quote = { ...plainUsdc, amount: "999999", extra: { ...plainUsdc.extra, name: ZUSDC_PIN.domain.name, version: ZUSDC_PIN.domain.version } };
        Object.defineProperty(flipping, "asset", { enumerable: true, get: () => ((reads += 1) <= flipAfter ? USDC : ZUSDC_PIN.assetAddress) });
        await expect(router.signInbound(flipping), `${name}, flip after ${flipAfter}`).rejects.toThrow();
        // The accessor was never even called: the offer was refused as not plain data.
        expect(reads, name).toBe(0);
      }
      // Any other term computed on reading, an inherited offer, a class instance.
      const movingRecipient: Quote = { ...plainUsdc };
      Object.defineProperty(movingRecipient, "payTo", { enumerable: true, get: () => OTHER });
      await expect(router.signInbound(movingRecipient), name).rejects.toThrow();
      const movingAmount: Quote = { ...plainUsdc, extra: { ...plainUsdc.extra } };
      Object.defineProperty(movingAmount.extra, "expiresAt", { enumerable: true, get: () => EXPIRES_AT_S });
      await expect(router.signInbound(movingAmount), name).rejects.toThrow();
      await expect(router.signInbound(Object.create(plainUsdc)), name).rejects.toThrow();
      expect(counter.keyReads, name).toBe(0);

      // A plain USDC offer is signed exactly as it always was: the same credential, byte for byte, as the vendored
      // payer gives for the caller's own object (the signature is deterministic).
      const signed = await router.signInbound(plainUsdc);
      expect(counter.keyReads, name).toBe(1);
      expect(signed, name).toBe(await createX402Payer(TEST_KEY).credentialFor(plainUsdc as never, 84532));
      expect(decoded(signed).accepted, name).toEqual(plainUsdc);
      // The caller's object changed while the signature was being made: the copy taken first is what is signed.
      const changing = { ...plainUsdc, extra: { ...plainUsdc.extra } };
      const pending = router.signInbound(changing);
      changing.amount = "999999";
      changing.asset = ZUSDC_PIN.assetAddress;
      expect(await pending, name).toBe(signed);
    }
  });

  it("applies the lifetime bound on its OWN clock at signing: a clock that moved past either end signs nothing", async () => {
    const quote = recorded();
    const at = async (nowMs: number): Promise<{ signed: boolean; keyReads: number }> => {
      const { router, counter } = signer(ZUSDC_PIN, () => nowMs);
      const signed = await router.signInbound(quote.source.offer, { quote }).then(
        () => true,
        () => false,
      );
      return { signed, keyReads: counter.keyReads };
    };
    expect(await at(EXPIRES_AT_MS - 150_000)).toEqual({ signed: true, keyReads: 1 });
    expect(await at(EXPIRES_AT_MS - 150_001)).toEqual({ signed: false, keyReads: 0 });
    expect(await at(EXPIRES_AT_MS - 10_000)).toEqual({ signed: true, keyReads: 1 });
    expect(await at(EXPIRES_AT_MS - 9_999)).toEqual({ signed: false, keyReads: 0 });
    expect(await at(EXPIRES_AT_MS + 1)).toEqual({ signed: false, keyReads: 0 });
  });

  it("holds the rail cap at the signer too: 20,001 base units are not signed", async () => {
    const { router, counter } = signer(ZUSDC_PIN, () => AT);
    const quote = recorded(priced("20001"));
    await expect(router.signInbound(quote.source.offer, { quote })).rejects.toThrow(/rail_cap_exceeded/);
    expect(counter.keyReads).toBe(0);
  });

  it("no fallback between assets at the signer: the zUSDC pin signs no USDC offer, the USDC pin no zUSDC offer", async () => {
    const recipient = "0x5cb0000000000000000000000000000000DC3d00";
    const usdcOffer = { scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo: recipient, extra: { name: "USDC", version: "2", challengeNonce: OTHER_ID, expiresAt: EXPIRES_AT_S } };
    const usdcQuote = { quoteId: OTHER_ID, source: { offer: usdcOffer }, pricing: {}, private: {}, approval: {} } as unknown as PrivateQuote;
    const zusdc = signer(ZUSDC_PIN, () => AT);
    await expect(zusdc.router.signInbound(usdcOffer, { quote: usdcQuote })).rejects.toThrow();
    await expect(zusdc.router.signInbound(usdcOffer)).rejects.toThrow();
    expect(zusdc.counter.keyReads).toBe(0);

    // The USDC pin, in the discriminated form and in the triple it had before: the same refusal, the same signature.
    for (const pin of [{ asset: "usdc" as const, network: "eip155:84532", assetAddress: USDC, payTo: recipient }, { payTo: recipient, network: "eip155:84532", asset: USDC }]) {
      const usdc = signer(pin, () => AT);
      const quote = recorded();
      await expect(usdc.router.signInbound(quote.source.offer, { quote })).rejects.toThrow(/trusted Router recipient/);
      // Also a zUSDC offer relabelled to pay the pinned USDC recipient: the token is not USDC.
      await expect(usdc.router.signInbound({ ...(quote.source.offer as Quote), payTo: recipient })).rejects.toThrow(/trusted Router recipient/);
      expect(usdc.counter.keyReads).toBe(0);
      // USDC's pinned-recipient check, unchanged: the pinned recipient is signed, any other is not.
      await expect(usdc.router.signInbound({ ...usdcOffer, payTo: OTHER })).rejects.toThrow(/trusted Router recipient/);
      expect(usdc.counter.keyReads).toBe(0);
      const credential = decoded(await usdc.router.signInbound(usdcOffer));
      expect(usdc.counter.keyReads).toBe(1);
      expect(String(credential.payload.authorization.to).toLowerCase()).toBe(recipient.toLowerCase());
      expect(credential.payload.authorization.value).toBe("11000");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// C. The planner
// ---------------------------------------------------------------------------------------------------------------

let world: World;
let logged: string[];
/** How far the requester's clock jumps while the disclosures are logged (between the policy check and the signer). */
let jumpMs: number;
/** Every call of the Router double's signer, with what it was given (counted outside the code under test). */
let signCalls: { offer: unknown; context: unknown; argumentCount: number }[];

beforeEach(() => {
  world = newWorld();
  logged = [];
  jumpMs = 0;
  signCalls = [];
  const sign = world.router.signInbound.bind(world.router);
  world.router.signInbound = async (...args: [unknown, { readonly quote: PrivateQuote }?]) => {
    signCalls.push({ offer: args[0], context: args[1], argumentCount: args.length });
    return sign(args[0]);
  };
});
afterEach(async () => {
  await world.cleanup();
});

const fixture = recorded() as unknown as Quote;
/** The Router double's quote, turned into the recorded zUSDC form: a fresh order id and a per-order address each time. */
function asZusdc(extra: (q: Quote) => void = () => undefined): void {
  world.router.tamperQuote = (q) => {
    const n = world.router.counts.quote;
    const id = `0x${"ab".repeat(24)}${n.toString(16).padStart(16, "0")}`;
    const address = `0x${(0xff00 + n).toString(16).padStart(40, "0")}`;
    const expiresAt = Math.floor(world.now() / 1000) + 120;
    const total = q.pricing.total as string;
    const fee = q.pricing.fee as string;
    q.quoteId = id;
    q.approval = { required: true, boundTo: id, deadlineMs: expiresAt * 1000 };
    q.source = {
      ...fixture.source,
      amount: total,
      payTo: address,
      expiresAt,
      offer: { ...fixture.source.offer, amount: total, payTo: address, extra: { ...fixture.source.offer.extra, challengeNonce: id, expiresAt, routeBinding: q.source.offer.extra.routeBinding } },
    };
    q.pricing = { ...fixture.pricing, total, fee };
    q.private.inbound = { ...fixture.private.inbound, payTo: address, total, fee };
    q.disclosures = { ...fixture.disclosures };
    extra(q);
  };
}
function payIn(asset: "usdc" | "zusdc", overrides: Record<string, unknown> = {}): void {
  const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000, ...(asset === "zusdc" ? { inbound: { network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress } } : {}), ...overrides }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJson(path.join(world.home, "mandate.json"), mandate.value);
}
const plan = () =>
  planCall(
    {
      router: world.router,
      lab: world.lab,
      now: world.now,
      log: (line) => {
        logged.push(line);
        // Time passes once, while the first disclosure is shown: after the policy check, before the signer.
        if (jumpMs !== 0 && line.startsWith("requester: disclosure: ")) {
          world.clock += jumpMs;
          jumpMs = 0;
        }
      },
      ...(world.transport === undefined ? {} : { transport: world.transport }),
    },
    { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" },
  );
const ledger = () => readLedger(path.join(world.home, "ledger.jsonl"));
const ledgerTypes = () => ledger().map((line) => (line.type === "call_purchase" ? `call_purchase:${line.outcome}${line.reason === undefined ? "" : `:${line.reason}`}` : line.type === "call_refused" ? `call_refused:${line.reason}` : line.type));

describe("C. the planner: nothing is signed for a zUSDC quote the pin refuses", () => {
  it("a zUSDC call inside the pin is reserved, disclosed with the two zUSDC lines, signed once with its quote, and bought once", async () => {
    payIn("zusdc");
    asZusdc();
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true, execution: "started" });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(signCalls).toHaveLength(1);
    // The signer is given the offer AND the quote it belongs to.
    expect(signCalls[0]!.argumentCount).toBe(2);
    expect((signCalls[0]!.context as { quote: Quote }).quote.source.offer).toBe(signCalls[0]!.offer);
    expect((signCalls[0]!.offer as Quote).asset).toBe(ZUSDC_PIN.assetAddress);
    const disclosed = logged.filter((line) => line.startsWith("requester: disclosure: ")).map((line) => line.slice("requester: disclosure: ".length));
    expect(disclosed).toEqual([...WITNESS_DISCLOSURES, ...ZUSDC_DISCLOSURES]);
  });

  it.each(ROWS)("refuses before any reservation with $name changed: nothing reserved, signed or bought", async (row) => {
    payIn("zusdc");
    asZusdc(row.edit);
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "policy", reason: row.planned ?? row.reason, signed: false });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(signCalls).toHaveLength(0);
    expect(ledgerTypes()).toEqual([`call_refused:${row.planned ?? row.reason}`]);
    expect(summarize(ledger()).consumed).toBe(0n);
    // No disclosure was shown and no call record is left for a call that was never reserved.
    expect(logged.filter((line) => line.includes("disclosure"))).toEqual([]);
  });

  it("USDC is never used when zUSDC was chosen: a USDC quote under a zUSDC mandate is refused, nothing signed", async () => {
    payIn("zusdc");
    // The Router double answers in USDC (its own form), to its fixed USDC recipient.
    expect(await plan()).toMatchObject({ ok: false, stage: "policy", reason: "inbound_asset_mismatch", signed: false });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(ledgerTypes()).toEqual(["call_refused:inbound_asset_mismatch"]);
  });

  it("zUSDC is never used when USDC was chosen: a zUSDC quote under a USDC mandate is refused, nothing signed", async () => {
    payIn("usdc");
    asZusdc();
    expect(await plan()).toMatchObject({ ok: false, stage: "policy", reason: "inbound_asset_mismatch", signed: false });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(ledgerTypes()).toEqual(["call_refused:inbound_asset_mismatch"]);
  });

  it("a USDC call is planned exactly as before: one argument to the signer, no zUSDC line, no payment record", async () => {
    payIn("usdc");
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(signCalls).toHaveLength(1);
    expect(signCalls[0]!.argumentCount).toBe(1);
    const disclosed = logged.filter((line) => line.startsWith("requester: disclosure: ")).map((line) => line.slice("requester: disclosure: ".length));
    expect(disclosed).toEqual([...WITNESS_DISCLOSURES]);
    const call = JSON.parse(readFileSync(path.join(callDirOf(world.home, 1), "call.json"), "utf8")) as Record<string, unknown>;
    expect(Object.hasOwn(call, "inboundPayment")).toBe(false);
    expect(ledger().every((line) => !Object.hasOwn(line, "inboundPayment"))).toBe(true);
  });

  it("a zUSDC quote that is not plain data is refused before any reservation; the signer is handed the planner's own plain copy", async () => {
    payIn("zusdc");
    for (const spoil of [
      (q: Quote): void => void (q.source.offer = Object.create(q.source.offer as object)),
      (q: Quote): void => void Object.defineProperty(q.source.offer, "amount", { enumerable: true, get: () => "11000" }),
      (q: Quote): void => void (q.source = Object.create(q.source as object)),
    ]) {
      asZusdc(spoil);
      expect(await plan()).toMatchObject({ ok: false, stage: "policy", reason: "quote_malformed", signed: false });
    }
    expect(world.router.counts).toMatchObject({ quote: 3, sign: 0, purchase: 0 });
    expect(ledgerTypes()).toEqual(["call_refused:quote_malformed", "call_refused:quote_malformed", "call_refused:quote_malformed"]);
    // A plain quote: what reaches the signer is a copy, not the Router port's object.
    let returned: Quote | undefined;
    asZusdc((q) => void (returned = q));
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(signCalls).toHaveLength(1);
    expect(signCalls[0]!.offer).not.toBe(returned!.source.offer);
    expect(signCalls[0]!.offer).toEqual(returned!.source.offer);
  });

  it("the mandate's cap and the rail's cap both hold in the planner", async () => {
    // 12,001 against the mandate's 12,000.
    payIn("zusdc");
    asZusdc();
    world.router.total = "12001";
    expect(await plan()).toMatchObject({ ok: false, reason: "per_call_cap_exceeded", signed: false });
    // 20,001 under a mandate that would allow 25,000: the rail's cap.
    payIn("zusdc", { perCallMaxTotal: "25000", totalMax: "60000" });
    world.router.total = "20001";
    expect(await plan()).toMatchObject({ ok: false, reason: "rail_cap_exceeded", signed: false });
    expect(world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
    expect(summarize(ledger()).consumed).toBe(0n);
  });
});

describe("C. ZT-3: the window and the lifetime bound between the policy check and the signer", () => {
  it("a quote that lapses before the signer is not signed, and its reservation is kept", async () => {
    payIn("zusdc");
    asZusdc();
    // 120 s validity; 120.001 s pass while the disclosures are shown.
    jumpMs = 120_001;
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "sign", reason: "quote_expired_before_signing", signed: false, callNumber: 1 });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(signCalls).toHaveLength(0);
    expect(ledgerTypes()).toEqual(["call_reserved", "call_purchase:not_signed:quote_expired_before_signing"]);
    // The reserved amount stays spent (the existing rule).
    expect(summarize(ledger())).toMatchObject({ consumed: 11_000n, calls: 1 });
  });

  it("the lifetime bound is checked again at the signer on the clock as it reads then: 10.000 s left is signed, 9.999 s is not", async () => {
    payIn("zusdc");
    asZusdc();
    // 120 s at the policy check; 110 s pass: exactly 10.000 s remain.
    jumpMs = 110_000;
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });

    // The second call: 110.001 s pass, 9.999 s remain. The quote itself has not lapsed.
    jumpMs = 110_001;
    const second = await plan();
    expect(second).toMatchObject({ ok: false, stage: "sign", reason: "inbound_validity_too_long_before_signing", signed: false, callNumber: 2 });
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    expect(signCalls).toHaveLength(1);
    expect(ledgerTypes().slice(-2)).toEqual(["call_reserved", "call_purchase:not_signed:inbound_validity_too_long_before_signing"]);
    expect(summarize(ledger())).toMatchObject({ consumed: 22_000n, calls: 2 });
    // A line that was never signed carries no payment record.
    expect(Object.hasOwn(ledger().at(-1)!, "inboundPayment")).toBe(false);
  });

  it("an offer valid for 151 s (a widened Router window) is refused at the policy check and never signed with a shorter validity; 150 s is accepted", async () => {
    const widen = (seconds: number) => (q: Quote): void => {
      const expiresAt = Math.floor(world.now() / 1000) + seconds;
      q.source.expiresAt = expiresAt;
      q.source.offer.extra.expiresAt = expiresAt;
      q.approval.deadlineMs = expiresAt * 1000;
    };
    payIn("zusdc");
    asZusdc(widen(151));
    expect(await plan()).toMatchObject({ ok: false, stage: "policy", reason: "inbound_validity_too_long", signed: false });
    expect(world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
    asZusdc(widen(150));
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    // What was handed to the signer still says 150 s: the validity is the Router's, unchanged.
    expect((signCalls[0]!.offer as Quote).extra.expiresAt).toBe(Math.floor(100_000 / 1000) + 150);
  });

  it("a mandate that expires before the signer is not signed either (the existing rule, for zUSDC too)", async () => {
    payIn("zusdc", { expiresAtMs: 150_000 });
    asZusdc();
    jumpMs = 60_000;
    expect(await plan()).toMatchObject({ ok: false, stage: "sign", reason: "mandate_expired_before_signing", signed: false });
    expect(signCalls).toHaveLength(0);
  });
});

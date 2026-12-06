import { deriveOrderId, inboundAssetOf, ZUSDC_PIN, zusdcAuthorizationLifetimeOk, type AllowedApi, type InboundPin, type Mandate, type TlsMode } from "../../../packages/protocol/src/index.js";

export type { InboundPin } from "../../../packages/protocol/src/index.js";

/** What the requester knows about its own intent. None of it comes from the worker. */
export interface IntentFacts {
  readonly taskId: string;
  readonly callNumber: number;
  readonly random16: Uint8Array;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly orderId: string;
  readonly payerPk: { readonly x: string; readonly y: string };
  readonly intentSha256: string;
  readonly outboundMaxAmount: string;
  readonly inboundMaxTotal: string;
}

export interface LedgerSummary {
  readonly consumed: bigint;
  readonly calls: number;
  readonly usedOrderIds: ReadonlySet<string>;
}

/** The parts of the Router's private quote the policy reads (structural; see the Router's `PrivateQuoteView`). */
export interface QuoteForPolicy {
  readonly routeId: unknown;
  readonly source: unknown;
  readonly pricing: unknown;
  readonly private: unknown;
  readonly approval: unknown;
  /** Read only for a mandate that pays in zUSDC: the offer's nonce must be this id (`checkInboundPin`). */
  readonly quoteId?: unknown;
  /** Read only for a mandate that pays in zUSDC: the Router's own statement about when funds move. */
  readonly disclosures?: unknown;
}

/**
 * The refusals of the zUSDC pin (requester-executor design 14.3), each a fixed code. `inbound_asset_mismatch`,
 * `inbound_recipient_mismatch`, `inbound_total_inconsistent`, `per_call_cap_exceeded` and `quote_malformed` are the
 * existing codes; the others are this pin's.
 */
export type InboundPinRefusal =
  | "quote_malformed"
  | "inbound_asset_mismatch"
  | "inbound_rail_mismatch"
  | "inbound_decimals_mismatch"
  | "inbound_scheme_mismatch"
  | "inbound_domain_mismatch"
  | "inbound_nonce_mismatch"
  | "inbound_validity_mismatch"
  | "inbound_validity_too_long"
  | "inbound_total_inconsistent"
  | "rail_cap_exceeded"
  | "inbound_recipient_mismatch"
  | "inbound_funds_move_on_credential";

export type PolicyRefusal =
  | InboundPinRefusal
  | "mandate_expired"
  | "quote_expired"
  | "quote_malformed"
  | "api_not_allowed"
  | "order_id_not_bound"
  | "order_id_reused"
  | "quote_not_for_intent"
  | "profile_mismatch"
  | "inbound_asset_mismatch"
  | "inbound_total_inconsistent"
  | "inbound_recipient_mismatch"
  | "route_binding_mismatch"
  | "per_call_cap_exceeded"
  | "outbound_terms_mismatch"
  | "upstream_cap_exceeded"
  | "tls_mode_unknown"
  | "tls_mode_not_accepted"
  | "total_cap_exceeded"
  | "max_calls_exceeded";

export type PolicyDecision =
  | { readonly ok: true; readonly api: AllowedApi; readonly total: string; readonly upstream: string; readonly routerFee: string; readonly tlsMode: TlsMode }
  | { readonly ok: false; readonly reason: PolicyRefusal };

const DECIMAL = /^(0|[1-9][0-9]{0,29})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Recipients are equal when identical, or when both are EVM addresses that differ only in letter case. */
function sameRecipient(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  return a === b || (EVM_ADDRESS.test(a) && EVM_ADDRESS.test(b) && a.toLowerCase() === b.toLowerCase());
}

/**
 * The route binding the Router puts into the inbound offer of a private purchase:
 * `private|<profileId>|<METHOD>|<url>|<intentSha256>`, each element URI-encoded. Built here only from what the
 * requester itself decided (profile, method, host, path) and computed (the intent digest).
 */
export function expectedRouteBinding(profileId: string, method: string, host: string, path: string, intentSha256: string): string {
  return ["private", profileId, method, `https://${host}${path}`, intentSha256].map(encodeURIComponent).join("|");
}

function amountOf(value: unknown): bigint | undefined {
  return typeof value === "string" && DECIMAL.test(value) ? BigInt(value) : undefined;
}

/** The Router profile a call to this API is quoted under. */
export function profileOf(mandate: Mandate, api: AllowedApi): string {
  return api.profileId ?? mandate.profileId;
}

/** The allowed API for a target, or undefined. Exact match on method, lowercase host and path. */
export function allowedApiOf(mandate: Mandate, method: string, host: string, path: string): AllowedApi | undefined {
  return mandate.allow.find((entry) => entry.method === method && entry.host === host && entry.path === path);
}

/** TLS mode of a quote: `private.tls.mode === "proxy"` is proxy, no `tls` field is MPC, anything else is unknown. */
export function tlsModeOf(priv: Record<string, unknown>): TlsMode | undefined {
  if (!Object.hasOwn(priv, "tls")) return "mpc";
  const tls = priv["tls"];
  return isRecord(tls) && tls["mode"] === "proxy" ? "proxy" : undefined;
}

/**
 * Checks that do not need a quote: run before any I/O so an expired or exhausted mandate, or an API outside the
 * mandate, costs nothing and reaches nobody.
 */
export function precheck(mandate: Mandate, ledger: LedgerSummary, target: { method: string; host: string; path: string }, nowMs: number): { ok: true; api: AllowedApi } | { ok: false; reason: PolicyRefusal } {
  if (nowMs >= mandate.expiresAtMs) return { ok: false, reason: "mandate_expired" };
  const api = allowedApiOf(mandate, target.method, target.host, target.path);
  if (api === undefined) return { ok: false, reason: "api_not_allowed" };
  if (ledger.calls + 1 > mandate.maxCalls) return { ok: false, reason: "max_calls_exceeded" };
  if (ledger.consumed >= BigInt(mandate.totalMax)) return { ok: false, reason: "total_cap_exceeded" };
  return { ok: true, api };
}

/**
 * The two deadlines alone. Used a second time immediately before the signer is invoked: the full check runs before
 * the reservation, and disclosures and durable writes happen in between.
 */
export function expiryRefusal(mandate: Mandate, quote: Pick<QuoteForPolicy, "approval">, nowMs: number): "mandate_expired" | "quote_expired" | "quote_malformed" | undefined {
  if (nowMs >= mandate.expiresAtMs) return "mandate_expired";
  const approval = quote.approval;
  if (!isRecord(approval) || typeof approval["deadlineMs"] !== "number") return "quote_malformed";
  if (nowMs >= approval["deadlineMs"]) return "quote_expired";
  return undefined;
}

const MAX_SNAPSHOT_DEPTH = 16;

/**
 * A copy of `value` as plain JSON data, or `undefined` when it is not plain JSON data. Used on a quote (and an offer)
 * before the zUSDC pin is applied and before anything of it is signed, so that what is checked and what is signed are
 * one and the same set of values — nothing inherited, computed on reading, or changed in between.
 * Rules: `null`, a boolean, a string or a finite number is itself; an array is a real array whose elements are own
 * data elements (no holes); an object has the prototype `Object.prototype` or none, no symbol key, and only own
 * enumerable DATA properties (an accessor, or a non-enumerable property, refuses the whole value). Members a value
 * would only inherit are therefore absent from the copy. At most 16 levels deep. The copy shares no object with
 * `value`; objects in it have the prototype `Object.prototype`. Never throws.
 */
export function plainDataSnapshot(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "object" || depth >= MAX_SNAPSHOT_DEPTH) return undefined;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
    if (Array.isArray(value)) {
      if (proto !== Array.prototype) return undefined;
      const out: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) return undefined;
        const copy = plainDataSnapshot(descriptor.value, depth + 1);
        if (copy === undefined) return undefined;
        out.push(copy);
      }
      // Index properties and `length`, nothing else.
      if (Object.keys(descriptors).length !== value.length + 1) return undefined;
      return out;
    }
    if (proto !== Object.prototype && proto !== null) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || descriptor.enumerable !== true) return undefined;
      const copy = plainDataSnapshot(descriptor.value, depth + 1);
      if (copy === undefined) return undefined;
      // Defined as an own data property whatever the key is called (also `__proto__`).
      Object.defineProperty(out, key, { value: copy, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return undefined;
  }
}

/** A bytes32 value as the rail writes it: `0x` and 64 hex digits. */
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/** The x402 scheme of the inbound offer the signer can sign (EIP-3009 `TransferWithAuthorization`). */
const INBOUND_SCHEME = "exact";
/**
 * Both tokens of the private purchase have six decimals (`inboundAssetOf`); a quote that says otherwise is refused.
 * (That the two are also exchanged 1:1 is the Router's pricing of this pair, not a consequence of the decimals.)
 */
const INBOUND_DECIMALS = 6;

/**
 * The inbound pin against one quote (requester-executor design 14.3): what the requester fixes independently of the
 * Router's quote, compared with the quote and with the offer inside it — the object that gets signed. Pure: no I/O, no
 * clock other than `nowMs` (the requester's clock, in MILLISECONDS). Run at the policy check and again immediately
 * before the signer; nothing is signed for a quote this refuses.
 *
 * `usdc` pin (the triple the toolkit always pinned): the offer's network and token are the pinned ones
 * (`inbound_asset_mismatch`) and the offer pays the pinned recipient (`inbound_recipient_mismatch`).
 *
 * `zusdc` pin — there is NO pinned recipient; every row below must hold, in this order:
 *  1. rail: the quote's `source.rail` and `private.inbound.rail` are the pin's — `inbound_rail_mismatch`;
 *  2. chain and token: `network` and `asset` (an address there) of the quote's source, of its `private.inbound` and of
 *     the offer are the pin's network and token address (hex case ignored) — `inbound_asset_mismatch`;
 *  3. decimals: `source.decimals`, `pricing.sourceDecimals` and `pricing.destinationDecimals` are 6 —
 *     `inbound_decimals_mismatch`. (A contract addition of this pin, like row 4: the design's table has neither.)
 *     Equal decimals do NOT by themselves make zUSDC and USDC amounts comparable. The mandate check's
 *     `total >= upstream` and `routerFee = total - upstream` set an inbound zUSDC amount against an outbound USDC
 *     amount; that is sound only because this increment's one pair, zUSDC in and USDC out, is priced 1:1 by the
 *     Router (its private zUSDC profile converts at par). It is an assumption about that pair, not a rule for any
 *     other asset: another pair needs an explicit conversion before either calculation is used;
 *  4. scheme: the offer's `scheme` is `exact` (the one authorization the signer builds) — `inbound_scheme_mismatch`;
 *  5. EIP-712 domain: the offer's `extra.name` and `extra.version` EQUAL the pinned ones (not merely present) —
 *     `inbound_domain_mismatch`;
 *  6. nonce: the offer's `extra.challengeNonce` is a bytes32 hex value and is exactly the quote's `quoteId` (the
 *     Coordinator's order id; the encoding is the one of the recorded Router quote: the same string in both places)
 *     — `inbound_nonce_mismatch`;
 *  7. lifetime, the requester's own bound. `extra.expiresAt` is in Unix SECONDS; it must be a safe integer, > 0 and
 *     <= 4,102,444,800 (which also refuses a value given in milliseconds), and 10,000 <= `expiresAt * 1000 - nowMs`
 *     <= 150,000 (`zusdcAuthorizationLifetimeOk`) — `inbound_validity_too_long` (the design's one code for the whole
 *     row: unusable, too short and too long alike);
 *  8. validity against the quote: `expiresAt * 1000` (ms) <= the quote's `approval.deadlineMs` (ms), and the quote's
 *     own `source.expiresAt` is the same number of seconds — `inbound_validity_mismatch`. The signer signs
 *     `extra.expiresAt` unchanged as `validBefore`; nothing here shortens it;
 *  9. amount: the offer's `amount` is a decimal string; `source.amount`, `pricing.total` and `private.inbound.total`
 *     are the same number — `inbound_total_inconsistent`; and it is <= the rail's cap of 20,000 base units —
 *     `rail_cap_exceeded` (the mandate's per-call cap is `checkQuote`'s, `per_call_cap_exceeded`);
 * 10. recipient: the offer's `payTo` is an EVM address and equals the QUOTE's inbound recipient
 *     (`private.inbound.payTo`, and `source.payTo`) — and nothing else: it is compared with no pinned value —
 *     `inbound_recipient_mismatch`;
 * 11. no funds move at signing: the offer's `extra.fundsMoveOnCredential` is exactly `false`, and so is the quote's
 *     `disclosures.fundsMoveOnCredential` when the quote carries disclosures — `inbound_funds_move_on_credential`.
 * A quote without the members these rows read is `quote_malformed`.
 */
export function checkInboundPin(pin: InboundPin, quoteIn: Pick<QuoteForPolicy, "source" | "pricing" | "private" | "approval" | "quoteId" | "disclosures">, nowMs: number): { readonly ok: true } | { readonly ok: false; readonly reason: InboundPinRefusal } {
  const refuse = (reason: InboundPinRefusal): { readonly ok: false; readonly reason: InboundPinRefusal } => ({ ok: false, reason });
  // zUSDC: the rows are read from a plain-data copy of the quote, never from the object itself — a quote that is not
  // plain data (an accessor, an inherited member, another prototype) is refused, and nothing a row reads can be
  // inherited or change while the rows are read. A caller that then SIGNS must sign the values of such a copy too
  // (`plainDataSnapshot`; the planner and the signer of `routerFromAccess` do). The USDC pin reads as it always did.
  let quote = quoteIn;
  if (pin.asset === "zusdc") {
    const copy = plainDataSnapshot(quoteIn);
    if (!isRecord(copy)) return refuse("quote_malformed");
    quote = copy as typeof quoteIn;
  }
  const source = isRecord(quote) ? quote.source : undefined;
  const offer = isRecord(source) ? source["offer"] : undefined;
  if (!isRecord(source) || !isRecord(offer)) return refuse("quote_malformed");
  if (pin.asset === "usdc") {
    if (offer["network"] !== pin.network || !sameAddress(offer["asset"], pin.assetAddress)) return refuse("inbound_asset_mismatch");
    if (!sameAddress(offer["payTo"], pin.payTo)) return refuse("inbound_recipient_mismatch");
    return { ok: true };
  }
  const priv = quote.private;
  const inbound = isRecord(priv) ? priv["inbound"] : undefined;
  const pricing = quote.pricing;
  const approval = quote.approval;
  const extra = offer["extra"];
  if (!isRecord(inbound) || !isRecord(pricing) || !isRecord(approval) || !isRecord(extra)) return refuse("quote_malformed");

  // 1. Rail.
  if (source["rail"] !== pin.rail || inbound["rail"] !== pin.rail) return refuse("inbound_rail_mismatch");
  // 2. Chain and token, in all three places.
  for (const part of [source, inbound, offer]) {
    if (part["network"] !== pin.network || !sameAddress(part["asset"], pin.assetAddress)) return refuse("inbound_asset_mismatch");
  }
  // 3. Decimals.
  if (source["decimals"] !== INBOUND_DECIMALS || pricing["sourceDecimals"] !== INBOUND_DECIMALS || pricing["destinationDecimals"] !== INBOUND_DECIMALS) return refuse("inbound_decimals_mismatch");
  // 4. Scheme.
  if (offer["scheme"] !== INBOUND_SCHEME) return refuse("inbound_scheme_mismatch");
  // 5. EIP-712 domain.
  if (extra["name"] !== pin.domain.name || extra["version"] !== pin.domain.version) return refuse("inbound_domain_mismatch");
  // 6. Nonce = the quote id.
  const quoteId = quote.quoteId;
  if (typeof quoteId !== "string" || !BYTES32.test(quoteId) || extra["challengeNonce"] !== quoteId) return refuse("inbound_nonce_mismatch");
  // 7. Lifetime: seconds on the Router's side, milliseconds on this side; the conversion is inside the helper.
  const expiresAtSeconds: unknown = extra["expiresAt"];
  if (!zusdcAuthorizationLifetimeOk(expiresAtSeconds, nowMs)) return refuse("inbound_validity_too_long");
  // 8. Validity against the quote's own deadline (ms). `expiresAtSeconds` is a validated safe integer of seconds here.
  const deadlineMs: unknown = approval["deadlineMs"];
  if (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs) || (expiresAtSeconds as number) * 1000 > deadlineMs || source["expiresAt"] !== expiresAtSeconds) return refuse("inbound_validity_mismatch");
  // 9. Amount.
  const amount = amountOf(offer["amount"]);
  if (amount === undefined) return refuse("quote_malformed");
  if (amountOf(source["amount"]) !== amount || amountOf(pricing["total"]) !== amount || amountOf(inbound["total"]) !== amount) return refuse("inbound_total_inconsistent");
  if (amount > pin.maxAmount) return refuse("rail_cap_exceeded");
  // 10. Recipient: the quote's, and nothing else.
  const payTo: unknown = offer["payTo"];
  if (typeof payTo !== "string" || !EVM_ADDRESS.test(payTo) || !sameRecipient(payTo, inbound["payTo"]) || !sameRecipient(payTo, source["payTo"])) return refuse("inbound_recipient_mismatch");
  // 11. Funds do not move when the credential is made.
  const disclosures = quote.disclosures;
  if (extra["fundsMoveOnCredential"] !== false || (disclosures !== undefined && (!isRecord(disclosures) || disclosures["fundsMoveOnCredential"] !== false))) return refuse("inbound_funds_move_on_credential");
  return { ok: true };
}

/**
 * The mandate check on the Router's quote (design section 5). Pure: no I/O, no clock other than `nowMs`.
 * Runs before the ledger reservation and before the inbound payment is signed.
 */
export function checkQuote(mandate: Mandate, ledger: LedgerSummary, intent: IntentFacts, quote: QuoteForPolicy, nowMs: number): PolicyDecision {
  const refuse = (reason: PolicyRefusal): PolicyDecision => ({ ok: false, reason });

  // 1. Times.
  const expired = expiryRefusal(mandate, quote, nowMs);
  if (expired !== undefined) return refuse(expired);

  // 2. The API is one the mandate allows.
  const api = allowedApiOf(mandate, intent.method, intent.host, intent.path);
  if (api === undefined) return refuse("api_not_allowed");

  // 3. order_id is bound to this task and call, and has not been used.
  let expectedOrderId: string;
  try {
    expectedOrderId = deriveOrderId(intent.taskId, intent.callNumber, intent.random16);
  } catch {
    return refuse("order_id_not_bound");
  }
  if (intent.taskId !== mandate.taskId || expectedOrderId !== intent.orderId) return refuse("order_id_not_bound");
  if (ledger.usedOrderIds.has(intent.orderId)) return refuse("order_id_reused");

  // 4. The quote is for this intent.
  const priv = quote.private;
  if (!isRecord(priv)) return refuse("quote_malformed");
  const target = priv["target"];
  const payerPk = priv["payerPk"];
  if (
    priv["intentSha256"] !== intent.intentSha256 ||
    priv["orderId"] !== intent.orderId ||
    priv["method"] !== intent.method ||
    !isRecord(target) ||
    target["host"] !== intent.host ||
    target["port"] !== 443 ||
    target["path"] !== intent.path ||
    !isRecord(payerPk) ||
    payerPk["x"] !== intent.payerPk.x ||
    payerPk["y"] !== intent.payerPk.y
  ) {
    return refuse("quote_not_for_intent");
  }
  // The profile is the one the mandate names for THIS API (agent mode: several APIs), else the mandate's own.
  const profileId = profileOf(mandate, api);
  if (quote.routeId !== profileId) return refuse("profile_mismatch");

  // 5. Inbound leg: what the requester pays the Router.
  const inbound = priv["inbound"];
  if (!isRecord(inbound)) return refuse("quote_malformed");
  if (inbound["network"] !== mandate.inbound.network || !sameAddress(inbound["asset"], mandate.inbound.asset)) return refuse("inbound_asset_mismatch");
  const total = amountOf(inbound["total"]);
  const pricing = quote.pricing;
  const source = quote.source;
  const offer = isRecord(source) ? source["offer"] : undefined;
  if (total === undefined || !isRecord(pricing) || !isRecord(offer)) return refuse("quote_malformed");
  if (amountOf(pricing["total"]) !== total || amountOf(offer["amount"]) !== total) return refuse("inbound_total_inconsistent");
  if (offer["network"] !== mandate.inbound.network || !sameAddress(offer["asset"], mandate.inbound.asset)) return refuse("inbound_asset_mismatch");
  // The offer is the object that gets signed. Its recipient must be the inbound recipient the quote declares, and
  // its route binding must be the one of THIS purchase (profile, method, URL, the requester's own intent digest).
  if (!sameRecipient(offer["payTo"], inbound["payTo"])) return refuse("inbound_recipient_mismatch");
  const extra = offer["extra"];
  if (!isRecord(extra) || extra["routeBinding"] !== expectedRouteBinding(profileId, intent.method, intent.host, intent.path, intent.intentSha256)) return refuse("route_binding_mismatch");
  if (total > BigInt(mandate.perCallMaxTotal) || total > BigInt(intent.inboundMaxTotal)) return refuse("per_call_cap_exceeded");
  // 5a. A mandate that pays in zUSDC: every row of the zUSDC pin (design 14.3), on top of the checks above. The asset
  // is the MANDATE's (its `inbound` address, mapped by `inboundAssetOf`), never the quote's: a mandate in USDC never
  // reaches this, and a USDC quote under a zUSDC mandate was refused above (`inbound_asset_mismatch`). The caps the
  // total was compared with are the mandate's own, stated in base units of the mandate's inbound asset.
  if (inboundAssetOf(mandate.inbound)?.asset === "zusdc") {
    const pinned = checkInboundPin(ZUSDC_PIN, quote, nowMs);
    if (!pinned.ok) return refuse(pinned.reason);
  }

  // 6. Outbound leg: what the Router pays the upstream API.
  const outbound = priv["outbound"];
  if (!isRecord(outbound)) return refuse("quote_malformed");
  if (outbound["network"] !== api.upstream.network || !sameAddress(outbound["asset"], api.upstream.asset) || !sameAddress(outbound["payTo"], api.upstream.payTo)) return refuse("outbound_terms_mismatch");
  const upstream = amountOf(outbound["amount"]);
  if (upstream === undefined) return refuse("quote_malformed");
  if (upstream > BigInt(api.upstream.maxAmount) || upstream > BigInt(intent.outboundMaxAmount)) return refuse("upstream_cap_exceeded");
  if (total < upstream) return refuse("inbound_total_inconsistent");

  // 7. TLS mode.
  const tlsMode = tlsModeOf(priv);
  if (tlsMode === undefined) return refuse("tls_mode_unknown");
  if (!mandate.acceptTlsModes.includes(tlsMode)) return refuse("tls_mode_not_accepted");

  // 8. Budget.
  if (ledger.calls + 1 > mandate.maxCalls) return refuse("max_calls_exceeded");
  if (ledger.consumed + total > BigInt(mandate.totalMax)) return refuse("total_cap_exceeded");

  return { ok: true, api, total: total.toString(), upstream: upstream.toString(), routerFee: (total - upstream).toString(), tlsMode };
}

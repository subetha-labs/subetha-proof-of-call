import { deriveOrderId, type AllowedApi, type Mandate, type TlsMode } from "../../../packages/protocol/src/index.js";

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
}

export type PolicyRefusal =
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

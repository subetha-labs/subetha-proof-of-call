import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { privateKeyToAccount } from "viem/accounts";

import { ZUSDC_PIN, type InboundPin } from "../../../packages/protocol/src/index.js";
import { createPrivateRouterClient, createX402Payer, envelopeBytesOf, privateBindingOf, type InboundOfferView, type PrivateQuoteView } from "../../../packages/router-client/src/index.js";
import { checkInboundPin, plainDataSnapshot } from "./policy.js";

/**
 * The requester's view of the SubEtha Router (pre-existing work). Only the requester talks to the Router API.
 *
 * Two ways to reach the Router's client code: `routerFromEnv` imports it at run time from a local Router checkout
 * (`SUBETHA_ROUTER_DIR`, the local flow); `routerFromAccess` uses the MIT copy vendored in `packages/router-client`
 * (the requester toolkit, no checkout). The interfaces below are the minimal structural shapes this repository relies
 * on (design section 2).
 */
export interface PrivateQuote {
  readonly quoteId: string;
  readonly paymentId: string;
  readonly routeId: string;
  readonly source: Readonly<Record<string, unknown>> & { readonly offer: unknown };
  readonly pricing: Readonly<Record<string, unknown>>;
  readonly private: Readonly<Record<string, unknown>>;
  readonly approval: { readonly required: boolean; readonly boundTo: string; readonly deadlineMs: number };
  readonly ownerKey: string;
}

export interface Handover {
  readonly paymentId: string;
  readonly verifier: { readonly address: string };
  readonly headerFile: { readonly order_id: string; readonly intent_sha256: string; readonly name: string; readonly value: string };
  readonly releaseB64: string;
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number };
}

export type QuoteResult = { readonly ok: true; readonly quote: PrivateQuote } | { readonly ok: false; readonly error: string; readonly reason?: string };
export type PurchaseResult = { readonly outcome: "awaiting_session"; readonly handover: Handover } | { readonly outcome: string; readonly reason?: string; readonly error?: string };
export type AttestResult = { readonly ok: true; readonly status: string; readonly terminalReason?: string } | { readonly ok: false; readonly error: string };
export type RecordResult = { readonly ok: true; readonly recordB64: string; readonly releaseB64: string } | { readonly ok: false; readonly error: string };
export type StatusResult = { readonly found: true; readonly projection: unknown } | { readonly found: false; readonly reason: string };

export interface RouterPort {
  privateQuote(input: { profileId: string; requestId: string; intentB64: string }): Promise<QuoteResult>;
  /**
   * `executeTimeoutMs` (worker-executor design 2, optional; ms): how long this one purchase request may take before
   * the client gives up and answers `unknown` (possibly paid, never repeated). Absent: the client's own default
   * (180,000). A port that does not know the member ignores it.
   */
  privatePurchase(input: { quote: PrivateQuote; requestId: string; credential: string; executeTimeoutMs?: number }): Promise<PurchaseResult>;
  privateAttest(input: { paymentId: string; ownerKey: string; bundleB64: string }): Promise<AttestResult>;
  privateRecord(input: { paymentId: string; ownerKey: string }): Promise<RecordResult>;
  status(paymentId: string, ownerKey: string): Promise<StatusResult>;
  /**
   * Signs the inbound x402 payment for the approved offer with the requester's funding key. Never called for the worker.
   *
   * `context` (optional, a second argument a port may ignore): passed by the planner for a call paid in zUSDC only —
   * the quote the offer belongs to, so that a port holding the zUSDC pin can apply every row of it itself, with its
   * own clock, before it reads the key. A USDC call is signed with the offer alone, exactly as before.
   */
  signInbound(offer: unknown, context?: { readonly quote: PrivateQuote }): Promise<string>;
  /**
   * EIP-191 `personal_sign` with the same funding key (witness design 7.3), key read at signing time only. Only ever
   * called with a text R built from its own records (the execution request). Optional: absent on doubles that do not
   * take part in the witness flow.
   */
  signPersonal?(text: string): Promise<string>;
  /** The intent envelope bytes for an order produced by the lab's `payer-keygen`. */
  envelopeBytes(order: unknown, outbound: { protocol: string; network: string; asset: string; payTo: string; maxAmount: string }, inbound: { network: string; asset: string; maxTotal: string }): Buffer;
}

export type RouterFromEnv = { readonly ok: true; readonly router: RouterPort } | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Equal as JSON values: same type, same members (key order irrelevant), same elements in order. Never throws. */
function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((entry, index) => sameJsonValue(entry, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]));
}

/**
 * The quote-binding check of the Router client, kept by the PORT for purchases that go through its second (timed)
 * client. The client that issued a quote remembers a snapshot of everything the quote binds and the request id, and
 * refuses a purchase whose quote changed since (`quote_binding_changed`) or that names another request id
 * (`request_id_changed`); the second client issued nothing and would check neither. So the port takes the same
 * snapshot (`privateBindingOf`, the client's own function) of every quote it hands out and applies the same two
 * refusals, with the client's own outcome and reasons, BEFORE a timed purchase is sent. A quote the port has no
 * snapshot of — never issued by it, or issued more than 1,024 quotes ago (the oldest snapshot goes first) — is
 * refused on the timed path with the client's `quote_not_issued_by_client`: what cannot be checked is not bought.
 * (The ordinary path is the client's own, unchanged.)
 */
function quoteBindings(): { note(quote: PrivateQuote, requestId: string): void; refusal(quote: PrivateQuote, requestId: string): PurchaseResult | undefined } {
  const issued = new Map<string, { readonly binding: string | undefined; readonly requestId: string }>();
  const bindingOf = (quote: PrivateQuote): string | undefined => {
    try {
      return privateBindingOf(quote as unknown as PrivateQuoteView);
    } catch {
      return undefined;
    }
  };
  return {
    note(quote, requestId) {
      if (!isRecord(quote) || typeof quote.quoteId !== "string") return;
      issued.delete(quote.quoteId);
      if (issued.size >= 1024) issued.delete(issued.keys().next().value as string);
      issued.set(quote.quoteId, { binding: bindingOf(quote), requestId });
    },
    refusal(quote, requestId) {
      const snapshot = isRecord(quote) && typeof quote.quoteId === "string" ? issued.get(quote.quoteId) : undefined;
      // No snapshot — a quote this port never issued, or one whose snapshot was dropped — cannot be checked, so it
      // is not bought on the timed path (the timed client would accept it unchecked). The client's own answer for a
      // quote it did not issue.
      if (snapshot === undefined) return { outcome: "resource_mismatch", reason: "quote_not_issued_by_client" };
      // A snapshot that could not be taken, or a quote that can no longer be read, is a changed quote.
      if (snapshot.binding === undefined || bindingOf(quote) !== snapshot.binding) return { outcome: "resource_mismatch", reason: "quote_binding_changed" };
      if (requestId !== snapshot.requestId) return { outcome: "resource_mismatch", reason: "request_id_changed" };
      return undefined;
    },
  };
}

/**
 * `GET /v1/purchases/{paymentId}` with the requester's principal and the purchase's ownerKey. Returns the Router's
 * projection as sent (including `private`), and only if it is the projection of the purchase that was asked for.
 * Fixed reason codes; nothing from the response is put into an error.
 */
export async function fetchStatus(
  access: { readonly baseUrl: string; readonly principalId: string; readonly token: string },
  paymentId: string,
  ownerKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StatusResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${access.baseUrl.replace(/\/+$/, "")}/v1/purchases/${encodeURIComponent(paymentId)}`, {
      method: "GET",
      headers: { "x-router-principal": access.principalId, authorization: `Bearer ${access.token}`, "x-router-owner-key": ownerKey },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { found: false, reason: "transport_failed" };
  }
  if (response.status !== 200) {
    return { found: false, reason: response.status === 404 ? "not_found" : response.status === 401 || response.status === 403 ? "unauthorized" : "http_error" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { found: false, reason: "projection_malformed" };
  }
  if (!isRecord(body) || typeof body["status"] !== "string") return { found: false, reason: "projection_malformed" };
  if (body["paymentId"] !== paymentId) return { found: false, reason: "payment_id_mismatch" };
  return { found: true, projection: body };
}

/**
 * EIP-191 signature of `text` with a funding key given as 0x-prefixed 32-byte hex. The key is used for this one
 * signature and not kept; errors never include it.
 */
export async function signPersonalWithKey(key: string | undefined, text: string): Promise<string> {
  if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("SUBETHA_PAYER_PRIVATE_KEY is not set or not a 32-byte hex key");
  const account = privateKeyToAccount(key as `0x${string}`);
  return account.signMessage({ message: text });
}

/**
 * The public address of the requester's funding key (for a balance read before a run). The key is passed to the
 * Router checkout's own signing helper and never leaves this process; `undefined` when it cannot be derived.
 */
export async function payerAddressFromEnv(env: Readonly<Record<string, string | undefined>>): Promise<string | undefined> {
  const dir = env["SUBETHA_ROUTER_DIR"];
  const key = env["SUBETHA_PAYER_PRIVATE_KEY"];
  if (dir === undefined || key === undefined) return undefined;
  try {
    const payerModule = (await import(pathToFileURL(path.join(dir, "tools/x402-payer.ts")).href)) as Record<string, unknown>;
    const createX402Payer = payerModule["createX402Payer"];
    if (typeof createX402Payer !== "function") return undefined;
    const address = (createX402Payer as (privateKey: string) => { address?: unknown })(key).address;
    return typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) ? address : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Router port built on the vendored MIT Router client (`packages/router-client`, requirements P-2): no Router
 * checkout needed. `readKey` returns the funding key and is called only at signing time (the inbound x402 credential
 * and the 7.3 execution request); the key is not kept by this object and never put into an error.
 */
export function routerFromAccess(
  access: { readonly baseUrl: string; readonly principalId: string; readonly token: string },
  readKey: () => string | undefined,
  /**
   * The inbound terms R trusts independently of the quote: ONE pin, for one asset (requester-executor design 14.3).
   * When given, an offer that does not satisfy it is refused before the key is read, and an offer in the other asset
   * is never signed — there is no fallback between assets.
   *  - `usdc` (the toolkit: the witness Router recipient trusted at setup, Base Sepolia, test USDC): an offer that
   *    pays anyone else, on another network or in another asset is refused. The form `{ payTo, network, asset }` this
   *    argument had before the pin was discriminated is read as that pin, unchanged.
   *  - `zusdc` (`ZUSDC_PIN`): there is no pinned recipient, so the signer needs the QUOTE the offer belongs to
   *    (`context.quote`, whose `source.offer` must be the offer given) and applies every row of `checkInboundPin` to
   *    it with `now()` — the lifetime bound of the authorization is therefore checked at the signer too, on the
   *    signer's own clock. Without the quote nothing is signed.
   */
  expectInbound?: InboundPin | { readonly payTo: string; readonly network: string; readonly asset: string },
  /** The signer's clock (ms since epoch) for the zUSDC lifetime bound. */
  now: () => number = Date.now,
): RouterPort {
  // Both forms of a pin carry `assetAddress`; the earlier triple does not (its `asset` is the token address).
  const pin: InboundPin | undefined = expectInbound === undefined ? undefined : "assetAddress" in expectInbound ? expectInbound : { asset: "usdc", network: expectInbound.network, assetAddress: expectInbound.asset, payTo: expectInbound.payTo };
  const clientOptions = { baseUrl: access.baseUrl, principalId: access.principalId, token: access.token, allowUnissuedQuotes: true };
  const client = createPrivateRouterClient(clientOptions);
  // A purchase with its own timeout (`executeTimeoutMs`) goes through a second client instance with the same access
  // and that timeout, made on first use. Without the member: `client`, with its default, exactly as before.
  const bindings = quoteBindings();
  let timed: { readonly executeTimeoutMs: number; readonly client: ReturnType<typeof createPrivateRouterClient> } | undefined;
  const purchaseClient = (executeTimeoutMs: number | undefined): ReturnType<typeof createPrivateRouterClient> => {
    if (executeTimeoutMs === undefined) return client;
    if (timed === undefined || timed.executeTimeoutMs !== executeTimeoutMs) timed = { executeTimeoutMs, client: createPrivateRouterClient({ ...clientOptions, executeTimeoutMs }) };
    return timed.client;
  };
  return {
    async privateQuote(input) {
      const result = (await client.privateQuote(input)) as QuoteResult;
      if (result.ok) bindings.note(result.quote, input.requestId);
      return result;
    },
    async privatePurchase(input) {
      // The timed path only: the issuing client's own check, made here (the ordinary path has it in `client`).
      const refused = input.executeTimeoutMs === undefined ? undefined : bindings.refusal(input.quote, input.requestId);
      if (refused !== undefined) return refused;
      return (await purchaseClient(input.executeTimeoutMs).privatePurchase({ quote: input.quote as unknown as PrivateQuoteView, requestId: input.requestId, approval: { approved: true, quoteId: input.quote.quoteId }, credential: input.credential })) as PurchaseResult;
    },
    async privateAttest(input) {
      return (await client.privateAttest(input)) as AttestResult;
    },
    async privateRecord(input) {
      return (await client.privateRecord(input)) as RecordResult;
    },
    async status(paymentId, ownerKey) {
      return fetchStatus(access, paymentId, ownerKey);
    },
    async signInbound(offerIn, context) {
      // ONE plain-data copy of the offer, taken first, on every branch (`plainDataSnapshot`: own data properties only;
      // an accessor, another prototype or a non-enumerable term refuses the offer). Everything below — the pin, the
      // token's classification, the chain id and the credential — reads that copy and nothing else: the object the
      // caller passed is not read again, so no term can answer one value to a check and another to the signature.
      // For an ordinary plain offer the copy holds the same values, and what is signed is what always was.
      let offer: unknown = plainDataSnapshot(offerIn);
      if (!isRecord(offer) || typeof offer["network"] !== "string") throw new Error("the offer has no network");
      const same = (a: unknown, b: string): boolean => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
      if (pin !== undefined && pin.asset === "usdc") {
        if (!same(offer["payTo"], pin.payTo) || offer["network"] !== pin.network || !same(offer["asset"], pin.assetAddress)) {
          throw new Error("the offer does not pay the trusted Router recipient in the expected asset");
        }
      }
      // The zUSDC token is signed for under the zUSDC pin and under nothing else. A pin of the USDC form (the
      // discriminated one, or the earlier triple, which is read as it) that names the zUSDC token is not a USDC pin
      // and signs nothing; and an offer in the zUSDC token is not signed by a port that holds a USDC pin or no pin
      // at all — such a port has no rail, nonce, validity, lifetime or cap to hold it to. Both before the key is read.
      if (pin !== undefined && pin.asset === "usdc" && same(pin.assetAddress, ZUSDC_PIN.assetAddress)) throw new Error("a pin of the USDC form cannot name the zUSDC token; nothing is signed under it");
      if ((pin === undefined || pin.asset !== "zusdc") && same(offer["asset"], ZUSDC_PIN.assetAddress)) throw new Error("a zUSDC offer is signed only under the zUSDC pin, with the quote it belongs to");
      if (pin !== undefined && pin.asset === "zusdc") {
        // No pinned recipient: every row of the pin is checked on the quote this offer belongs to, here, now, before
        // the key is read. What is checked and what is signed are ONE plain-data copy: the quote and the offer given
        // are each copied as plain JSON data (`plainDataSnapshot`: own data properties only — an accessor, another
        // prototype or a member that is only inherited refuses or drops out), the offer's copy must equal the offer
        // inside the quote's copy, the pin is applied to the quote's copy, and the offer INSIDE THAT COPY is what the
        // signer signs. Nothing is read again from the objects the caller passed. Without the quote, or for another
        // offer, nothing is signed.
        const quote = plainDataSnapshot(context?.quote);
        const given = offer;
        if (!isRecord(quote) || !isRecord(quote["source"]) || !isRecord(given) || !sameJsonValue(quote["source"]["offer"], given)) throw new Error("a zUSDC offer is signed only with the quote it belongs to");
        const pinned = checkInboundPin(pin, quote as unknown as PrivateQuote, now());
        if (!pinned.ok) throw new Error(`the offer does not satisfy the zUSDC pin (${pinned.reason})`);
        offer = quote["source"]["offer"];
        if (!isRecord(offer) || typeof offer["network"] !== "string") throw new Error("the offer has no network");
      }
      const key = readKey();
      if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("the funding key is not available");
      const chainId = Number(offer["network"].replace(/^eip155:/, ""));
      if (!Number.isSafeInteger(chainId)) throw new Error("the offer network is not an EVM chain");
      return createX402Payer(key).credentialFor(offer as unknown as InboundOfferView, chainId);
    },
    async signPersonal(text) {
      return signPersonalWithKey(readKey(), text);
    },
    envelopeBytes(order, outbound, inbound) {
      return envelopeBytesOf(order, outbound, inbound);
    },
  };
}

/**
 * Environment (requester only): `SUBETHA_ROUTER_DIR` (local Router checkout), `SUBETHA_ROUTER_URL`,
 * `SUBETHA_ROUTER_PRINCIPAL`, `SUBETHA_ROUTER_TOKEN`, and `SUBETHA_PAYER_PRIVATE_KEY` (the funding key; read only
 * at signing time, never written anywhere).
 */
export async function routerFromEnv(env: Readonly<Record<string, string | undefined>>): Promise<RouterFromEnv> {
  const dir = env["SUBETHA_ROUTER_DIR"];
  const baseUrl = env["SUBETHA_ROUTER_URL"];
  const principalId = env["SUBETHA_ROUTER_PRINCIPAL"];
  const token = env["SUBETHA_ROUTER_TOKEN"];
  if (dir === undefined || baseUrl === undefined || principalId === undefined || token === undefined) {
    return { ok: false, reason: "set SUBETHA_ROUTER_DIR, SUBETHA_ROUTER_URL, SUBETHA_ROUTER_PRINCIPAL and SUBETHA_ROUTER_TOKEN" };
  }
  const files = { client: path.join(dir, "src/client/index.ts"), payer: path.join(dir, "tools/x402-payer.ts"), tool: path.join(dir, "tools/private-payer.ts") };
  if (Object.values(files).some((file) => !existsSync(file))) return { ok: false, reason: "SUBETHA_ROUTER_DIR does not look like a SubEtha Router checkout" };

  let clientModule: Record<string, unknown>;
  let payerModule: Record<string, unknown>;
  let toolModule: Record<string, unknown>;
  try {
    clientModule = (await import(pathToFileURL(files.client).href)) as Record<string, unknown>;
    payerModule = (await import(pathToFileURL(files.payer).href)) as Record<string, unknown>;
    toolModule = (await import(pathToFileURL(files.tool).href)) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "the Router modules could not be loaded (run this tool with tsx, and install the Router's dependencies in its checkout)" };
  }
  const createRouterClient = clientModule["createRouterClient"];
  const createX402Payer = payerModule["createX402Payer"];
  const envelopeBytesOf = toolModule["envelopeBytesOf"];
  if (typeof createRouterClient !== "function" || typeof createX402Payer !== "function" || typeof envelopeBytesOf !== "function") {
    return { ok: false, reason: "the Router checkout does not export the expected functions" };
  }
  type CheckoutClient = Record<string, (...args: unknown[]) => Promise<unknown>>;
  const makeClient = createRouterClient as (options: unknown) => CheckoutClient;
  const clientOptions = { baseUrl, principalId, token, allowUnissuedQuotes: true };
  const client = makeClient(clientOptions);
  // As in `routerFromAccess`: a purchase with its own timeout goes through a second client instance, made on first use.
  const bindings = quoteBindings();
  let timed: { readonly executeTimeoutMs: number; readonly client: CheckoutClient } | undefined;
  const purchaseClient = (executeTimeoutMs: number | undefined): CheckoutClient => {
    if (executeTimeoutMs === undefined) return client;
    if (timed === undefined || timed.executeTimeoutMs !== executeTimeoutMs) timed = { executeTimeoutMs, client: makeClient({ ...clientOptions, executeTimeoutMs }) };
    return timed.client;
  };

  return {
    ok: true,
    router: {
      async privateQuote(input) {
        const result = (await client["privateQuote"]!(input)) as QuoteResult;
        if (isRecord(result) && result.ok) bindings.note(result.quote, input.requestId);
        return result;
      },
      async privatePurchase(input) {
        // The timed path only, as in `routerFromAccess`.
        const refused = input.executeTimeoutMs === undefined ? undefined : bindings.refusal(input.quote, input.requestId);
        if (refused !== undefined) return refused;
        return (await purchaseClient(input.executeTimeoutMs)["privatePurchase"]!({ quote: input.quote, requestId: input.requestId, approval: { approved: true, quoteId: input.quote.quoteId }, credential: input.credential })) as PurchaseResult;
      },
      async privateAttest(input) {
        return (await client["privateAttest"]!(input)) as AttestResult;
      },
      async privateRecord(input) {
        return (await client["privateRecord"]!(input)) as RecordResult;
      },
      async status(paymentId, ownerKey) {
        // Read the status endpoint directly: the Router's own client returns a narrowed view that drops the
        // `private` section (verifier summary, proof, TLS mode), which is exactly what the verdict checks.
        return fetchStatus({ baseUrl, principalId, token }, paymentId, ownerKey);
      },
      async signInbound(offer) {
        const key = env["SUBETHA_PAYER_PRIVATE_KEY"];
        if (key === undefined) throw new Error("SUBETHA_PAYER_PRIVATE_KEY is not set");
        if (!isRecord(offer) || typeof offer["network"] !== "string") throw new Error("the offer has no network");
        const chainId = Number(offer["network"].replace(/^eip155:/, ""));
        if (!Number.isSafeInteger(chainId)) throw new Error("the offer network is not an EVM chain");
        const payer = (createX402Payer as (privateKey: string) => { credentialFor(offer: unknown, chainId: number): Promise<string> })(key);
        return payer.credentialFor(offer, chainId);
      },
      async signPersonal(text) {
        return signPersonalWithKey(env["SUBETHA_PAYER_PRIVATE_KEY"], text);
      },
      envelopeBytes(order, outbound, inbound) {
        return (envelopeBytesOf as (order: unknown, outbound: unknown, inbound: unknown) => Buffer)(order, outbound, inbound);
      },
    },
  };
}

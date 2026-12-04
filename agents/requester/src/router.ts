import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { privateKeyToAccount } from "viem/accounts";

/**
 * The requester's view of the SubEtha Router (pre-existing work). Only the requester talks to the Router API.
 *
 * Nothing of the Router is copied here: its client, its x402 signing helper and its intent-envelope function are
 * imported at run time from a local Router checkout (`SUBETHA_ROUTER_DIR`). The interfaces below are the minimal
 * structural shapes this repository relies on (design section 2).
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
  privatePurchase(input: { quote: PrivateQuote; requestId: string; credential: string }): Promise<PurchaseResult>;
  privateAttest(input: { paymentId: string; ownerKey: string; bundleB64: string }): Promise<AttestResult>;
  privateRecord(input: { paymentId: string; ownerKey: string }): Promise<RecordResult>;
  status(paymentId: string, ownerKey: string): Promise<StatusResult>;
  /** Signs the inbound x402 payment for the approved offer with the requester's funding key. Never called for the worker. */
  signInbound(offer: unknown): Promise<string>;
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
  const client = (createRouterClient as (options: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>>)({ baseUrl, principalId, token, allowUnissuedQuotes: true });

  return {
    ok: true,
    router: {
      async privateQuote(input) {
        return (await client["privateQuote"]!(input)) as QuoteResult;
      },
      async privatePurchase(input) {
        return (await client["privatePurchase"]!({ quote: input.quote, requestId: input.requestId, approval: { approved: true, quoteId: input.quote.quoteId }, credential: input.credential })) as PurchaseResult;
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

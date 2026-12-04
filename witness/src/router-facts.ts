/**
 * Router facts adapter (design 4.3 (b), task T3a).
 *
 * 1. The caller-authorized lookup: the Router's existing `GET /v1/purchases/{id}` with the caller's principal, token
 *    and `ownerKey`. Its success IS the ownership check (the Router's own purchase-read rule, X-2). Unknown and
 *    unauthorized purchases give the same answer (`not_found`).
 * 2. Only then the loopback-only facts read on the witness Router (`GET /internal/v1/private/purchases/{id}/facts`,
 *    operator principal, T3b) for the fields the public projection lacks.
 *
 * `finalOrderB64` is a bearer secret (it contains the issued payment header): it is never logged, never put into an
 * error, and handed to the caller only inside the returned facts.
 */
import { decodeCanonicalBase64, isChecksumAddress, MAX_FINAL_ORDER_BYTES, toChecksumAddress, type PurchaseFacts, type RouterFactsPort } from "../../packages/protocol/src/witness.js";

export type Caller = { readonly principalId: string; readonly token: string; readonly ownerKey: string };

/** What the gateway needs from the Router: `RouterFactsPort` (4.3), plus the two narrower reads it is built from. */
export interface WitnessRouterFacts extends RouterFactsPort {
  /** The caller-authorized lookup alone (ownership only; `GET /v1/executions/{id}` needs nothing else). */
  owns(paymentId: string, caller: Caller): Promise<boolean>;
  /**
   * The loopback facts read alone, WITHOUT an ownership check. Only for re-acquiring the final order at session start
   * (4.4), for a record whose ownership was settled at admission.
   */
  facts(paymentId: string): Promise<PurchaseFacts | "not_found">;
}

/** A Router answer the adapter cannot use (network failure, unexpected status, malformed facts). Never carries values. */
export class RouterFactsUnavailable extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`router facts unavailable: ${code}`);
    this.name = "RouterFactsUnavailable";
    this.code = code;
  }
}

export interface HttpRouterFactsOptions {
  /** Base URL of the witness Router's public API as the gateway reaches it (loopback on the demo host). */
  readonly publicBase: string;
  /** Base URL of the loopback-only facts read. Must be a loopback http(s) URL. */
  readonly internalBase: string;
  /** Operator principal of the facts read (from the service's environment; never logged). */
  readonly operator: { readonly principalId: string; readonly token: string };
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
/** The facts answer is small; the final order inside it is bounded by MAX_FINAL_ORDER_BYTES (base64 grows it 4/3). */
const MAX_FACTS_BYTES = Math.ceil(MAX_FINAL_ORDER_BYTES / 3) * 4 + 16 * 1024;
const MAX_PROJECTION_BYTES = 256 * 1024;
const LOOPBACK_VERIFIER = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function loopbackUrl(base: string): URL {
  const url = new URL(base);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("the internal facts base must be a loopback URL");
  return url;
}

/** A loopback Verifier address `127.0.0.1:<port>` (X-3: it comes from S's purchase state only, and must be local). */
export function isLoopbackVerifier(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = LOOPBACK_VERIFIER.exec(value);
  return match !== null && Number(match[1]) <= 65535;
}

/**
 * Strict reading of the T3b facts answer: every field of `PurchaseFacts` with its shape checked. Unknown keys are
 * ignored (not copied). Returns `undefined` on any problem (fail closed).
 */
export function parsePurchaseFacts(value: unknown, paymentId: string): PurchaseFacts | undefined {
  if (!isRecord(value)) return undefined;
  if (value["paymentId"] !== paymentId) return undefined;
  if (typeof value["status"] !== "string" || !/^[a-z_]{1,40}$/.test(value["status"])) return undefined;
  for (const key of ["orderId", "intentSha256", "headerSha256"]) if (typeof value[key] !== "string" || !HEX64.test(value[key] as string)) return undefined;
  const target = value["target"];
  if (!isRecord(target) || typeof target["host"] !== "string" || target["port"] !== 443 || typeof target["path"] !== "string" || target["method"] !== "GET") return undefined;
  if (target["host"].length === 0 || target["host"].length > 253 || !/^[\x21-\x7e]+$/.test(target["host"])) return undefined;
  if (!target["path"].startsWith("/") || target["path"].length > 2048 || !/^[\x21-\x7e]+$/.test(target["path"])) return undefined;
  if (value["tlsMode"] !== "proxy" && value["tlsMode"] !== "mpc") return undefined;
  if (!isLoopbackVerifier(value["verifierAddress"])) return undefined;
  if (typeof value["profileId"] !== "string" || !ID.test(value["profileId"])) return undefined;
  if (typeof value["requestId"] !== "string" || !/^[\x21-\x7e]{1,200}$/.test(value["requestId"])) return undefined;
  const deadlines = value["deadlines"];
  if (!isRecord(deadlines) || !time(deadlines["credentialExpiresAt"]) || !time(deadlines["sessionBy"])) return undefined;

  let payer: string | undefined;
  if (value["payer"] !== undefined) {
    if (typeof value["payer"] !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value["payer"])) return undefined;
    payer = toChecksumAddress(value["payer"]);
    if (!isChecksumAddress(payer)) return undefined;
  }
  let finalOrderB64: string | undefined;
  if (value["finalOrderB64"] !== undefined) {
    if (decodeCanonicalBase64(value["finalOrderB64"], MAX_FINAL_ORDER_BYTES) === undefined) return undefined;
    finalOrderB64 = value["finalOrderB64"] as string;
  }
  let attest: PurchaseFacts["attest"];
  if (value["attest"] !== undefined) {
    const raw = value["attest"];
    if (!isRecord(raw) || typeof raw["bundleSha256"] !== "string" || !HEX64.test(raw["bundleSha256"]) || (raw["result"] !== "delivered_private" && raw["result"] !== "unknown")) return undefined;
    attest = { bundleSha256: raw["bundleSha256"], result: raw["result"] };
  }
  return {
    paymentId,
    status: value["status"],
    orderId: value["orderId"] as string,
    intentSha256: value["intentSha256"] as string,
    headerSha256: value["headerSha256"] as string,
    ...(finalOrderB64 === undefined ? {} : { finalOrderB64 }),
    target: { host: target["host"], port: 443, path: target["path"], method: "GET" },
    tlsMode: value["tlsMode"],
    verifierAddress: value["verifierAddress"] as string,
    ...(payer === undefined ? {} : { payer }),
    profileId: value["profileId"],
    requestId: value["requestId"],
    ...(attest === undefined ? {} : { attest }),
    deadlines: { credentialExpiresAt: deadlines["credentialExpiresAt"], sessionBy: deadlines["sessionBy"] },
  };
}

async function readBody(response: Response, max: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) throw new RouterFactsUnavailable("router_answer_too_large");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > max) throw new RouterFactsUnavailable("router_answer_too_large");
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new RouterFactsUnavailable("router_answer_not_json");
  }
}

export function httpRouterFacts(options: HttpRouterFactsOptions): WitnessRouterFacts {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const publicBase = new URL(options.publicBase);
  const internalBase = loopbackUrl(options.internalBase);
  if (!HEADER_VALUE.test(options.operator.principalId) || !HEADER_VALUE.test(options.operator.token)) throw new Error("the operator principal is not configured");

  const get = async (url: URL, headers: Record<string, string>): Promise<Response> => {
    try {
      return await doFetch(url, { method: "GET", headers: { accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new RouterFactsUnavailable("router_unreachable");
    }
  };

  /** The caller-authorized lookup (4.3 (a)). Returns the projection, or `not_found` (unknown and unauthorized alike). */
  const lookup = async (paymentId: string, caller: Caller): Promise<Record<string, unknown> | "not_found"> => {
    if (!ID.test(paymentId)) return "not_found";
    // Header values that cannot be sent are a caller who cannot own anything: the same answer as an unknown purchase.
    if (!HEADER_VALUE.test(caller.principalId) || !HEADER_VALUE.test(caller.token) || !HEADER_VALUE.test(caller.ownerKey)) return "not_found";
    const url = new URL(`/v1/purchases/${encodeURIComponent(paymentId)}`, publicBase);
    const response = await get(url, { "x-router-principal": caller.principalId, authorization: `Bearer ${caller.token}`, "x-router-owner-key": caller.ownerKey });
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      return "not_found";
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RouterFactsUnavailable("router_status");
    }
    const body = await readBody(response, MAX_PROJECTION_BYTES);
    if (!isRecord(body)) throw new RouterFactsUnavailable("router_projection_shape");
    // The projection, when it names the purchase, must name this one.
    if (body["paymentId"] !== undefined && body["paymentId"] !== paymentId) throw new RouterFactsUnavailable("router_projection_mismatch");
    return body;
  };

  const facts = async (paymentId: string): Promise<PurchaseFacts | "not_found"> => {
    if (!ID.test(paymentId)) return "not_found";
    const url = new URL(`/internal/v1/private/purchases/${encodeURIComponent(paymentId)}/facts`, internalBase);
    const response = await get(url, { "x-router-principal": options.operator.principalId, authorization: `Bearer ${options.operator.token}` });
    if (response.status === 404) {
      await response.body?.cancel();
      return "not_found";
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RouterFactsUnavailable("router_facts_status");
    }
    const parsed = parsePurchaseFacts(await readBody(response, MAX_FACTS_BYTES), paymentId);
    if (parsed === undefined) throw new RouterFactsUnavailable("router_facts_shape");
    return parsed;
  };

  return {
    async owns(paymentId, caller) {
      return (await lookup(paymentId, caller)) !== "not_found";
    },
    facts,
    async purchase(paymentId, caller) {
      const projection = await lookup(paymentId, caller);
      if (projection === "not_found") return "not_found";
      const read = await facts(paymentId);
      // Owned per the Router but no facts: the facts read and the public read disagree; fail closed, not "not found".
      if (read === "not_found") throw new RouterFactsUnavailable("router_facts_missing");
      // Cross-check what both reads carry: the intent digest of the public projection (`private.intentSha256`).
      const privatePart = projection["private"];
      if (isRecord(privatePart) && privatePart["intentSha256"] !== undefined && privatePart["intentSha256"] !== read.intentSha256) throw new RouterFactsUnavailable("router_reads_disagree");
      return read;
    },
  };
}

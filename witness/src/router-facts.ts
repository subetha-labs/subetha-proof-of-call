/**
 * Router facts adapter (design 4.3 (b), task T3a).
 *
 * The second form of 4.3 (b), as built by T3b (Router PR `task/witness-facts`, `docs/witness-facts.md`): one
 * loopback-only read on the witness Router's separate facts listener,
 * `GET http://127.0.0.1:<ROUTER_PRIVATE_FACTS_PORT>/internal/v1/private/purchases/{id}/facts`, that takes the
 * CALLER's principal, token and `ownerKey` and applies the Router's own purchase-read authorization (X-2). Unknown and
 * unauthorized purchases are the same `404` (`not_found`). `409 payer_unrecorded` (bought before T3b) and
 * `409 facts_not_available` (before issuance / hand-over) refuse execution (fail closed). No forwarding header is
 * ever sent (the listener answers 404 to any).
 *
 * `finalOrderB64` is a bearer secret (it contains the issued payment header): it is never logged, never put into an
 * error, and handed to the caller only inside the returned facts.
 */
import { decodeCanonicalBase64, isChecksumAddress, MAX_FINAL_ORDER_BYTES, toChecksumAddress, type PurchaseFacts, type RouterFactsPort } from "../../packages/protocol/src/witness.js";

export type Caller = { readonly principalId: string; readonly token: string; readonly ownerKey: string };

/** What the gateway needs from the Router: `RouterFactsPort` (4.3) and the ownership answer of the same read. */
export interface WitnessRouterFacts extends RouterFactsPort {
  /**
   * Ownership only (`GET /v1/executions/{id}`): true when the Router authorizes the caller for this purchase, also
   * when its facts are refused with 409 (the caller owns it; the purchase is just not executable).
   */
  owns(paymentId: string, caller: Caller): Promise<boolean>;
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
  /** The facts listener's port on 127.0.0.1 (`ROUTER_PRIVATE_FACTS_PORT` of the witness Router; not its main port). */
  readonly factsPort: number;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
/** The facts answer is small; the final order inside it is bounded by MAX_FINAL_ORDER_BYTES (base64 grows it 4/3). */
const MAX_FACTS_BYTES = Math.ceil(MAX_FINAL_ORDER_BYTES / 3) * 4 + 16 * 1024;
const LOOPBACK_VERIFIER = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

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
  if (!Number.isSafeInteger(options.factsPort) || options.factsPort < 1 || options.factsPort > 65535) throw new Error("the Router facts port must be a TCP port");
  // Loopback only, by construction: the host is fixed here, only the port is configuration.
  const base = new URL(`http://127.0.0.1:${options.factsPort}`);

  type Read = { readonly kind: "facts"; readonly facts: PurchaseFacts } | { readonly kind: "not_found" } | { readonly kind: "refused"; readonly code: string };

  const read = async (paymentId: string, caller: Caller): Promise<Read> => {
    if (!ID.test(paymentId)) return { kind: "not_found" };
    // Header values that cannot be sent are a caller who cannot own anything: the same answer as an unknown purchase.
    if (!HEADER_VALUE.test(caller.principalId) || !HEADER_VALUE.test(caller.token) || !HEADER_VALUE.test(caller.ownerKey)) return { kind: "not_found" };
    const url = new URL(`/internal/v1/private/purchases/${encodeURIComponent(paymentId)}/facts`, base);
    let response: Response;
    try {
      // Exactly these headers: no Forwarded / X-Forwarded-* / X-Real-IP / X-Router-Source / Via (the listener refuses them).
      response = await doFetch(url, {
        method: "GET",
        headers: { accept: "application/json", "x-router-principal": caller.principalId, authorization: `Bearer ${caller.token}`, "x-router-owner-key": caller.ownerKey },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new RouterFactsUnavailable("router_unreachable");
    }
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      await response.body?.cancel();
      return { kind: "not_found" };
    }
    if (response.status === 409) {
      // Owned, but not executable: `payer_unrecorded` or `facts_not_available` (anything else: a generic refusal).
      const body = await readBody(response, 4096).catch(() => undefined);
      const code = isRecord(body) && (body["error"] === "payer_unrecorded" || body["error"] === "facts_not_available") ? body["error"] : "facts_refused";
      return { kind: "refused", code };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RouterFactsUnavailable("router_facts_status");
    }
    const parsed = parsePurchaseFacts(await readBody(response, MAX_FACTS_BYTES), paymentId);
    if (parsed === undefined) throw new RouterFactsUnavailable("router_facts_shape");
    return { kind: "facts", facts: parsed };
  };

  return {
    async owns(paymentId, caller) {
      return (await read(paymentId, caller)).kind !== "not_found";
    },
    async purchase(paymentId, caller) {
      const answer = await read(paymentId, caller);
      if (answer.kind === "not_found") return "not_found";
      // 409: refuse execution (fail closed); the gateway answers final_order_unavailable.
      if (answer.kind === "refused") throw new RouterFactsUnavailable(answer.code);
      return answer.facts;
    },
  };
}

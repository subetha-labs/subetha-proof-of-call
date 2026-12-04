import { isChecksumAddress, isWitnessOrigin } from "../../protocol/src/index.js";
import { RequesterCore, type Provider } from "../../../agents/requester-mcp/src/core.js";

/**
 * `GET <witness>/v1/witness` (design 4.1, requirements Q-8): the witness's public description, read by `poc setup`
 * (shown to the user and trusted) and by `poc mcp` (checked against what setup trusted, and the catalogue of enabled
 * zkTLS profiles used for `list_providers`). No credential is sent; redirects are refused; the body is bounded.
 */
export const WITNESS_DESCRIPTION_VERSION = "subetha-witness-v1";
const MAX_DESCRIPTION_BYTES = 256 * 1024;

export interface WitnessDescription {
  readonly origin: string;
  readonly routerRecipient: string;
  readonly executorVersion: string;
  readonly admission: string;
  readonly catalogue: { readonly version: string; readonly profiles: readonly unknown[] };
  readonly disclosures: Readonly<Record<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isShortText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(value);

/** Strict reading: anything that is not exactly a description is refused with a fixed reason. */
export function parseWitnessDescription(value: unknown, expectedOrigin: string): { readonly ok: true; readonly value: WitnessDescription } | { readonly ok: false; readonly reason: string } {
  if (!isRecord(value) || value["version"] !== WITNESS_DESCRIPTION_VERSION) return { ok: false, reason: "witness_description_unreadable" };
  if (!isWitnessOrigin(value["origin"]) || value["origin"] !== expectedOrigin) return { ok: false, reason: "witness_origin_mismatch" };
  if (!isChecksumAddress(value["routerRecipient"])) return { ok: false, reason: "witness_description_unreadable" };
  if (!isShortText(value["executorVersion"], 200) || !isShortText(value["admission"], 16)) return { ok: false, reason: "witness_description_unreadable" };
  const catalogue = value["catalogue"];
  if (!isRecord(catalogue) || !isShortText(catalogue["version"], 100) || !Array.isArray(catalogue["profiles"]) || catalogue["profiles"].length > 32) return { ok: false, reason: "witness_catalogue_unreadable" };
  const disclosures: Record<string, string> = {};
  if (isRecord(value["disclosures"])) {
    for (const [name, text] of Object.entries(value["disclosures"])) if (/^[a-zA-Z]{1,32}$/.test(name) && isShortText(text, 2000)) disclosures[name] = text;
  }
  return {
    ok: true,
    value: { origin: value["origin"], routerRecipient: value["routerRecipient"], executorVersion: value["executorVersion"], admission: value["admission"], catalogue: { version: catalogue["version"], profiles: catalogue["profiles"] }, disclosures },
  };
}

export async function fetchWitnessDescription(origin: string, fetchImpl: typeof fetch = fetch): Promise<{ readonly ok: true; readonly value: WitnessDescription } | { readonly ok: false; readonly reason: string }> {
  if (!isWitnessOrigin(origin)) return { ok: false, reason: "witness_origin_invalid" };
  let response: Response;
  try {
    response = await fetchImpl(`${origin}/v1/witness`, { method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    return { ok: false, reason: "witness_unreachable" };
  }
  if (response.status !== 200) return { ok: false, reason: `witness_http_${response.status}` };
  let body: unknown;
  try {
    const bytes = await boundedBody(response, MAX_DESCRIPTION_BYTES);
    if (bytes === undefined) return { ok: false, reason: "witness_description_too_large" };
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "witness_description_unreadable" };
  }
  return parseWitnessDescription(body, origin);
}

/** Reads a body chunk by chunk and stops (cancelling the stream) as soon as it passes `maxBytes`. */
export async function boundedBody(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Q-8: the catalogue's profiles as paid APIs, with the local ceiling applied (a profile whose upstream price alone is
 * above the per-call ceiling is left out). Every profile must be exactly a provider entry, else none is used.
 */
export function providersOfCatalogue(description: WitnessDescription, maxPerCallAtomic: bigint): { readonly ok: true; readonly providers: readonly Provider[]; readonly leftOut: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (description.catalogue.profiles.length === 0) return { ok: false, reason: "witness_catalogue_empty" };
  const parsed = RequesterCore.providersOf(description.catalogue.profiles);
  if (!parsed.ok) return { ok: false, reason: "witness_catalogue_unreadable" };
  const providers = parsed.value.filter((provider) => BigInt(provider.upstream.maxAmount) <= maxPerCallAtomic);
  const leftOut = parsed.value.filter((provider) => !providers.includes(provider)).map((provider) => provider.id);
  if (providers.length === 0) return { ok: false, reason: "witness_catalogue_above_ceiling" };
  return { ok: true, providers, leftOut };
}

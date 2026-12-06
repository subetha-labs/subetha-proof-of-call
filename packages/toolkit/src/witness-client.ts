import { isChecksumAddress, isWitnessOrigin, SESSION_PATH_PREFIX, SESSION_UPGRADE_TOKEN } from "../../protocol/src/index.js";
import { RequesterCore, type Provider, type TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";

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
  /**
   * What the description says about execution modes and restricted membership (requester-executor design 7). A
   * description that says it wrongly is still a description (`poc mcp` starts whatever the witness says); only the
   * capability is then unavailable.
   */
  readonly executionModes: ModeAdvertisement;
}

/** The one published allow-list (design 7, "publication contract for restricted membership"). */
export interface RestrictedMembership {
  /**
   * The modes in restricted acceptance: `requester-executor` and/or `worker-executor` (worker-executor design 5.5),
   * in the witness's order; empty when only profiles are restricted.
   */
  readonly modes: readonly RestrictableMode[];
  /** Router profile ids whose sessions and executions need a payer on the list, whatever the mode's stage. */
  readonly profiles: readonly string[];
  /** EIP-55 payer addresses: the one list for both restrictions. */
  readonly payers: readonly string[];
}

/** The published limits of the Verifier front (`verifierSessions`, requirement F-6). Durations in ms, sizes in bytes. */
export interface VerifierSessionLimits {
  readonly path: string;
  readonly upgrade: string;
  readonly maxLifetimeMs: number;
  readonly idleMs: number;
  readonly maxBytesEachWay: number;
  readonly maxBufferedBytes: number;
  readonly signatureMaxAheadMs: number;
  readonly concurrent: { readonly total: number; readonly perAddress: number; readonly perPayer: number };
  readonly pending: { readonly total: number; readonly perAddress: number; readonly perPrincipal: number };
  readonly authenticationBudgetMs: number;
  readonly attachesPerMinute: { readonly perAddress: number; readonly perPrincipal: number };
}

export type ModeAdvertisementProblem = "modes_omitted" | "modes_malformed" | "restricted_malformed" | "verifier_sessions_malformed";

/**
 * `ok: true`: the description states its modes consistently. `modes` are the generally available ones;
 * `restricted` is present exactly when the description publishes a restriction; `verifierSessions` is present when
 * published (always when `requester-executor` is offered, generally or restricted).
 * `ok: false`: the statement is omitted or malformed. Nothing of it is used: `requester-executor` is unavailable and
 * no payer counts as listed.
 */
export type ModeAdvertisement =
  | { readonly ok: true; readonly modes: readonly TaskExecutionMode[]; readonly restricted?: RestrictedMembership; readonly verifierSessions?: VerifierSessionLimits }
  | { readonly ok: false; readonly reason: ModeAdvertisementProblem };

/** The modes a witness may publish in restricted acceptance (`witness-executor` never is). */
export type RestrictableMode = "requester-executor" | "worker-executor";

const PROFILE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_LISTED = 64;
/**
 * The three modes. Widened by task WT1 (worker-executor tasks, "From WS2"). Two earlier readers matter:
 *  - the released toolkit 0.1.2 reads no execution-mode members at all (it ignores `modes`, `modesRestricted` and
 *    `restricted`), so it reads every description, with or without `worker-executor`, to the same named fields;
 *  - the capability reader added by C3 (not released) knew two modes and read a description naming `worker-executor`
 *    as malformed, which made requester-executor unavailable to it.
 * Every description C3's reader read is read here to the same value; the third value is now read as a mode. The
 * deployment order stays binding: this widened toolkit is released, and clients updated, before any non-zero stage of
 * `WITNESS_WORKER_EXECUTOR` is deployed.
 */
const isMode = (value: unknown): value is TaskExecutionMode => value === "witness-executor" || value === "requester-executor" || value === "worker-executor";
const isRestrictable = (value: unknown): value is RestrictableMode => value === "requester-executor" || value === "worker-executor";
const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

function parseVerifierSessionLimits(value: unknown): VerifierSessionLimits | undefined {
  if (!isRecord(value)) return undefined;
  const group = (raw: unknown, names: readonly string[]): Record<string, number> | undefined => {
    if (!isRecord(raw)) return undefined;
    const out: Record<string, number> = {};
    for (const name of names) {
      const entry = raw[name];
      if (!isCount(entry)) return undefined;
      out[name] = entry;
    }
    return out;
  };
  const top = group(value, ["maxLifetimeMs", "idleMs", "maxBytesEachWay", "maxBufferedBytes", "signatureMaxAheadMs", "authenticationBudgetMs"]);
  const concurrent = group(value["concurrent"], ["total", "perAddress", "perPayer"]);
  const pending = group(value["pending"], ["total", "perAddress", "perPrincipal"]);
  const attaches = group(value["attachesPerMinute"], ["perAddress", "perPrincipal"]);
  // The route and the upgrade token are the ones this toolkit speaks; a witness that names others is not usable.
  if (value["path"] !== `${SESSION_PATH_PREFIX}{paymentId}` || value["upgrade"] !== SESSION_UPGRADE_TOKEN || top === undefined || concurrent === undefined || pending === undefined || attaches === undefined) return undefined;
  return {
    path: value["path"],
    upgrade: value["upgrade"],
    maxLifetimeMs: top["maxLifetimeMs"]!,
    idleMs: top["idleMs"]!,
    maxBytesEachWay: top["maxBytesEachWay"]!,
    maxBufferedBytes: top["maxBufferedBytes"]!,
    signatureMaxAheadMs: top["signatureMaxAheadMs"]!,
    concurrent: { total: concurrent["total"]!, perAddress: concurrent["perAddress"]!, perPayer: concurrent["perPayer"]! },
    pending: { total: pending["total"]!, perAddress: pending["perAddress"]!, perPrincipal: pending["perPrincipal"]! },
    authenticationBudgetMs: top["authenticationBudgetMs"]!,
    attachesPerMinute: { perAddress: attaches["perAddress"]!, perPrincipal: attaches["perPrincipal"]! },
  };
}

/**
 * The Router profile ids a catalogue marks restricted: the `profileId` of every `inbound` entry carrying
 * `restricted: true` (design 14.4; the same reading as the witness's own). `undefined`: a mark without a usable id.
 */
function restrictedMarks(profiles: readonly unknown[]): Set<string> | undefined {
  const found = new Set<string>();
  for (const profile of profiles) {
    const inbound = isRecord(profile) ? profile["inbound"] : undefined;
    if (!Array.isArray(inbound)) continue;
    for (const entry of inbound as readonly unknown[]) {
      if (!isRecord(entry) || entry["restricted"] !== true) continue;
      const id = entry["profileId"];
      if (typeof id !== "string" || !PROFILE_ID.test(id)) return undefined;
      found.add(id);
    }
  }
  return found;
}

/**
 * Design 7's schema, read strictly from a description's own members: `modes` (always present), `modesRestricted`
 * and `restricted: { modes, profiles, payers }` (present together, exactly when a restriction applies) and
 * `verifierSessions`. Any disagreement among them, or with the catalogue's restricted marks, is `ok: false`.
 */
export function parseModeAdvertisement(description: Readonly<Record<string, unknown>>, catalogueProfiles: readonly unknown[]): ModeAdvertisement {
  const modes = description["modes"];
  if (modes === undefined) return { ok: false, reason: "modes_omitted" };
  if (!Array.isArray(modes) || modes.length > 3 || !modes.every(isMode) || !distinct(modes)) return { ok: false, reason: "modes_malformed" };

  const marks = restrictedMarks(catalogueProfiles);
  if (marks === undefined) return { ok: false, reason: "restricted_malformed" };
  const rawRestricted = description["restricted"];
  const rawModesRestricted = description["modesRestricted"];
  let restricted: RestrictedMembership | undefined;
  if (rawRestricted !== undefined || rawModesRestricted !== undefined) {
    // The two keys are published together or not at all, and say the same.
    if (!isRecord(rawRestricted) || !Array.isArray(rawModesRestricted)) return { ok: false, reason: "restricted_malformed" };
    const { modes: restrictedModes, profiles, payers } = rawRestricted as { modes?: unknown; profiles?: unknown; payers?: unknown };
    const listed = (value: unknown, each: (entry: unknown) => boolean): value is string[] => Array.isArray(value) && value.length <= MAX_LISTED && value.every(each) && distinct(value);
    if (!listed(restrictedModes, isRestrictable)) return { ok: false, reason: "restricted_malformed" };
    if (!listed(profiles, (entry) => typeof entry === "string" && PROFILE_ID.test(entry))) return { ok: false, reason: "restricted_malformed" };
    if (!listed(payers, (entry) => isChecksumAddress(entry))) return { ok: false, reason: "restricted_malformed" };
    if (rawModesRestricted.length !== restrictedModes.length || rawModesRestricted.some((entry, index) => entry !== restrictedModes[index])) return { ok: false, reason: "restricted_malformed" };
    // Published exactly when a restriction applies; a mode is never both generally available and restricted.
    if (restrictedModes.length === 0 && profiles.length === 0) return { ok: false, reason: "restricted_malformed" };
    if (restrictedModes.some((mode) => (modes as readonly string[]).includes(mode))) return { ok: false, reason: "restricted_malformed" };
    restricted = { modes: restrictedModes as RestrictableMode[], profiles, payers };
  }
  // The catalogue's marks and the published profile list are the same set.
  const published = restricted?.profiles ?? [];
  if (marks.size !== published.length || published.some((profile) => !marks.has(profile))) return { ok: false, reason: "restricted_malformed" };

  const rawSessions = description["verifierSessions"];
  const verifierSessions = rawSessions === undefined ? undefined : parseVerifierSessionLimits(rawSessions);
  const offered = modes.includes("requester-executor") || restricted?.modes.includes("requester-executor") === true;
  if ((rawSessions !== undefined && verifierSessions === undefined) || (offered && verifierSessions === undefined)) return { ok: false, reason: "verifier_sessions_malformed" };
  return { ok: true, modes: [...modes], ...(restricted === undefined ? {} : { restricted }), ...(verifierSessions === undefined ? {} : { verifierSessions }) };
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
    value: {
      origin: value["origin"],
      routerRecipient: value["routerRecipient"],
      executorVersion: value["executorVersion"],
      admission: value["admission"],
      catalogue: { version: catalogue["version"], profiles: catalogue["profiles"] },
      disclosures,
      executionModes: parseModeAdvertisement(value, catalogue["profiles"]),
    },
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

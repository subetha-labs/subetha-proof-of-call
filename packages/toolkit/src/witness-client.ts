import { isChecksumAddress, isWitnessOrigin, SESSION_PATH_PREFIX, SESSION_UPGRADE_TOKEN, ZUSDC_PIN, type InboundAsset } from "../../protocol/src/index.js";
import { RequesterCore, type Provider, type TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";
import { INBOUND_ASSETS } from "./pins.js";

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
 * One `inbound` entry of a catalogue profile (requester-executor design 14.4): an asset the profile's API can be paid
 * in, and the Router profile to quote for it. `asset` is the discriminator; `assetAddress` the token's address.
 * (An entry's `coordinator` member is not read here: it belongs to the recipient check, design 14.9.)
 */
export interface CatalogueInboundEntry {
  readonly asset: InboundAsset;
  readonly network: string;
  readonly assetAddress: string;
  readonly rail: "x402" | "subetha-exact";
  readonly profileId: string;
  /** The entry is in restricted acceptance (design 7, 14.4): quoted only for a payer on the witness's list. */
  readonly restricted?: true;
}

/** A Router profile id as a mandate may name it (the rule of the mandate parser and of the provider entries). */
const ROUTER_PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_INBOUND_ENTRIES = 4;

/**
 * The `inbound` entries of one catalogue profile, read strictly. Rules:
 *  - the profile is an object with its own `profileId` (a Router profile id);
 *  - no `inbound` member: ONE entry — USDC on the profile's own `profileId` (what a toolkit released before the
 *    member existed reads, and keeps paying);
 *  - an `inbound` member: an array of 1 to 4 entries, at most one per asset; each an object whose `asset` is `usdc` or
 *    `zusdc`, whose `network`, `assetAddress` (hex case ignored) and `rail` are exactly that asset's (USDC: Base
 *    Sepolia, the test USDC token, `x402`; zUSDC: the three values of `ZUSDC_PIN`), whose `profileId` is a Router
 *    profile id, and whose `restricted`, when present, is `true`. The USDC entry names the profile's own `profileId`;
 *    the zUSDC entry names ANOTHER one (the Router keys the source rail by profile);
 *  - anything else is `{ ok: false }`: the entries of that profile are not used at all (so a profile is never paid in
 *    an asset its entry does not state exactly). Members this reader does not know are ignored.
 */
export function inboundEntriesOf(profile: unknown): { readonly ok: true; readonly entries: readonly CatalogueInboundEntry[] } | { readonly ok: false } {
  if (!isRecord(profile)) return { ok: false };
  const own = profile["profileId"];
  if (typeof own !== "string" || !ROUTER_PROFILE_ID.test(own)) return { ok: false };
  const usdc = INBOUND_ASSETS.usdc;
  const raw = profile["inbound"];
  if (raw === undefined) return { ok: true, entries: [{ asset: "usdc", network: usdc.network, assetAddress: usdc.asset, rail: usdc.rail, profileId: own }] };
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_INBOUND_ENTRIES) return { ok: false };
  const entries: CatalogueInboundEntry[] = [];
  for (const entry of raw as readonly unknown[]) {
    if (!isRecord(entry)) return { ok: false };
    const asset = entry["asset"];
    if (asset !== "usdc" && asset !== "zusdc") return { ok: false };
    if (entries.some((seen) => seen.asset === asset)) return { ok: false };
    const expected = asset === "usdc" ? { network: usdc.network, assetAddress: usdc.asset, rail: usdc.rail } : { network: ZUSDC_PIN.network, assetAddress: ZUSDC_PIN.assetAddress, rail: ZUSDC_PIN.rail };
    const address = entry["assetAddress"];
    if (entry["network"] !== expected.network || typeof address !== "string" || address.toLowerCase() !== expected.assetAddress.toLowerCase() || entry["rail"] !== expected.rail) return { ok: false };
    const profileId = entry["profileId"];
    if (typeof profileId !== "string" || !ROUTER_PROFILE_ID.test(profileId)) return { ok: false };
    if ((asset === "usdc") !== (profileId === own)) return { ok: false };
    const restricted = entry["restricted"];
    if (restricted !== undefined && restricted !== true) return { ok: false };
    entries.push({ asset, network: expected.network, assetAddress: expected.assetAddress, rail: expected.rail, profileId, ...(restricted === true ? { restricted: true as const } : {}) });
  }
  return { ok: true, entries };
}

/**
 * The catalogue entry that says `profileId` is quoted in `asset`: the entry of that asset, with exactly that Router
 * profile id, in a profile whose `inbound` reads strictly (`inboundEntriesOf`). `undefined`: the catalogue does not
 * advertise that profile for that asset (it never did, or the entry is gone or no longer exact).
 */
export function inboundEntryFor(profiles: readonly unknown[], asset: InboundAsset, profileId: string): CatalogueInboundEntry | undefined {
  for (const profile of profiles) {
    const read = inboundEntriesOf(profile);
    if (!read.ok) continue;
    const entry = read.entries.find((candidate) => candidate.asset === asset && candidate.profileId === profileId);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

/** Whether a description offers a restricted catalogue entry to this configuration: `acceptance` and its payer listed. */
function restrictedMember(description: WitnessDescription, membership: { readonly acceptance: boolean; readonly payer: string } | undefined): boolean {
  const advertisement = description.executionModes;
  return membership !== undefined && membership.acceptance && advertisement.ok && advertisement.restricted !== undefined && advertisement.restricted.payers.includes(membership.payer);
}

/**
 * Q-8: the catalogue's profiles as paid APIs, with the local ceiling applied (a profile whose upstream price alone is
 * above the per-call ceiling is left out). Every profile must be exactly a provider entry, else none is used.
 *
 * `asset` (default `usdc`): the inbound asset the mandates built from these providers pay in.
 *  - `usdc`: exactly the reading before the asset could be chosen — each provider with the profile's own `profileId`;
 *    the `inbound` member is not consulted.
 *  - `zusdc` (design 14.4): only the profiles whose `inbound` advertises zUSDC exactly (`inboundEntriesOf`), each with
 *    the Router profile id of ITS zUSDC ENTRY (never the profile's own, which is the USDC one); a profile without
 *    such an entry is left out — it is never offered in USDC instead. The description must state its modes and
 *    restrictions consistently (`executionModes.ok`), else no entry is used; an entry marked `restricted` is offered
 *    only to a configuration that selected acceptance and whose payer is on the published list (`membership`).
 *    No profile left: `witness_catalogue_without_zusdc`.
 */
export function providersOfCatalogue(
  description: WitnessDescription,
  maxPerCallAtomic: bigint,
  asset: InboundAsset = "usdc",
  membership?: { readonly acceptance: boolean; readonly payer: string },
): { readonly ok: true; readonly providers: readonly Provider[]; readonly leftOut: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (description.catalogue.profiles.length === 0) return { ok: false, reason: "witness_catalogue_empty" };
  const parsed = RequesterCore.providersOf(description.catalogue.profiles);
  if (!parsed.ok) return { ok: false, reason: "witness_catalogue_unreadable" };
  if (asset === "usdc") {
    const providers = parsed.value.filter((provider) => BigInt(provider.upstream.maxAmount) <= maxPerCallAtomic);
    const leftOut = parsed.value.filter((provider) => !providers.includes(provider)).map((provider) => provider.id);
    if (providers.length === 0) return { ok: false, reason: "witness_catalogue_above_ceiling" };
    return { ok: true, providers, leftOut };
  }
  // zUSDC. One provider per catalogue profile, in order (`providersOf` reads each profile into one provider).
  if (parsed.value.length !== description.catalogue.profiles.length) return { ok: false, reason: "witness_catalogue_unreadable" };
  const member = restrictedMember(description, membership);
  const inAsset: Provider[] = [];
  const leftOut: string[] = [];
  parsed.value.forEach((provider, index) => {
    const read = description.executionModes.ok ? inboundEntriesOf(description.catalogue.profiles[index]) : { ok: false as const };
    const entry = read.ok ? read.entries.find((candidate) => candidate.asset === "zusdc") : undefined;
    if (entry === undefined || (entry.restricted === true && !member)) leftOut.push(provider.id);
    else inAsset.push({ ...provider, profileId: entry.profileId });
  });
  if (inAsset.length === 0) return { ok: false, reason: "witness_catalogue_without_zusdc" };
  const providers = inAsset.filter((provider) => BigInt(provider.upstream.maxAmount) <= maxPerCallAtomic);
  for (const provider of inAsset) if (!providers.includes(provider)) leftOut.push(provider.id);
  if (providers.length === 0) return { ok: false, reason: "witness_catalogue_above_ceiling" };
  return { ok: true, providers, leftOut };
}

/**
 * ZT-4a and RT-28 (toolkit, profile rows) — requester-executor design 14.4 and 7, requirements Z-9, Z-10, O-5:
 * the inbound asset in the toolkit, from `poc setup --inbound` and the configuration through the witness catalogue's
 * `inbound` entries, the mandates and the signer's pin `poc mcp` builds, to the check every transport makes before a
 * quote. Throughout: zUSDC is opt-in and only when advertised; an old configuration is USDC; a task keeps the asset
 * of its mandate and is never paid in the other one; a setup that stops leaves the configuration file byte-identical.
 *
 * (`create_mandate`'s own refusal of an API without the asset is ZT-4b, not here.)
 * Doubles only: the witness description comes from a function, the gateway and the Router are doubles; counters are
 * the doubles' own. The keys are fixed test values that hold nothing.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RequesterCore, writeHomeModeOnce } from "../../agents/requester-mcp/src/core.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { planCall, ZUSDC_DISCLOSURES } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey, type PrivateQuote } from "../../agents/requester/src/router.js";
import { RequesterExecutorTransport } from "../../agents/requester/src/transport-requester-executor.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { inboundAssetOf, parseMandate, SESSION_PATH_PREFIX, SESSION_UPGRADE_TOKEN, ZUSDC_PIN } from "../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { parseArgs, setupInbound, USAGE } from "../../packages/toolkit/src/cli.js";
import { CONFIG_VERSION, configFile, inboundAssetChoice, parseConfig, readConfig, type PocConfig } from "../../packages/toolkit/src/config.js";
import { prepareRequester } from "../../packages/toolkit/src/mcp.js";
import { INBOUND_DETAIL_TEXT, inboundDecision, inboundRefusalLine, modeDecision, transportForHome, workerExecutorFor, type InboundWiring, type ModeDeps } from "../../packages/toolkit/src/mode.js";
import { DELIVERY_SHA256_PINS, INBOUND, INBOUND_ASSETS } from "../../packages/toolkit/src/pins.js";
import { ACCEPTANCE_REFUSAL, INBOUND_STOP, setup, ZUSDC_SETUP_NOTICE, ZUSDC_WINDOW_NOTICE, type ModeSelection } from "../../packages/toolkit/src/setup.js";
import { inboundEntriesOf, inboundEntryFor, parseWitnessDescription, providersOfCatalogue, WITNESS_DESCRIPTION_VERSION, type WitnessDescription } from "../../packages/toolkit/src/witness-client.js";
import { mandateDoc, PAY_TO, USDC } from "../helpers.js";
import { newClock, offeringDescription, ORIGIN as DOUBLE_ORIGIN, witnessDouble, workerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

type Json = Record<string, any>;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(path.join(HERE, "fixtures", "zusdc-quote.json"), "utf8")) as Json;
const ZUSDC = ZUSDC_PIN.assetAddress;
const RE = "requester-executor" as const;
const WE = "witness-executor" as const;

// Throwaway keys of this test file only.
const KEY = `0x${"5d".repeat(32)}`;
const PAYER = privateKeyToAccount(KEY as `0x${string}`).address;
const OTHER_PAYER = privateKeyToAccount(`0x${"6e".repeat(32)}`).address;
const RECIPIENT = privateKeyToAccount(`0x${"11".repeat(32)}`).address;
const ORIGIN = "https://witness.example";
const ACCESS = { principalId: "witness-judge", token: "witness-token" };

// ---------------------------------------------------------------------------------------------------------------
// The witness description, written here from design 7 and 14.4 (not taken from the witness's code)
// ---------------------------------------------------------------------------------------------------------------

/** The Router profiles of the two APIs: the USDC one (the profile's own id) and the zUSDC one (its second profile). */
const A_USDC = "priv-a-x402-get";
const A_ZUSDC = "priv-a-zusdc-get";
const B_USDC = "priv-b-x402-get";
const B_ZUSDC = "priv-b-zusdc-get";
const upstream = { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" };
const usdcEntry = (profileId: string) => ({ asset: "usdc", network: "eip155:84532", assetAddress: USDC, rail: "x402", profileId });
const zusdcEntry = (profileId: string, extra: Json = {}) => ({ asset: "zusdc", network: "eip155:84532", assetAddress: ZUSDC, rail: "subetha-exact", profileId, ...extra });
/** API A as a release before this increment published it: no `inbound` member. */
const API_A = { id: "eth-snapshot", description: "ETH market snapshot", method: "GET", host: "api.example.com", path: "/v1/price", profileId: A_USDC, upstream };
const API_B = { id: "sol-snapshot", description: "SOL market snapshot", method: "GET", host: "api.example.com", path: "/v1/sol", profileId: B_USDC, upstream };
const LIMITS = {
  path: `${SESSION_PATH_PREFIX}{paymentId}`,
  upgrade: SESSION_UPGRADE_TOKEN,
  maxLifetimeMs: 180_000,
  idleMs: 30_000,
  maxBytesEachWay: 1_048_576,
  maxBufferedBytes: 262_144,
  signatureMaxAheadMs: 120_000,
  concurrent: { total: 2, perAddress: 1, perPayer: 1 },
  pending: { total: 8, perAddress: 2, perPrincipal: 4 },
  authenticationBudgetMs: 15_000,
  attachesPerMinute: { perAddress: 6, perPrincipal: 30 },
};
type Stage = "0" | "restricted" | "1";
interface Shape {
  readonly origin?: string;
  readonly stage?: Stage;
  /** Which APIs advertise zUSDC: `open`, `restricted` (marked), or not at all. */
  readonly a?: "none" | "open" | "restricted";
  readonly b?: "none" | "open" | "restricted";
  readonly payers?: readonly string[];
  /** A USDC profile the witness restricts (design 7: any profile may be). */
  readonly restrictUsdcA?: boolean;
}
function described(shape: Shape = {}): Json {
  const stage = shape.stage ?? "1";
  const inboundOf = (own: string, second: string, state: Shape["a"], restrictUsdc = false) =>
    state === undefined || state === "none"
      ? restrictUsdc
        ? { inbound: [{ ...usdcEntry(own), restricted: true }] }
        : {}
      : { inbound: [restrictUsdc ? { ...usdcEntry(own), restricted: true } : usdcEntry(own), zusdcEntry(second, state === "restricted" ? { restricted: true, coordinator: { origin: "https://coordinator.example", providerId: "<witness provider id>" } } : {})] };
  const profiles = [{ ...API_A, ...inboundOf(A_USDC, A_ZUSDC, shape.a, shape.restrictUsdcA === true) }, { ...API_B, ...inboundOf(B_USDC, B_ZUSDC, shape.b) }];
  const restrictedProfiles = [...(shape.restrictUsdcA === true ? [A_USDC] : []), ...(shape.a === "restricted" ? [A_ZUSDC] : []), ...(shape.b === "restricted" ? [B_ZUSDC] : [])];
  const restrictedModes = stage === "restricted" ? [RE] : [];
  const restriction = restrictedModes.length > 0 || restrictedProfiles.length > 0;
  return {
    version: WITNESS_DESCRIPTION_VERSION,
    origin: shape.origin ?? ORIGIN,
    routerRecipient: RECIPIENT,
    executorVersion: "delivery fb330265",
    admission: "on",
    catalogue: { version: "catalogue-2", profiles },
    modes: [WE, ...(stage === "1" ? [RE] : [])],
    ...(restriction ? { modesRestricted: restrictedModes, restricted: { modes: restrictedModes, profiles: restrictedProfiles, payers: [...(shape.payers ?? [])] } } : {}),
    verifierSessions: LIMITS,
    disclosures: { plaintext: "The executor on the witness host sees the provider's response in plaintext while it runs the session and the proof." },
  };
}
function read(body: unknown, origin = ORIGIN): WitnessDescription {
  const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, origin);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}
const fetchOf = (body: () => unknown | "unreachable", counter?: { reads: number }): typeof fetch =>
  (async () => {
    if (counter !== undefined) counter.reads += 1;
    const now = body();
    if (now === "unreachable") throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify(now), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

let scratch: string;
let world: World | undefined;
beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "poc-cz1-"));
});
afterEach(async () => {
  await world?.cleanup();
  world = undefined;
  rmSync(scratch, { recursive: true, force: true });
});
function file(name: string, content: string, mode = 0o600): string {
  const target = path.join(scratch, name);
  writeFileSync(target, content);
  chmodSync(target, mode);
  return target;
}
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
/** A stand-in for the delivery binary: it answers `capabilities` and nothing else. */
const standInDelivery = (): string => file("delivery", `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexit 1\n`, 0o755);

// ---------------------------------------------------------------------------------------------------------------
// Configuration and pins
// ---------------------------------------------------------------------------------------------------------------

describe("the configuration: zUSDC is recorded only as `zusdc`; anything written before reads as USDC", () => {
  const base = (): Json => ({
    version: CONFIG_VERSION,
    witnessOrigin: ORIGIN,
    routerUrl: ORIGIN,
    fundingKeyFile: "/keys/funding",
    payerAddress: PAYER,
    routerAccessFile: "/keys/access",
    deliveryBin: "/bin/delivery",
    deliverySha256: "ab".repeat(32),
    srsFile: "/srs/bn254_g1.dat",
    witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "c", seenAtMs: 1 },
  });

  it("a configuration without the field (every one written before this increment) is USDC", () => {
    const old = parseConfig(base());
    expect(old).toBeDefined();
    expect(inboundAssetChoice(old!)).toBe("usdc");
    expect(inboundAssetChoice(parseConfig({ ...base(), executionMode: RE, acceptance: true })!)).toBe("usdc");
  });

  it("`zusdc` and `usdc` are read; any other value makes the configuration incomplete, never USDC", () => {
    expect(inboundAssetChoice(parseConfig({ ...base(), inboundAsset: "zusdc" })!)).toBe("zusdc");
    expect(inboundAssetChoice(parseConfig({ ...base(), inboundAsset: "usdc" })!)).toBe("usdc");
    for (const value of ["ZUSDC", "dai", "", null, 1, true, ZUSDC, ["zusdc"], { asset: "zusdc" }]) expect(parseConfig({ ...base(), inboundAsset: value }), JSON.stringify(value)).toBeUndefined();
  });

  it("the two assets of the toolkit are the protocol's: the zUSDC token, network and rail are the pin's, and map back through inboundAssetOf", () => {
    expect(INBOUND_ASSETS.zusdc).toMatchObject({ network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress, rail: ZUSDC_PIN.rail, decimals: 6 });
    expect(INBOUND_ASSETS.usdc).toMatchObject({ ...INBOUND, rail: "x402" });
    expect(inboundAssetOf({ network: INBOUND_ASSETS.zusdc.network, asset: INBOUND_ASSETS.zusdc.asset })).toMatchObject({ asset: "zusdc", decimals: 6 });
    expect(inboundAssetOf({ network: INBOUND_ASSETS.usdc.network, asset: INBOUND_ASSETS.usdc.asset })).toMatchObject({ asset: "usdc", decimals: 6 });
    expect(INBOUND_ASSETS.usdc.asset).not.toBe(INBOUND_ASSETS.zusdc.asset);
    // The recorded quote is in that token on that network and rail.
    expect(FIXTURE.source).toMatchObject({ network: INBOUND_ASSETS.zusdc.network, asset: INBOUND_ASSETS.zusdc.asset, rail: INBOUND_ASSETS.zusdc.rail, decimals: INBOUND_ASSETS.zusdc.decimals });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The catalogue's `inbound` entries (Z-10)
// ---------------------------------------------------------------------------------------------------------------

describe("the catalogue's inbound entries", () => {
  it("no `inbound` member is one USDC entry on the profile's own Router profile", () => {
    expect(inboundEntriesOf(API_A)).toEqual({ ok: true, entries: [{ asset: "usdc", network: "eip155:84532", assetAddress: USDC, rail: "x402", profileId: A_USDC }] });
  });

  it("reads a USDC and a zUSDC entry exactly; the zUSDC entry names the second Router profile; members it does not know are ignored", () => {
    const profile = { ...API_A, inbound: [usdcEntry(A_USDC), zusdcEntry(A_ZUSDC, { restricted: true, coordinator: { origin: "https://coordinator.example", providerId: "<witness provider id>" }, note: "x" })] };
    expect(inboundEntriesOf(profile)).toEqual({
      ok: true,
      entries: [
        { asset: "usdc", network: "eip155:84532", assetAddress: USDC, rail: "x402", profileId: A_USDC },
        { asset: "zusdc", network: "eip155:84532", assetAddress: ZUSDC, rail: "subetha-exact", profileId: A_ZUSDC, restricted: true },
      ],
    });
    expect(inboundEntryFor([API_B, profile], "zusdc", A_ZUSDC)).toMatchObject({ asset: "zusdc", profileId: A_ZUSDC, restricted: true });
    // The entry is for that profile id and that asset only.
    expect(inboundEntryFor([API_B, profile], "zusdc", A_USDC)).toBeUndefined();
    expect(inboundEntryFor([API_B, profile], "zusdc", B_ZUSDC)).toBeUndefined();
    expect(inboundEntryFor([API_B, profile], "usdc", A_USDC)).toMatchObject({ asset: "usdc", profileId: A_USDC });
    expect(inboundEntryFor([API_B, profile], "usdc", B_USDC)).toMatchObject({ asset: "usdc", profileId: B_USDC });
  });

  it.each([
    ["another token under the name zusdc", [usdcEntry(A_USDC), { ...zusdcEntry(A_ZUSDC), assetAddress: USDC }]],
    ["another network", [usdcEntry(A_USDC), { ...zusdcEntry(A_ZUSDC), network: "eip155:8453" }]],
    ["another rail", [usdcEntry(A_USDC), { ...zusdcEntry(A_ZUSDC), rail: "x402" }]],
    ["the zUSDC entry on the profile's own (USDC) Router profile", [usdcEntry(A_USDC), zusdcEntry(A_USDC)]],
    ["the USDC entry on another Router profile", [usdcEntry(B_USDC), zusdcEntry(A_ZUSDC)]],
    ["two entries of one asset", [zusdcEntry(A_ZUSDC), zusdcEntry(B_ZUSDC)]],
    ["an unknown asset", [usdcEntry(A_USDC), { ...zusdcEntry(A_ZUSDC), asset: "dai" }]],
    ["restricted: false", [usdcEntry(A_USDC), zusdcEntry(A_ZUSDC, { restricted: false })]],
    ["a profile id a mandate could not name", [usdcEntry(A_USDC), zusdcEntry("Priv A")]],
    ["no profile id", [usdcEntry(A_USDC), { asset: "zusdc", network: "eip155:84532", assetAddress: ZUSDC, rail: "subetha-exact" }]],
    ["an empty list", []],
    ["five entries", [usdcEntry(A_USDC), zusdcEntry(A_ZUSDC), zusdcEntry("p-3"), zusdcEntry("p-4"), zusdcEntry("p-5")]],
    ["not a list", { zusdc: A_ZUSDC }],
    ["an entry that is not an object", [usdcEntry(A_USDC), "zusdc"]],
  ])("does not use the entries of a profile with %s", (_name, inbound) => {
    const profile = { ...API_A, inbound };
    expect(inboundEntriesOf(profile)).toEqual({ ok: false });
    expect(inboundEntryFor([profile], "zusdc", A_ZUSDC)).toBeUndefined();
    // Such an API is not offered in zUSDC; the other API still is.
    const body = described({ b: "open" });
    (body.catalogue.profiles as Json[])[0] = profile;
    const offered = providersOfCatalogue(read(body), 20_000n, "zusdc");
    expect(offered).toMatchObject({ ok: true, leftOut: [API_A.id] });
    expect(offered.ok && offered.providers.map((provider) => provider.profileId)).toEqual([B_ZUSDC]);
  });

  it("USDC: the providers are exactly the ones read before the asset could be chosen, whatever `inbound` says", () => {
    for (const shape of [{}, { a: "open" }, { a: "restricted", b: "open", payers: [PAYER] }] as const satisfies readonly Shape[]) {
      const description = read(described(shape));
      const usdc = providersOfCatalogue(description, 20_000n);
      expect(usdc).toEqual(providersOfCatalogue(description, 20_000n, "usdc"));
      expect(usdc.ok && usdc.providers.map((provider) => provider.profileId)).toEqual([A_USDC, B_USDC]);
      // What the old reader's provider parser gives for the same catalogue.
      const old = RequesterCore.providersOf(described(shape).catalogue.profiles);
      expect(usdc.ok && old.ok && usdc.providers).toEqual(old.ok && old.value);
    }
  });

  it("zUSDC: only the APIs that advertise it, each on the Router profile of its zUSDC entry; none is offered in USDC instead", () => {
    const one = providersOfCatalogue(read(described({ a: "open" })), 20_000n, "zusdc");
    expect(one).toMatchObject({ ok: true, leftOut: [API_B.id] });
    expect(one.ok && one.providers).toEqual([{ id: API_A.id, description: API_A.description, method: "GET", host: API_A.host, path: API_A.path, profileId: A_ZUSDC, upstream }]);
    const both = providersOfCatalogue(read(described({ a: "open", b: "open" })), 20_000n, "zusdc");
    expect(both.ok && both.providers.map((provider) => provider.profileId)).toEqual([A_ZUSDC, B_ZUSDC]);
    // A catalogue that advertises zUSDC nowhere gives no provider at all: not the USDC ones.
    expect(providersOfCatalogue(read(described()), 20_000n, "zusdc")).toEqual({ ok: false, reason: "witness_catalogue_without_zusdc" });
    // The local ceiling still applies.
    expect(providersOfCatalogue(read(described({ a: "open" })), 9_999n, "zusdc")).toEqual({ ok: false, reason: "witness_catalogue_above_ceiling" });
  });

  it("zUSDC: a restricted entry is offered only to a configuration that selected acceptance and whose payer is listed", () => {
    const description = read(described({ a: "restricted", b: "open", payers: [PAYER] }));
    const profilesFor = (membership?: { acceptance: boolean; payer: string }) => {
      const offered = providersOfCatalogue(description, 20_000n, "zusdc", membership);
      return offered.ok ? offered.providers.map((provider) => provider.profileId) : offered.reason;
    };
    expect(profilesFor({ acceptance: true, payer: PAYER })).toEqual([A_ZUSDC, B_ZUSDC]);
    expect(profilesFor({ acceptance: false, payer: PAYER })).toEqual([B_ZUSDC]);
    expect(profilesFor({ acceptance: true, payer: OTHER_PAYER })).toEqual([B_ZUSDC]);
    expect(profilesFor()).toEqual([B_ZUSDC]);
    const onlyRestricted = read(described({ a: "restricted", payers: [PAYER] }));
    expect(providersOfCatalogue(onlyRestricted, 20_000n, "zusdc", { acceptance: true, payer: OTHER_PAYER })).toEqual({ ok: false, reason: "witness_catalogue_without_zusdc" });
  });

  it("zUSDC: a description that does not state its modes and restrictions consistently offers nothing in zUSDC (and USDC as before)", () => {
    const { modes: _omitted, ...withoutModes } = described({ a: "open" });
    const description = read(withoutModes);
    expect(description.executionModes).toEqual({ ok: false, reason: "modes_omitted" });
    expect(providersOfCatalogue(description, 20_000n, "zusdc")).toEqual({ ok: false, reason: "witness_catalogue_without_zusdc" });
    expect(providersOfCatalogue(description, 20_000n)).toMatchObject({ ok: true });
    // A restricted mark the publication does not name.
    const unnamed = described({ a: "restricted", payers: [PAYER] });
    unnamed.restricted.profiles = [];
    unnamed.modesRestricted = [];
    expect(providersOfCatalogue(read(unnamed), 20_000n, "zusdc", { acceptance: true, payer: PAYER })).toEqual({ ok: false, reason: "witness_catalogue_without_zusdc" });
  });

  it("a toolkit released before this increment keeps reading the new catalogue and keeps paying USDC (also the repository's example)", () => {
    const example = JSON.parse(readFileSync(path.join(HERE, "..", "..", "live", "deploy", "witness-catalogue.example.json"), "utf8")) as { profiles: Json[] };
    for (const profiles of [described({ a: "restricted", b: "open", payers: [PAYER] }).catalogue.profiles as Json[], example.profiles]) {
      // The released reader takes the named fields of each profile and nothing else (`RequesterCore.providersOf`).
      const old = RequesterCore.providersOf(JSON.parse(JSON.stringify(profiles)) as unknown);
      expect(old.ok).toBe(true);
      if (!old.ok) continue;
      // Every API on its own profile id, which is the USDC entry's.
      expect(old.value.map((provider) => provider.profileId)).toEqual(profiles.map((profile) => profile.profileId));
      for (const profile of profiles) {
        const entries = inboundEntriesOf(profile);
        expect(entries.ok && entries.entries.find((entry) => entry.asset === "usdc")?.profileId).toBe(profile.profileId);
        expect(entries.ok && entries.entries.find((entry) => entry.asset === "zusdc")?.profileId).not.toBe(profile.profileId);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-28, profile rows: the decision before a quote
// ---------------------------------------------------------------------------------------------------------------

const USDC_INBOUND = { network: "eip155:84532", asset: USDC };
const ZUSDC_INBOUND = { network: "eip155:84532", asset: ZUSDC };

describe("RT-28 (toolkit, profile rows): design 7's matrix with the asset", () => {
  /**
   * Design 7's stage matrix, the "Toolkit, before quoting" column, copied row by row. `member`: `acceptance: true` AND
   * the own payer in `restricted.payers`. `{ member: X }`: a member proceeds, anyone else gets X.
   */
  type Cell = "proceeds" | "mode_unavailable" | "profile_restricted" | { readonly member: "mode_unavailable" | "profile_restricted" };
  const MATRIX: readonly { readonly stage: Stage; readonly profile: "ordinary" | "restricted"; readonly requesterExecutorHome: Cell; readonly witnessExecutorHome: Cell; readonly restrictedThenProfile?: true }[] = [
    { stage: "0", profile: "ordinary", requesterExecutorHome: "mode_unavailable", witnessExecutorHome: "proceeds" },
    { stage: "0", profile: "restricted", requesterExecutorHome: "mode_unavailable", witnessExecutorHome: { member: "profile_restricted" } },
    { stage: "restricted", profile: "ordinary", requesterExecutorHome: { member: "mode_unavailable" }, witnessExecutorHome: "proceeds" },
    { stage: "restricted", profile: "restricted", requesterExecutorHome: { member: "mode_unavailable" }, witnessExecutorHome: { member: "profile_restricted" } },
    { stage: "1", profile: "ordinary", requesterExecutorHome: "proceeds", witnessExecutorHome: "proceeds" },
    { stage: "1", profile: "restricted", requesterExecutorHome: { member: "profile_restricted" }, witnessExecutorHome: { member: "profile_restricted" } },
  ];
  /** The toolkit's two steps in the order the transports run them: the mode, then the asset and the profile. */
  function decide(input: { stage: Stage; profile: "ordinary" | "restricted"; home: typeof RE | typeof WE; member: boolean; asset: "usdc" | "zusdc" }): string {
    const description = read(described({ stage: input.stage, payers: [PAYER], ...(input.asset === "zusdc" ? { a: input.profile === "restricted" ? "restricted" : "open" } : { restrictUsdcA: input.profile === "restricted" }) }));
    const membership = { acceptance: input.member, payer: input.member ? PAYER : OTHER_PAYER };
    const mode = modeDecision({ mode: input.home, ...membership, advertisement: description.executionModes });
    if (!mode.ok) return mode.reason;
    const inbound = inboundDecision({ mandateInbound: input.asset === "zusdc" ? ZUSDC_INBOUND : USDC_INBOUND, configured: input.asset, profileId: input.asset === "zusdc" ? A_ZUSDC : A_USDC, description, ...membership });
    return inbound.ok ? "proceeds" : inbound.reason;
  }
  const expected = (cell: Cell, member: boolean): string => (typeof cell === "string" ? cell : member ? "proceeds" : cell.member);

  for (const asset of ["usdc", "zusdc"] as const) {
    it.each(MATRIX)(`${asset}: stage $stage, $profile profile`, (row) => {
      for (const member of [true, false]) {
        expect(decide({ stage: row.stage, profile: row.profile, home: RE, member, asset }), `requester-executor home, member=${member}`).toBe(expected(row.requesterExecutorHome, member));
        expect(decide({ stage: row.stage, profile: row.profile, home: WE, member, asset }), `witness-executor home, member=${member}`).toBe(expected(row.witnessExecutorHome, member));
      }
    });
  }

  it("membership needs both: acceptance without the payer listed, and a listed payer without acceptance, are both refused for a restricted profile", () => {
    const description = read(described({ a: "restricted", payers: [PAYER] }));
    const ask = (acceptance: boolean, payer: string) => inboundDecision({ mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description, acceptance, payer });
    expect(ask(true, PAYER)).toEqual({ ok: true });
    expect(ask(false, PAYER)).toEqual({ ok: false, reason: "profile_restricted", detail: "profile_restricted_acceptance_not_selected" });
    expect(ask(true, OTHER_PAYER)).toEqual({ ok: false, reason: "profile_restricted", detail: "profile_restricted_payer_not_listed" });
  });

  it("no fallback between assets: a task of the other asset, a vanished or altered zUSDC entry and an unreadable description refuse; none becomes USDC", () => {
    const open = read(described({ a: "open" }));
    const base = { acceptance: false, payer: PAYER };
    // The task's asset is its mandate's; the configuration's must be the same.
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "usdc", profileId: A_ZUSDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_not_configured" });
    expect(inboundDecision({ ...base, mandateInbound: USDC_INBOUND, configured: "zusdc", profileId: A_USDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_not_configured" });
    // zUSDC: the entry for THIS Router profile must be there now.
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: open })).toEqual({ ok: true });
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: read(described()) })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "zusdc_entry_missing" });
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: read(described({ b: "open" })) })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "zusdc_entry_missing" });
    // A zUSDC mandate naming the API's USDC profile is not a zUSDC entry either.
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_USDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "zusdc_entry_missing" });
    const altered = described({ a: "open" });
    (altered.catalogue.profiles as Json[])[0]!.inbound[1].assetAddress = USDC;
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: read(altered) })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "zusdc_entry_missing" });
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: undefined })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "description_unreadable" });
    const { modes: _omitted, ...withoutModes } = described({ a: "open" });
    expect(inboundDecision({ ...base, mandateInbound: ZUSDC_INBOUND, configured: "zusdc", profileId: A_ZUSDC, description: read(withoutModes) })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "description_inconsistent" });
    // A mandate in neither token, or one that cannot be read.
    expect(inboundDecision({ ...base, mandateInbound: { network: "eip155:84532", asset: PAY_TO }, configured: "usdc", profileId: A_USDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_unknown" });
    expect(inboundDecision({ ...base, mandateInbound: { network: "eip155:8453", asset: ZUSDC }, configured: "zusdc", profileId: A_ZUSDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_unknown" });
    expect(inboundDecision({ ...base, mandateInbound: undefined, configured: "usdc", profileId: A_USDC, description: open })).toEqual({ ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_unknown" });
  });

  it("USDC as before: without a consistent description at hand a USDC call goes on (the witness enforces its own list)", () => {
    const base = { acceptance: false, payer: PAYER, mandateInbound: USDC_INBOUND, configured: "usdc" as const, profileId: A_USDC };
    expect(inboundDecision({ ...base, description: undefined })).toEqual({ ok: true });
    const { modes: _omitted, ...withoutModes } = described();
    expect(inboundDecision({ ...base, description: read(withoutModes) })).toEqual({ ok: true });
    expect(inboundDecision({ ...base, description: read(described({ a: "restricted", payers: [] })) })).toEqual({ ok: true });
  });

  it("every refusal has a line for the user that says nothing was quoted or signed, and names no value of the witness's", () => {
    for (const detail of Object.keys(INBOUND_DETAIL_TEXT) as (keyof typeof INBOUND_DETAIL_TEXT)[]) {
      const reason = detail.startsWith("profile_restricted") ? "profile_restricted" : "inbound_asset_unavailable";
      const line = inboundRefusalLine({ ok: false, reason, detail });
      expect(line).toContain(`paid call refused before any quote: ${reason} (`);
      expect(line).toContain("Nothing was quoted or signed.");
      if (reason === "inbound_asset_unavailable") expect(line).toContain("never paid in the other asset instead");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The transports: the check in `reserve`, before any quote (counted by the doubles)
// ---------------------------------------------------------------------------------------------------------------

describe("every transport the toolkit hands out checks the asset and the profile before a quote", () => {
  let logged: string[];
  let reads: { reads: number };
  let serving: unknown | "unreachable";
  function mandateIn(asset: "usdc" | "zusdc", profileId: string): void {
    const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000, totalMax: "90000", maxCalls: 6, profileId, inbound: asset === "zusdc" ? ZUSDC_INBOUND : USDC_INBOUND }));
    if (!mandate.ok) throw new Error(mandate.reason);
    writePrivateJson(path.join(world!.home, "mandate.json"), mandate.value);
  }
  function asZusdc(): void {
    world!.router.tamperQuote = (q) => {
      const n = world!.router.counts.quote;
      const id = `0x${"ab".repeat(24)}${n.toString(16).padStart(16, "0")}`;
      const address = `0x${(0xff00 + n).toString(16).padStart(40, "0")}`;
      const expiresAt = Math.floor(world!.now() / 1000) + 120;
      const total = q.pricing.total as string;
      const fee = q.pricing.fee as string;
      q.quoteId = id;
      q.approval = { required: true, boundTo: id, deadlineMs: expiresAt * 1000 };
      q.source = { ...FIXTURE.source, amount: total, payTo: address, expiresAt, offer: { ...FIXTURE.source.offer, amount: total, payTo: address, extra: { ...FIXTURE.source.offer.extra, challengeNonce: id, expiresAt, routeBinding: q.source.offer.extra.routeBinding } } };
      q.pricing = { ...FIXTURE.pricing, total, fee };
      q.private.inbound = { ...FIXTURE.private.inbound, payTo: address, total, fee };
      q.disclosures = { ...FIXTURE.disclosures };
    };
  }
  /** `transportFor` of the toolkit against the gateway double, with the inbound wiring of a configuration. */
  function transportFor(inbound: InboundWiring, config: { acceptance?: true; payer?: string } = {}) {
    const origin = world!.gateway!.origin;
    const deliveryBin = existsSync(path.join(scratch, "delivery")) ? path.join(scratch, "delivery") : standInDelivery();
    const srsFile = existsSync(path.join(scratch, "srs.dat")) ? path.join(scratch, "srs.dat") : file("srs.dat", "srs-stand-in", 0o644);
    const deps: ModeDeps = {
      config: { witnessOrigin: origin, payerAddress: config.payer ?? PAYER, deliveryBin, deliverySha256: sha256(readFileSync(deliveryBin)), srsFile, ...(config.acceptance === undefined ? {} : { acceptance: config.acceptance }) },
      access: ACCESS,
      signText: async (text) => signPersonalWithKey(world!.fundingKey, text),
      platform: "darwin-arm64",
      srsPin: { sha256: sha256(readFileSync(srsFile)), bytes: statSync(srsFile).size },
      log: (line) => void logged.push(line),
      fetch: fetchOf(() => serving, reads),
      now: world!.now,
      inbound,
    };
    return transportForHome(deps)(world!.home);
  }
  const plan = (transport: ReturnType<typeof transportFor>) => planCall({ router: world!.router, lab: world!.lab, now: world!.now, transport }, { home: world!.home, handoffDir: world!.handoff, target: TARGET, trust: "lab-fixture-ca" });
  const refusedBeforeQuote = async (transport: ReturnType<typeof transportFor>, reason: string): Promise<void> => {
    const before = { ...world!.router.counts };
    const slots = world!.gateway!.counts.slots;
    expect(await plan(transport)).toMatchObject({ ok: false, stage: "capacity", reason: `execution_capacity:${reason}`, signed: false });
    // Nothing was quoted, signed or bought, and no execution slot was asked of the witness.
    expect(world!.router.counts).toEqual(before);
    expect(world!.gateway!.counts.slots).toBe(slots);
    expect(readLedger(path.join(world!.home, "ledger.jsonl")).at(-1)).toMatchObject({ type: "call_refused", reason: `execution_capacity:${reason}` });
    expect(logged.at(-1)).toContain(`paid call refused before any quote: ${reason}`);
  };
  beforeEach(async () => {
    world = newWorld();
    await withGateway(world);
    logged = [];
    reads = { reads: 0 };
    serving = described({ origin: world.gateway!.origin, a: "open" });
  });

  it("witness-executor home, zUSDC: quoted on the zUSDC profile while its entry is advertised; the description is read afresh for each call", async () => {
    mandateIn("zusdc", A_ZUSDC);
    asZusdc();
    const transport = transportFor({ asset: "zusdc" });
    expect(transport).toBeInstanceOf(WitnessTransport);
    const planned = await plan(transport);
    expect(planned).toMatchObject({ ok: true, execution: "started" });
    expect(world!.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(world!.gateway!.counts.slots).toBe(1);
    expect(reads.reads).toBe(1);
    expect(planned.ok && planned.call.inboundPayment).toMatchObject({ asset: "zusdc", recipientCheck: "not_configured" });
    expect((world!.router.signedOffers[0] as Json).asset).toBe(ZUSDC);

    // The entry disappears from the catalogue: the next call is refused before any quote, and is not paid in USDC.
    serving = described({ origin: world!.gateway!.origin });
    await refusedBeforeQuote(transport, "inbound_asset_unavailable");
    expect(reads.reads).toBe(2);
    // The entry is there again but names another token: still refused.
    const altered = described({ origin: world!.gateway!.origin, a: "open" });
    (altered.catalogue.profiles as Json[])[0]!.inbound[1].assetAddress = USDC;
    serving = altered;
    await refusedBeforeQuote(transport, "inbound_asset_unavailable");
    // The description cannot be read at all.
    serving = "unreachable";
    await refusedBeforeQuote(transport, "inbound_asset_unavailable");
    expect(world!.router.signedOffers).toHaveLength(1);
  });

  it("a task of the other asset is refused before any quote, in both directions", async () => {
    // A zUSDC task under a configuration that pays in USDC (its signer is pinned to the USDC recipient).
    mandateIn("zusdc", A_ZUSDC);
    asZusdc();
    await refusedBeforeQuote(transportFor({ asset: "usdc", described: () => read(serving, world!.gateway!.origin) }), "inbound_asset_unavailable");
    // A USDC task under a configuration that pays in zUSDC.
    mandateIn("usdc", A_USDC);
    delete world!.router.tamperQuote;
    await refusedBeforeQuote(transportFor({ asset: "zusdc" }), "inbound_asset_unavailable");
    expect(world!.router.signedOffers).toEqual([]);
  });

  it("a restricted zUSDC entry: only with acceptance and the own payer listed; otherwise profile_restricted before any quote", async () => {
    mandateIn("zusdc", A_ZUSDC);
    asZusdc();
    serving = described({ origin: world!.gateway!.origin, stage: "0", a: "restricted", payers: [PAYER] });
    await refusedBeforeQuote(transportFor({ asset: "zusdc" }), "profile_restricted");
    await refusedBeforeQuote(transportFor({ asset: "zusdc" }, { acceptance: true, payer: OTHER_PAYER }), "profile_restricted");
    expect(await plan(transportFor({ asset: "zusdc" }, { acceptance: true }))).toMatchObject({ ok: true });
    expect(world!.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
  });

  it("USDC, base against current: an unrestricted profile is unchanged in every record; THE ONE STATED EXCEPTION is a restricted USDC profile, now refused before the quote", async () => {
    // "Base" is the transport `transportForHome` builds WITHOUT the inbound wiring: the very code path every USDC
    // call took before the asset could be chosen (the witness transport behind the spend gate, or alone).
    const origin = world!.gateway!.origin;
    const restricted = read(described({ origin, restrictUsdcA: true, payers: [OTHER_PAYER] }), origin);
    const ordinary = read(described({ origin, payers: [] }), origin);
    const shape = (line: Json): string => JSON.stringify({ ...line, at: undefined, orderId: undefined, intentSha256: undefined, idempotencyKey: undefined });
    /** One USDC call in a fresh world; returns what it left: the result, the doubles' counts and the ledger. */
    const run = async (inbound: InboundWiring | undefined, config: { acceptance?: true; payer?: string } = {}) => {
      await world!.cleanup();
      world = newWorld();
      await withGateway(world);
      mandateIn("usdc", A_USDC);
      const transport = inbound === undefined ? new WitnessTransport({ home: world.home, witnessOrigin: world.gateway!.origin, access: ACCESS, signText: async (text) => signPersonalWithKey(world!.fundingKey, text), now: world.now }) : transportFor(inbound, config);
      const result = await planCall({ router: world.router, lab: world.lab, now: world.now, randomBytes: (size) => new Uint8Array(size).fill(7), transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
      const lines = readLedger(path.join(world.home, "ledger.jsonl")) as unknown as Json[];
      return { result, counts: { ...world.router.counts }, slots: world.gateway!.counts.slots, ledger: lines.map(shape), stage: result.ok ? "ok" : result.stage, reason: result.ok ? undefined : result.reason };
    };
    const before = await run(undefined);
    expect(before).toMatchObject({ stage: "ok", counts: { quote: 1, sign: 1, purchase: 1 }, slots: 1 });

    // Unchanged: an unrestricted profile, with no description, an unusable one, or a consistent one at hand.
    for (const described_ of [undefined, () => undefined, () => ordinary] as const) {
      const now = await run({ asset: "usdc", ...(described_ === undefined ? {} : { described: described_ }) });
      expect({ stage: now.stage, counts: now.counts, slots: now.slots, ledger: now.ledger }).toEqual({ stage: before.stage, counts: before.counts, slots: before.slots, ledger: before.ledger });
    }
    // Unchanged for a member of the acceptance list on a restricted profile.
    const memberList = read(described({ origin, restrictUsdcA: true, payers: [PAYER] }), origin);
    const member = await run({ asset: "usdc", described: () => memberList }, { acceptance: true });
    expect({ stage: member.stage, counts: member.counts, slots: member.slots, ledger: member.ledger }).toEqual({ stage: before.stage, counts: before.counts, slots: before.slots, ledger: before.ledger });

    // THE EXCEPTION, exactly: the same call on a restricted profile by a non-member. Before: quoted, signed, bought
    // and handed to the witness (which is where the list was enforced). Now: stage `capacity`, reason
    // `execution_capacity:profile_restricted`, no slot asked, nothing quoted, one `call_refused` ledger line.
    const now = await run({ asset: "usdc", described: () => restricted });
    expect(now.stage).toBe("capacity");
    expect(now.reason).toBe("execution_capacity:profile_restricted");
    expect(now.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(now.slots).toBe(0);
    expect(now.ledger).toEqual([JSON.stringify({ type: "call_refused", reason: "execution_capacity:profile_restricted", host: TARGET.host, path: TARGET.path })]);
    // Listed without acceptance, and acceptance without being listed: the same refusal.
    expect((await run({ asset: "usdc", described: () => memberList })).reason).toBe("execution_capacity:profile_restricted");
    expect((await run({ asset: "usdc", described: () => restricted }, { acceptance: true })).reason).toBe("execution_capacity:profile_restricted");
    expect(reads.reads).toBe(0);
  });

  it("worker-executor hire: the same check sits in front of its reservation, after the mode, before the worker is asked", async () => {
    const clock = newClock();
    const bench = (asset: "usdc" | "zusdc", mandateAsset: "usdc" | "zusdc", body: Json, acceptance = false) => {
      const worker = workerDouble(clock);
      const witness = witnessDouble(clock, PAYER, { origin: DOUBLE_ORIGIN });
      witness.description = offeringDescription(DOUBLE_ORIGIN);
      const lines: string[] = [];
      const counter = { reads: 0 };
      const selector = workerExecutorFor({
        config: { witnessOrigin: DOUBLE_ORIGIN, payerAddress: PAYER, ...(acceptance ? { acceptance: true as const } : {}) },
        mode: { witness: witness.access, signText: async () => "0x", payerAddress: PAYER, deliveryPins: DELIVERY_SHA256_PINS, now: clock.now },
        log: (line) => void lines.push(line),
        fetch: fetchOf(() => body, counter),
        inbound: { asset },
      });
      const home = privateDir(mkdtempSync(path.join(scratch, "wk-home-")));
      writeHomeModeOnce(home, "worker-executor");
      const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000, profileId: mandateAsset === "zusdc" ? A_ZUSDC : A_USDC, inbound: mandateAsset === "zusdc" ? ZUSDC_INBOUND : USDC_INBOUND }));
      if (!mandate.ok) throw new Error(mandate.reason);
      writePrivateJson(path.join(home, "mandate.json"), mandate.value);
      const transport = selector(home)!.transportForHire!({ home, taskId: "task-we-1", worker: { address: worker.address, port: worker.port } });
      const reserve = () => transport.reserve({ profileId: mandateAsset === "zusdc" ? A_ZUSDC : A_USDC, requestId: "r-1", worker: { seq: 1 } });
      return { worker, lines, reserve };
    };
    const offering = (shape: Shape): Json => ({ ...described({ origin: DOUBLE_ORIGIN, ...shape }), modes: [WE, "worker-executor"] });

    // The entry is advertised: the reservation goes on to the worker.
    const open = bench("zusdc", "zusdc", offering({ a: "open" }));
    await open.reserve();
    expect(open.worker.counts.asked).toBeGreaterThan(0);
    expect(open.lines.filter((line) => line.includes("inbound_asset_unavailable") || line.includes("profile_restricted"))).toEqual([]);

    const refusals: readonly (readonly [string, ReturnType<typeof bench>, string])[] = [
      ["the zUSDC entry is gone", bench("zusdc", "zusdc", offering({})), "inbound_asset_unavailable"],
      ["a zUSDC task under a USDC configuration", bench("usdc", "zusdc", offering({ a: "open" })), "inbound_asset_unavailable"],
      ["a USDC task under a zUSDC configuration", bench("zusdc", "usdc", offering({ a: "open" })), "inbound_asset_unavailable"],
      ["a restricted zUSDC entry, not a member", bench("zusdc", "zusdc", offering({ a: "restricted", payers: [OTHER_PAYER] }), true), "profile_restricted"],
    ];
    for (const [name, b, reason] of refusals) {
      expect(await b.reserve(), name).toEqual({ ok: false, reason });
      // The worker was asked nothing.
      expect(b.worker.counts, name).toEqual({ reserve: 0, execute: 0, state: 0, asked: 0 });
      expect(b.lines.at(-1), name).toContain(`paid call refused before any quote: ${reason}`);
    }
    // A member of the list on the restricted entry goes on to the worker.
    const member = bench("zusdc", "zusdc", offering({ a: "restricted", payers: [PAYER] }), true);
    await member.reserve();
    expect(member.worker.counts.asked).toBeGreaterThan(0);
    // The mode is judged first: where the mode is not offered, that is the refusal.
    const off = bench("zusdc", "zusdc", described({ origin: DOUBLE_ORIGIN }));
    expect(await off.reserve()).toEqual({ ok: false, reason: "mode_unavailable" });
    // A USDC hire under a USDC configuration, with no cached description: on to the worker, as before.
    const usdc = bench("usdc", "usdc", offering({}));
    await usdc.reserve();
    expect(usdc.worker.counts.asked).toBeGreaterThan(0);
  });

  it("witness-executor home, USDC: no description is read for the call; a restricted USDC profile is refused from the cached description (the stated exception)", async () => {
    mandateIn("usdc", A_USDC);
    // No description at hand at all.
    expect(await plan(transportFor({ asset: "usdc" }))).toMatchObject({ ok: true });
    expect(await plan(transportFor({ asset: "usdc", described: () => undefined }))).toMatchObject({ ok: true });
    // With the gate's cached description: an ordinary profile goes on, and nothing is fetched for a USDC task.
    expect(await plan(transportFor({ asset: "usdc", described: () => read(serving, world!.gateway!.origin) }))).toMatchObject({ ok: true });
    expect(reads.reads).toBe(0);
    expect(world!.router.counts).toMatchObject({ quote: 3, sign: 3, purchase: 3 });
    expect(world!.router.signedOffers.every((offer) => (offer as Json).asset === USDC)).toBe(true);
    // The witness restricts this USDC profile: a payer that is not a member is refused before the quote.
    const restricted = read(described({ origin: world!.gateway!.origin, restrictUsdcA: true, payers: [OTHER_PAYER] }), world!.gateway!.origin);
    await refusedBeforeQuote(transportFor({ asset: "usdc", described: () => restricted }), "profile_restricted");
    expect(reads.reads).toBe(0);
  });

  it("requester-executor home: the mode is judged first, then the asset and the profile, all before any quote", async () => {
    writeFileSync(path.join(world!.home, "mode.json"), `${JSON.stringify({ version: "subetha-task-mode-v1", mode: RE }, null, 2)}\n`, { mode: 0o600 });
    mandateIn("zusdc", A_ZUSDC);
    asZusdc();
    const reserve = async (inbound: InboundWiring, config: { acceptance?: true; payer?: string } = {}) => {
      const transport = transportFor(inbound, config);
      expect(transport).toBeInstanceOf(RequesterExecutorTransport);
      return transport.reserve({ profileId: A_ZUSDC, requestId: "r" });
    };
    // The mode is offered and the zUSDC entry is advertised.
    serving = described({ origin: world!.gateway!.origin, stage: "1", a: "open" });
    expect(await reserve({ asset: "zusdc" })).toEqual({ ok: true });
    // The mode is off: that is the refusal, whatever the profile.
    serving = described({ origin: world!.gateway!.origin, stage: "0", a: "restricted", payers: [] });
    expect(await reserve({ asset: "zusdc" })).toEqual({ ok: false, reason: "mode_unavailable" });
    // The mode is on, the profile restricted, the payer not a member.
    serving = described({ origin: world!.gateway!.origin, stage: "1", a: "restricted", payers: [OTHER_PAYER] });
    expect(await reserve({ asset: "zusdc" }, { acceptance: true })).toEqual({ ok: false, reason: "profile_restricted" });
    serving = described({ origin: world!.gateway!.origin, stage: "1", a: "restricted", payers: [PAYER] });
    expect(await reserve({ asset: "zusdc" }, { acceptance: true })).toEqual({ ok: true });
    // The entry is gone; and a configuration of the other asset.
    serving = described({ origin: world!.gateway!.origin, stage: "1" });
    expect(await reserve({ asset: "zusdc" })).toEqual({ ok: false, reason: "inbound_asset_unavailable" });
    expect(await reserve({ asset: "usdc" })).toEqual({ ok: false, reason: "inbound_asset_unavailable" });
    expect(world!.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// poc setup --inbound (ZT-4a)
// ---------------------------------------------------------------------------------------------------------------

describe("poc setup --inbound: zUSDC only by choice, only when advertised; an existing configuration is not rewritten", () => {
  let dataDir: string;
  let inputs: () => Omit<Parameters<typeof setup>[0], "print" | "fetch" | "selection">;
  beforeEach(() => {
    dataDir = path.join(scratch, "data");
    const srs = file("srs.dat", "srs-stand-in", 0o644);
    const fundingKeyFile = file("key", KEY);
    const routerAccessFile = file("access", JSON.stringify(ACCESS));
    const deliveryBin = standInDelivery();
    inputs = () => ({ dataDir, dataDirGiven: true, requirePinned: false, platform: "darwin-arm64", nodeVersion: "v22.12.0", now: () => 1_000, packagedDelivery: () => undefined, witnessOrigin: ORIGIN, fundingKeyFile, routerAccessFile, deliveryBin, srsFile: srs, srsPin: { sha256: sha256("srs-stand-in"), bytes: "srs-stand-in".length } });
  });
  const run = async (body: unknown | "unreachable", selection: ModeSelection, extra: Partial<Parameters<typeof setup>[0]> = {}) => {
    const lines: string[] = [];
    const done = await setup({ ...inputs(), ...extra, fetch: fetchOf(() => body), selection, print: (line) => void lines.push(line) });
    return { done, output: lines.join("\n"), stored: existsSync(configFile(dataDir)) ? readFileSync(configFile(dataDir)) : undefined };
  };

  it("without --inbound the configuration is USDC and is written without the field, also when the witness advertises zUSDC; nothing about zUSDC is printed", async () => {
    const result = await run(described({ a: "open", b: "open" }), {});
    expect(result.done).toBe(true);
    expect(Object.hasOwn(JSON.parse(result.stored!.toString("utf8")) as object, "inboundAsset")).toBe(false);
    expect(inboundAssetChoice(readConfig(dataDir)!)).toBe("usdc");
    expect(result.output).toContain(`testnet asset: ${INBOUND.symbol} ${INBOUND.asset} on ${INBOUND.chain} (${INBOUND.network}), ${INBOUND.decimals} decimals. Fund the payer address with test USDC from a Base Sepolia faucet; no real money is used.`);
    expect(result.output).toContain(`Router recipient:    ${RECIPIENT}   <- your payments go to this address`);
    expect(result.output).not.toContain("zUSDC");
    expect(result.output).not.toContain("Inbound asset");
    // `--inbound usdc` says the same and writes the same bytes.
    const explicit = await run(described({ a: "open", b: "open" }), {}, { inbound: "usdc" });
    expect(explicit.done).toBe(true);
    expect(explicit.stored!.equals(result.stored!)).toBe(true);
    expect(explicit.output).toBe(result.output);
  });

  it("--inbound zusdc, advertised: shows the two disclosure lines, the setup notice and the window, then records it", async () => {
    const result = await run(described({ a: "open" }), {}, { inbound: "zusdc" });
    expect(result.done).toBe(true);
    const config = readConfig(dataDir)!;
    expect(config.inboundAsset).toBe("zusdc");
    expect(config.acceptance).toBeUndefined();
    for (const line of [...ZUSDC_DISCLOSURES, ZUSDC_SETUP_NOTICE, ZUSDC_WINDOW_NOTICE]) expect(result.output).toContain(`  ${line}`);
    // Requirement D-6, the sentences that must be said, as the printed lines carry them.
    expect(result.output).toContain("The receiving address differs per order and this requester cannot check it against a pinned value; it trusts the witness Router's quote for the recipient, bounded by your mandate.");
    expect(result.output).toContain("A malicious or compromised Router could direct these payments to an address of its choosing");
    expect(result.output).toContain("does not authenticate the destination");
    expect(result.output).toContain("With USDC the recipient is pinned. Neither asset guarantees delivery.");
    expect(result.output).toContain("At most 0.02 zUSDC per payment.");
    expect(result.output).toContain("about 120 s");
    expect(result.output).toContain("remain public on chain");
    expect(result.output).toContain(`testnet asset: zUSDC (test) ${ZUSDC} on Base Sepolia (eip155:84532), 6 decimals.`);
    // The Router recipient is not called the destination of the payments.
    expect(result.output).not.toContain("<- your payments go to this address");
    expect(result.output).toContain("<- the recipient of USDC payments; a zUSDC payment goes to the receiving address of its own order instead");
    expect(result.output).toContain("✓ inbound asset: zUSDC (test), advertised by the witness for 1 API(s). There is no pinned recipient for zUSDC.");
    // The disclosures come before the line that records the choice.
    expect(result.output.indexOf(ZUSDC_DISCLOSURES[1]!)).toBeLessThan(result.output.indexOf("✓ inbound asset: zUSDC"));
    expect(result.output).not.toContain(KEY.slice(2));
  });

  it.each([
    ["the witness advertises zUSDC for no API", described(), "the witness does not advertise zUSDC for any API in its catalogue"],
    ["the only zUSDC entry names another token", (() => {
      const body = described({ a: "open" });
      (body.catalogue.profiles as Json[])[0]!.inbound[1].assetAddress = USDC;
      return body;
    })(), "the witness does not advertise zUSDC for any API in its catalogue"],
    ["the description does not state its modes", (() => {
      const { modes: _omitted, ...rest } = described({ a: "open" });
      return rest;
    })(), "so its zUSDC entries are not used"],
  ])("--inbound zusdc stops and writes nothing when %s; it never selects USDC instead", async (_name, body, text) => {
    const result = await run(body, { mode: WE, acknowledgeExecutorPlaintext: true }, { inbound: "zusdc" });
    expect(result.done).toBe(false);
    expect(result.stored).toBeUndefined();
    expect(result.output).toContain(text);
    expect(result.output).toContain(INBOUND_STOP);
    expect(result.output).toContain("Setup is not complete; nothing was written.");
  });

  it("--inbound zusdc stops when the description cannot be read", async () => {
    const result = await run("unreachable", { mode: WE, acknowledgeExecutorPlaintext: true }, { inbound: "zusdc" });
    expect(result.done).toBe(false);
    expect(result.stored).toBeUndefined();
    expect(result.output).toContain("zUSDC was not selected: the witness description could not be read");
  });

  it("restricted acceptance: zUSDC only with --acceptance and the own payer on the published list", async () => {
    const listed = described({ a: "restricted", payers: [PAYER] });
    const notListed = described({ a: "restricted", payers: [OTHER_PAYER] });
    // No --acceptance.
    const plain = await run(listed, {}, { inbound: "zusdc" });
    expect(plain.done).toBe(false);
    expect(plain.output).toContain("the witness offers zUSDC only in restricted acceptance, which this setup did not select");
    expect(plain.output).toContain("run setup again with --inbound zusdc --acceptance");
    expect(plain.stored).toBeUndefined();
    // --acceptance for a payer the witness does not list: refused in both modes.
    for (const selection of [{ mode: RE, acceptance: true }, { mode: WE, acknowledgeExecutorPlaintext: true, acceptance: true }] as const) {
      const refused = await run(notListed, selection, { inbound: "zusdc" });
      expect(refused.done).toBe(false);
      expect(refused.output).toContain(ACCEPTANCE_REFUSAL);
      expect(refused.stored).toBeUndefined();
    }
    // Listed, in requester-executor mode.
    const requester = await run(listed, { mode: RE, acceptance: true }, { inbound: "zusdc" });
    expect(requester.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ inboundAsset: "zusdc", acceptance: true, executionMode: RE });
    expect(requester.output).toContain("✓ inbound asset: zUSDC (test), advertised by the witness for 1 API(s); restricted acceptance: your payer address is on the witness's published list.");
    // Listed, in witness-executor mode: --acceptance is accepted with that mode for the restricted profile only.
    const witness = await run(listed, { mode: WE, acknowledgeExecutorPlaintext: true, acceptance: true }, { inbound: "zusdc" });
    expect(witness.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ inboundAsset: "zusdc", acceptance: true, executionMode: WE });
  });

  it("--acceptance with --mode witness-executor selects restricted profiles in EITHER asset, for a listed payer only; where no profile is restricted it is refused as it always was", async () => {
    const selection: ModeSelection = { mode: WE, acknowledgeExecutorPlaintext: true, acceptance: true };
    // A witness that restricts a USDC profile.
    const usdcListed = described({ stage: "0", restrictUsdcA: true, payers: [PAYER] });
    const usdcNotListed = described({ stage: "0", restrictUsdcA: true, payers: [OTHER_PAYER] });
    for (const inbound of [undefined, "usdc"] as const) {
      const refused = await run(usdcNotListed, selection, inbound === undefined ? {} : { inbound });
      expect(refused.done).toBe(false);
      expect(refused.output).toContain(`--acceptance refused: ${ACCEPTANCE_REFUSAL}`);
      expect(refused.stored).toBeUndefined();
      const accepted = await run(usdcListed, selection, inbound === undefined ? {} : { inbound });
      expect(accepted.done).toBe(true);
      const config = readConfig(dataDir)!;
      expect(config).toMatchObject({ executionMode: WE, acceptance: true });
      expect(inboundAssetChoice(config)).toBe("usdc");
      expect(Object.hasOwn(JSON.parse(accepted.stored!.toString("utf8")) as object, "inboundAsset")).toBe(false);
      rmSync(configFile(dataDir));
    }
    // A witness that restricts a zUSDC profile: the same pair of answers for --inbound zusdc.
    expect((await run(described({ stage: "0", a: "restricted", payers: [OTHER_PAYER] }), selection, { inbound: "zusdc" })).output).toContain(ACCEPTANCE_REFUSAL);
    expect(existsSync(configFile(dataDir))).toBe(false);
    expect((await run(described({ stage: "0", a: "restricted", payers: [PAYER] }), selection, { inbound: "zusdc" })).done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WE, acceptance: true, inboundAsset: "zusdc" });
    const before = readFileSync(configFile(dataDir));
    // No profile is restricted (and no mode either): there is nothing for --acceptance to select with this mode.
    for (const body of [described({ stage: "0" }), described({ stage: "1" }), described({ stage: "1", a: "open" })]) {
      const stray = await run(body, selection, { inbound: "usdc" });
      expect(stray.done).toBe(false);
      expect(stray.output).toContain("--acceptance goes with --mode requester-executor only");
      expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
    }
    // Only the mode is restricted, no profile: still not for witness-executor.
    const modeOnly = await run(described({ stage: "restricted", payers: [PAYER] }), selection, { inbound: "usdc" });
    expect(modeOnly.done).toBe(false);
    expect(modeOnly.output).toContain("--acceptance goes with --mode requester-executor only");
    // Without the acknowledgement of that mode nothing is selected, acceptance or not.
    expect((await run(usdcListed, { mode: WE, acceptance: true }, { inbound: "usdc" })).done).toBe(false);
    expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
  });

  it("an existing zUSDC configuration is never changed by a setup without --inbound: it stops and the file stays byte-identical", async () => {
    expect((await run(described({ a: "open" }), {}, { inbound: "zusdc" })).done).toBe(true);
    const before = readFileSync(configFile(dataDir));
    for (const body of [described({ a: "open" }), described(), "unreachable"] as const) {
      const again = await run(body, {});
      expect(again.done).toBe(false);
      expect(again.output).toContain("this configuration pays in zUSDC; a setup without --inbound never changes it or writes it again.");
      expect(again.output).toContain("To keep paying in zUSDC and run setup again: --inbound zusdc");
      expect(again.output).toContain("To pay in USDC for tasks created from now on: --inbound usdc.");
      expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
    }
    // A setup that names zUSDC again while the witness no longer advertises it stops too, and writes nothing.
    const withdrawn = await run(described(), {}, { inbound: "zusdc" });
    expect(withdrawn.done).toBe(false);
    expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
    // Naming it again while advertised keeps it.
    expect((await run(described({ a: "open" }), {}, { inbound: "zusdc" })).done).toBe(true);
    expect(readConfig(dataDir)!.inboundAsset).toBe("zusdc");
    // `--inbound usdc` is the explicit way back: the field is gone and the change is said.
    const back = await run(described({ a: "open" }), {}, { inbound: "usdc" });
    expect(back.done).toBe(true);
    expect(back.output).toContain("the inbound asset changes from zUSDC to USDC for tasks created from now on");
    expect(Object.hasOwn(JSON.parse(readFileSync(configFile(dataDir), "utf8")) as object, "inboundAsset")).toBe(false);
  });

  it("a configuration written before this increment is set up again as USDC without a word about the asset", async () => {
    expect((await run(described(), {})).done).toBe(true);
    const old = JSON.parse(readFileSync(configFile(dataDir), "utf8")) as Json;
    expect(Object.hasOwn(old, "inboundAsset")).toBe(false);
    const again = await run(described({ a: "open" }), {});
    expect(again.done).toBe(true);
    expect(again.output).not.toContain("Inbound asset");
    expect(JSON.parse(readFileSync(configFile(dataDir), "utf8"))).toEqual(old);
    // Switching to zUSDC on an existing USDC configuration is said.
    const switched = await run(described({ a: "open" }), {}, { inbound: "zusdc" });
    expect(switched.done).toBe(true);
    expect(switched.output).toContain("the inbound asset changes from USDC to zUSDC for tasks created from now on; existing tasks keep the asset of their mandate");
  });

  it("the command line: --inbound takes usdc or zusdc from the flag only; anything else is an error, never a default", () => {
    const parsed = parseArgs(["setup", "--inbound", "zusdc"]);
    expect(parsed.ok && parsed.values["inbound"]).toBe("zusdc");
    expect(setupInbound({})).toEqual({ ok: true });
    expect(setupInbound({ inbound: "usdc" })).toEqual({ ok: true, inbound: "usdc" });
    expect(setupInbound({ inbound: "zusdc" })).toEqual({ ok: true, inbound: "zusdc" });
    for (const value of ["ZUSDC", "zUSDC", "dai", "", "usdc,zusdc"]) expect(setupInbound({ inbound: value })).toEqual({ ok: false, message: "poc setup: --inbound must be usdc or zusdc" });
    expect(parseArgs(["setup", "--inbound"])).toMatchObject({ ok: false });
    expect(parseArgs(["mcp", "--inbound", "zusdc"])).toMatchObject({ ok: false });
    expect(USAGE).toContain("[--inbound usdc | --inbound zusdc]");
    expect(USAGE).toContain("with no pinned recipient");
    expect(USAGE).toContain("it is never paid in the other one");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// poc mcp: what a configuration's asset turns into
// ---------------------------------------------------------------------------------------------------------------

describe("poc mcp wiring: the mandates' asset, the Router profiles and the signer's one pin follow the configuration", () => {
  /** The recorded quote's offer is valid until this instant (ms); the signer's clock is put 120 s before it. */
  const EXPIRES_AT_MS = (FIXTURE.source.offer.extra.expiresAt as number) * 1000;
  async function prepared(inboundAsset: "usdc" | "zusdc" | undefined, body: unknown, extra: Partial<PocConfig> = {}) {
    const dataDir = privateDir(path.join(scratch, `data-${inboundAsset ?? "old"}`));
    const deliveryBin = existsSync(path.join(scratch, "delivery")) ? path.join(scratch, "delivery") : standInDelivery();
    const config: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: ORIGIN,
      routerUrl: ORIGIN,
      fundingKeyFile: file("key", KEY),
      payerAddress: PAYER,
      routerAccessFile: file("access", JSON.stringify(ACCESS)),
      deliveryBin,
      deliverySha256: sha256(readFileSync(deliveryBin)),
      deliverySource: "own",
      srsFile: file("srs.dat", "srs-stand-in", 0o644),
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-2", seenAtMs: 1 },
      executionMode: WE,
      ...(inboundAsset === undefined ? {} : { inboundAsset }),
      ...extra,
    };
    writePrivateJson(configFile(dataDir), config);
    const logged: string[] = [];
    const die = (reason: string): never => {
      throw new Error(`refused to start: ${reason}`);
    };
    return prepareRequester(dataDir, { PATH: process.env["PATH"] }, die, { fetch: fetchOf(() => body), now: () => EXPIRES_AT_MS - 120_000, log: (line) => void logged.push(line) });
  }
  const usdcOffer = (payTo: string) => ({ scheme: "exact", network: "eip155:84532", asset: USDC, amount: "11000", payTo, extra: { name: "USDC", version: "2", challengeNonce: `0x${"5c".repeat(32)}`, expiresAt: FIXTURE.source.offer.extra.expiresAt as number } });
  const recorded = (): PrivateQuote => JSON.parse(JSON.stringify(FIXTURE)) as PrivateQuote;
  const authorization = (credential: string): Json => (JSON.parse(Buffer.from(credential, "base64").toString("utf8")) as Json).payload.authorization as Json;

  it("a USDC configuration (and one written before the field existed): USDC mandates, the profiles' own ids, the recipient pinned", async () => {
    for (const asset of ["usdc", undefined] as const) {
      const ready = await prepared(asset, described({ a: "open", b: "restricted", payers: [PAYER] }));
      expect(ready.deps.inbound).toEqual({ network: "eip155:84532", asset: USDC });
      expect(ready.deps.providers.map((provider) => provider.profileId)).toEqual([A_USDC, B_USDC]);
      expect(ready.summary).not.toContain("zUSDC");
      // The signer: the pinned recipient is signed; another recipient, and the recorded zUSDC offer, are not.
      const signed = authorization(await ready.deps.router.signInbound(usdcOffer(RECIPIENT)));
      expect(String(signed.to).toLowerCase()).toBe(RECIPIENT.toLowerCase());
      await expect(ready.deps.router.signInbound(usdcOffer(OTHER_PAYER))).rejects.toThrow(/trusted Router recipient/);
      const quote = recorded();
      await expect(ready.deps.router.signInbound(quote.source.offer, { quote })).rejects.toThrow(/trusted Router recipient/);
    }
  });

  it("a zUSDC configuration: zUSDC mandates, only the APIs that advertise it on their zUSDC profiles, the zUSDC pin and no USDC signature", async () => {
    const ready = await prepared("zusdc", described({ a: "open" }));
    expect(ready.deps.inbound).toEqual({ network: ZUSDC_PIN.network, asset: ZUSDC });
    expect(inboundAssetOf(ready.deps.inbound)?.asset).toBe("zusdc");
    expect(ready.deps.providers.map((provider) => [provider.id, provider.profileId])).toEqual([[API_A.id, A_ZUSDC]]);
    expect(ready.summary).toContain("new tasks pay in test zUSDC (per-order recipient taken from the witness Router's quote; no pinned recipient)");
    // The signer holds the zUSDC pin: the recorded quote is signed to the quote's own recipient ...
    const quote = recorded();
    const signed = authorization(await ready.deps.router.signInbound(quote.source.offer, { quote }));
    expect(signed).toMatchObject({ to: FIXTURE.source.offer.payTo, value: "11000", validBefore: String(FIXTURE.source.offer.extra.expiresAt), nonce: FIXTURE.quoteId });
    // ... and no USDC offer is, not even to the Router recipient trusted at setup.
    await expect(ready.deps.router.signInbound(usdcOffer(RECIPIENT))).rejects.toThrow();
    await expect(ready.deps.router.signInbound(quote.source.offer)).rejects.toThrow(/only with the quote it belongs to/);
    // No recipient check is wired (this build records `not_configured`).
    expect(Object.hasOwn(ready.deps, "recipientCheck")).toBe(false);
  });

  it("a zUSDC configuration against a witness that advertises no zUSDC offers no paid API at all — not the USDC ones", async () => {
    const ready = await prepared("zusdc", described());
    expect(ready.deps.providers).toEqual([]);
    expect(ready.summary).toContain("no paid APIs yet: the witness catalogue cannot be used (witness_catalogue_without_zusdc)");
    expect(await ready.newWork.ready()).toMatchObject({ ok: false, error: "witness_description_unavailable" });
  });

  it("a zUSDC configuration offers a restricted entry only to a member", async () => {
    const body = described({ stage: "0", a: "restricted", b: "open", payers: [PAYER] });
    expect((await prepared("zusdc", body, { acceptance: true })).deps.providers.map((provider) => provider.profileId)).toEqual([A_ZUSDC, B_ZUSDC]);
    expect((await prepared("zusdc", body)).deps.providers.map((provider) => provider.profileId)).toEqual([B_ZUSDC]);
  });
});

/**
 * The deployment examples of the requester-executor increment (task B4; design 11, 14.4, 14.8).
 *
 * The catalogue example gains `inbound` entries per profile. The witness serves the catalogue file as it is, and a
 * toolkit released before this increment (0.1.2) reads it with `parseWitnessDescription` / `providersOfCatalogue`:
 * that reader must keep working and keep paying USDC on each profile's own `profileId` (requirements Z-10).
 * The env examples carry names and placeholders only (Z-13: no token value; the Router's rail settings by name only).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { inboundAssetOf, ZUSDC_PIN } from "../../packages/protocol/src/index.js";
import { parseWitnessDescription, providersOfCatalogue, WITNESS_DESCRIPTION_VERSION } from "../../packages/toolkit/src/witness-client.js";

const DEPLOY = path.join(__dirname, "../../live/deploy");
const read = (name: string): string => readFileSync(path.join(DEPLOY, name), "utf8");

const ORIGIN = "https://witness.example";
/** A syntactically valid EIP-55 address (the canonical checksum example of EIP-55); nobody's in this repository. */
const RECIPIENT = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface InboundEntry {
  readonly asset: string;
  readonly network: string;
  readonly assetAddress: string;
  readonly rail: string;
  readonly profileId: string;
  readonly restricted?: unknown;
  readonly coordinator?: { readonly origin?: unknown; readonly providerId?: unknown };
}
interface Profile {
  readonly id: string;
  readonly profileId: string;
  readonly inbound?: readonly InboundEntry[];
}

const example = JSON.parse(read("witness-catalogue.example.json")) as { readonly version: string; readonly profiles: readonly Profile[] };

function described(catalogue: unknown = example): ReturnType<typeof parseWitnessDescription> {
  return parseWitnessDescription(
    { version: WITNESS_DESCRIPTION_VERSION, origin: ORIGIN, routerRecipient: RECIPIENT, executorVersion: "delivery", admission: "on", catalogue, disclosures: {} },
    ORIGIN,
  );
}

/** What today's reader makes of a catalogue: [api id, Router profile id] per provider. */
function providerPairs(catalogue: unknown): readonly (readonly [string, string])[] {
  const parsed = described(catalogue);
  if (!parsed.ok) throw new Error(parsed.reason);
  const usable = providersOfCatalogue(parsed.value, 20_000n);
  if (!usable.ok) throw new Error(usable.reason);
  expect(usable.leftOut).toEqual([]);
  return usable.providers.map((provider) => [provider.id, provider.profileId] as const);
}
const USDC_PROVIDERS = [
  ["eth-snapshot", "priv-a-x402-get"],
  ["hello", "priv-3p-x402-get"],
] as const;

describe("the witness catalogue example with inbound entries (Z-10)", () => {
  it("is still read by the 0.1.2 reader, which keeps the profiles' own (USDC) profile ids", () => {
    const parsed = described();
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.value.catalogue.version).toBe(example.version);
    const catalogue = providersOfCatalogue(parsed.value, 20_000n);
    if (!catalogue.ok) throw new Error(catalogue.reason);
    expect(catalogue.leftOut).toEqual([]);
    expect(catalogue.providers.map((provider) => [provider.id, provider.profileId])).toEqual([
      ["eth-snapshot", "priv-a-x402-get"],
      ["hello", "priv-3p-x402-get"],
    ]);
    // The reader copies named fields only: nothing of `inbound` reaches a provider entry.
    for (const provider of catalogue.providers) expect(Object.keys(provider)).not.toContain("inbound");
  });

  it("names, per profile, USDC on the profile's own Router profile and zUSDC on a second, restricted one", () => {
    expect(example.profiles.length).toBeGreaterThan(0);
    const zusdcProfiles = new Set<string>();
    for (const profile of example.profiles) {
      const inbound = profile.inbound ?? [];
      expect(inbound.map((entry) => entry.asset)).toEqual(["usdc", "zusdc"]);
      for (const entry of inbound) {
        // The discriminator agrees with the address, as the protocol package derives it (design 14.4).
        expect(inboundAssetOf({ network: entry.network, asset: entry.assetAddress })?.asset).toBe(entry.asset);
        expect(entry.profileId).toMatch(ID);
      }
      const [usdc, zusdc] = inbound as [InboundEntry, InboundEntry];
      // Absent `inbound` means exactly this entry, so stating it must not change what a USDC payer quotes.
      expect(usdc).toEqual({ asset: "usdc", network: "eip155:84532", assetAddress: usdc.assetAddress, rail: "x402", profileId: profile.profileId });
      expect(zusdc.network).toBe(ZUSDC_PIN.network);
      expect(zusdc.assetAddress).toBe(ZUSDC_PIN.assetAddress);
      expect(zusdc.rail).toBe(ZUSDC_PIN.rail);
      expect(zusdc.restricted).toBe(true);
      expect(zusdc.profileId).not.toBe(profile.profileId);
      zusdcProfiles.add(zusdc.profileId);
      // The Coordinator's origin is the public testnet one; the Provider id stays a placeholder in the repository.
      expect(zusdc.coordinator?.origin).toBe("https://facilitator-testnet.subethalabs.com");
      expect(zusdc.coordinator?.providerId).toBe("<witness provider id>");
    }
    // The Router keys the source rail by profile: one zUSDC profile per API, never shared.
    expect(zusdcProfiles.size).toBe(example.profiles.length);
  });

  it("is what live/DEPLOY.md installs first once its zUSDC entries are removed: the same two USDC providers", () => {
    // The runbook installs the example WITHOUT the zUSDC entries until the zUSDC rollout (witness rollout step 4.2):
    // a restricted entry with no restriction settings would make the description disagree with itself.
    const withoutZusdc = { ...example, profiles: example.profiles.map((profile) => ({ ...profile, inbound: (profile.inbound ?? []).filter((entry) => entry.asset !== "zusdc") })) };
    for (const profile of withoutZusdc.profiles) {
      expect(profile.inbound.map((entry) => [entry.asset, entry.profileId])).toEqual([["usdc", profile.profileId]]);
      expect(JSON.stringify(profile)).not.toContain("restricted");
    }
    expect(providerPairs(withoutZusdc)).toEqual(USDC_PROVIDERS);
    // Dropping the whole `inbound` member means the same to the reader (absent = USDC on the profile's own id).
    const withoutInbound = { ...example, profiles: example.profiles.map(({ inbound: _inbound, ...rest }) => rest) };
    expect(providerPairs(withoutInbound)).toEqual(USDC_PROVIDERS);
    expect(providerPairs(example)).toEqual(USDC_PROVIDERS);
  });
});

/**
 * TEMPLATE checks only: they read the example files as text and assert that agreed lines are still there. They do
 * not adapt or load a configuration and send no request, so they establish nothing about what a deployed gateway
 * accepts, or about which requests Caddy routes or refuses. For the Caddy site that evidence is task B3's
 * (the adapted configuration and real requests through a Caddy of the host's version), then F1's on the host.
 */
describe("template checks of the env examples and the Caddy site text (design 11, 14.8; Z-13)", () => {
  /** `NAME=value` lines that are not comments. */
  const assignments = (text: string): Map<string, string> =>
    new Map(
      text
        .split("\n")
        .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
    );

  it("template: the gateway example names the four variables, shows the mode off and lists no payer", () => {
    const text = read("proof-of-call-live.witness.env.example");
    const set = assignments(text);
    expect(set.get("WITNESS_REQUESTER_EXECUTOR")).toBe("0");
    expect(set.get("WITNESS_VERIFIER_SESSIONS")).toBe("2");
    // The two lists are named and explained, and left unset: an example must not publish an address.
    for (const name of ["WITNESS_REQUESTER_EXECUTOR_PAYERS", "WITNESS_RESTRICTED_PROFILES"]) {
      expect(text).toContain(`# ${name}=<`);
      expect(set.has(name)).toBe(false);
    }
  });

  it("template: the Router example names the two rail settings without giving either a value", () => {
    const text = read("poc-router.witness.env.example");
    const set = assignments(text);
    for (const name of ["ROUTER_SUBETHA_EXACT_FACILITATOR_URL", "ROUTER_SUBETHA_EXACT_TOKEN_FILE"]) {
      expect(text).toContain(name);
      expect(set.has(name)).toBe(false);
      expect(text).not.toMatch(new RegExp(`${name}\\s*=`));
    }
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("template: the Caddy site text still holds the session matcher, its limit, its target and the log-filter line (not a routing test)", () => {
    // String presence only. Whether this text is valid Caddy, and what it routes, is B3's evidence, not this test's.
    const text = read("witness.Caddyfile");
    expect(text).toContain("vars_regexp {http.request.orig_uri} ^/v1/verifier-sessions/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$");
    expect(text).toContain("request>headers>X-Subetha-Session-Request delete");
    expect(text).toContain("resp_headers>X-Subetha-Session-Nonce delete");
    const block = text.slice(text.indexOf("handle @gateway_session {"), text.indexOf("# --- witness Router: exactly"));
    expect(block).toContain("max_size 1KiB");
    expect(block).toContain("reverse_proxy 127.0.0.1:8610");
    expect(block).toContain("header_up X-Forwarded-For {remote_host}");
    expect(block).not.toContain("stream_timeout");
    // Present from the first installation of the route: a stream opened without it is cut by a reload (B3).
    expect(block).toContain("stream_close_delay 200s");
  });
});

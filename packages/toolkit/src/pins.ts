/**
 * Values the toolkit pins. Changing one is a reviewed change of this file, never a run-time option.
 */

/** The toolkit's version (must equal packages/toolkit/package.json; a test checks it). */
export const TOOLKIT_VERSION = "0.1.0";

/** Where the zkTLS `delivery` binary's source is (public, MIT; witness decision D2: build from source). */
export const ROUTER_SOURCE = Object.freeze({
  repository: "https://github.com/subetha-labs/subetha-router.git",
  /** `main` after PR #236 (zktls: publish the source of the delivery binary). */
  commit: "9f111c3d2c604d39d72916421ae51752154847a3",
});

/**
 * The SubEtha build of `delivery` from `zktls/` at that commit (docs/zktls-public-import.md in the Router repository).
 * The binary is not bit-for-bit reproducible across machines, so an own build normally has another sha256; this pin
 * is checked only when the user asks for the pinned build (`poc setup --pinned-build`).
 */
export const PINNED_DELIVERY_BUILDS: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>> = Object.freeze({
  "darwin-arm64": Object.freeze({ sha256: "fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e", bytes: 48_370_896 }),
});

/** The BN254 SRS that `zktls/fetch-srs.sh` writes (`DELIVERY_SRS_DAT`). */
export const SRS_PIN = Object.freeze({ sha256: "7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25", bytes: 134_283_392 });

/**
 * Platforms (requirements P-3). `supported`: the build from source is verified there. `unverified`: the same sources
 * have run there, but a build from this layout is not verified; setup accepts a binary the user built and checks it,
 * and says so. Anything else is unsupported and setup stops.
 */
export const PLATFORMS: Readonly<Record<string, "supported" | "unverified">> = Object.freeze({ "darwin-arm64": "supported", "linux-arm64": "unverified" });

/** The paying side: Base Sepolia test USDC (x402, EIP-3009). */
export const INBOUND = Object.freeze({ network: "eip155:84532", chain: "Base Sepolia", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC (test)", decimals: 6 });

/** Spending ceilings when none is configured (smallest unit; same defaults as the local requester server). */
export const DEFAULT_CEILINGS = Object.freeze({ maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n });

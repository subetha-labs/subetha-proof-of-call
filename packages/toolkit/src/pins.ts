/**
 * Values the toolkit pins. Changing one is a reviewed change of this file, never a run-time option.
 */

/** The toolkit's version (must equal packages/toolkit/package.json; a test checks it). */
export const TOOLKIT_VERSION = "0.1.2";

/** Where the zkTLS `delivery` binary's source is (public, MIT; witness decision D2: build from source). */
export const ROUTER_SOURCE = Object.freeze({
  repository: "https://github.com/subetha-labs/subetha-router.git",
  /** `main` after PR #236 (zktls: publish the source of the delivery binary). */
  commit: "9f111c3d2c604d39d72916421ae51752154847a3",
});

/**
 * The SubEtha builds of `delivery` from `zktls/` (macOS: at that commit, docs/zktls-public-import.md in the Router
 * repository; Linux arm64, glibc: that commit plus the Linux build scripts). They are published as the npm packages
 * `@subetha/zktls-delivery-<platform>` at `DELIVERY_PACKAGE_VERSION`, which this package lists as optional
 * dependencies. A binary taken from such a package must have exactly this sha256. The binary is not bit-for-bit
 * reproducible across machines, so an own build (`poc setup --delivery-bin`) normally has another sha256; for an own
 * build the pin is required only on request (`poc setup --pinned-build`).
 */
export const PINNED_DELIVERY_BUILDS: Readonly<Record<string, { readonly sha256: string; readonly bytes: number; readonly sourceCommit?: string }>> = Object.freeze({
  /** Built from `ROUTER_SOURCE.commit` (Router `main`). */
  "darwin-arm64": Object.freeze({ sha256: "fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e", bytes: 48_370_896, sourceCommit: "9f111c3d2c604d39d72916421ae51752154847a3" }),
  /** Built from Router commit `1213cc5` (branch `task/zktls-linux-build`: `9f111c3` plus the Linux build scripts). */
  "linux-arm64": Object.freeze({ sha256: "adf6ab438ca36f4fadbc50f17df35b0511bdfeeebabd794d022b080e5caa522d", bytes: 50_149_456, sourceCommit: "1213cc51b74f4f46e258ab5f0ae769812bee4bb9" }),
});

/**
 * Worker-executor mode (tasks section 4A, WT1): the sha256 digests of the `delivery` binaries a hired worker may commit
 * to in its signed v2 acceptance — the published SubEtha builds above, one per platform, and nothing else. A worker
 * whose acceptance names any other binary is `mode_unavailable` for the hire, before anything is quoted.
 */
export const DELIVERY_SHA256_PINS: readonly string[] = Object.freeze([...new Set(Object.values(PINNED_DELIVERY_BUILDS).map((build) => build.sha256))]);

/** The version of the binary packages (must equal `optionalDependencies` in package.json; a test checks it). */
export const DELIVERY_PACKAGE_VERSION = "0.1.0";

/** The npm package that carries the prebuilt binary for a platform (`<process.platform>-<process.arch>`). */
export function deliveryPackageName(platform: string): string {
  return `@subetha/zktls-delivery-${platform}`;
}

/** The BN254 SRS that `poc fetch-srs` (and `zktls/fetch-srs.sh`) writes (`DELIVERY_SRS_DAT`). */
export const SRS_PIN = Object.freeze({ sha256: "7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25", bytes: 134_283_392 });

/**
 * Where the SRS comes from, as in `zktls/fetch-srs.sh`: the first `SRS_PIN.bytes` bytes of the Aztec Ignition
 * ceremony's G1 points (an HTTP range request), accepted only when size and sha256 equal `SRS_PIN`.
 */
export const SRS_URL = "https://crs.aztec.network/g1.dat";

/**
 * Platforms (requirements P-3): the ones a prebuilt binary package exists for. `supported`: building from source is
 * verified there too. `unverified`: the prebuilt binary is the verified way; building from this source layout is not
 * verified there (setup still accepts and checks a binary the user built). Anything else is unsupported and setup
 * stops.
 */
export const PLATFORMS: Readonly<Record<string, "supported" | "unverified">> = Object.freeze({ "darwin-arm64": "supported", "linux-arm64": "unverified" });

/** The paying side: Base Sepolia test USDC (x402, EIP-3009). */
export const INBOUND = Object.freeze({ network: "eip155:84532", chain: "Base Sepolia", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC (test)", decimals: 6 });

/**
 * The two inbound assets a configuration can pay in (requester-executor design 14.4, 14.5), by the discriminator the
 * configuration records (`PocConfig.inboundAsset`; absent = `usdc`). `asset` is the token's contract address (what a
 * mandate's `inbound.asset` holds); `rail` is the Router rail a catalogue entry of that asset names. `usdc` holds
 * the values of `INBOUND`. The zUSDC values are the ones of the protocol's `ZUSDC_PIN` (a test compares them); amounts
 * of both are base units of a six-decimal token.
 */
export const INBOUND_ASSETS = Object.freeze({
  usdc: Object.freeze({ ...INBOUND, rail: "x402" as const }),
  zusdc: Object.freeze({ network: "eip155:84532", chain: "Base Sepolia", asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", symbol: "zUSDC (test)", decimals: 6, rail: "subetha-exact" as const }),
});

/** Spending ceilings when none is configured (smallest unit; same defaults as the local requester server). */
export const DEFAULT_CEILINGS = Object.freeze({ maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n });

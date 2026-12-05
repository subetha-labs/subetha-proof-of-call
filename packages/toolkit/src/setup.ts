import { existsSync } from "node:fs";
import path from "node:path";

import { ensConfigFromEnv } from "../../identity/src/ens.js";
import { isWitnessOrigin } from "../../protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../runtime/src/fsutil.js";
import { childNamesValid, CONFIG_VERSION, configFile, fundingKeyAddress, readConfig, readRouterAccess, type PocConfig } from "./config.js";
import { absoluteAsWritten, buildSteps, checkDeliveryBinary, checkSrs, insideDeliveryPackage, packagedDeliveryBin } from "./delivery.js";
import { deliveryPackageName, INBOUND, PLATFORMS, ROUTER_SOURCE, TOOLKIT_VERSION } from "./pins.js";
import { defaultSrsFile } from "./srs.js";
import { fetchWitnessDescription, providersOfCatalogue } from "./witness-client.js";

/**
 * `poc setup` (requirements P-1, P-3): checks the prerequisites, records where the funding key, the Router access
 * file, the delivery binary and the SRS are, reads the witness's description and shows the identity it will trust,
 * and writes `<data dir>/config.json`. It never spends, never downloads or builds anything, and never prints or
 * copies a key or token: only file paths and public values are written. Re-running it re-checks and rewrites the
 * configuration.
 *
 * The delivery binary: the one named with `--delivery-bin`; else, with `--use-packaged-delivery`, the prebuilt one
 * npm installed for this platform; else the choice of the last setup (its own build at its path, or the npm package);
 * else the prebuilt one. A packaged binary is accepted only with the pinned sha256, a configured own build that is
 * gone is not replaced, and bytes other than the ones the last setup recorded need the binary named again. The
 * choice is recorded as `deliverySource`. The SRS: the file
 * named with `--srs`, else the one of the last setup, else `poc fetch-srs`'s default location when a file is there.
 */
export interface SetupInput {
  readonly dataDir: string;
  /** Whether the data directory was chosen explicitly (then `poc mcp` must be told it too). */
  readonly dataDirGiven: boolean;
  readonly witnessOrigin?: string;
  readonly routerUrl?: string;
  readonly fundingKeyFile?: string;
  readonly routerAccessFile?: string;
  readonly deliveryBin?: string;
  readonly srsFile?: string;
  /** A Sepolia https RPC for resolving workers' ENS names (optional). */
  readonly ensRpcUrl?: string;
  /** An override of the Sepolia Universal Resolver address (optional). */
  readonly ensUniversalResolver?: string;
  /** Delegated mode (specs/delegated-d.md OD-3): the ENS names R may hire as sub-workers, comma separated. */
  readonly childNames?: string;
  readonly requirePinned: boolean;
  /** `--use-packaged-delivery`: switch to (or re-accept) the prebuilt binary of the platform's npm package. */
  readonly usePackagedDelivery?: boolean;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly now: () => number;
  readonly fetch?: typeof fetch;
  /** Where the platform's prebuilt binary package put its binary, if npm installed it (default: `packagedDeliveryBin`). */
  readonly packagedDelivery?: (platform: string) => string | undefined;
  /** Tests only (a stand-in binary cannot have the real digest); the command never sets it. */
  readonly deliveryPins?: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>;
  readonly print: (line: string) => void;
}

const abs = (value: string | undefined): string | undefined => (value === undefined ? undefined : path.resolve(value));

export async function setup(input: SetupInput): Promise<boolean> {
  const { print } = input;
  const previous = readConfig(input.dataDir);
  let ok = true;
  const fail = (line: string): void => {
    ok = false;
    print(`  ✗ ${line}`);
  };

  print("Prerequisites");
  const major = Number(/^v?(\d+)/.exec(input.nodeVersion)?.[1] ?? "0");
  if (major < 22) fail(`Node.js 22 or later is needed (this is ${input.nodeVersion})`);
  else print(`  ✓ Node.js ${input.nodeVersion}`);
  const support = PLATFORMS[input.platform];
  if (support === undefined) {
    print(`  ✗ ${input.platform} is not supported. Supported: macOS arm64 (darwin-arm64) and Linux arm64 (linux-arm64, glibc). Setup stops here.`);
    return false;
  }
  print(support === "supported" ? `  ✓ platform ${input.platform}` : `  ✓ platform ${input.platform} (with the prebuilt delivery binary; building it from source is not verified on this platform)`);

  print("Funding key (Base Sepolia test funds only)");
  const fundingKeyFile = abs(input.fundingKeyFile) ?? previous?.fundingKeyFile;
  let payerAddress: string | undefined;
  if (fundingKeyFile === undefined) fail("give --funding-key-file <path>: a file (chmod 600) holding one 0x-prefixed 32-byte hex key. Never put the key itself on the command line.");
  else {
    const derived = fundingKeyAddress(fundingKeyFile);
    if (!derived.ok) fail(derived.reason);
    else {
      payerAddress = derived.address;
      print(`  ✓ payer address ${payerAddress} (the key stays in its file; it is read only when a payment or an execution request is signed)`);
    }
  }
  print(`  testnet asset: ${INBOUND.symbol} ${INBOUND.asset} on ${INBOUND.chain} (${INBOUND.network}), ${INBOUND.decimals} decimals. Fund the payer address with test USDC from a Base Sepolia faucet; no real money is used.`);

  print("Witness");
  const witnessOrigin = input.witnessOrigin ?? previous?.witnessOrigin;
  const routerUrl = input.routerUrl ?? previous?.routerUrl ?? witnessOrigin;
  const routerAccessFile = abs(input.routerAccessFile) ?? previous?.routerAccessFile;
  let witness: PocConfig["witness"] | undefined;
  if (witnessOrigin === undefined || !isWitnessOrigin(witnessOrigin)) fail("give --witness <origin> (https://host, no path)");
  else if (routerUrl === undefined || !isWitnessOrigin(routerUrl)) fail("--router-url must be an https origin (no path)");
  else {
    const described = await fetchWitnessDescription(witnessOrigin, input.fetch);
    if (!described.ok) fail(`could not read ${witnessOrigin}/v1/witness (${described.reason})`);
    else {
      const d = described.value;
      if (previous !== undefined && previous.witnessOrigin === witnessOrigin && previous.witness.routerRecipient !== d.routerRecipient) {
        print(`  ! the witness's Router recipient changed since the last setup (was ${previous.witness.routerRecipient})`);
      }
      print(`  witness origin:      ${d.origin}`);
      print(`  Router recipient:    ${d.routerRecipient}   <- your payments go to this address`);
      print(`  executor version:    ${d.executorVersion}`);
      print(`  admission:           ${d.admission}`);
      print(`  catalogue:           ${d.catalogue.version}, ${d.catalogue.profiles.length} profile(s)`);
      for (const [name, text] of Object.entries(d.disclosures)) print(`  disclosure (${name}): ${text}`);
      print("  Trust: this witness sees each paid call's request and response in plaintext. Your keys and your record stay on this machine.");
      // `poc mcp` refuses to serve a catalogue it cannot turn into paid APIs; say so here instead of writing a
      // configuration that cannot start (ceilings are applied by `poc mcp`, not here: 10^18 is above every amount a
      // provider entry may state, at most 18 digits).
      const usable = providersOfCatalogue(d, 10n ** 18n);
      if (!usable.ok) fail(`the witness catalogue cannot be used (${usable.reason}): its profiles are not paid-API entries (id, host, path, profileId, upstream terms)`);
      else witness = { routerRecipient: d.routerRecipient, executorVersion: d.executorVersion, catalogueVersion: d.catalogue.version, seenAtMs: input.now() };
    }
  }
  if (routerAccessFile === undefined) fail('give --router-access-file <path>: a file (chmod 600) with {"principalId": "…", "token": "…"}, the witness\'s published shared Router principal');
  else {
    const access = readRouterAccess(routerAccessFile);
    if (!access.ok) fail(access.reason);
    else print(`  ✓ Router principal ${access.access.principalId} (token kept in its file)`);
  }

  print("zkTLS delivery binary (verifies each proof on this machine before decrypting)");
  const packageName = deliveryPackageName(input.platform);
  const packaged = (input.packagedDelivery ?? packagedDeliveryBin)(input.platform);
  // Kept as written (`..` not collapsed): the path is resolved by the system, and judged, component by component.
  const given = input.deliveryBin === undefined ? undefined : absoluteAsWritten(input.deliveryBin);
  const usePackaged = input.usePackagedDelivery === true;
  // What the last setup chose. A binary inside a delivery package directory is the package's, whatever was recorded.
  const previousSource = previous === undefined ? undefined : previous.deliverySource === "package" || insideDeliveryPackage(previous.deliveryBin) ? "package" : "own";
  // `explicit`: the user named the binary in this run (--delivery-bin, its environment variable, or
  // --use-packaged-delivery). Only then may its bytes differ from the ones the last setup recorded.
  let deliveryBin: string | undefined;
  let explicit = false;
  let refusal: string | undefined;
  if (given !== undefined && usePackaged) refusal = "give either --delivery-bin (or SUBETHA_ZKTLS_DELIVERY_BIN) or --use-packaged-delivery, not both";
  else if (given !== undefined) [deliveryBin, explicit] = [given, true];
  else if (usePackaged) [deliveryBin, explicit] = [packaged, true];
  // The same choice as last time. For the npm package that is this installation's copy when there is one (an earlier
  // npx installation may be gone); a configured own build is never replaced by the package without being asked.
  else if (previous !== undefined) deliveryBin = previousSource === "package" && packaged !== undefined ? packaged : previous.deliveryBin;
  else deliveryBin = packaged;
  // A packaged binary is held to the pin however it was named: by the resolver, by the last setup, or by a path
  // (also through a symbolic link) into any installation of a delivery package.
  const fromPackage = deliveryBin !== undefined && (deliveryBin === packaged || (!explicit && previousSource === "package") || insideDeliveryPackage(deliveryBin));
  let deliverySha256: string | undefined;
  if (refusal !== undefined) fail(refusal);
  else if (deliveryBin !== undefined && !explicit && previous !== undefined && !existsSync(deliveryBin)) {
    fail(`the configured delivery binary is no longer at ${deliveryBin}`);
    if (fromPackage) print(`  It was the prebuilt binary of an npm installation that is gone. Install this package again (npm installs ${packageName} with it) and run setup again, or give your own build with --delivery-bin <path>.`);
    else print(`  It was your own build. Rebuild it there, name another one with --delivery-bin <path>, or switch to the prebuilt npm package with --use-packaged-delivery. Setup does not switch on its own.`);
  } else if (deliveryBin === undefined || !existsSync(deliveryBin)) {
    fail(given !== undefined ? "no delivery binary at the given path" : `the prebuilt delivery binary (${packageName}) is not installed${usePackaged ? "" : ", and no --delivery-bin (or SUBETHA_ZKTLS_DELIVERY_BIN) was given"}`);
    print(`  Install this package with npm on ${Object.keys(PLATFORMS).join(" or ")} without --omit=optional / --no-optional: npm then installs ${packageName} with it.`);
    print(`  Or build the binary from the public source (${ROUTER_SOURCE.repository} @ ${ROUTER_SOURCE.commit}, directory zktls/):`);
    for (const step of buildSteps()) print(`    ${step}`);
  } else {
    const checked = await checkDeliveryBinary(deliveryBin, {
      platform: input.platform,
      requirePinned: input.requirePinned,
      fromPackage,
      ...(explicit || previous === undefined ? {} : { unchangedFrom: previous.deliverySha256 }),
      ...(input.deliveryPins === undefined ? {} : { pins: input.deliveryPins }),
    });
    if (!checked.ok) {
      fail(checked.reason);
      if (checked.changed === true) print(`  ${deliveryBin}: if you replaced it on purpose, name it again with --delivery-bin <path>; to use the prebuilt npm package instead, pass --use-packaged-delivery.`);
    } else {
      deliverySha256 = checked.sha256;
      print(`  ✓ ${deliveryBin}`);
      if (fromPackage) print(`    the prebuilt binary of the npm package ${packageName} is used (give --delivery-bin to use your own build)`);
      print(`    sha256 ${checked.sha256}${checked.pinned === "matched" ? " (the pinned SubEtha build)" : checked.pinned === "no_pin_for_platform" ? " (no pinned build exists for this platform)" : " (your own build, NOT the pinned SubEtha build: trusting it is your decision; --pinned-build requires the pinned build instead)"}`);
      print(`    capabilities: ${checked.tlsModes.join(", ")}`);
    }
  }
  const srsDefault = defaultSrsFile(input.dataDir);
  const srsKept = previous !== undefined && existsSync(previous.srsFile) ? previous.srsFile : undefined;
  const srsFile = abs(input.srsFile) ?? srsKept ?? (existsSync(srsDefault) ? srsDefault : undefined);
  const fetchSrsLine = `poc fetch-srs${input.dataDirGiven ? ` --data-dir ${input.dataDir}` : ""}`;
  if (srsFile === undefined) {
    fail(`no SRS file: none at ${srsDefault}, and no --srs (or DELIVERY_SRS_DAT) was given`);
    print(`  Download it (134,283,392 bytes, sha256 checked; setup itself downloads nothing), then run setup again:`);
    print(`    ${fetchSrsLine}`);
  } else {
    const srs = await checkSrs(srsFile);
    if (!srs.ok) {
      fail(`${srs.reason}: ${srsFile}`);
      if (srsFile === srsDefault) print(`    ${fetchSrsLine}`);
    } else print(`  ✓ SRS ${srsFile} (sha256 checked)`);
  }

  print("ENS (finding workers by name on Sepolia)");
  const ensRpcUrl = input.ensRpcUrl ?? previous?.ensRpcUrl;
  const ensUniversalResolver = input.ensUniversalResolver ?? previous?.ensUniversalResolver;
  let ens: Pick<PocConfig, "ensRpcUrl" | "ensUniversalResolver"> = {};
  if (ensRpcUrl === undefined) {
    if (ensUniversalResolver !== undefined) fail("--ens-universal-resolver needs --ens-rpc-url");
    else print("  ! no ENS RPC given (--ens-rpc-url <https Sepolia RPC>): resolve_worker and hire_worker will answer that ENS is not configured unless ENS_RPC_URL is set for poc mcp");
  } else {
    const checked = ensConfigFromEnv({ ENS_RPC_URL: ensRpcUrl, ...(ensUniversalResolver === undefined ? {} : { ENS_UNIVERSAL_RESOLVER: ensUniversalResolver }) });
    if (!checked.ok) fail(checked.reason.replace("ENS_RPC_URL", "--ens-rpc-url").replace("ENS_UNIVERSAL_RESOLVER", "--ens-universal-resolver"));
    else {
      ens = { ensRpcUrl: checked.config.rpcUrl, ...(checked.config.universalResolverAddress === undefined ? {} : { ensUniversalResolver: checked.config.universalResolverAddress }) };
      // Only the origin is shown: an RPC URL can carry an API key in its path or query.
      print(`  ✓ ENS RPC ${new URL(checked.config.rpcUrl).origin} (Sepolia; names are resolved afresh for every hire, at one pinned block)${checked.config.universalResolverAddress === undefined ? "" : `, Universal Resolver ${checked.config.universalResolverAddress}`}`);
      print("    The URL is kept in config.json (mode 600). If it carries an API key you would rather not store, leave it out here and set ENS_RPC_URL for poc mcp instead.");
    }
  }

  print("Sub-workers (delegated mode, off unless a hire asks for it)");
  let childNames: string[] | undefined = previous?.childNames === undefined ? undefined : [...previous.childNames];
  if (input.childNames !== undefined) {
    const names = input.childNames.split(",").map((name) => name.trim()).filter((name) => name !== "");
    if (!childNamesValid(names)) fail("--child-names must be 1 to 16 distinct lower-case ENS names, comma separated");
    else childNames = names;
  }
  if (childNames === undefined) print("  ! no sub-worker names (--child-names worker-01.<parent namespace>,…): a delegated hire is refused");
  else print(`  ✓ sub-workers R may hire: ${childNames.join(", ")}`);

  if (!ok || fundingKeyFile === undefined || payerAddress === undefined || witnessOrigin === undefined || routerUrl === undefined || routerAccessFile === undefined || witness === undefined || deliveryBin === undefined || deliverySha256 === undefined || srsFile === undefined) {
    print("Setup is not complete; nothing was written. Fix the lines marked ✗ and run setup again.");
    return false;
  }
  privateDir(input.dataDir);
  const config: PocConfig = { version: CONFIG_VERSION, witnessOrigin, routerUrl, fundingKeyFile, payerAddress, routerAccessFile, deliveryBin, deliverySha256, deliverySource: fromPackage ? "package" : "own", srsFile, witness, ...ens, ...(childNames === undefined ? {} : { childNames }) };
  writePrivateJson(configFile(input.dataDir), config);
  print(`Setup complete. Configuration: ${configFile(input.dataDir)}`);
  const mcpArgs = `mcp${input.dataDirGiven ? ` --data-dir ${input.dataDir}` : ""}`;
  print(`Next: claude mcp add subetha-requester -- poc ${mcpArgs}`);
  print(`  (without a global install: claude mcp add subetha-requester -- npx -y @subetha/proof-of-call@${TOOLKIT_VERSION} ${mcpArgs})`);
  return true;
}

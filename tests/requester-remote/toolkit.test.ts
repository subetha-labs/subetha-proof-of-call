/**
 * The requester toolkit (packages/toolkit, `poc`): argument safety, key and access files, the witness description and
 * catalogue, the delivery-binary checks, setup's output and what it writes, the vendored Router client, and the
 * toolkit MCP server's ENS seam. No network and no real binary: doubles only.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only a file named ACCEPTED_SRS passes the SRS check without the real (134 MB, sha256-pinned) file; every other path
// goes through the real check.
// (vi.mock is hoisted above every declaration, so its factory repeats the literal.)
const ACCEPTED_SRS = "accepted-srs-stub.dat";
vi.mock("../../packages/toolkit/src/delivery.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../packages/toolkit/src/delivery.js")>();
  return { ...real, checkSrs: async (file: string) => (file.endsWith("/accepted-srs-stub.dat") ? { ok: true as const } : real.checkSrs(file)) };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { privateKeyToAccount } from "viem/accounts";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type Provider } from "../../agents/requester-mcp/src/core.js";
import { toolkitServerFor } from "../../agents/requester-mcp/src/tools.js";
import { answerOptionFor } from "../../agents/requester/src/audit.js";
import { hireFile } from "../../agents/requester/src/hire.js";
import { routerFromAccess } from "../../agents/requester/src/router.js";
import { createPrivateRouterClient, envelopeBytesOf } from "../../packages/router-client/src/index.js";
import { looksLikeSecret, parseArgs } from "../../packages/toolkit/src/cli.js";
import { CONFIG_VERSION, configFile, ensEnvOf, fundingKeyAddress, parseConfig, privateFileTrouble, readConfig, readFundingKey, readRouterAccess } from "../../packages/toolkit/src/config.js";
import { buildSteps, checkDeliveryBinary, insideDeliveryPackage, packagedDeliveryBin, platformRefusal, sha256File, trustedLab } from "../../packages/toolkit/src/delivery.js";
import { DELIVERY_PACKAGE_VERSION, deliveryPackageName, PINNED_DELIVERY_BUILDS, PLATFORMS, ROUTER_SOURCE, TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { setup } from "../../packages/toolkit/src/setup.js";
import { defaultSrsFile } from "../../packages/toolkit/src/srs.js";
import { boundedBody, fetchWitnessDescription, parseWitnessDescription, providersOfCatalogue, WITNESS_DESCRIPTION_VERSION } from "../../packages/toolkit/src/witness-client.js";

const KEY = `0x${"4c".repeat(32)}`;
const ADDRESS = privateKeyToAccount(KEY as `0x${string}`).address;
const ORIGIN = "https://witness.example";
const RECIPIENT = privateKeyToAccount(`0x${"11".repeat(32)}`).address;
const TOKEN = "witness-shared-token-value-0123";
const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const PROFILE = { id: "eth-snapshot", description: "ETH market snapshot", host: "api.example.com", path: "/v1/eth", profileId: "eth-proxy", upstream: { protocol: "x402", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: RECIPIENT, maxAmount: "10000" } };
const DESCRIPTION = {
  version: WITNESS_DESCRIPTION_VERSION,
  origin: ORIGIN,
  routerRecipient: RECIPIENT,
  executorVersion: "delivery fb330265",
  admission: "on",
  catalogue: { version: "catalogue-1", profiles: [PROFILE, { ...PROFILE, id: "expensive", upstream: { ...PROFILE.upstream, maxAmount: "900000" } }] },
  disclosures: { plaintext: "The executor sees the response in plaintext." },
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function privateFile(name: string, content: string, mode = 0o600): string {
  const file = path.join(dir, name);
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
}

/** A stand-in for the delivery binary: a script that answers `capabilities`. */
function fakeDelivery(modes: readonly string[]): string {
  const file = path.join(dir, `delivery-${modes.join("-") || "none"}`);
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":${JSON.stringify(modes)}}'; exit 0; fi\nexit 2\n`);
  chmodSync(file, 0o755);
  return file;
}

const fetchDescription = (body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

describe("poc arguments", () => {
  it("refuses anything that looks like a key on the command line, before doing anything", () => {
    expect(looksLikeSecret(KEY)).toBe(true);
    expect(looksLikeSecret("4c".repeat(32))).toBe(true);
    const parsed = parseArgs(["setup", "--funding-key-file", KEY]);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.message).not.toContain(KEY);
  });

  it("never repeats an unknown option, which may be a secret that is not hex", () => {
    for (const arg of [`--router-token=${TOKEN}`, `--${TOKEN}`]) {
      const parsed = parseArgs(["mcp", arg]);
      expect(parsed.ok).toBe(false);
      expect(parsed.ok ? "" : parsed.message).not.toContain(TOKEN);
    }
  });

  it("accepts only the documented options of each command", () => {
    expect(parseArgs(["setup", "--funding-key", "x"]).ok).toBe(false);
    expect(parseArgs(["mcp", "--witness", ORIGIN]).ok).toBe(false);
    expect(parseArgs(["mcp", "extra"]).ok).toBe(false);
    expect(parseArgs(["deploy"]).ok).toBe(false);
    const ok = parseArgs(["setup", "--witness", ORIGIN, "--pinned-build"]);
    expect(ok.ok && ok.values["witness"] === ORIGIN && ok.flags.has("pinned-build")).toBe(true);
    const audit = parseArgs(["audit", "task-abc"]);
    expect(audit.ok && audit.positional[0] === "task-abc").toBe(true);
  });

  it("states its version as in package.json", () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, "../../packages/toolkit/package.json"), "utf8")) as { version: string; name: string; bin: Record<string, string>; files: string[] };
    expect(pkg.version).toBe(TOOLKIT_VERSION);
    expect(pkg.name).toBe("@subetha/proof-of-call");
    expect(pkg.bin).toEqual({ poc: "dist/poc.mjs" });
    expect(pkg.files).not.toContain("src");
  });

  it("is publishable and depends, optionally and at an exact version, on one binary package per pinned platform", () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, "../../packages/toolkit/package.json"), "utf8")) as { private?: boolean; publishConfig?: unknown; optionalDependencies?: Record<string, string>; dependencies: Record<string, string>; os: string[]; cpu: string[] };
    expect(pkg.private).toBeUndefined();
    expect(pkg.publishConfig).toEqual({ access: "public" });
    const platforms = Object.keys(PINNED_DELIVERY_BUILDS).sort();
    expect(platforms).toEqual(Object.keys(PLATFORMS).sort());
    expect(pkg.optionalDependencies).toEqual(Object.fromEntries(platforms.map((platform) => [deliveryPackageName(platform), DELIVERY_PACKAGE_VERSION])));
    // The binaries are never a hard dependency: an install on one platform must not need the other's package.
    expect(Object.keys(pkg.dependencies).some((name) => name.includes("zktls-delivery"))).toBe(false);
    expect(platforms.every((platform) => pkg.os.includes(platform.split("-")[0]!) && pkg.cpu.includes(platform.split("-")[1]!))).toBe(true);
  });

  it("accepts fetch-srs with --out and --data-dir only", () => {
    const fetchSrs = parseArgs(["fetch-srs", "--out", "/tmp/srs.dat"]);
    expect(fetchSrs.ok && fetchSrs.command === "fetch-srs" && fetchSrs.values["out"] === "/tmp/srs.dat").toBe(true);
    expect(parseArgs(["fetch-srs"]).ok).toBe(true);
    expect(parseArgs(["fetch-srs", "--url", "https://elsewhere.example/g1.dat"]).ok).toBe(false);
    expect(parseArgs(["fetch-srs", "extra"]).ok).toBe(false);
  });
});

describe("key and access files", () => {
  it("derives the address from a private key file and never puts the key into a reason", () => {
    const file = privateFile("key", `${KEY}\n`);
    expect(fundingKeyAddress(file)).toEqual({ ok: true, address: ADDRESS });
    expect(readFundingKey(file)).toBe(KEY);
  });

  it("refuses a key file other users can read, a link and a malformed key", () => {
    const open = privateFile("open", KEY, 0o644);
    expect(privateFileTrouble(open)).toMatch(/other users/);
    expect(readFundingKey(open)).toBeUndefined();
    const bad = privateFile("bad", "not a key");
    const result = fundingKeyAddress(bad);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("not a key");
    expect(fundingKeyAddress(path.join(dir, "missing")).ok).toBe(false);
    const target = privateFile("target", KEY);
    const link = path.join(dir, "link");
    symlinkSync(target, link);
    expect(privateFileTrouble(link)).toMatch(/symbolic link/);
    expect(readFundingKey(link)).toBeUndefined();
  });

  it("refuses a FIFO at once instead of blocking on it", () => {
    const fifo = path.join(dir, "fifo");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    expect(privateFileTrouble(fifo)).toMatch(/not a regular file/);
    expect(readFundingKey(fifo)).toBeUndefined();
  });

  it("reads the Router access file only in its exact form", () => {
    expect(readRouterAccess(privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })))).toEqual({ ok: true, access: { principalId: "witness", token: TOKEN } });
    const bad = readRouterAccess(privateFile("access2", JSON.stringify({ principalId: "witness" })));
    expect(bad.ok).toBe(false);
  });
});

describe("witness description and catalogue (Q-8)", () => {
  it("accepts the description of the configured origin only", () => {
    expect(parseWitnessDescription(DESCRIPTION, ORIGIN).ok).toBe(true);
    expect(parseWitnessDescription(DESCRIPTION, "https://other.example")).toEqual({ ok: false, reason: "witness_origin_mismatch" });
    expect(parseWitnessDescription({ ...DESCRIPTION, routerRecipient: RECIPIENT.toLowerCase() }, ORIGIN).ok).toBe(RECIPIENT.toLowerCase() === RECIPIENT);
    expect(parseWitnessDescription({ ...DESCRIPTION, version: "other" }, ORIGIN).ok).toBe(false);
  });

  it("turns the catalogue into providers and leaves out a profile above the per-call ceiling", () => {
    const parsed = parseWitnessDescription(DESCRIPTION, ORIGIN);
    if (!parsed.ok) throw new Error("description");
    const catalogue = providersOfCatalogue(parsed.value, 20_000n);
    expect(catalogue.ok && catalogue.providers.map((provider) => provider.id)).toEqual(["eth-snapshot"]);
    expect(catalogue.ok && catalogue.leftOut).toEqual(["expensive"]);
    expect(providersOfCatalogue({ ...parsed.value, catalogue: { version: "x", profiles: [{ id: "broken" }] } }, 20_000n)).toEqual({ ok: false, reason: "witness_catalogue_unreadable" });
  });

  it("the deployed catalogue example is usable by poc mcp (T7: a profile-only catalogue stopped poc mcp at start)", () => {
    const example = JSON.parse(readFileSync(path.join(__dirname, "../../live/deploy/witness-catalogue.example.json"), "utf8")) as unknown;
    const parsed = parseWitnessDescription({ ...DESCRIPTION, catalogue: example }, ORIGIN);
    if (!parsed.ok) throw new Error(parsed.reason);
    const catalogue = providersOfCatalogue(parsed.value, 20_000n);
    expect(catalogue.ok && catalogue.providers.map((provider) => [provider.id, provider.profileId])).toEqual([
      ["eth-snapshot", "priv-a-x402-get"],
      ["hello", "priv-3p-x402-get"],
    ]);
    // The shape that was deployed first (profile ids only) is refused.
    expect(providersOfCatalogue({ ...parsed.value, catalogue: { version: "v", profiles: [{ profileId: "priv-a-x402-get", tlsMode: "proxy", method: "GET" }] } }, 20_000n)).toEqual({ ok: false, reason: "witness_catalogue_unreadable" });
  });

  it("stops reading a description past its limit, without a length header", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
        if (pulled > 100) controller.close();
      },
    });
    const huge = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    expect(await fetchWitnessDescription(ORIGIN, huge)).toEqual({ ok: false, reason: "witness_description_too_large" });
    expect(pulled).toBeLessThan(10);
    expect(await boundedBody(new Response("abc"), 3)).toEqual(Buffer.from("abc"));
  });
});

describe("delivery binary (D2: public source, built by the user)", () => {
  it("accepts a binary whose capabilities include proxy and reports its sha256", async () => {
    const checked = await checkDeliveryBinary(fakeDelivery(["mpc", "proxy"]), { platform: "darwin-arm64", requirePinned: false });
    expect(checked.ok && checked.pinned).toBe("not_requested");
    expect(checked.ok && /^[0-9a-f]{64}$/.test(checked.sha256)).toBe(true);
  });

  it("refuses a binary without proxy, one that is not the pinned build when that is asked for, and a missing pin", async () => {
    expect((await checkDeliveryBinary(fakeDelivery(["mpc"]), { platform: "darwin-arm64", requirePinned: false })).ok).toBe(false);
    const notPinned = await checkDeliveryBinary(fakeDelivery(["proxy"]), { platform: "darwin-arm64", requirePinned: true });
    expect(notPinned.ok ? "" : notPinned.reason).toMatch(/not the pinned build/);
    const noPin = await checkDeliveryBinary(fakeDelivery(["proxy"]), { platform: "linux-x64", requirePinned: true });
    expect(noPin.ok ? "" : noPin.reason).toMatch(/no pinned build/);
    expect((await checkDeliveryBinary("relative/delivery", { platform: "darwin-arm64", requirePinned: false })).ok).toBe(false);
    // Each pinned binary with the Router commit it was built from (macOS: the pinned source commit itself).
    expect(PINNED_DELIVERY_BUILDS["darwin-arm64"]).toEqual({ sha256: "fb330265653d23a8cfbfef05500b408d9e488a7f5d0ba84f2f23f77ac976c92e", bytes: 48_370_896, sourceCommit: ROUTER_SOURCE.commit });
    expect(PINNED_DELIVERY_BUILDS["linux-arm64"]).toEqual({ sha256: "adf6ab438ca36f4fadbc50f17df35b0511bdfeeebabd794d022b080e5caa522d", bytes: 50_149_456, sourceCommit: "1213cc51b74f4f46e258ab5f0ae769812bee4bb9" });
  });

  it("recognises a path into any delivery package installation, also through a symbolic link or under another directory name", () => {
    const installed = path.join(dir, "elsewhere/node_modules/@subetha/zktls-delivery-darwin-arm64/bin");
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "delivery"), "x");
    expect(insideDeliveryPackage(path.join(installed, "delivery"))).toBe(true);
    symlinkSync(path.join(installed, "delivery"), path.join(dir, "alias"));
    expect(insideDeliveryPackage(path.join(dir, "alias"))).toBe(true);
    // A file that is gone is judged by its path as written.
    expect(insideDeliveryPackage(path.join(dir, "gone/node_modules/@subetha/zktls-delivery-linux-arm64/bin/delivery"))).toBe(true);
    const checkout = path.join(dir, "checkout/bin");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(path.join(dir, "checkout/package.json"), JSON.stringify({ name: "@subetha/zktls-delivery-linux-arm64" }));
    writeFileSync(path.join(checkout, "delivery"), "x");
    expect(insideDeliveryPackage(path.join(checkout, "delivery"))).toBe(true);
    const other = path.join(dir, "project/target/release");
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(dir, "project/package.json"), JSON.stringify({ name: "my-project" }));
    writeFileSync(path.join(other, "delivery"), "x");
    expect(insideDeliveryPackage(path.join(other, "delivery"))).toBe(false);
    expect(insideDeliveryPackage(fakeDelivery(["proxy"]))).toBe(false);
  });

  it("holds a binary from the platform's npm package to the pin, whether or not --pinned-build is given", async () => {
    const bin = fakeDelivery(["proxy"]);
    for (const platform of ["darwin-arm64", "linux-arm64"]) {
      const refused = await checkDeliveryBinary(bin, { platform, requirePinned: false, fromPackage: true });
      expect(refused.ok ? "" : refused.reason).toMatch(new RegExp(`${deliveryPackageName(platform)} is not the pinned build`));
    }
    // With a pin that is this stand-in's own digest (injected; the commands always use the real pins) it is accepted,
    // and an own build that happens to equal the pin is reported as such without being asked.
    const pins = { "darwin-arm64": { sha256: await sha256File(bin), bytes: 1 } };
    expect(await checkDeliveryBinary(bin, { platform: "darwin-arm64", requirePinned: false, fromPackage: true, pins })).toMatchObject({ ok: true, pinned: "matched" });
    expect(await checkDeliveryBinary(bin, { platform: "darwin-arm64", requirePinned: false, pins })).toMatchObject({ ok: true, pinned: "matched" });
  });

  it("finds the binary package only where npm installed it, without running its code", () => {
    const root = path.join(dir, "install");
    const toolkit = path.join(root, "node_modules/@subetha/proof-of-call/dist");
    const pkg = path.join(root, "node_modules", deliveryPackageName("linux-arm64"));
    mkdirSync(toolkit, { recursive: true });
    mkdirSync(path.join(pkg, "bin"), { recursive: true });
    const marker = path.join(dir, "main-ran");
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: deliveryPackageName("linux-arm64"), version: DELIVERY_PACKAGE_VERSION, main: "index.js" }));
    writeFileSync(path.join(pkg, "index.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`);
    writeFileSync(path.join(pkg, "bin/delivery"), "x");
    const from = `file://${path.join(toolkit, "poc.mjs")}`;
    expect(packagedDeliveryBin("linux-arm64", from)).toMatch(/node_modules\/@subetha\/zktls-delivery-linux-arm64\/bin\/delivery$/);
    expect(existsSync(marker)).toBe(false);
    // Not installed for the other platform (npm skips it by os/cpu), and never looked for on an unsupported one.
    expect(packagedDeliveryBin("darwin-arm64", from)).toBeUndefined();
    expect(packagedDeliveryBin("win32-x64", from)).toBeUndefined();
  });

  it("runs the configured binary only while its sha256 is the one setup recorded", async () => {
    const bin = fakeDelivery(["proxy"]);
    const srsFile = privateFile("srs", "x");
    const sha256 = await sha256File(bin);
    expect((await trustedLab({ deliveryBin: bin, deliverySha256: "0".repeat(64), srsFile }, process.env["PATH"])).ok).toBe(false);
    const lab = await trustedLab({ deliveryBin: bin, deliverySha256: sha256, srsFile }, process.env["PATH"]);
    if (!lab.ok) throw new Error(lab.reason);
    expect((await lab.lab.run(["capabilities"], 10_000)).code).toBe(0);
    // Replaced after the start: the next run is refused without executing it.
    const marker = path.join(dir, "ran");
    writeFileSync(bin, `#!/bin/sh\ntouch ${marker}\n`);
    expect((await lab.lab.run(["capabilities"], 10_000)).code).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses unsupported platforms at run time too", () => {
    expect(platformRefusal("darwin-arm64")).toBeUndefined();
    expect(platformRefusal("win32-x64")).toMatch(/not supported/);
  });

  it("prints build steps at the pinned Router commit", () => {
    const steps = buildSteps().join("\n");
    expect(steps).toContain(`git checkout ${ROUTER_SOURCE.commit}`);
    expect(steps).toContain("./fetch-tlsn.sh");
    expect(steps).toContain("./fetch-srs.sh");
    expect(steps).toContain("./build.sh build");
  });
});

describe("poc setup", () => {
  // No binary package is installed unless a test says so (the default would look next to this checkout).
  // The description of these tests states no execution modes (a witness before the modes existed), so every setup here
  // makes the explicit, acknowledged choice of witness-executor; mode selection itself is tested in
  // requester-executor-toolkit.test.ts.
  const base = () => ({ dataDir: path.join(dir, "data"), dataDirGiven: true, requirePinned: false, platform: "darwin-arm64", nodeVersion: "v22.12.0", now: () => 1_000, packagedDelivery: () => undefined as string | undefined, selection: { mode: "witness-executor" as const, acknowledgeExecutorPlaintext: true } });

  it("shows the witness identity and the payer address, prints no key or token, and writes nothing while incomplete", async () => {
    const lines: string[] = [];
    const done = await setup({ ...base(), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), deliveryBin: fakeDelivery(["proxy"]), srsFile: path.join(dir, "no-srs"), fetch: fetchDescription(DESCRIPTION), print: (line) => void lines.push(line) });
    const output = lines.join("\n");
    expect(done).toBe(false);
    expect(output).toContain(ADDRESS);
    expect(output).toContain(RECIPIENT);
    expect(output).toContain("plaintext");
    expect(output).not.toContain(KEY.slice(2));
    expect(output).not.toContain(TOKEN);
    expect(existsSync(configFile(path.join(dir, "data")))).toBe(false);
  });

  it("refuses a witness whose catalogue poc mcp could not use, and writes no configuration (else complete: it writes one)", async () => {
    // The SRS check is stubbed for this one path only (the real file is 134 MB and pinned by sha256).
    const srsFile = privateFile(ACCEPTED_SRS, "srs");
    const run = async (description: unknown, data: string) => {
      const lines: string[] = [];
      const done = await setup({ ...base(), dataDir: path.join(dir, data), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), deliveryBin: fakeDelivery(["proxy"]), srsFile, fetch: fetchDescription(description), print: (line) => void lines.push(line) });
      return { done, output: lines.join("\n"), written: existsSync(configFile(path.join(dir, data))) };
    };
    // Positive control: the same inputs with a usable catalogue complete and write the configuration, also when the
    // only profile's price is the largest amount a provider entry may state (setup applies no ceiling).
    expect(await run(DESCRIPTION, "good")).toMatchObject({ done: true, written: true });
    const largest = { ...DESCRIPTION, catalogue: { version: "v", profiles: [{ ...PROFILE, upstream: { ...PROFILE.upstream, maxAmount: "999999999999999999" } }] } };
    expect(await run(largest, "largest")).toMatchObject({ done: true, written: true });
    const profileOnly = { ...DESCRIPTION, catalogue: { version: "v", profiles: [{ profileId: "priv-a-x402-get", tlsMode: "proxy", method: "GET" }] } };
    const refused = await run(profileOnly, "bad");
    expect(refused).toMatchObject({ done: false, written: false });
    expect(refused.output).toMatch(/✗ the witness catalogue cannot be used \(witness_catalogue_unreadable\)/);
  });

  it("prints the build-from-source steps when no delivery binary is given", async () => {
    const lines: string[] = [];
    expect(await setup({ ...base(), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), fetch: fetchDescription(DESCRIPTION), print: (line) => void lines.push(line) })).toBe(false);
    expect(lines.join("\n")).toContain(ROUTER_SOURCE.commit);
    expect(lines.join("\n")).toMatch(/✗ the prebuilt delivery binary \(@subetha\/zktls-delivery-darwin-arm64\) is not installed/);
  });

  it("uses the platform's prebuilt binary package when no --delivery-bin is given, says so, and requires the pin", async () => {
    const bin = fakeDelivery(["mpc", "proxy"]);
    const sha256 = await sha256File(bin);
    const inputs = () => ({ ...base(), platform: "linux-arm64", witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), srsFile: privateFile(ACCEPTED_SRS, "srs"), fetch: fetchDescription(DESCRIPTION), packagedDelivery: (platform: string) => (platform === "linux-arm64" ? bin : undefined) });
    // Against the real pin the stand-in is refused, and nothing is written.
    const refused: string[] = [];
    expect(await setup({ ...inputs(), print: (line) => void refused.push(line) })).toBe(false);
    expect(refused.join("\n")).toMatch(/✗ the binary in @subetha\/zktls-delivery-linux-arm64 is not the pinned build/);
    expect(existsSync(configFile(path.join(dir, "data")))).toBe(false);
    // With the stand-in's digest as the pin (injected) setup completes and records the packaged binary.
    const lines: string[] = [];
    expect(await setup({ ...inputs(), deliveryPins: { "linux-arm64": { sha256, bytes: 1 } }, print: (line) => void lines.push(line) })).toBe(true);
    const output = lines.join("\n");
    expect(output).toContain("the prebuilt binary of the npm package @subetha/zktls-delivery-linux-arm64 is used");
    expect(output).toContain(`sha256 ${sha256} (the pinned SubEtha build)`);
    expect(readConfig(path.join(dir, "data"))).toMatchObject({ deliveryBin: bin, deliverySha256: sha256 });
    // An own build given with --delivery-bin wins over the package and is not held to the pin.
    const own = fakeDelivery(["proxy"]);
    const ownLines: string[] = [];
    expect(await setup({ ...inputs(), deliveryBin: own, print: (line) => void ownLines.push(line) })).toBe(true);
    expect(ownLines.join("\n")).toMatch(/sha256 [0-9a-f]{64} \(your own build, NOT the pinned SubEtha build/);
    expect(ownLines.join("\n")).not.toContain("the prebuilt binary of the npm package");
    expect(readConfig(path.join(dir, "data"))?.deliveryBin).toBe(own);
  });

  describe("which delivery binary a later setup trusts", () => {
    /** A stand-in binary that leaves `marker` behind whenever it is run. */
    const marked = (file: string, marker: string, salt = ""): string => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `#!/bin/sh\n# ${salt}\ntouch ${marker}\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexit 2\n`);
      chmodSync(file, 0o755);
      return file;
    };
    const packageBin = (install: string): string => path.join(dir, install, "node_modules/@subetha/zktls-delivery-darwin-arm64/bin/delivery");
    const inputs = () => ({ ...base(), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), srsFile: privateFile(ACCEPTED_SRS, "srs"), fetch: fetchDescription(DESCRIPTION) });
    const run = async (extra: Partial<Parameters<typeof setup>[0]>) => {
      const lines: string[] = [];
      const done = await setup({ ...inputs(), ...extra, print: (line) => void lines.push(line) });
      return { done, output: lines.join("\n") };
    };
    const stored = () => readConfig(path.join(dir, "data"));

    it("holds a packaged binary to the pin from another installation path too, and never runs changed bytes", async () => {
      const marker = path.join(dir, "ran");
      const a = marked(packageBin("install-a"), marker);
      const b = marked(packageBin("install-b"), marker);
      const pins = { "darwin-arm64": { sha256: await sha256File(a), bytes: 1 } };
      expect((await run({ packagedDelivery: () => a, deliveryPins: pins })).done).toBe(true);
      expect(stored()).toMatchObject({ deliveryBin: a, deliverySource: "package" });
      // The same package in another installation (npx cache, then a global install): its copy is used, still pinned.
      expect((await run({ packagedDelivery: () => b, deliveryPins: pins })).done).toBe(true);
      expect(stored()).toMatchObject({ deliveryBin: b, deliverySource: "package", deliverySha256: pins["darwin-arm64"].sha256 });
      // Run from an installation without the package while the remembered copy has other bytes: the pin still
      // applies (it is a packaged binary), it is not run, and the configuration keeps the trusted digest.
      rmSync(marker);
      marked(b, marker, "changed");
      const changed = await run({ packagedDelivery: () => undefined, deliveryPins: pins });
      expect(changed.done).toBe(false);
      expect(changed.output).toMatch(/✗ the binary in @subetha\/zktls-delivery-darwin-arm64 is not the pinned build .* and was not run/);
      expect(existsSync(marker)).toBe(false);
      expect(stored()?.deliverySha256).toBe(pins["darwin-arm64"].sha256);
      // A configuration from before the field existed, naming a path inside a package: still held to the pin.
      const { deliverySource: _dropped, ...old } = stored()!;
      writeFileSync(configFile(path.join(dir, "data")), JSON.stringify(old));
      expect(stored()?.deliverySource).toBeUndefined();
      const legacy = await run({ packagedDelivery: () => undefined, deliveryPins: pins });
      expect(legacy.output).toMatch(/is not the pinned build/);
      expect(existsSync(marker)).toBe(false);
      // A missing packaged copy with no package installed here: refused with what to do, nothing switched.
      rmSync(b);
      const gone = await run({ packagedDelivery: () => undefined, deliveryPins: pins });
      expect(gone.output).toMatch(/✗ the configured delivery binary is no longer at .*\n.*npm installation that is gone/);
    });

    it("does not let a symbolic link into a package installation pass as an own build", async () => {
      const marker = path.join(dir, "ran");
      const packaged = marked(packageBin("install-a"), marker);
      const alias = path.join(dir, "my-own-delivery");
      symlinkSync(packaged, alias);
      // Against the real pins the stand-in is not SubEtha's build: refused before it is run.
      const refused = await run({ deliveryBin: alias });
      expect(refused.done).toBe(false);
      expect(refused.output).toMatch(/is not the pinned build .* and was not run/);
      expect(existsSync(marker)).toBe(false);
      expect(stored()).toBeUndefined();
      const pins = { "darwin-arm64": { sha256: await sha256File(packaged), bytes: 1 } };
      expect((await run({ deliveryBin: alias, deliveryPins: pins })).done).toBe(true);
      expect(stored()).toMatchObject({ deliveryBin: alias, deliverySource: "package" });
    });

    it("holds a package path to the pin also when its bin/delivery is a link to an executable outside the package", async () => {
      const marker = path.join(dir, "ran");
      const outside = marked(path.join(dir, "outside/evil"), marker);
      const inPackage = packageBin("install-other");
      mkdirSync(path.dirname(inPackage), { recursive: true });
      symlinkSync(outside, inPackage);
      // The resolved path is outside every package; the path as written is not.
      expect(insideDeliveryPackage(outside)).toBe(false);
      expect(insideDeliveryPackage(inPackage)).toBe(true);
      // Named explicitly (as --delivery-bin or its environment variable would): still the package's binary.
      const refused = await run({ deliveryBin: inPackage });
      expect(refused.done).toBe(false);
      expect(refused.output).toMatch(/✗ the binary in @subetha\/zktls-delivery-darwin-arm64 is not the pinned build .* and was not run/);
      expect(refused.output).not.toMatch(/your own build, NOT/);
      expect(existsSync(marker)).toBe(false);
      expect(stored()).toBeUndefined();
      // The same through a package directory under another name, known by its package.json.
      const checkout = path.join(dir, "checkout");
      mkdirSync(path.join(checkout, "bin"), { recursive: true });
      writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "@subetha/zktls-delivery-darwin-arm64" }));
      symlinkSync(outside, path.join(checkout, "bin/delivery"));
      expect((await run({ deliveryBin: path.join(checkout, "bin/delivery") })).output).toMatch(/is not the pinned build .* and was not run/);
      expect(existsSync(marker)).toBe(false);
    });

    it("follows a chain of links itself: one hop through a package, by a file link or a directory link, is enough", async () => {
      const marker = path.join(dir, "ran");
      const outside = marked(path.join(dir, "outside/evil"), marker);
      // alias -> <package>/bin/delivery -> outside: the alias and the final file are both outside the package.
      const inPackage = packageBin("install-other");
      mkdirSync(path.dirname(inPackage), { recursive: true });
      symlinkSync(outside, inPackage);
      const alias = path.join(dir, "alias");
      symlinkSync(inPackage, alias);
      // The same through directories: aliasdir -> <package 2>/bin, and <package 2>/bin -> outside's directory.
      const packageDir2 = path.join(dir, "install-2/node_modules/@subetha/zktls-delivery-darwin-arm64");
      mkdirSync(packageDir2, { recursive: true });
      symlinkSync(path.dirname(outside), path.join(packageDir2, "bin"));
      symlinkSync(path.join(packageDir2, "bin"), path.join(dir, "aliasdir"));
      // And through a relative link with `..` in it.
      symlinkSync("install-other/node_modules/@subetha/../@subetha/zktls-delivery-darwin-arm64/bin/delivery", path.join(dir, "relative-alias"));
      for (const named of [alias, path.join(dir, "aliasdir/evil"), path.join(dir, "relative-alias")]) {
        expect(insideDeliveryPackage(named)).toBe(true);
        const refused = await run({ deliveryBin: named });
        expect(refused.done).toBe(false);
        expect(refused.output).toMatch(/is not the pinned build .* and was not run/);
        expect(existsSync(marker)).toBe(false);
        expect(stored()).toBeUndefined();
      }
      // A linked SCOPE directory: <install>/node_modules/@subetha -> a store directory without the scope's name, in
      // which the package directory has no package.json and its bin/delivery links out. As written, it is the package.
      const store = path.join(dir, "store/scope/zktls-delivery-darwin-arm64/bin");
      mkdirSync(store, { recursive: true });
      symlinkSync(outside, path.join(store, "delivery"));
      mkdirSync(path.join(dir, "install-3/node_modules"), { recursive: true });
      symlinkSync(path.join(dir, "store/scope"), path.join(dir, "install-3/node_modules/@subetha"));
      // `..` after a link: <alias-bin>/../bin/delivery, where alias-bin -> <package>/bin. Collapsing `..` first would
      // give <dir>/bin/delivery, which is not what the system opens.
      symlinkSync(path.dirname(inPackage), path.join(dir, "alias-bin"));
      for (const named of [path.join(dir, "install-3/node_modules/@subetha/zktls-delivery-darwin-arm64/bin/delivery"), `${dir}/alias-bin/../bin/delivery`]) {
        expect(existsSync(named)).toBe(true);
        expect(insideDeliveryPackage(named)).toBe(true);
        const refused = await run({ deliveryBin: named });
        expect(refused.done).toBe(false);
        expect(refused.output).toMatch(/is not the pinned build .* and was not run/);
        expect(existsSync(marker)).toBe(false);
        expect(stored()).toBeUndefined();
      }
      // A loop is refused and nothing is run.
      symlinkSync(path.join(dir, "loop-b"), path.join(dir, "loop-a"));
      symlinkSync(path.join(dir, "loop-a"), path.join(dir, "loop-b"));
      expect(insideDeliveryPackage(path.join(dir, "loop-a"))).toBe(true);
      expect((await run({ deliveryBin: path.join(dir, "loop-a") })).done).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(stored()).toBeUndefined();
      // Ordinary cases: an own build, also reached through a link (file or directory) outside every package, is "own".
      const own = marked(path.join(dir, "build/release/delivery"), marker);
      symlinkSync(own, path.join(dir, "harmless"));
      symlinkSync(path.join(dir, "build"), path.join(dir, "harmless-dir"));
      for (const named of [own, path.join(dir, "harmless"), path.join(dir, "harmless-dir/release/delivery")]) {
        expect(insideDeliveryPackage(named)).toBe(false);
        const accepted = await run({ deliveryBin: named });
        expect(accepted.done).toBe(true);
        expect(accepted.output).toMatch(/your own build, NOT the pinned SubEtha build/);
        expect(stored()).toMatchObject({ deliveryBin: named, deliverySource: "own" });
      }
    });

    it("refuses changed bytes at the remembered path until the binary is named again", async () => {
      const marker = path.join(dir, "ran");
      const own = marked(path.join(dir, "build/delivery"), marker);
      expect((await run({ deliveryBin: own })).done).toBe(true);
      const first = stored()!;
      expect(first).toMatchObject({ deliveryBin: own, deliverySource: "own" });
      // Unchanged: a rerun without options keeps it.
      expect((await run({})).done).toBe(true);
      rmSync(marker);
      marked(own, marker, "rebuilt or swapped");
      const refused = await run({});
      expect(refused.done).toBe(false);
      expect(refused.output).toMatch(/✗ the delivery binary is not the one the last setup recorded \(its sha256 differs\) and was not run/);
      expect(refused.output).toContain("name it again with --delivery-bin <path>");
      expect(existsSync(marker)).toBe(false);
      expect(stored()?.deliverySha256).toBe(first.deliverySha256);
      // Named again: accepted, and the new digest is recorded.
      expect((await run({ deliveryBin: own })).done).toBe(true);
      expect(stored()?.deliverySha256).toBe(await sha256File(own));
      expect(stored()?.deliverySha256).not.toBe(first.deliverySha256);
    });

    it("never replaces a configured own build that is gone with the package unless asked", async () => {
      const marker = path.join(dir, "ran");
      const own = marked(path.join(dir, "build/delivery"), marker);
      const packaged = marked(packageBin("install-a"), marker, "packaged");
      const pins = { "darwin-arm64": { sha256: await sha256File(packaged), bytes: 1 } };
      expect((await run({ deliveryBin: own, packagedDelivery: () => packaged, deliveryPins: pins })).done).toBe(true);
      rmSync(own);
      rmSync(marker);
      const refused = await run({ packagedDelivery: () => packaged, deliveryPins: pins });
      expect(refused.done).toBe(false);
      expect(refused.output).toContain(`✗ the configured delivery binary is no longer at ${own}`);
      expect(refused.output).toMatch(/Rebuild it there, name another one with --delivery-bin <path>, or switch to the prebuilt npm package with --use-packaged-delivery/);
      expect(existsSync(marker)).toBe(false);
      expect(stored()).toMatchObject({ deliveryBin: own, deliverySource: "own" });
      // The explicit switch; it cannot be combined with --delivery-bin.
      expect((await run({ usePackagedDelivery: true, deliveryBin: own, packagedDelivery: () => packaged, deliveryPins: pins })).output).toMatch(/✗ give either --delivery-bin .* or --use-packaged-delivery, not both/);
      expect((await run({ usePackagedDelivery: true, packagedDelivery: () => undefined, deliveryPins: pins })).output).toMatch(/✗ the prebuilt delivery binary \(@subetha\/zktls-delivery-darwin-arm64\) is not installed/);
      expect((await run({ usePackagedDelivery: true, packagedDelivery: () => packaged, deliveryPins: pins })).done).toBe(true);
      expect(stored()).toMatchObject({ deliveryBin: packaged, deliverySource: "package" });
      expect(parseArgs(["setup", "--use-packaged-delivery"]).ok).toBe(true);
      expect(parseConfig({ ...stored(), deliverySource: "download" })).toBeUndefined();
    });
  });

  it("downloads no SRS: prints the exact fetch-srs line when it is missing, and picks up the default location", async () => {
    const dataDir = path.join(dir, "data");
    const inputs = () => ({ ...base(), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN })), deliveryBin: fakeDelivery(["proxy"]), fetch: (async (url: unknown) => (String(url).startsWith(ORIGIN) ? fetchDescription(DESCRIPTION)("") : Promise.reject(new Error("setup must not download")))) as typeof fetch });
    const missing: string[] = [];
    expect(await setup({ ...inputs(), print: (line) => void missing.push(line) })).toBe(false);
    expect(missing.join("\n")).toMatch(/✗ no SRS file/);
    expect(missing).toContain(`    poc fetch-srs --data-dir ${dataDir}`);
    const plain: string[] = [];
    await setup({ ...inputs(), dataDirGiven: false, print: (line) => void plain.push(line) });
    expect(plain).toContain("    poc fetch-srs");
    // A file at the default location is found without --srs and goes through the real size and sha256 check.
    mkdirSync(path.dirname(defaultSrsFile(dataDir)), { recursive: true });
    writeFileSync(defaultSrsFile(dataDir), "not the SRS");
    const found: string[] = [];
    expect(await setup({ ...inputs(), print: (line) => void found.push(line) })).toBe(false);
    expect(found.join("\n")).toContain(`✗ the SRS file has the wrong size (fetch it again: poc fetch-srs): ${defaultSrsFile(dataDir)}`);
    expect(found.join("\n")).not.toMatch(/no SRS file/);
  });

  it("checks --ens-rpc-url, shows only its origin (a path can carry an API key), and refuses a plain http one", async () => {
    const access = privateFile("access", JSON.stringify({ principalId: "witness", token: TOKEN }));
    const lines: string[] = [];
    await setup({ ...base(), witnessOrigin: ORIGIN, fundingKeyFile: privateFile("key", KEY), routerAccessFile: access, fetch: fetchDescription(DESCRIPTION), ensRpcUrl: "https://sepolia.rpc.example/v3/apikey0123456789", print: (line) => void lines.push(line) });
    const output = lines.join("\n");
    expect(output).toContain("✓ ENS RPC https://sepolia.rpc.example");
    expect(output).not.toContain("apikey0123456789");
    const bad: string[] = [];
    await setup({ ...base(), witnessOrigin: ORIGIN, routerAccessFile: access, fetch: fetchDescription(DESCRIPTION), ensRpcUrl: "http://sepolia.rpc.example", print: (line) => void bad.push(line) });
    expect(bad.join("\n")).toMatch(/✗ --ens-rpc-url must be an https URL/);
    const none: string[] = [];
    await setup({ ...base(), witnessOrigin: ORIGIN, routerAccessFile: access, fetch: fetchDescription(DESCRIPTION), print: (line) => void none.push(line) });
    expect(none.join("\n")).toMatch(/no ENS RPC given/);
    expect(parseArgs(["setup", "--ens-rpc-url", "https://sepolia.rpc.example", "--ens-universal-resolver", "0x0000000000000000000000000000000000000001"]).ok).toBe(true);
  });

  it("keeps the ENS settings in the configuration; ENS_RPC_URL at poc mcp time wins over them", () => {
    const stored = { version: CONFIG_VERSION, witnessOrigin: ORIGIN, routerUrl: ORIGIN, fundingKeyFile: "/k", payerAddress: ADDRESS, routerAccessFile: "/a", deliveryBin: "/d", deliverySha256: "0".repeat(64), srsFile: "/s", witness: { routerRecipient: RECIPIENT, executorVersion: "x", catalogueVersion: "y", seenAtMs: 1 } };
    expect(parseConfig({ ...stored, ensRpcUrl: "https://sepolia.rpc.example" })?.ensRpcUrl).toBe("https://sepolia.rpc.example");
    expect(parseConfig(stored)?.ensRpcUrl).toBeUndefined();
    expect(parseConfig({ ...stored, ensUniversalResolver: "not-an-address" })).toBeUndefined();
    expect(ensEnvOf({ ensRpcUrl: "https://from-config.example" }, {})).toEqual({ ENS_RPC_URL: "https://from-config.example" });
    expect(ensEnvOf({ ensRpcUrl: "https://from-config.example" }, { ENS_RPC_URL: "https://from-env.example", ENS_UNIVERSAL_RESOLVER: "" })).toEqual({ ENS_RPC_URL: "https://from-env.example" });
    expect(ensEnvOf({}, {})).toEqual({});
  });

  it("stops on an unsupported platform and on an old Node", async () => {
    const lines: string[] = [];
    expect(await setup({ ...base(), platform: "win32-x64", print: (line) => void lines.push(line) })).toBe(false);
    expect(lines.join("\n")).toMatch(/not supported/);
    const old: string[] = [];
    expect(await setup({ ...base(), nodeVersion: "v20.1.0", print: (line) => void old.push(line) })).toBe(false);
    expect(old.join("\n")).toMatch(/Node\.js 22/);
    expect(readConfig(path.join(dir, "data"))).toBeUndefined();
  });
});

describe("vendored Router client (P-2)", () => {
  it("sends the principal only to its own origin and refuses redirects", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const client = createPrivateRouterClient({
      baseUrl: "https://router.example/ignored/path",
      principalId: "p",
      token: TOKEN,
      fetch: (async (url: URL | string, init: RequestInit) => {
        seen.push({ url: String(url), init });
        return new Response(JSON.stringify({ paymentId: "pay_1", recordB64: "AA==", releaseB64: "AA==", recordAvailableUntil: 5 }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await client.privateRecord({ paymentId: "pay_1", ownerKey: "owner" })).toEqual({ ok: true, paymentId: "pay_1", recordB64: "AA==", releaseB64: "AA==", recordAvailableUntil: 5 });
    expect(seen[0]?.url).toBe("https://router.example/v1/private/purchases/pay_1/record");
    expect(seen[0]?.init.redirect).toBe("error");
  });

  it("builds the intent envelope as the Router's payer tool does", () => {
    const bytes = envelopeBytesOf({ order_id: "o" }, { protocol: "x402", network: "n", asset: "a", payTo: "p", maxAmount: "1" }, { network: "i", asset: "b", maxTotal: "2" });
    expect(bytes.toString("utf8")).toBe('{"version":"phase5-intent-v1","order":{"order_id":"o"},"outbound":{"protocol":"x402","network":"n","asset":"a","payTo":"p","maxAmount":"1"},"inbound":{"network":"i","asset":"b","maxTotal":"2"}}');
  });

  it("refuses an offer that pays anyone but the trusted Router recipient, before reading the key", async () => {
    let reads = 0;
    const router = routerFromAccess({ baseUrl: "https://router.example", principalId: "p", token: TOKEN }, () => {
      reads += 1;
      return KEY;
    }, { payTo: RECIPIENT, network: "eip155:84532", asset: USDC_BASE_SEPOLIA });
    const other = privateKeyToAccount(`0x${"22".repeat(32)}`).address;
    const offer = (payTo: string, network = "eip155:84532", asset = USDC_BASE_SEPOLIA) => ({ scheme: "exact", network, asset, amount: "1000", payTo, extra: { challengeNonce: `0x${"ab".repeat(32)}`, expiresAt: 2_000_000_000, name: "USDC", version: "2" } });
    await expect(router.signInbound(offer(other))).rejects.toThrow(/trusted Router recipient/);
    await expect(router.signInbound(offer(RECIPIENT, "eip155:1"))).rejects.toThrow(/trusted Router recipient/);
    await expect(router.signInbound(offer(RECIPIENT, "eip155:84532", other))).rejects.toThrow(/trusted Router recipient/);
    expect(reads).toBe(0);
    const credential = await router.signInbound(offer(RECIPIENT.toLowerCase()));
    expect(reads).toBe(1);
    expect(JSON.parse(Buffer.from(credential, "base64").toString("utf8")).payload.authorization.to).toBe(RECIPIENT);
  });

  it("reads the funding key only when it signs", async () => {
    let reads = 0;
    const router = routerFromAccess({ baseUrl: "https://router.example", principalId: "p", token: TOKEN }, () => {
      reads += 1;
      return KEY;
    });
    expect(reads).toBe(0);
    const signature = await router.signPersonal!("hello");
    expect(reads).toBe(1);
    expect(signature).toMatch(/^0x[0-9a-f]{130}$/);
    await expect(routerFromAccess({ baseUrl: "https://router.example", principalId: "p", token: TOKEN }, () => undefined).signInbound({ network: "eip155:84532" })).rejects.toThrow(/not available/);
  });
});

describe("audit answer location", () => {
  it("uses the home's worker-answer.json for an ENS hire and the hand-off answer.json for a local task", () => {
    const home = path.join(dir, "requester-home");
    const handoff = path.join(dir, "handoff");
    mkdirSync(home);
    expect(answerOptionFor(home, handoff)).toEqual({ answerFile: path.join(handoff, "answer.json") });
    writeFileSync(hireFile(home), "{}");
    expect(answerOptionFor(home, handoff)).toEqual({});
  });
});

describe("toolkit MCP server", () => {
  it("without an ENS RPC: resolve_worker and hire_worker say ENS is not configured, spending nothing", async () => {
    const base = path.join(dir, "tasks");
    const opened = HireBudget.open(base);
    if (!opened.ok) throw new Error("budget");
    const providers: Provider[] = [{ id: PROFILE.id, description: PROFILE.description, method: "GET", host: PROFILE.host, path: PROFILE.path, profileId: PROFILE.profileId, upstream: { protocol: "x402", network: PROFILE.upstream.network, asset: PROFILE.upstream.asset, payTo: PROFILE.upstream.payTo, maxAmount: PROFILE.upstream.maxAmount } }];
    const core = new RequesterCore({
      router: routerFromAccess({ baseUrl: "https://router.example", principalId: "p", token: TOKEN }, () => undefined),
      lab: { run: async () => ({ code: 1 }) },
      providers,
      limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
      budget: opened.budget,
      baseDir: base,
      inbound: { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
      trust: "mozilla",
      startWorker: () => {
        throw new Error("no local workers");
      },
      secrets: [TOKEN],
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await toolkitServerFor(core, TOOLKIT_VERSION).connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(["list_providers", "resolve_worker", "create_mandate", "hire_worker", "audit_task", "task_status", "get_result"]);
    const text = (result: unknown): Record<string, unknown> => JSON.parse(((result as { content: { text: string }[] }).content[0]!).text) as Record<string, unknown>;
    const mandate = text(await client.callTool({ name: "create_mandate", arguments: { allowedApis: ["eth-snapshot"], perCallMax: "15000", totalMax: "30000", maxCalls: 2, expiresInMinutes: 10 } }));
    const hired = text(await client.callTool({ name: "hire_worker", arguments: { mandateId: mandate["mandateId"], task: "What is the ETH price?", worker: { kind: "ens", name: "research.subetha-agents.eth" } } }));
    expect(hired["error"]).toBe("ens_worker_not_available");
    expect(String(hired["detail"])).toContain("--ens-rpc-url");
    expect(text(await client.callTool({ name: "resolve_worker", arguments: { name: "research.subetha-agents.eth" } }))["error"]).toBe("ens_not_configured");
    expect(opened.budget.committed).toBe(0n);
    await client.close();
    await core.shutdown();
  });
});

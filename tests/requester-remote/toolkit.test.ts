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
import { buildSteps, checkDeliveryBinary, platformRefusal, sha256File, trustedLab } from "../../packages/toolkit/src/delivery.js";
import { PINNED_DELIVERY_BUILDS, ROUTER_SOURCE, TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { setup } from "../../packages/toolkit/src/setup.js";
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
    const noPin = await checkDeliveryBinary(fakeDelivery(["proxy"]), { platform: "linux-arm64", requirePinned: true });
    expect(noPin.ok ? "" : noPin.reason).toMatch(/no pinned build/);
    expect((await checkDeliveryBinary("relative/delivery", { platform: "darwin-arm64", requirePinned: false })).ok).toBe(false);
    expect(PINNED_DELIVERY_BUILDS["darwin-arm64"]?.sha256).toMatch(/^[0-9a-f]{64}$/);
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
  const base = () => ({ dataDir: path.join(dir, "data"), dataDirGiven: true, requirePinned: false, platform: "darwin-arm64", nodeVersion: "v22.12.0", now: () => 1_000 });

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

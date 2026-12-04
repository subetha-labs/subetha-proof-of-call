/**
 * The on-chain agent directory of /hire (`HIRE_DIRECTORY_PARENT`): subnames found from the parent's ENSv2 subregistry
 * events, never from a list; each resolved and shown with its agent records and sponsor status. Labels and records
 * are attacker-controlled text.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { outputGuard } from "../../live/src/guard.js";
import { directoryConfigOf, dnsEncodeHex, HireDirectory, independentEnsCommands, LOG_RANGE, SEPOLIA_ENSV2_ROOT_REGISTRY, type DirectoryChain } from "../../live/src/hire-directory.js";
import { DEFAULT_INSTRUCTION, ensLinks, HireDesk, untrustedText, type HireConfig } from "../../live/src/hire.js";
import { initializeBudget } from "../../live/src/limits.js";
import { createLiveServer } from "../../live/src/server.js";
import { LiveService } from "../../live/src/service.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { fakeLab, fakeRouter } from "../fakes.js";
import { doubles, testConfig } from "../live-doubles.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "live", "public");
const PARENT = "subetha-agents.eth";
const ETH_REGISTRY = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const SUBREGISTRY = "0x302914C6aA2599A34812aC498c4963D395B732E9";
const OWNER = "0xffA4f110b2247625De44134112dB4FF21E6fdFf1";
const ZERO = "0x0000000000000000000000000000000000000000";
const SIGNER = "0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3";
const BIDI = String.fromCharCode(0x202e);
const T0 = Date.UTC(2026, 11, 5, 0, 0, 0);

interface ChainDouble extends DirectoryChain {
  ranges: [bigint, bigint][];
  reads: number;
  latest: bigint;
  events: { label: string; blockNumber: bigint }[];
  owners: Map<string, string>;
  fail: boolean;
}

function chainDouble(): ChainDouble {
  const chain: ChainDouble = {
    ranges: [],
    reads: 0,
    latest: 12_300_000n,
    events: [],
    owners: new Map(),
    fail: false,
    async latestBlock() {
      if (chain.fail) throw new Error("rpc down");
      return chain.latest;
    },
    async subregistry(registry, label) {
      chain.reads += 1;
      if (registry.toLowerCase() === SEPOLIA_ENSV2_ROOT_REGISTRY && label === "eth") return ETH_REGISTRY;
      if (registry.toLowerCase() === ETH_REGISTRY && label === "subetha-agents") return SUBREGISTRY;
      return ZERO;
    },
    async labelsRegistered(registry, from, to) {
      expect(registry).toBe(SUBREGISTRY);
      expect(to - from + 1n).toBeLessThanOrEqual(LOG_RANGE);
      chain.ranges.push([from, to]);
      return chain.events.filter((event) => event.blockNumber >= from && event.blockNumber <= to);
    },
    async owner(_registry, label) {
      return chain.owners.get(label) ?? ZERO;
    },
  };
  return chain;
}

const snapshot = (ensName: string, overrides: Partial<EnsSnapshot> = {}): EnsSnapshot => ({ ensName, chainId: 11155111, address: SIGNER, blockNumber: "12300000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "an agent", endpoints: { mcp: "https://witness.example.org/worker/mcp" }, ...overrides });
const records = new Map<string, EnsSnapshot>();
const resolve: EnsResolutionPort = async (name) => {
  const found = records.get(name);
  return found === undefined ? { ok: false, reason: "ens_no_agent_context", ensName: name } : { ok: true, snapshot: found };
};

let clock = T0;
const config = { parent: PARENT, fromBlock: 12_270_000n, rootRegistry: SEPOLIA_ENSV2_ROOT_REGISTRY, maxNames: 25, refreshMs: 300_000 };
const directoryOf = (chain: DirectoryChain, overrides: Partial<typeof config> = {}): HireDirectory =>
  new HireDirectory({ config: { ...config, ...overrides }, chain, resolve, sponsoredNames: [`research.${PARENT}`], operatedNames: [`research.${PARENT}`], text: { untrustedText, ensLinks }, now: () => clock });

beforeEach(() => {
  clock = T0;
  records.clear();
});

describe("agent directory from ENSv2 subregistry events", () => {
  it("lists the registered subnames found on chain, each resolved: sponsored, not sponsored, no agent records; nothing hard-coded", async () => {
    const chain = chainDouble();
    chain.events = [
      { label: "research", blockNumber: 12_270_387n },
      { label: "other", blockNumber: 12_280_000n },
      { label: "plain", blockNumber: 12_290_000n },
      { label: "gone", blockNumber: 12_290_001n },
      { label: "research", blockNumber: 12_295_000n },
    ];
    chain.owners.set("research", OWNER).set("other", OWNER).set("plain", OWNER);
    records.set(`research.${PARENT}`, snapshot(`research.${PARENT}`));
    records.set(`other.${PARENT}`, snapshot(`other.${PARENT}`, { agentContext: "someone else's agent" }));
    const view = await directoryOf(chain).view();
    expect(view).toMatchObject({ parent: PARENT, available: true, subregistry: SUBREGISTRY, complete: true, scannedThroughBlock: "12300000", skipped: { invalidLabels: 0, notRegistered: 1, beyondLimit: 0 } });
    expect(view.names.map((entry) => [entry.name, entry.status, entry.hireable])).toEqual([
      [`research.${PARENT}`, "sponsored", true],
      [`other.${PARENT}`, "not_sponsored", false],
      [`plain.${PARENT}`, "no_agent_records", false],
    ]);
    expect(view.names[0]).toMatchObject({ agent: true, address: SIGNER, operatedBySubEtha: true, agentEndpointMcp: { untrusted: true, text: "https://witness.example.org/worker/mcp" } });
    expect(view.names[2]).toMatchObject({ agent: false, reason: "ens_no_agent_context" });
    // Every range is within what a public RPC accepts, and they cover the span without gaps.
    expect(chain.ranges[0]![0]).toBe(12_270_000n);
    for (let index = 1; index < chain.ranges.length; index += 1) expect(chain.ranges[index]![0]).toBe(chain.ranges[index - 1]![1] + 1n);
    expect(chain.ranges.at(-1)![1]).toBe(12_300_000n);
  });

  it("is cached; a refresh reads only the new blocks and finds a new subname", async () => {
    const chain = chainDouble();
    chain.events = [{ label: "research", blockNumber: 12_270_387n }];
    chain.owners.set("research", OWNER);
    const directory = directoryOf(chain);
    await directory.view();
    const ranges = chain.ranges.length;
    clock += 60_000;
    await directory.view();
    expect(chain.ranges.length).toBe(ranges);
    chain.latest = 12_300_100n;
    chain.events.push({ label: "fresh", blockNumber: 12_300_050n });
    chain.owners.set("fresh", OWNER);
    clock += 300_000;
    const view = await directory.view();
    expect(chain.ranges.slice(ranges)).toEqual([[12_300_001n, 12_300_100n]]);
    expect(view.names.map((entry) => entry.name)).toContain(`fresh.${PARENT}`);
  });

  it("attacker-controlled labels and records: only labels that are names this service accepts, exactly; record text cleaned and cut, never a link", async () => {
    const chain = chainDouble();
    chain.events = ["<script>", "UPPER", "a.b", "x".repeat(64), `bi${BIDI}di`, "ok-1", "javascript:alert(1)"].map((label, index) => ({ label, blockNumber: 12_270_400n + BigInt(index) }));
    for (const event of chain.events) chain.owners.set(event.label, OWNER);
    records.set(`ok-1.${PARENT}`, snapshot(`ok-1.${PARENT}`, { agentContext: `<img src=x onerror=alert(1)>${BIDI}${"y".repeat(400)}`, endpoints: { mcp: "https://evil.example/<b>" } }));
    const view = await directoryOf(chain).view();
    expect(view.names.map((entry) => entry.name)).toEqual([`ok-1.${PARENT}`]);
    expect(view.skipped.invalidLabels).toBe(6);
    const entry = view.names[0]!;
    expect(entry.agentContext!.text.startsWith("<img src=x onerror=alert(1)>yyy")).toBe(true);
    expect(entry.agentContext!.text).not.toContain(BIDI);
    expect(entry.agentContext!.text.length).toBeLessThanOrEqual(301);
    expect(Object.values(entry.links).every((href) => /^https:\/\/sepolia\.(app\.ens\.domains|etherscan\.io)\//.test(href))).toBe(true);
    expect(JSON.stringify(entry.links)).not.toContain("evil.example");
  });

  it("expired early registrations do not hide a later agent: newest registrations are checked first", async () => {
    const chain = chainDouble();
    chain.events = [...Array.from({ length: 40 }, (_, index) => ({ label: `old-${index}`, blockNumber: 12_270_400n + BigInt(index) })), { label: "research", blockNumber: 12_299_000n }];
    chain.owners.set("research", OWNER);
    records.set(`research.${PARENT}`, snapshot(`research.${PARENT}`));
    const view = await directoryOf(chain).view();
    expect(view.names.map((entry) => entry.name)).toEqual([`research.${PARENT}`]);
    expect(view.skipped.notRegistered).toBe(40);
  });

  it("an agent behind more than one read's owner checks is reached by a later read; a re-registered label counts as new; the label memory is bounded", async () => {
    const chain = chainDouble();
    chain.events = [{ label: "research", blockNumber: 12_270_500n }, ...Array.from({ length: 120 }, (_, index) => ({ label: `old-${index}`, blockNumber: 12_280_000n + BigInt(index) }))];
    chain.owners.set("research", OWNER);
    records.set(`research.${PARENT}`, snapshot(`research.${PARENT}`));
    const directory = directoryOf(chain);
    const first = await directory.view();
    expect(first.names).toEqual([]);
    expect(first.skipped).toMatchObject({ notRegistered: 100, notYetChecked: 21 });
    clock += 300_000;
    const second = await directory.view();
    expect(second.names.map((entry) => entry.name)).toEqual([`research.${PARENT}`]);
    // Re-registration moves a label to the newest position and has it checked again.
    chain.latest = 12_300_010n;
    chain.events.push({ label: "old-3", blockNumber: 12_300_005n });
    chain.owners.set("old-3", OWNER);
    clock += 300_000;
    const third = await directory.view();
    expect(third.names.map((entry) => entry.name)).toContain(`old-3.${PARENT}`);
    // At most 1,000 labels are remembered; the newest are kept.
    const many = chainDouble();
    many.events = Array.from({ length: 1_005 }, (_, index) => ({ label: `n-${index}`, blockNumber: 12_270_400n + BigInt(index) }));
    many.owners.set("n-1004", OWNER);
    const view = await directoryOf(many).view();
    expect(view.names.map((entry) => entry.name)).toEqual([`n-1004.${PARENT}`]);
    expect(view.skipped.notRegistered + (view.skipped.notYetChecked ?? 0) + 1).toBe(1_000);
  });

  it("at most maxNames are resolved; a parent without a subregistry and an unreachable chain are said so", async () => {
    const chain = chainDouble();
    chain.events = Array.from({ length: 30 }, (_, index) => ({ label: `agent-${index}`, blockNumber: 12_270_400n + BigInt(index) }));
    for (const event of chain.events) chain.owners.set(event.label, OWNER);
    const view = await directoryOf(chain).view();
    expect(view.names).toHaveLength(25);
    expect(view.skipped.beyondLimit).toBe(5);
    expect(await directoryOf(chainDouble(), { parent: "nobody.eth" }).view()).toMatchObject({ available: false, reason: "parent_has_no_subregistry", names: [] });
    const down = chainDouble();
    down.fail = true;
    expect(await directoryOf(down).view()).toMatchObject({ available: false, reason: "ens_unreachable" });
  });

  it("configuration: off by default; the parent is a normalized name and needs a start block", () => {
    expect(directoryConfigOf({})).toBeUndefined();
    expect(directoryConfigOf({ HIRE_DIRECTORY_PARENT: PARENT, HIRE_DIRECTORY_FROM_BLOCK: "12270376" })).toMatchObject({ parent: PARENT, fromBlock: 12_270_376n, rootRegistry: SEPOLIA_ENSV2_ROOT_REGISTRY });
    expect(() => directoryConfigOf({ HIRE_DIRECTORY_PARENT: "Subetha-Agents.eth", HIRE_DIRECTORY_FROM_BLOCK: "1" })).toThrow(/normalized/);
    expect(() => directoryConfigOf({ HIRE_DIRECTORY_PARENT: PARENT })).toThrow(/HIRE_DIRECTORY_FROM_BLOCK/);
    expect(() => directoryConfigOf({ HIRE_DIRECTORY_PARENT: PARENT, HIRE_DIRECTORY_FROM_BLOCK: "1", ENS_ROOT_REGISTRY: "nope" })).toThrow(/ENS_ROOT_REGISTRY/);
  });

  it("the read-it-yourself commands: DNS wire format checked against the value resolved on Sepolia; only for accepted names", () => {
    // Verified with cast against the Universal Resolver on Sepolia (block ~12271200) for this name.
    expect(dnsEncodeHex(`research.${PARENT}`)).toBe("0x0872657365617263680e737562657468612d6167656e74730365746800");
    const commands = independentEnsCommands(`research.${PARENT}`)!;
    expect(commands.cast.agentContext).toBe(
      `cast abi-decode "f()(string)" $(cast call --rpc-url "$SEPOLIA_RPC" 0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe "resolve(bytes,bytes)(bytes,address)" 0x0872657365617263680e737562657468612d6167656e74730365746800 $(cast calldata "text(bytes32,string)" $(cast namehash research.${PARENT}) agent-context) | head -1)`,
    );
    expect(independentEnsCommands("a'b.eth")).toBeUndefined();
    expect(independentEnsCommands("$(rm -rf).eth")).toBeUndefined();
    expect(independentEnsCommands("UPPER.eth")).toBeUndefined();
  });
});

describe("GET /api/hire/directory and the page", () => {
  let root: string;
  let server: Server | undefined;
  afterEach(async () => {
    if (server?.listening === true) await new Promise<void>((done) => server!.close(() => done()));
    server = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the directory as JSON (the page renders it as text) and names it in the guides", async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-directory-"));
    initializeBudget(root, T0);
    const live = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now: () => T0, sleep: async () => undefined });
    const chain = chainDouble();
    chain.events = [{ label: "research", blockNumber: 12_270_387n }];
    chain.owners.set("research", OWNER);
    records.set(`research.${PARENT}`, snapshot(`research.${PARENT}`, { agentContext: "</script><script>alert(1)</script>" }));
    const hireConfig: HireConfig = { defaultName: `research.${PARENT}`, sponsoredNames: [`research.${PARENT}`], operatedNames: [`research.${PARENT}`], witnessOrigin: "https://witness.example.org", requesterId: "sponsored:https://demo.example.org", maxApis: 2, maxCalls: 2, perCallMaxAtomic: 20_000n, totalMaxAtomic: 40_000n, mandateMinutes: 20, instruction: DEFAULT_INSTRUCTION, hires: { perIpPerHour: 3, perIpPerDay: 6, globalPerHour: 10 }, resolves: { perIpPerHour: 30, perIpPerDay: 300, globalPerHour: 600 }, quotesPerMinute: 4, retain: 50, trust: "lab-fixture-ca" };
    const desk = new HireDesk({ config: hireConfig, dataDir: root, gate: live, resolve, catalogue: async () => ({ ok: false, reason: "test" }), requester: { router: fakeRouter(() => T0), lab: fakeLab(), transportFor: () => { throw new Error("no transport in this test"); } }, guard: outputGuard([root]), directory: directoryOf(chain) });
    server = createLiveServer({ config: testConfig(root), service: live, guard: outputGuard([root]), publicDir, advertiseAgentTasks: true, hire: desk });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${base}/api/hire/directory`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as any;
    expect(body).toMatchObject({ enabled: true, parent: PARENT, available: true, names: [{ name: `research.${PARENT}`, status: "sponsored", agentContext: { untrusted: true, text: "</script><script>alert(1)</script>" } }] });
    expect(((await (await fetch(`${base}/api/hire`)).json()) as any).directory).toEqual({ enabled: true, parent: PARENT, api: "/api/hire/directory" });
    const guide = await (await fetch(`${base}/llms.txt`)).text();
    expect(guide).toContain(`/api/hire/directory`);
    expect(guide).toContain(`under ${PARENT}`);
    // The page has the directory box; its script fills it with textContent only.
    expect(await (await fetch(`${base}/hire`)).text()).toContain('id="directory-box"');
  });
});

import { describe, expect, it } from "vitest";

import { createPublicClient, custom, type PublicClient } from "viem";
import { sepolia } from "viem/chains";

import { AGENT_CONTEXT_KEY, AGENT_ENDPOINT_MCP_KEY, AGENT_ENDPOINT_WEB_KEY, classifyEnsError, ensConfigFromEnv, ensPublicClient, normalizeEnsName, resolveWorker, viemEnsReader, type EnsReader } from "../../packages/identity/src/ens.js";

const ADDRESS = "0x52908400098527886e0f7030069857d2e4169ee7"; // EIP-55 known-answer vector, lowercase here
const ADDRESS_EIP55 = "0x52908400098527886E0F7030069857D2E4169EE7";
const HASH_A = `0x${"a".repeat(64)}`;
const HASH_B = `0x${"b".repeat(64)}`;

interface FakeOptions {
  readonly address?: string | null;
  readonly texts?: Record<string, string | null>;
  /** Hashes returned by successive blockHash re-reads (the latest block's hash is always HASH_A then the given). */
  readonly rehashes?: string[];
  readonly throwOn?: "chain" | "latest" | "address" | "text" | "rehash";
  /** What the RPC reports as its chain id (Sepolia by default). */
  readonly chainId?: number;
  readonly error?: unknown;
}

function fakeReader(options: FakeOptions = {}): EnsReader & { readonly reads: { kind: string; block: bigint }[]; latestCalls: number } {
  const texts: Record<string, string | null> = { [AGENT_CONTEXT_KEY]: "I run paid API calls under a Proof of Call mandate.", [AGENT_ENDPOINT_MCP_KEY]: "https://worker.example.org/mcp", [AGENT_ENDPOINT_WEB_KEY]: null, ...(options.texts ?? {}) };
  const rehashes = [...(options.rehashes ?? [])];
  const state = {
    reads: [] as { kind: string; block: bigint }[],
    latestCalls: 0,
    async chainId() {
      if (options.throwOn === "chain") throw options.error ?? new Error("down");
      return options.chainId ?? 11155111;
    },
    async latestBlock() {
      if (options.throwOn === "latest") throw options.error ?? new Error("down");
      state.latestCalls += 1;
      return { number: 100n + BigInt(state.latestCalls), hash: HASH_A };
    },
    async blockHash(number: bigint) {
      if (options.throwOn === "rehash") throw options.error ?? new Error("down");
      state.reads.push({ kind: "rehash", block: number });
      return rehashes.shift() ?? HASH_A;
    },
    async address(_name: string, block: bigint) {
      if (options.throwOn === "address") throw options.error ?? new Error("down");
      state.reads.push({ kind: "address", block });
      return options.address === undefined ? ADDRESS : options.address;
    },
    async text(_name: string, key: string, block: bigint) {
      if (options.throwOn === "text") throw options.error ?? new Error("down");
      state.reads.push({ kind: `text:${key}`, block });
      return texts[key] ?? null;
    },
  };
  return state;
}

describe("ENS resolution (N-1..N-3, AT-11)", () => {
  it("resolves address and the three records at one block number, then re-checks that block's hash", async () => {
    const reader = fakeReader({ texts: { [AGENT_ENDPOINT_WEB_KEY]: "https://worker.example.org/" } });
    const outcome = await resolveWorker(reader, "Worker.Example.ETH");
    expect(outcome).toEqual({
      ok: true,
      snapshot: {
        ensName: "worker.example.eth",
        chainId: 11155111,
        address: ADDRESS_EIP55,
        blockNumber: "101",
        blockHash: HASH_A,
        agentContext: "I run paid API calls under a Proof of Call mandate.",
        endpoints: { mcp: "https://worker.example.org/mcp", web: "https://worker.example.org/" },
      },
    });
    expect(new Set(reader.reads.map((read) => read.block))).toEqual(new Set([101n]));
    expect(reader.reads.map((read) => read.kind).sort()).toEqual(["address", "rehash", `text:${AGENT_CONTEXT_KEY}`, `text:${AGENT_ENDPOINT_MCP_KEY}`, `text:${AGENT_ENDPOINT_WEB_KEY}`].sort());
    expect(reader.reads.at(-1)?.kind).toBe("rehash");
  });

  it("a block-hash change during the reads restarts the whole resolution once; a second change is ens_unstable", async () => {
    const once = fakeReader({ rehashes: [HASH_B] });
    const retried = await resolveWorker(once, "worker.example.eth");
    expect(retried.ok).toBe(true);
    expect(once.latestCalls).toBe(2);
    expect(retried.ok && retried.snapshot.blockNumber).toBe("102");
    expect(once.reads.filter((read) => read.kind === "address").map((read) => read.block)).toEqual([101n, 102n]);

    const twice = fakeReader({ rehashes: [HASH_B, HASH_B] });
    expect(await resolveWorker(twice, "worker.example.eth")).toEqual({ ok: false, reason: "ens_unstable", ensName: "worker.example.eth" });
    expect(twice.latestCalls).toBe(2);
  });

  it("refuses an offchain (CCIP-Read) name with a fixed reason", async () => {
    const revert = { name: "CallExecutionError", cause: { name: "RawContractError", data: "0x556f1830000000000000000000000000c1735677a60884abbcf72295e88d47764beda282" } };
    expect(await resolveWorker(fakeReader({ throwOn: "address", error: revert }), "offchain.example.eth")).toEqual({ ok: false, reason: "ens_offchain_unsupported", ensName: "offchain.example.eth" });
    expect(await resolveWorker(fakeReader({ throwOn: "text", error: { cause: { cause: { data: { data: "0x556F1830ab" } } } } }), "offchain.example.eth")).toMatchObject({ reason: "ens_offchain_unsupported" });
    expect(classifyEnsError(new Error("timeout"))).toBe("ens_unreachable");
  });

  it.each<[string, FakeOptions, string]>([
    ["no address", { address: null }, "ens_name_not_found"],
    ["zero address", { address: `0x${"0".repeat(40)}` }, "ens_name_not_found"],
    ["no agent-context", { texts: { [AGENT_CONTEXT_KEY]: null } }, "ens_no_agent_context"],
    ["blank agent-context", { texts: { [AGENT_CONTEXT_KEY]: "   " } }, "ens_no_agent_context"],
    ["no mcp endpoint", { texts: { [AGENT_ENDPOINT_MCP_KEY]: null } }, "ens_no_mcp_endpoint"],
    ["http endpoint", { texts: { [AGENT_ENDPOINT_MCP_KEY]: "http://worker.example.org/mcp" } }, "ens_endpoint_not_https"],
    ["port 8443", { texts: { [AGENT_ENDPOINT_MCP_KEY]: "https://worker.example.org:8443/mcp" } }, "ens_endpoint_not_https"],
    ["userinfo", { texts: { [AGENT_ENDPOINT_MCP_KEY]: "https://user:pw@worker.example.org/mcp" } }, "ens_endpoint_not_https"],
    ["over 300 characters", { texts: { [AGENT_ENDPOINT_MCP_KEY]: `https://worker.example.org/${"a".repeat(300)}` } }, "ens_endpoint_not_https"],
    ["RPC down at the chain id read", { throwOn: "chain" }, "ens_unreachable"],
    ["RPC down at the first read", { throwOn: "latest" }, "ens_unreachable"],
    ["RPC down at an address read", { throwOn: "address" }, "ens_unreachable"],
    ["RPC down at the re-read", { throwOn: "rehash" }, "ens_unreachable"],
  ])("refuses: %s", async (_label, options, reason) => {
    expect(await resolveWorker(fakeReader(options), "worker.example.eth")).toMatchObject({ ok: false, reason });
  });

  it("an RPC of another chain is ens_wrong_chain before any name read (the snapshot is recorded as Sepolia)", async () => {
    for (const chainId of [1, 84532, 17000]) {
      const reader = fakeReader({ chainId });
      expect(await resolveWorker(reader, "worker.example.eth")).toEqual({ ok: false, reason: "ens_wrong_chain", ensName: "worker.example.eth" });
      expect(reader.latestCalls).toBe(0);
      expect(reader.reads).toEqual([]);
    }
  });

  it("the real reader asks the RPC for eth_chainId (not the client's configured chain)", async () => {
    const asked: string[] = [];
    const client = createPublicClient({
      chain: sepolia,
      transport: custom({
        async request({ method }: { method: string }) {
          asked.push(method);
          if (method === "eth_chainId") return "0x1";
          throw new Error(`unexpected ${method}`);
        },
      }),
    }) as PublicClient;
    const outcome = await resolveWorker(viemEnsReader({ rpcUrl: "https://rpc.example.org" }, client), "worker.example.eth");
    expect(outcome).toEqual({ ok: false, reason: "ens_wrong_chain", ensName: "worker.example.eth" });
    expect(asked).toEqual(["eth_chainId"]);
  });

  it("leaves out an unusable web endpoint (optional) and keeps the mcp one", async () => {
    const outcome = await resolveWorker(fakeReader({ texts: { [AGENT_ENDPOINT_WEB_KEY]: "http://worker.example.org/" } }), "worker.example.eth");
    expect(outcome.ok && outcome.snapshot.endpoints).toEqual({ mcp: "https://worker.example.org/mcp" });
  });

  it("names are ENSIP-15 normalized and must then be in the protocol's ASCII subset", () => {
    expect(normalizeEnsName("Worker.Example.eth")).toBe("worker.example.eth");
    expect(normalizeEnsName("worker.example.eth")).toBe("worker.example.eth");
    for (const bad of ["", "worker", "worker.com", "wörker.eth", "a..eth", "-a.eth", "ab--c.eth", `${"a".repeat(256)}.eth`]) expect(normalizeEnsName(bad)).toBeUndefined();
  });

  it("an invalid name is refused before any read", async () => {
    const reader = fakeReader();
    expect(await resolveWorker(reader, "not a name")).toEqual({ ok: false, reason: "ens_name_invalid" });
    expect(reader.latestCalls).toBe(0);
  });
});

describe("ENS configuration (N-6: name and RPC are configuration)", () => {
  it("requires an https ENS_RPC_URL (no default) and accepts an optional resolver override", () => {
    expect(ensConfigFromEnv({}).ok).toBe(false);
    expect(ensConfigFromEnv({ ENS_RPC_URL: "http://rpc.example.org" }).ok).toBe(false);
    expect(ensConfigFromEnv({ ENS_RPC_URL: "https://user:pw@rpc.example.org" }).ok).toBe(false);
    expect(ensConfigFromEnv({ ENS_RPC_URL: "https://rpc.example.org", ENS_UNIVERSAL_RESOLVER: "nope" }).ok).toBe(false);
    expect(ensConfigFromEnv({ ENS_RPC_URL: "https://rpc.example.org" })).toEqual({ ok: true, config: { rpcUrl: "https://rpc.example.org" } });
  });

  it("the viem client has CCIP-Read off and is on Sepolia", () => {
    const client = ensPublicClient({ rpcUrl: "https://rpc.example.org" });
    expect(client.ccipRead).toBe(false);
    expect(client.chain?.id).toBe(11155111);
  });
});

/**
 * Resolving a worker by ENS name on Sepolia (specs/witness-design.md section 8, requirements N-1..N-3, N-6, AT-11).
 * Ported selectively from the `ens-identity` prototype: `agent-endpoint[mcp]` is now required and `[web]` optional,
 * all reads are pinned to one block number whose hash is re-checked after the reads, and offchain (CCIP-Read)
 * resolution is refused.
 *
 * The logic talks to a four-method `EnsReader`, so every refusal path is tested without a network; `viemEnsReader` is
 * the real one. The RPC URL and the name are configuration (`ensConfigFromEnv`), never constants of this code.
 */
import { createPublicClient, getAddress, http, type Hex, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";

import { ENS_CHAIN_ID, isAgentEndpoint, isEnsName, type EnsError } from "../../protocol/src/witness.js";

/** ENSIP-26 text record keys. */
export const AGENT_CONTEXT_KEY = "agent-context";
export const AGENT_ENDPOINT_MCP_KEY = "agent-endpoint[mcp]";
export const AGENT_ENDPOINT_WEB_KEY = "agent-endpoint[web]";
/** Selector of `OffchainLookup(address,string[],bytes,bytes4,bytes)` (EIP-3668). */
export const OFFCHAIN_LOOKUP_SELECTOR = "0x556f1830";
export const MAX_AGENT_CONTEXT_CHARS = 4000;

/** Reads at a given block number. Implementations must not follow offchain lookups. */
export interface EnsReader {
  /** The chain id the RPC itself reports (`eth_chainId`), never the client's configured chain. */
  chainId(): Promise<number>;
  latestBlock(): Promise<{ readonly number: bigint; readonly hash: string }>;
  blockHash(number: bigint): Promise<string>;
  /** `null` when the name has no resolver or no address (viem's null mapping). */
  address(name: string, blockNumber: bigint): Promise<string | null>;
  /** `null` when the record is not set. */
  text(name: string, key: string, blockNumber: bigint): Promise<string | null>;
}

/** The snapshot a hire records and uses for its whole duration (N-3). */
export interface EnsSnapshot {
  readonly ensName: string;
  readonly chainId: typeof ENS_CHAIN_ID;
  /** EIP-55. The worker's signing address. */
  readonly address: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly agentContext: string;
  readonly endpoints: { readonly mcp: string; readonly web?: string };
}

export type ResolveOutcome = { readonly ok: true; readonly snapshot: EnsSnapshot } | { readonly ok: false; readonly reason: EnsError; readonly ensName?: string };

/**
 * ENSIP-15 normalization, then the protocol's stricter ASCII subset (design 14.2): a name that normalization changes
 * into an accepted name (e.g. upper case) is accepted in its normalized form; anything else is `undefined`.
 */
export function normalizeEnsName(input: string): string | undefined {
  if (typeof input !== "string" || input.length === 0 || input.length > 255) return undefined;
  let name: string;
  try {
    name = normalize(input.trim());
  } catch {
    return undefined;
  }
  return isEnsName(name) ? name : undefined;
}

function hasOffchainLookup(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 8 || value === null || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["data", "raw"]) {
      const field = record[key];
      if (typeof field === "string" && field.toLowerCase().startsWith(OFFCHAIN_LOOKUP_SELECTOR)) return true;
      if (typeof field === "object" && field !== null && visit(field, depth + 1)) return true;
    }
    return visit(record["cause"], depth + 1) || visit(record["error"], depth + 1);
  };
  return visit(error, 0);
}

/** Error classification of design 8: an OffchainLookup revert is `ens_offchain_unsupported`, anything else `ens_unreachable`. */
export function classifyEnsError(error: unknown): "ens_offchain_unsupported" | "ens_unreachable" {
  return hasOffchainLookup(error) ? "ens_offchain_unsupported" : "ens_unreachable";
}

/** Control characters of an `agent-context` text become spaces; at most 4,000 characters. */
function contextText(value: string): string {
  let out = "";
  for (const char of value.slice(0, MAX_AGENT_CONTEXT_CHARS)) {
    const code = char.codePointAt(0)!;
    out += (code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff) ? " " : char;
  }
  return out;
}

type Attempt = { readonly kind: "done"; readonly outcome: ResolveOutcome } | { readonly kind: "reorg" };

async function attempt(reader: EnsReader, ensName: string): Promise<Attempt> {
  const refuse = (reason: EnsError): Attempt => ({ kind: "done", outcome: { ok: false, reason, ensName } });
  // The snapshot is recorded (and signed into the hire binding) as Sepolia: the RPC must be Sepolia's.
  let chainId: number;
  try {
    chainId = await reader.chainId();
  } catch {
    return refuse("ens_unreachable");
  }
  if (chainId !== ENS_CHAIN_ID) return refuse("ens_wrong_chain");
  let block: { number: bigint; hash: string };
  try {
    block = await reader.latestBlock();
  } catch {
    return refuse("ens_unreachable");
  }
  let address: string | null;
  let context: string | null;
  let mcp: string | null;
  let web: string | null;
  try {
    // Every read at the same block number (N-2).
    address = await reader.address(ensName, block.number);
    [context, mcp, web] = await Promise.all([
      reader.text(ensName, AGENT_CONTEXT_KEY, block.number),
      reader.text(ensName, AGENT_ENDPOINT_MCP_KEY, block.number),
      reader.text(ensName, AGENT_ENDPOINT_WEB_KEY, block.number),
    ]);
  } catch (error) {
    return refuse(classifyEnsError(error));
  }
  let hashAfter: string;
  try {
    hashAfter = await reader.blockHash(block.number);
  } catch {
    return refuse("ens_unreachable");
  }
  if (hashAfter.toLowerCase() !== block.hash.toLowerCase()) return { kind: "reorg" };

  if (address === null || !/^0x[0-9a-fA-F]{40}$/.test(address) || /^0x0{40}$/i.test(address)) return refuse("ens_name_not_found");
  const checksummed = getAddress(address as Hex);
  if (context === null || context.trim().length === 0) return refuse("ens_no_agent_context");
  if (mcp === null || mcp.length === 0) return refuse("ens_no_mcp_endpoint");
  if (!isAgentEndpoint(mcp)) return refuse("ens_endpoint_not_https");
  // `agent-endpoint[web]` is optional and informational; a value that is not an accepted https URL is left out.
  const webEndpoint = web !== null && isAgentEndpoint(web) ? web : undefined;
  return {
    kind: "done",
    outcome: {
      ok: true,
      snapshot: {
        ensName,
        chainId: ENS_CHAIN_ID,
        address: checksummed,
        blockNumber: block.number.toString(),
        blockHash: block.hash.toLowerCase(),
        agentContext: contextText(context),
        endpoints: { mcp, ...(webEndpoint === undefined ? {} : { web: webEndpoint }) },
      },
    },
  };
}

/**
 * Resolves a worker: the RPC's chain id (anything but Sepolia is `ens_wrong_chain`), the latest block's number and hash, then the address and the three text records at that block
 * number, then the hash of that block number again. A changed hash restarts the whole resolution once; a second
 * change is `ens_unstable`. Never falls back to a configured endpoint or key (N-3).
 */
export async function resolveWorker(reader: EnsReader, input: string): Promise<ResolveOutcome> {
  const ensName = normalizeEnsName(input);
  if (ensName === undefined) return { ok: false, reason: "ens_name_invalid" };
  for (let round = 0; round < 2; round += 1) {
    const result = await attempt(reader, ensName);
    if (result.kind === "done") return result.outcome;
  }
  return { ok: false, reason: "ens_unstable", ensName };
}

export interface EnsConfig {
  /** `ENS_RPC_URL`: a Sepolia JSON-RPC endpoint (https). Required: there is no default. */
  readonly rpcUrl: string;
  /** `ENS_UNIVERSAL_RESOLVER`: optional override of viem's Sepolia Universal Resolver. */
  readonly universalResolverAddress?: string;
}

/** Reads `ENS_RPC_URL` (required, https) and `ENS_UNIVERSAL_RESOLVER` (optional). */
export function ensConfigFromEnv(env: Readonly<Record<string, string | undefined>>): { readonly ok: true; readonly config: EnsConfig } | { readonly ok: false; readonly reason: string } {
  const rpcUrl = (env["ENS_RPC_URL"] ?? "").trim();
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    return { ok: false, reason: "ENS_RPC_URL must be an https URL of a Sepolia RPC" };
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return { ok: false, reason: "ENS_RPC_URL must be an https URL without credentials" };
  const resolver = (env["ENS_UNIVERSAL_RESOLVER"] ?? "").trim();
  if (resolver !== "" && !/^0x[0-9a-fA-F]{40}$/.test(resolver)) return { ok: false, reason: "ENS_UNIVERSAL_RESOLVER must be an address" };
  return { ok: true, config: { rpcUrl, ...(resolver === "" ? {} : { universalResolverAddress: getAddress(resolver as Hex) }) } };
}

/** The viem client used for ENS reads: Sepolia, CCIP-Read off (N-2), bounded time. */
export function ensPublicClient(config: EnsConfig): PublicClient {
  return createPublicClient({ chain: sepolia, transport: http(config.rpcUrl, { timeout: 15_000, retryCount: 1 }), ccipRead: false }) as PublicClient;
}

/** The real reader. */
export function viemEnsReader(config: EnsConfig, client: PublicClient = ensPublicClient(config)): EnsReader {
  const resolver = config.universalResolverAddress === undefined ? {} : { universalResolverAddress: config.universalResolverAddress as Hex };
  return {
    // A JSON-RPC `eth_chainId` request every time (viem's action does not answer from the configured chain).
    chainId: () => client.getChainId(),
    async latestBlock() {
      const block = await client.getBlock({ blockTag: "latest" });
      if (block.number === null || block.hash === null) throw new Error("ens_block_pending");
      return { number: block.number, hash: block.hash };
    },
    async blockHash(number) {
      const block = await client.getBlock({ blockNumber: number });
      if (block.hash === null) throw new Error("ens_block_pending");
      return block.hash;
    },
    address: (name, blockNumber) => client.getEnsAddress({ name, blockNumber, ...resolver }),
    text: (name, key, blockNumber) => client.getEnsText({ name, key, blockNumber, ...resolver }),
  };
}

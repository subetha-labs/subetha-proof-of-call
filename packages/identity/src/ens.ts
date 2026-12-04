/**
 * Resolving a worker by ENS name (specs/ens-identity.md sections 2 and 3.4). The logic talks to a three-method
 * client so the refusal paths are tested without a network; `viemEnsClient` is the real one. Shared by the requester
 * and the browser page.
 */
import { createPublicClient, getAddress, http, type Hex } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { normalize } from "viem/ens";

export const ENS_CHAINS = { sepolia: 11155111, mainnet: 1 } as const;
export type EnsChainId = 11155111 | 1;

/** ENSIP-26 text record keys. */
export const AGENT_CONTEXT_KEY = "agent-context";
export const agentEndpointKey = (protocol: "web" | "a2a" | "mcp"): string => `agent-endpoint[${protocol}]`;

export interface EnsClient {
  getEnsAddress(name: string): Promise<string | null>;
  getEnsText(name: string, key: string): Promise<string | null>;
  getBlockNumber(): Promise<bigint>;
}

export interface ResolvedWorker {
  readonly ensName: string;
  readonly chainId: EnsChainId;
  readonly address: string;
  readonly agentContext: string;
  readonly endpoints: { readonly web: string; readonly a2a?: string; readonly mcp?: string };
  readonly resolvedAtBlock: string;
}

export type ResolveRefusal = "ens_name_invalid" | "ens_unreachable" | "ens_name_not_found" | "ens_no_agent_context" | "ens_no_web_endpoint";
export type ResolveOutcome = { readonly ok: true; readonly worker: ResolvedWorker } | { readonly ok: false; readonly reason: ResolveRefusal; readonly ensName?: string; readonly address?: string };

/** ENSIP-15 normalization. Undefined when the input is not a name with at least two labels. */
export function normalizeEnsName(input: string): string | undefined {
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 255 || !trimmed.includes(".")) return undefined;
  try {
    const name = normalize(trimmed);
    return name.length > 0 && name.includes(".") && !name.startsWith(".") && !name.endsWith(".") ? name : undefined;
  } catch {
    return undefined;
  }
}

/** An `https` URL without credentials, at most 300 characters. */
export function httpsEndpoint(value: string | null): string | undefined {
  if (value === null || value.length === 0 || value.length > 300) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the address record and the agent records. Refuses (never falls back) when the name is invalid, the
 * resolver cannot be reached, the name has no address, no `agent-context`, or no usable `agent-endpoint[web]`.
 */
export async function resolveWorker(client: EnsClient, input: string, chainId: EnsChainId): Promise<ResolveOutcome> {
  const ensName = normalizeEnsName(input);
  if (ensName === undefined) return { ok: false, reason: "ens_name_invalid" };
  let block: bigint;
  let address: string | null;
  let context: string | null;
  let web: string | null;
  let a2a: string | null;
  let mcp: string | null;
  try {
    block = await client.getBlockNumber();
    address = await client.getEnsAddress(ensName);
    if (address === null || /^0x0{40}$/i.test(address)) return { ok: false, reason: "ens_name_not_found", ensName };
    [context, web, a2a, mcp] = await Promise.all([client.getEnsText(ensName, AGENT_CONTEXT_KEY), client.getEnsText(ensName, agentEndpointKey("web")), client.getEnsText(ensName, agentEndpointKey("a2a")), client.getEnsText(ensName, agentEndpointKey("mcp"))]);
  } catch {
    return { ok: false, reason: "ens_unreachable", ensName };
  }
  let checksummed: string;
  try {
    checksummed = getAddress(address as Hex);
  } catch {
    return { ok: false, reason: "ens_name_not_found", ensName };
  }
  if (context === null || context.trim().length === 0) return { ok: false, reason: "ens_no_agent_context", ensName, address: checksummed };
  const webEndpoint = httpsEndpoint(web);
  if (webEndpoint === undefined) return { ok: false, reason: "ens_no_web_endpoint", ensName, address: checksummed };
  const a2aEndpoint = httpsEndpoint(a2a);
  const mcpEndpoint = httpsEndpoint(mcp);
  return {
    ok: true,
    worker: {
      ensName,
      chainId,
      address: checksummed,
      agentContext: context.slice(0, 4000),
      endpoints: { web: webEndpoint, ...(a2aEndpoint === undefined ? {} : { a2a: a2aEndpoint }), ...(mcpEndpoint === undefined ? {} : { mcp: mcpEndpoint }) },
      resolvedAtBlock: block.toString(),
    },
  };
}

export const DEFAULT_ENS_RPC: Readonly<Record<EnsChainId, string>> = {
  11155111: "https://ethereum-sepolia-rpc.publicnode.com",
  1: "https://ethereum-rpc.publicnode.com",
};

/** The real client: viem's public client and its Universal Resolver for the chain (overridable). */
export function viemEnsClient(chainId: EnsChainId, options: { readonly rpcUrl?: string; readonly universalResolverAddress?: string } = {}): EnsClient {
  const chain = chainId === 1 ? mainnet : sepolia;
  const client = createPublicClient({ chain, transport: http(options.rpcUrl ?? DEFAULT_ENS_RPC[chainId], { timeout: 15_000, retryCount: 1 }) });
  const resolver = options.universalResolverAddress === undefined ? {} : { universalResolverAddress: options.universalResolverAddress as Hex };
  return {
    getEnsAddress: (name) => client.getEnsAddress({ name, ...resolver }),
    getEnsText: (name, key) => client.getEnsText({ name, key, ...resolver }),
    getBlockNumber: () => client.getBlockNumber(),
  };
}

/** Where a worker publishes its records: `<agent-endpoint[web]>/proof-of-call/index.json`. */
export function recordsIndexUrl(webEndpoint: string): string {
  return new URL("proof-of-call/index.json", webEndpoint.endsWith("/") ? webEndpoint : `${webEndpoint}/`).toString();
}

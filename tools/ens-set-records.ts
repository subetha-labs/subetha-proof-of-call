/**
 * Sets the agent records of an ENS name you own (ENSv2 resolver, Sepolia by default):
 *   the address record (coin type 60), `agent-context` and `agent-endpoint[web]` (ENSIP-26), optionally
 *   `agent-endpoint[a2a]` and `agent-endpoint[mcp]`.
 *
 *   npm run ens:set-records -- --name worker.example.eth --address 0x… \
 *     --context "I run paid API calls under a Proof of Call mandate." --web https://example.org/agent/
 *
 * Dry run by default: it resolves the name's resolver, prints the calls it would make and what the name resolves to
 * now, and sends nothing. Add `--send` to broadcast one `multicall` transaction; the key is read from the file named
 * by ENS_OWNER_KEY_FILE (never from an argument, never printed) and must hold the record-setting roles on the name's
 * resolver. Uses the ENSv2 setters documented by ENS: `setAddress(bytes name, uint256 coinType, bytes)` and
 * `setText(bytes name, string key, string value)`.
 *
 * Not exercised against a real name in this repository's tests: check the dry-run output before sending.
 */
import { readFileSync } from "node:fs";

import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, parseAbi, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet, sepolia } from "viem/chains";
import { packetToBytes } from "viem/ens";

import { AGENT_CONTEXT_KEY, agentEndpointKey, DEFAULT_ENS_RPC, ENS_CHAINS, httpsEndpoint, normalizeEnsName, resolveWorker, viemEnsClient } from "../packages/identity/src/ens.js";

const resolverAbi = parseAbi(["function setAddress(bytes name, uint256 coinType, bytes addressBytes)", "function setText(bytes name, string key, string value)", "function multicall(bytes[] data) returns (bytes[])"]);

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  const value = index === -1 ? undefined : args[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}
function stop(message: string): never {
  process.stderr.write(`ens-set-records: ${message}\n`);
  process.exit(2);
}

export interface PlannedCall {
  readonly functionName: "setAddress" | "setText";
  readonly description: string;
  readonly data: Hex;
}

/** The calls for one name. Pure: used by the dry run and by the test. */
export function planRecordCalls(input: { readonly name: string; readonly address: string; readonly context: string; readonly web: string; readonly a2a?: string; readonly mcp?: string }): readonly PlannedCall[] | { readonly error: string } {
  const name = normalizeEnsName(input.name);
  if (name === undefined) return { error: "name is not a valid ENS name" };
  let address: string;
  try {
    address = getAddress(input.address as Hex);
  } catch {
    return { error: "address is not a valid address" };
  }
  if (input.context.trim().length === 0 || input.context.length > 4000) return { error: "context must be 1 to 4000 characters" };
  const endpoints: [string, string][] = [];
  for (const [protocol, value] of [["web", input.web], ["a2a", input.a2a], ["mcp", input.mcp]] as const) {
    if (value === undefined) continue;
    if (httpsEndpoint(value) === undefined) return { error: `--${protocol} must be an https URL of at most 300 characters` };
    endpoints.push([agentEndpointKey(protocol), value]);
  }
  const dnsName = toHex(packetToBytes(name));
  const text = (key: string, value: string): PlannedCall => ({ functionName: "setText", description: `setText("${key}", ${JSON.stringify(value)})`, data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName, key, value] }) });
  return [
    { functionName: "setAddress", description: `setAddress(coinType 60, ${address})`, data: encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName, 60n, address as Hex] }) },
    text(AGENT_CONTEXT_KEY, input.context),
    ...endpoints.map(([key, value]) => text(key, value)),
  ];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const chainName = argOf(args, "chain") ?? "sepolia";
  if (chainName !== "sepolia" && chainName !== "mainnet") stop("--chain must be sepolia or mainnet");
  const chainId = ENS_CHAINS[chainName];
  const name = normalizeEnsName(argOf(args, "name") ?? "") ?? stop("missing or invalid --name");
  const a2a = argOf(args, "a2a");
  const mcp = argOf(args, "mcp");
  const planned = planRecordCalls({ name, address: argOf(args, "address") ?? stop("missing --address"), context: argOf(args, "context") ?? stop("missing --context"), web: argOf(args, "web") ?? stop("missing --web"), ...(a2a === undefined ? {} : { a2a }), ...(mcp === undefined ? {} : { mcp }) });
  if ("error" in planned) stop(planned.error);

  const rpcUrl = process.env["ENS_RPC_URL"] ?? DEFAULT_ENS_RPC[chainId];
  const chain = chainId === 1 ? mainnet : sepolia;
  const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 15_000 }) });
  let resolverAddress: Hex;
  try {
    resolverAddress = await client.getEnsResolver({ name });
  } catch {
    stop("could not find the name's resolver (is the name registered on this chain, and does it have a resolver?)");
  }
  const now = await resolveWorker(viemEnsClient(chainId, { rpcUrl }), name, chainId);
  const send = args.includes("--send");
  process.stdout.write(`${JSON.stringify({ name, chain: chainName, resolver: resolverAddress, resolvesNow: now.ok ? now.worker : { refused: now.reason }, calls: planned.map((call) => call.description), mode: send ? "send" : "dry-run (add --send to broadcast)" }, null, 2)}\n`);
  if (/^0x0{40}$/.test(resolverAddress)) {
    process.stderr.write("ens-set-records: the name has no resolver on this chain (register it, or set a resolver, first)\n");
    if (send) process.exit(1);
  }
  if (!send) return;
  if (chainId === 1 && !args.includes("--yes-mainnet")) stop("refusing to send on Ethereum Mainnet without --yes-mainnet (real funds)");

  const keyFile = process.env["ENS_OWNER_KEY_FILE"] ?? stop("set ENS_OWNER_KEY_FILE to a file holding the name owner's key");
  let keyText: string;
  try {
    keyText = readFileSync(keyFile, "utf8").trim();
  } catch {
    stop("ENS_OWNER_KEY_FILE cannot be read");
  }
  const keyHex = keyText.startsWith("0x") ? keyText : `0x${keyText}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(keyHex)) stop("ENS_OWNER_KEY_FILE does not hold a 32-byte hex key");
  const account = privateKeyToAccount(keyHex as Hex);
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl, { timeout: 30_000 }) });
  const hash = await wallet.writeContract({ address: resolverAddress, abi: resolverAbi, functionName: "multicall", args: [planned.map((call) => call.data)] });
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 });
  const after = await resolveWorker(viemEnsClient(chainId, { rpcUrl }), name, chainId);
  process.stdout.write(`${JSON.stringify({ sentBy: account.address, transaction: hash, status: receipt.status, resolvesNow: after.ok ? after.worker : { refused: after.reason } }, null, 2)}\n`);
  if (receipt.status !== "success" || !after.ok) process.exit(1);
}

if (process.argv[1] !== undefined && /ens-set-records\.ts$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    // Error text from dependencies can carry RPC URLs: print a fixed line only.
    process.stderr.write(`ens-set-records: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

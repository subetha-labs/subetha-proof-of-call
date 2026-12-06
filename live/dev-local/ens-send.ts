/**
 * LOCAL DEVELOPMENT: registers ONE NEW subname of subetha-agents.eth on Ethereum Sepolia for the local worker and sets
 * its records, following specs/ens-registration.md (the same two transactions as worker-01.subetha-agents.eth). The
 * whole workflow is in this one process, so no caller can hand it other calldata:
 *
 *   tsx live/dev-local/ens-send.ts --plan <label> <worker address> <endpoint> <rpc url>
 *   tsx live/dev-local/ens-send.ts --send <label> <worker address> <endpoint> <rpc url> <manager key file>
 *
 * Both modes refuse unless the chain is Sepolia (11155111) and the label is unowned in the UserRegistry right now.
 * --plan reads, prints and simulates (eth_call and gas estimates from the manager's address); it reads no key and
 * sends nothing. --send reads the key from the file inside this process only (never printed, logged, put in argv or
 * in the environment), refuses unless it is the ENS manager's, checks the label is still unowned immediately before
 * sending, sends the registration, checks that the manager now owns exactly that label, and only then writes the
 * records, for the name it registered in this invocation and no other. The calldata is built here
 * (`encodeFunctionData`); there is no raw calldata argument.
 */
import { readFileSync, statSync } from "node:fs";

import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, isAddress, parseAbi, stringToHex, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const MANAGER: Address = "0xffA4f110b2247625De44134112dB4FF21E6fdFf1";
/** The subregistry of subetha-agents.eth. */
const USER_REGISTRY: Address = "0x302914C6aA2599A34812aC498c4963D395B732E9";
/** The PermissionedResolver (the manager holds the setter roles). */
const RESOLVER: Address = "0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7";
const ETH_REGISTRY: Address = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
/** The roles worker-01 and research were registered with (set-resolver, set-subregistry, transfer-admin). */
const ROLES = 97409655027181761882228017414928043058140282880n;
const CONTEXT = "SubEtha local development worker agent (worker-executor mode, temporary endpoint). Hire it through SubEtha Proof of Call; it signs results with the ETH address record of this name. protocol: subetha-hire/1";

const REGISTRY_ABI = parseAbi([
  "function findOwner(string label) view returns (address)",
  "function findExpiry(string label) view returns (uint64)",
  "function register(string label, address owner, address subregistry, address resolver, uint256 roleBitmap, uint64 expiry)",
]);
const RESOLVER_ABI = parseAbi([
  "function setAddress(bytes name, uint256 coinType, bytes value)",
  "function setText(bytes name, string key, string value)",
  "function multicall(bytes[] calls)",
]);

function fail(message: string, code = 2): never {
  process.stderr.write(`ens-send: ${message}\n`);
  process.exit(code);
}
const out = (line: string): void => void process.stdout.write(`${line}\n`);

const [mode, label, workerText, endpoint, rpcUrl, keyFile] = process.argv.slice(2);
if (mode !== "--plan" && mode !== "--send") fail("usage: ens-send.ts --plan|--send <label> <worker address> <endpoint> <rpc url> [<manager key file> for --send]");
if (label === undefined || workerText === undefined || endpoint === undefined || rpcUrl === undefined) fail("missing arguments");
if (mode === "--send" && keyFile === undefined) fail("--send needs the manager's key file");
if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) fail("label must be lower-case a-z 0-9 with inner hyphens");
if (!isAddress(workerText)) fail("the worker address is not an address");
const worker = getAddress(workerText);
if (!/^https:\/\/[^/\s]+\/mcp$/.test(endpoint)) fail("endpoint must be https://<host>/mcp");

const name = `${label}.subetha-agents.eth`;
/** DNS wire format (the PermissionedResolver takes names as DNS-encoded bytes, not namehashes). */
const dnsName: Hex = `0x${[label, "subetha-agents", "eth"].map((part) => toHex(part.length, { size: 1 }).slice(2) + stringToHex(part).slice(2)).join("")}00`;

const transport = http(rpcUrl, { timeout: 30_000, retryCount: 1 });
const reader = createPublicClient({ chain: sepolia, transport });
if ((await reader.getChainId()) !== sepolia.id) fail("the RPC is not Ethereum Sepolia");

const ownerOf = (): Promise<Address> => reader.readContract({ address: USER_REGISTRY, abi: REGISTRY_ABI, functionName: "findOwner", args: [label] });
const owner = await ownerOf();
if (owner !== ZERO) fail(`REFUSED: ${name} is already owned (${owner}). This never modifies an existing name.`, 3);
const expiry = await reader.readContract({ address: ETH_REGISTRY, abi: REGISTRY_ABI, functionName: "findExpiry", args: ["subetha-agents"] });

const registerData = encodeFunctionData({ abi: REGISTRY_ABI, functionName: "register", args: [label, MANAGER, ZERO, RESOLVER, ROLES, expiry] });
const recordsData = encodeFunctionData({
  abi: RESOLVER_ABI,
  functionName: "multicall",
  args: [
    [
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setAddress", args: [dnsName, 60n, worker] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsName, "agent-context", CONTEXT] }),
      encodeFunctionData({ abi: RESOLVER_ABI, functionName: "setText", args: [dnsName, "agent-endpoint[mcp]", endpoint] }),
    ],
  ],
});

out(`name               ${name} (currently unowned)`);
out(`dns-encoded        ${dnsName}`);
out(`manager (sender)   ${MANAGER}, balance ${await reader.getBalance({ address: MANAGER })} wei`);
out(`tx 1  to ${USER_REGISTRY} (UserRegistry): register("${label}", owner=${MANAGER}, subregistry=0x0, resolver=${RESOLVER}, roles=${ROLES}, expiry=${expiry})`);
out(`tx 2  to ${RESOLVER} (PermissionedResolver): multicall([setAddress(name, 60, ${worker}), setText(name, "agent-context", ...), setText(name, "agent-endpoint[mcp]", "${endpoint}")])`);

if (mode === "--plan") {
  try {
    await reader.call({ account: MANAGER, to: USER_REGISTRY, data: registerData });
    out(`simulation: tx 1 would succeed; gas estimate ${await reader.estimateGas({ account: MANAGER, to: USER_REGISTRY, data: registerData })}`);
  } catch {
    out("simulation: tx 1 would REVERT");
  }
  try {
    await reader.call({ account: MANAGER, to: RESOLVER, data: recordsData });
    out("simulation: tx 2 would succeed (simulated before tx 1)");
  } catch {
    out("simulation: tx 2 reverts when simulated before tx 1 (it may still succeed after tx 1)");
  }
  out("plan only: nothing was sent.");
  process.exit(0);
}

// --send: the key, read here only.
const stat = statSync(keyFile!);
if (!stat.isFile() || (stat.mode & 0o077) !== 0) fail("the key file must be a regular file of mode 0600");
let key: unknown;
try {
  const parsed = JSON.parse(readFileSync(keyFile!, "utf8")) as unknown;
  const entry = Array.isArray(parsed) ? (parsed.length === 1 ? parsed[0] : undefined) : parsed;
  key = typeof entry === "object" && entry !== null ? ((entry as Record<string, unknown>)["private_key"] ?? (entry as Record<string, unknown>)["privateKey"]) : undefined;
} catch {
  fail("the key file cannot be read as JSON");
}
if (typeof key !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("the key file has no usable private key");
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
key = undefined;
if (account.address !== MANAGER) fail("the key file is not the ENS manager's");
const wallet = createWalletClient({ account, chain: sepolia, transport });

const send = async (to: Address, data: Hex): Promise<boolean> => {
  const hash = await wallet.sendTransaction({ to, data });
  out(`tx ${hash}`);
  const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 180_000 });
  out(`block ${receipt.blockNumber} status ${receipt.status} gasUsed ${receipt.gasUsed}`);
  return receipt.status === "success";
};

// Immediately before sending: still unowned.
if ((await ownerOf()) !== ZERO) fail(`REFUSED: ${name} became owned before sending; nothing was sent.`, 3);
out("sending tx 1 (registration) ...");
if (!(await send(USER_REGISTRY, registerData))) fail("the registration failed; no records were written", 1);
// Only the name this invocation registered: the manager must own exactly this label now.
if ((await ownerOf()) !== MANAGER) fail("after the registration the label is not owned by the manager; no records were written", 1);
out("sending tx 2 (records of the name registered above) ...");
if (!(await send(RESOLVER, recordsData))) fail("the records transaction failed", 1);
out(`check with: npx tsx packages/identity/src/resolve-cli.ts ${name} (with ENS_RPC_URL set)`);
process.exit(0);

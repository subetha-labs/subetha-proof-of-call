/**
 * The agent directory of `/hire`: the subnames that exist on chain under one parent ENS name (ENSv2, Sepolia),
 * found WITHOUT a hard-coded list, each resolved through the Universal Resolver and shown with whether it carries
 * ENSIP-26 agent records and whether the sponsored requester hires it.
 *
 * How the names are found (ENSv2; see specs/ens-registration.md):
 * - the parent's subregistry is found by walking the registries from the RootRegistry, label by label, right to left
 *   (`getSubregistry(label)`: RootRegistry -> "eth" -> ETHRegistry -> "subetha-agents" -> its UserRegistry);
 * - the subregistry's `LabelRegistered(tokenId, labelHash, label, owner, expiry, sender)` events give the labels; they
 *   are read in block ranges of at most 50,000 (what public Sepolia RPCs accept), from a configured start block,
 *   and then only the new blocks on each refresh;
 * - a label is listed only while `findOwner(label)` is not the zero address (not unregistered, not expired).
 *
 * A label is chosen by whoever holds the subregistry's registrar role, and every ENS text record by the name's
 * owner: all of it is untrusted text here. Labels that are not names this service accepts are counted, not shown.
 * Being listed says nothing about who runs the agent; only names on the sponsor allowlist can be hired here.
 */
import { createPublicClient, http, parseAbi, parseAbiItem, type Hex, type PublicClient } from "viem";
import { sepolia } from "viem/chains";

import type { EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { ensConfigFromEnv, normalizeEnsName } from "../../packages/identity/src/ens.js";
import { ConfigError } from "./config.js";

/** ENSv2 RootRegistry on Sepolia (https://docs.ens.domains/learn/deployments, "Sepolia (ENSv2)"). Overridable. */
export const SEPOLIA_ENSV2_ROOT_REGISTRY = "0xb458d6a3a77919449d03e7a6903c26827c1ec43f";
/** The Universal Resolver proxy viem uses for Sepolia; the one-liners name it so a reader can check it themselves. */
export const SEPOLIA_UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
/** Owner checks (one eth_call each) per directory read. */
const MAX_OWNER_CHECKS = 100;
/** Labels remembered from the events (the oldest registrations are dropped first). */
const MAX_LABELS = 1_000;
/** The block range one `eth_getLogs` may span on public Sepolia RPCs. */
export const LOG_RANGE = 50_000n;

const ZERO = /^0x0{40}$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface DirectoryConfig {
  /** `HIRE_DIRECTORY_PARENT`: the parent name whose subnames are listed (normalized). */
  readonly parent: string;
  /** `HIRE_DIRECTORY_FROM_BLOCK`: the first block to read events from (the subregistry's creation, or earlier). */
  readonly fromBlock: bigint;
  /** `ENS_ROOT_REGISTRY`: the ENSv2 RootRegistry (default: Sepolia's). */
  readonly rootRegistry: string;
  /** At most this many registered names are listed and resolved (newest registrations first). */
  readonly maxNames: number;
  /** How long a listing is served before the chain is read again. */
  readonly refreshMs: number;
}

/**
 * The directory's configuration, or `undefined` when `HIRE_DIRECTORY_PARENT` is not set (off by default):
 *   HIRE_DIRECTORY_PARENT        the parent ENS name (e.g. a name whose subnames are agents)
 *   HIRE_DIRECTORY_FROM_BLOCK    the first Sepolia block to read the subregistry's events from (required with it)
 *   ENS_ROOT_REGISTRY            optional override of the ENSv2 RootRegistry address
 */
export function directoryConfigOf(env: Readonly<Record<string, string | undefined>>): DirectoryConfig | undefined {
  const raw = (env["HIRE_DIRECTORY_PARENT"] ?? "").trim();
  if (raw === "") return undefined;
  const parent = normalizeEnsName(raw);
  if (parent === undefined || parent !== raw) throw new ConfigError("HIRE_DIRECTORY_PARENT must be a normalized ENS name");
  const from = (env["HIRE_DIRECTORY_FROM_BLOCK"] ?? "").trim();
  if (!/^[0-9]{1,12}$/.test(from)) throw new ConfigError("HIRE_DIRECTORY_PARENT needs HIRE_DIRECTORY_FROM_BLOCK (the first Sepolia block to read the subregistry's events from)");
  const root = (env["ENS_ROOT_REGISTRY"] ?? "").trim();
  if (root !== "" && !ADDRESS.test(root)) throw new ConfigError("ENS_ROOT_REGISTRY must be an address");
  return { parent, fromBlock: BigInt(from), rootRegistry: root === "" ? SEPOLIA_ENSV2_ROOT_REGISTRY : root, maxNames: 25, refreshMs: 5 * 60_000 };
}

/** The chain reads the directory needs (the real one is `viemDirectoryChain`; tests use a double). */
export interface DirectoryChain {
  latestBlock(): Promise<bigint>;
  /** `getSubregistry(label)` of an ENSv2 registry; the zero address when there is none. */
  subregistry(registry: string, label: string): Promise<string>;
  /** `LabelRegistered` events of a registry in `[fromBlock, toBlock]` (the caller keeps the range within LOG_RANGE). */
  labelsRegistered(registry: string, fromBlock: bigint, toBlock: bigint): Promise<readonly { readonly label: string; readonly blockNumber: bigint }[]>;
  /** `findOwner(label)`: the zero address when the label is not registered (or has expired). */
  owner(registry: string, label: string): Promise<string>;
}

const REGISTRY_ABI = parseAbi(["function getSubregistry(string label) view returns (address)", "function findOwner(string label) view returns (address)"]);
const LABEL_REGISTERED = parseAbiItem("event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)");

export function viemDirectoryChain(client: PublicClient): DirectoryChain {
  return {
    latestBlock: () => client.getBlockNumber(),
    subregistry: (registry, label) => client.readContract({ address: registry as Hex, abi: REGISTRY_ABI, functionName: "getSubregistry", args: [label] }),
    owner: (registry, label) => client.readContract({ address: registry as Hex, abi: REGISTRY_ABI, functionName: "findOwner", args: [label] }),
    async labelsRegistered(registry, fromBlock, toBlock) {
      const logs = await client.getLogs({ address: registry as Hex, event: LABEL_REGISTERED, fromBlock, toBlock, strict: true });
      return logs.map((log) => ({ label: log.args.label, blockNumber: log.blockNumber ?? 0n }));
    },
  };
}

/** The real chain, from `ENS_RPC_URL` (CCIP-Read off; bounded time). */
export function directoryChainFromEnv(env: Readonly<Record<string, string | undefined>>): DirectoryChain {
  const config = ensConfigFromEnv(env);
  if (!config.ok) throw new ConfigError("HIRE_DIRECTORY_PARENT needs ENS_RPC_URL (https)");
  return viemDirectoryChain(createPublicClient({ chain: sepolia, transport: http(config.config.rpcUrl, { timeout: 15_000, retryCount: 1 }), ccipRead: false }) as PublicClient);
}

/** DNS wire format of a name this service accepts (ASCII labels of at most 63 characters), as hex. */
export function dnsEncodeHex(name: string): string {
  let out = "0x";
  for (const label of name.split(".")) {
    if (label.length === 0 || label.length > 63 || !/^[a-z0-9-]+$/.test(label)) throw new Error("dns_label");
    out += label.length.toString(16).padStart(2, "0") + Buffer.from(label, "ascii").toString("hex");
  }
  return `${out}00`;
}

/**
 * Copyable commands that read a name's records independently through the Universal Resolver's `resolve()`. The RPC is
 * left to the reader (`$SEPOLIA_RPC`): this service never prints the RPC it uses.
 */
/**
 * The first line of the printed ENS commands: without `SEPOLIA_RPC` it stops with a plain message (otherwise `cast`
 * fails with an obscure error). This service prints no RPC URL of its own: the one it uses is a guarded secret, and
 * the output guard withholds any response that contains it. The repository README names a public Sepolia RPC.
 */
export const SEPOLIA_RPC_CHECK =
  ': "${SEPOLIA_RPC:?set SEPOLIA_RPC to a Sepolia JSON-RPC URL first (export SEPOLIA_RPC=...); the repository README names a public one under Check it yourself}"';

export function independentEnsCommands(name: string): { readonly rpcCheck: string; readonly cast: { readonly address: string; readonly agentContext: string; readonly agentEndpointMcp: string }; readonly viem: string; readonly note: string } | undefined {
  const normalized = normalizeEnsName(name);
  if (normalized === undefined || normalized !== name) return undefined;
  let dns: string;
  try {
    dns = dnsEncodeHex(name);
  } catch {
    return undefined;
  }
  const call = (inner: string, type: string): string => `cast abi-decode "f()(${type})" $(cast call --rpc-url "$SEPOLIA_RPC" ${SEPOLIA_UNIVERSAL_RESOLVER} "resolve(bytes,bytes)(bytes,address)" ${dns} $(cast calldata ${inner}) | head -1)`;
  return {
    rpcCheck: SEPOLIA_RPC_CHECK,
    cast: {
      address: call(`"addr(bytes32)" $(cast namehash ${name})`, "address"),
      agentContext: call(`"text(bytes32,string)" $(cast namehash ${name}) agent-context`, "string"),
      agentEndpointMcp: call(`"text(bytes32,string)" $(cast namehash ${name}) "agent-endpoint[mcp]"`, "string"),
    },
    viem: `node --input-type=module -e "import {createPublicClient,http} from 'viem'; import {sepolia} from 'viem/chains'; const c=createPublicClient({chain:sepolia,transport:http(process.env.SEPOLIA_RPC)}); const name='${name}'; console.log(await c.getEnsAddress({name}), await c.getEnsText({name,key:'agent-context'}), await c.getEnsText({name,key:'agent-endpoint[mcp]'}))"`,
    note: "Set SEPOLIA_RPC to any Sepolia JSON-RPC URL first (export SEPOLIA_RPC=<url>; the repository README names a public one under \"Check it yourself\"). Run the rpcCheck line before a cast line: it stops with a plain message when the variable is not set. The viem line needs viem installed (npm i viem). Both go through the ENS Universal Resolver's resolve(name, data). Calling text() or addr() directly on the name's resolver (an ENSv2 PermissionedResolver) reverts: it keys records by the DNS-encoded name and answers only through resolve(), as an ENSIP-10 extended resolver. Add --block <n> to the cast lines to read at a hire's pinned block (an archive RPC is needed for older blocks).",
  };
}

export interface DirectoryEntry {
  readonly name: string;
  readonly agent: boolean;
  readonly reason?: string;
  readonly address?: string;
  readonly agentContext?: { readonly untrusted: true; readonly text: string };
  readonly agentEndpointMcp?: { readonly untrusted: true; readonly text: string };
  readonly sponsored: boolean;
  readonly operatedBySubEtha: boolean;
  readonly hireable: boolean;
  readonly status: "sponsored" | "not_sponsored" | "no_agent_records";
  readonly links: Record<string, string>;
  readonly checkIt: ReturnType<typeof independentEnsCommands>;
}

export interface DirectoryView {
  readonly parent: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly subregistry?: string;
  readonly scannedFromBlock: string;
  readonly scannedThroughBlock?: string;
  /** False while older blocks remain to be read (a refresh reads a bounded number of ranges). */
  readonly complete: boolean;
  readonly names: readonly DirectoryEntry[];
  readonly skipped: { readonly invalidLabels: number; readonly notRegistered: number; readonly beyondLimit: number; readonly notYetChecked?: number };
  readonly refreshedAt?: string;
  readonly how: string;
}

/** Display helper the desk supplies (untrusted text cleaning, explorer links of checked shape). */
export interface DirectoryText {
  untrustedText(text: unknown, max: number, newlines?: boolean): string;
  ensLinks(snapshot: { readonly ensName?: unknown; readonly address?: unknown }): Record<string, string>;
}

const HOW =
  "Found on chain, not from a list: the parent's ENSv2 subregistry (walked from the RootRegistry with getSubregistry) and its LabelRegistered events; a label is listed while findOwner(label) is not zero (at most 25, newest registrations first). Each name is then resolved through the Universal Resolver; 'agent' means it has an address record, agent-context and an https agent-endpoint[mcp] (ENSIP-26). Labels and records are chosen by their owners: untrusted text. Only names on the sponsor allowlist can be hired here; the others are shown as not sponsored.";

/** Reads the directory, at most once per `refreshMs` (one read at a time; failures are retried after a minute). */
export class HireDirectory {
  readonly #config: DirectoryConfig;
  readonly #chain: DirectoryChain;
  readonly #resolve: EnsResolutionPort;
  readonly #sponsored: readonly string[];
  readonly #operated: readonly string[];
  readonly #text: DirectoryText;
  readonly #now: () => number;
  #registry: string | undefined;
  #scannedThrough: bigint | undefined;
  #labels: string[] = [];
  /** The last owner check of each label: registered (owner not zero) or not, and when. */
  readonly #owners = new Map<string, { readonly active: boolean; readonly at: number }>();
  #invalid = 0;
  #view: { readonly at: number; readonly view: DirectoryView } | undefined;
  #reading: Promise<DirectoryView> | undefined;

  constructor(deps: { readonly config: DirectoryConfig; readonly chain: DirectoryChain; readonly resolve: EnsResolutionPort; readonly sponsoredNames: readonly string[]; readonly operatedNames: readonly string[]; readonly text: DirectoryText; readonly now?: () => number }) {
    this.#config = deps.config;
    this.#chain = deps.chain;
    this.#resolve = deps.resolve;
    this.#sponsored = deps.sponsoredNames;
    this.#operated = deps.operatedNames;
    this.#text = deps.text;
    this.#now = deps.now ?? Date.now;
  }

  get parent(): string {
    return this.#config.parent;
  }

  async view(): Promise<DirectoryView> {
    const now = this.#now();
    const cached = this.#view;
    if (cached !== undefined && now >= cached.at && now - cached.at < (cached.view.available && cached.view.complete ? this.#config.refreshMs : 60_000)) return cached.view;
    this.#reading ??= this.#read().finally(() => {
      this.#reading = undefined;
    });
    return this.#reading;
  }

  async #read(): Promise<DirectoryView> {
    const base = { parent: this.#config.parent, scannedFromBlock: this.#config.fromBlock.toString(), how: HOW };
    let view: DirectoryView;
    try {
      const registry = await this.#subregistry();
      if (registry === undefined) {
        view = { ...base, available: false, reason: "parent_has_no_subregistry", complete: true, names: [], skipped: { invalidLabels: 0, notRegistered: 0, beyondLimit: 0 } };
      } else {
        if (registry.toLowerCase() !== this.#registry?.toLowerCase()) {
          this.#registry = registry;
          this.#scannedThrough = undefined;
          this.#labels = [];
          this.#owners.clear();
          this.#invalid = 0;
        }
        const latest = await this.#chain.latestBlock();
        // At most 40 ranges (2,000,000 blocks) per read; the rest is read on the next one.
        let from = this.#scannedThrough === undefined ? this.#config.fromBlock : this.#scannedThrough + 1n;
        for (let ranges = 0; ranges < 40 && from <= latest; ranges += 1) {
          const to = from + LOG_RANGE - 1n < latest ? from + LOG_RANGE - 1n : latest;
          const found = await this.#chain.labelsRegistered(registry, from, to);
          for (const entry of found) this.#addLabel(entry.label);
          this.#scannedThrough = to;
          from = to + 1n;
        }
        const complete = this.#scannedThrough !== undefined && this.#scannedThrough >= latest;
        // Owners are checked at most MAX_OWNER_CHECKS a read (five at a time): labels never checked first (newest
        // registration first), then those checked longest ago. Results are kept, so a label beyond one read's budget
        // is reached by a later read, and expired early labels cannot hide a later agent for good.
        const newestFirst = [...this.#labels].reverse();
        const at = (label: string): number => this.#owners.get(label)?.at ?? -1;
        const due = [...newestFirst].sort((a, b) => at(a) - at(b)).slice(0, MAX_OWNER_CHECKS);
        for (let index = 0; index < due.length; index += 5) {
          const batch = due.slice(index, index + 5);
          const owners = await Promise.all(batch.map((label) => this.#chain.owner(registry, label)));
          const checkedAt = this.#now();
          batch.forEach((label, position) => {
            const owner = owners[position];
            this.#owners.set(label, { active: typeof owner === "string" && ADDRESS.test(owner) && !ZERO.test(owner), at: checkedAt });
          });
        }
        const registered = newestFirst.filter((label) => this.#owners.get(label)?.active === true);
        const active = registered.slice(0, this.#config.maxNames);
        const notRegistered = newestFirst.filter((label) => this.#owners.get(label)?.active === false).length;
        const notYetChecked = newestFirst.filter((label) => !this.#owners.has(label)).length;
        const names: DirectoryEntry[] = [];
        // Two at a time: each resolution is several RPC reads.
        for (let index = 0; index < active.length; index += 2) names.push(...(await Promise.all(active.slice(index, index + 2).map((label) => this.#entry(label)))));
        // Sponsored names first, then agents, then the rest; alphabetical inside each group.
        const rank = (entry: DirectoryEntry): number => (entry.sponsored && entry.agent ? 0 : entry.agent ? 1 : 2);
        names.sort((a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        view = {
          ...base,
          available: true,
          subregistry: registry,
          scannedThroughBlock: (this.#scannedThrough ?? this.#config.fromBlock - 1n).toString(),
          complete,
          names,
          skipped: { invalidLabels: this.#invalid, notRegistered, beyondLimit: Math.max(0, registered.length - this.#config.maxNames), notYetChecked },
          refreshedAt: new Date(this.#now()).toISOString(),
        };
      }
    } catch {
      view = { ...base, available: false, reason: "ens_unreachable", complete: false, names: this.#view?.view.names ?? [], skipped: this.#view?.view.skipped ?? { invalidLabels: 0, notRegistered: 0, beyondLimit: 0 } };
    }
    this.#view = { at: this.#now(), view };
    return view;
  }

  #addLabel(label: unknown): void {
    if (typeof label !== "string" || label.length > 63) {
      this.#invalid += 1;
      return;
    }
    const name = `${label}.${this.#config.parent}`;
    // Only a label that is already a name this service accepts, exactly (no normalization changes, no dots).
    if (label.includes(".") || normalizeEnsName(name) !== name) {
      this.#invalid += 1;
      return;
    }
    // Kept in order of the latest registration (a re-registered label moves to the end and is checked again); at most
    // MAX_LABELS, the oldest registrations dropped first.
    const known = this.#labels.indexOf(label);
    if (known !== -1) this.#labels.splice(known, 1);
    this.#owners.delete(label);
    this.#labels.push(label);
    while (this.#labels.length > MAX_LABELS) this.#owners.delete(this.#labels.shift()!);
  }

  async #subregistry(): Promise<string | undefined> {
    let registry = this.#config.rootRegistry;
    for (const label of this.#config.parent.split(".").reverse()) {
      const next = await this.#chain.subregistry(registry, label);
      if (typeof next !== "string" || !ADDRESS.test(next) || ZERO.test(next)) return undefined;
      registry = next;
    }
    return registry;
  }

  async #entry(label: string): Promise<DirectoryEntry> {
    const name = `${label}.${this.#config.parent}`;
    const sponsored = this.#sponsored.includes(name);
    const operatedBySubEtha = this.#operated.includes(name);
    let outcome: Awaited<ReturnType<EnsResolutionPort>>;
    try {
      outcome = await this.#resolve(name);
    } catch {
      outcome = { ok: false, reason: "ens_unreachable" };
    }
    const checkIt = independentEnsCommands(name);
    if (!outcome.ok) {
      return { name, agent: false, reason: this.#text.untrustedText(outcome.reason, 60), sponsored, operatedBySubEtha, hireable: false, status: "no_agent_records", links: this.#text.ensLinks({ ensName: name }), checkIt };
    }
    const snapshot = outcome.snapshot;
    return {
      name,
      agent: true,
      address: this.#text.untrustedText(snapshot.address, 42),
      agentContext: { untrusted: true, text: this.#text.untrustedText(snapshot.agentContext, 300) },
      agentEndpointMcp: { untrusted: true, text: this.#text.untrustedText(snapshot.endpoints.mcp, 300) },
      sponsored,
      operatedBySubEtha,
      hireable: sponsored,
      status: sponsored ? "sponsored" : "not_sponsored",
      links: this.#text.ensLinks({ ensName: name, address: snapshot.address }),
      checkIt,
    };
  }
}

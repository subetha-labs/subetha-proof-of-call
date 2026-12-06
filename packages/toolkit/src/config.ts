import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";

import { isChecksumAddress, isEnsName, isWitnessOrigin, type InboundAsset } from "../../protocol/src/index.js";
import { readJson } from "../../runtime/src/fsutil.js";
import type { TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";

/**
 * The toolkit's local configuration (`<data dir>/config.json`, 0600). It holds paths and public values only: the
 * funding key and the Router access token stay in their own files, which are read when they are needed and never
 * copied, printed or put on a command line.
 */
export const CONFIG_VERSION = "subetha-poc-config-v1";

export interface WitnessIdentity {
  /** The witness Router's inbound recipient (EIP-55): the address R's payments go to. */
  readonly routerRecipient: string;
  readonly executorVersion: string;
  readonly catalogueVersion: string;
  /** When setup read it (ms). */
  readonly seenAtMs: number;
}

export interface PocConfig {
  readonly version: typeof CONFIG_VERSION;
  readonly witnessOrigin: string;
  /** Where R reaches the witness Router's routes (default: the witness origin, design 12 D1-A 2a). */
  readonly routerUrl: string;
  /** Absolute path of the file holding the Base Sepolia funding key (0x + 64 hex, mode 0600). */
  readonly fundingKeyFile: string;
  /** The funding key's public address (EIP-55), derived at setup. */
  readonly payerAddress: string;
  /** Absolute path of `{ "principalId": …, "token": … }` (mode 0600): the witness's shared Router principal. */
  readonly routerAccessFile: string;
  readonly deliveryBin: string;
  readonly deliverySha256: string;
  /**
   * Where the binary came from: `package` (the prebuilt one of the platform's npm package, always held to the pinned
   * sha256) or `own` (a build the user named). A configuration written before this field existed has none and is
   * read as `own`.
   */
  readonly deliverySource?: "package" | "own";
  readonly srsFile: string;
  /** The witness identity trusted at setup; `poc mcp` refuses a witness that describes itself otherwise. */
  readonly witness: WitnessIdentity;
  /**
   * A Sepolia JSON-RPC endpoint (https, no credentials in the userinfo) for resolving workers' ENS names. Optional:
   * without it (and without `ENS_RPC_URL` at `poc mcp` time) `resolve_worker` and `hire_worker` answer that ENS is
   * not configured.
   */
  readonly ensRpcUrl?: string;
  /** An override of viem's Sepolia Universal Resolver address. Optional. */
  readonly ensUniversalResolver?: string;
  /**
   * Delegated mode (specs/delegated-d.md DH-5, OD-3): the ENS names R may hire as sub-workers (`checkHire`'s
   * allowed names). Configuration only, never a constant in code. Optional: without it a delegated hire is refused.
   */
  readonly childNames?: readonly string[];
  /**
   * Who runs the TLS session and the proof of the paid calls of tasks created from now on (requester-executor design
   * 7): chosen at setup, never changed by anything else. A configuration without the field (written before the modes
   * existed) is `witness-executor`: the mode its user set up under. Existing tasks keep the mode recorded in their
   * own home (`mode.json`). `worker-executor` (worker-executor design 12) is written only by a setup that selected it
   * with its acknowledgement; a toolkit released before that mode reads such a configuration as incomplete and refuses
   * to start, rather than running its tasks in another mode.
   */
  readonly executionMode?: TaskExecutionMode;
  /**
   * Set only by `poc setup --mode requester-executor --acceptance` or `poc setup --mode worker-executor --acceptance`
   * for a payer on the witness's published acceptance list: this user takes part in restricted acceptance. Never a
   * default.
   */
  readonly acceptance?: true;
  /**
   * The asset the tasks created from now on pay the witness Router in (requester-executor design 14.4, requirement
   * Z-9). Written ONLY as `"zusdc"`, and only by `poc setup --inbound zusdc` after it showed what that means; a
   * configuration without the field — every one written before the asset could be chosen, and every one that pays in
   * USDC — is `usdc`. A task keeps the asset of its own mandate; nothing changes it afterwards.
   */
  readonly inboundAsset?: InboundAsset;
}

/** The inbound asset of the tasks this configuration creates: `usdc` unless the configuration says `zusdc`. */
export function inboundAssetChoice(config: Pick<PocConfig, "inboundAsset">): InboundAsset {
  return config.inboundAsset ?? "usdc";
}

/** The mode of the tasks this configuration creates. */
export function executionModeOf(config: Pick<PocConfig, "executionMode">): TaskExecutionMode {
  return config.executionMode ?? "witness-executor";
}

/** 1 to 16 distinct ENS names (the delegated terms' bound). */
export function childNamesValid(names: unknown): names is string[] {
  return Array.isArray(names) && names.length >= 1 && names.length <= 16 && new Set(names).size === names.length && names.every((name) => isEnsName(name));
}

/** The ENS settings in the form `ensConfigFromEnv` reads; `ENS_RPC_URL` / `ENS_UNIVERSAL_RESOLVER` in `env` win. */
export function ensEnvOf(config: Pick<PocConfig, "ensRpcUrl" | "ensUniversalResolver">, env: Readonly<Record<string, string | undefined>>): { readonly ENS_RPC_URL?: string; readonly ENS_UNIVERSAL_RESOLVER?: string } {
  const set = (value: string | undefined): string | undefined => (value === undefined || value.trim() === "" ? undefined : value);
  const rpc = set(env["ENS_RPC_URL"]) ?? config.ensRpcUrl;
  const resolver = set(env["ENS_UNIVERSAL_RESOLVER"]) ?? config.ensUniversalResolver;
  return { ...(rpc === undefined ? {} : { ENS_RPC_URL: rpc }), ...(resolver === undefined ? {} : { ENS_UNIVERSAL_RESOLVER: resolver }) };
}

export function defaultDataDir(env: Readonly<Record<string, string | undefined>>): string {
  const fromEnv = env["POC_DATA_DIR"];
  return path.resolve(fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv : path.join(os.homedir(), ".subetha-proof-of-call"));
}

export function configFile(dataDir: string): string {
  return path.join(dataDir, "config.json");
}

/** Where the tasks and the record of committed hires live (the requester core's base directory). */
export function tasksDir(dataDir: string): string {
  return path.join(dataDir, "tasks");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isAbsolutePath = (value: unknown): value is string => typeof value === "string" && path.isAbsolute(value) && value.length <= 4096;
const isHex64 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function parseConfig(value: unknown): PocConfig | undefined {
  if (!isRecord(value) || value["version"] !== CONFIG_VERSION) return undefined;
  const witness = value["witness"];
  if (!isRecord(witness)) return undefined;
  const ok =
    isWitnessOrigin(value["witnessOrigin"]) &&
    typeof value["routerUrl"] === "string" &&
    isWitnessOrigin(value["routerUrl"]) &&
    isAbsolutePath(value["fundingKeyFile"]) &&
    isChecksumAddress(value["payerAddress"]) &&
    isAbsolutePath(value["routerAccessFile"]) &&
    isAbsolutePath(value["deliveryBin"]) &&
    isHex64(value["deliverySha256"]) &&
    (value["deliverySource"] === undefined || value["deliverySource"] === "package" || value["deliverySource"] === "own") &&
    isAbsolutePath(value["srsFile"]) &&
    isChecksumAddress(witness["routerRecipient"]) &&
    typeof witness["executorVersion"] === "string" &&
    typeof witness["catalogueVersion"] === "string" &&
    typeof witness["seenAtMs"] === "number" &&
    (value["ensRpcUrl"] === undefined || (typeof value["ensRpcUrl"] === "string" && value["ensRpcUrl"].length <= 2048)) &&
    (value["ensUniversalResolver"] === undefined || (typeof value["ensUniversalResolver"] === "string" && /^0x[0-9a-fA-F]{40}$/.test(value["ensUniversalResolver"]))) &&
    (value["childNames"] === undefined || childNamesValid(value["childNames"])) &&
    (value["executionMode"] === undefined || value["executionMode"] === "witness-executor" || value["executionMode"] === "requester-executor" || value["executionMode"] === "worker-executor") &&
    (value["acceptance"] === undefined || value["acceptance"] === true) &&
    // Absent = USDC. Any other value than the two assets makes the configuration incomplete: it is never read as USDC.
    (value["inboundAsset"] === undefined || value["inboundAsset"] === "usdc" || value["inboundAsset"] === "zusdc");
  return ok ? (value as unknown as PocConfig) : undefined;
}

export function readConfig(dataDir: string): PocConfig | undefined {
  return parseConfig(readJson(configFile(dataDir), 64 * 1024));
}

/**
 * A file that holds a secret: a regular file (not a link), owned by this user, readable by nobody else, small.
 * The reason is a fixed phrase; the file's content is never part of it.
 */
export function privateFileTrouble(file: string): string | undefined {
  // Metadata only: the descriptor is checked and closed without reading the content.
  const opened = openPrivateFile(file);
  if (!opened.ok) return opened.reason;
  closeSync(opened.fd);
  return undefined;
}

const MAX_SECRET_FILE_BYTES = 4096;

/**
 * Opens a secret file without following a link (`O_NOFOLLOW`) and without blocking on a FIFO (`O_NONBLOCK`), and
 * checks type, owner, mode and size on that descriptor (`fstat`). The caller reads from (and closes) the same
 * descriptor, so the file checked is the file read.
 */
function openPrivateFile(file: string): { readonly ok: true; readonly fd: number } | { readonly ok: false; readonly reason: string } {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    return { ok: false, reason: (error as { code?: unknown }).code === "ELOOP" ? "is a symbolic link (give the file itself)" : "does not exist or cannot be read" };
  }
  let reason: string | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) reason = "is not a regular file";
    else if (typeof process.getuid === "function" && stat.uid !== process.getuid()) reason = "is not owned by this user";
    else if ((stat.mode & 0o077) !== 0) reason = "can be read by other users (run: chmod 600 on it)";
    else if (stat.size > MAX_SECRET_FILE_BYTES) reason = "is larger than expected";
  } catch {
    reason = "does not exist or cannot be read";
  }
  if (reason !== undefined) {
    closeSync(fd);
    return { ok: false, reason };
  }
  return { ok: true, fd };
}

/** A secret file's content, read bounded from the descriptor that `openPrivateFile` checked. */
export function readPrivateFile(file: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
  const opened = openPrivateFile(file);
  if (!opened.ok) return opened;
  const fd = opened.fd;
  try {
    const buffer = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > MAX_SECRET_FILE_BYTES) return { ok: false, reason: "is larger than expected" };
    }
    return { ok: true, text: buffer.subarray(0, length).toString("utf8") };
  } catch {
    return { ok: false, reason: "does not exist or cannot be read" };
  } finally {
    closeSync(fd);
  }
}

/** The funding key from its file, or `undefined`. Called at signing time only; the value is not kept or logged. */
export function readFundingKey(file: string): string | undefined {
  const read = readPrivateFile(file);
  if (!read.ok) return undefined;
  const text = read.text.trim();
  return /^0x[0-9a-fA-F]{64}$/.test(text) ? text : undefined;
}

/** The key file's public address, or a fixed reason. The key is read, used for the derivation and dropped. */
export function fundingKeyAddress(file: string): { readonly ok: true; readonly address: string } | { readonly ok: false; readonly reason: string } {
  const read = readPrivateFile(file);
  if (!read.ok) return { ok: false, reason: `the funding key file ${read.reason}` };
  const key = read.text.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return { ok: false, reason: "the funding key file does not hold one 0x-prefixed 32-byte hex key" };
  try {
    return { ok: true, address: privateKeyToAccount(key as `0x${string}`).address };
  } catch {
    return { ok: false, reason: "the funding key file does not hold a valid secp256k1 key" };
  }
}

export interface RouterAccess {
  readonly principalId: string;
  readonly token: string;
}

/** The witness's shared Router principal from its file (mode 0600), or a fixed reason. */
export function readRouterAccess(file: string): { readonly ok: true; readonly access: RouterAccess } | { readonly ok: false; readonly reason: string } {
  const read = readPrivateFile(file);
  if (!read.ok) return { ok: false, reason: `the Router access file ${read.reason}` };
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    raw = undefined;
  }
  const value = /^[\x21-\x7e]{1,512}$/;
  if (!isRecord(raw) || typeof raw["principalId"] !== "string" || typeof raw["token"] !== "string" || !value.test(raw["principalId"]) || !value.test(raw["token"])) {
    return { ok: false, reason: 'the Router access file must be JSON {"principalId": "…", "token": "…"}' };
  }
  return { ok: true, access: { principalId: raw["principalId"], token: raw["token"] } };
}

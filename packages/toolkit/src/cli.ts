/**
 * `poc`: the SubEtha Proof of Call requester toolkit.
 *
 *   poc setup   check prerequisites, record the funding key file, the Router access file, the delivery binary and the
 *               SRS, read and show the witness identity, write the configuration
 *   poc mcp     the requester MCP server over stdio (calls run on SubEtha's witness)
 *   poc audit <taskId>   read-only audit of a finished task from the saved evidence
 *
 * Secrets are never taken from the command line: the funding key and the Router token are named by file path. An
 * argument that looks like a private key is refused before anything else happens.
 */
import { runAudit } from "./audit.js";
import { defaultDataDir } from "./config.js";
import { runMcp } from "./mcp.js";
import { TOOLKIT_VERSION } from "./pins.js";
import { setup } from "./setup.js";

const VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  setup: ["data-dir", "witness", "router-url", "funding-key-file", "router-access-file", "delivery-bin", "srs", "ens-rpc-url", "ens-universal-resolver"],
  mcp: ["data-dir"],
  audit: ["data-dir"],
});
const BOOLEAN_FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({ setup: ["pinned-build"], mcp: [], audit: [] });

export const USAGE = [
  `poc ${TOOLKIT_VERSION}: SubEtha Proof of Call requester toolkit (Base Sepolia test funds only)`,
  "",
  "  poc setup --witness <https origin> --funding-key-file <path> --router-access-file <path>",
  "            --delivery-bin <path> --srs <path> [--ens-rpc-url <https Sepolia RPC>] [--ens-universal-resolver <address>]",
  "            [--router-url <https origin>] [--pinned-build] [--data-dir <dir>]",
  "  poc mcp [--data-dir <dir>]",
  "  poc audit <taskId> [--data-dir <dir>]",
  "",
  "The funding key and the Router token are read from files (chmod 600), never from the command line.",
  "Data directory: --data-dir, else POC_DATA_DIR, else ~/.subetha-proof-of-call.",
  "ENS: poc mcp uses ENS_RPC_URL (and ENS_UNIVERSAL_RESOLVER) when set, else the values given to setup.",
].join("\n");

/** Anything that looks like a 32-byte hex secret (with or without 0x), anywhere in an argument. */
export function looksLikeSecret(arg: string): boolean {
  return /(?:0x)?[0-9a-fA-F]{64}/.test(arg);
}

export type Parsed = { readonly ok: true; readonly command: string; readonly positional: readonly string[]; readonly values: Readonly<Record<string, string>>; readonly flags: ReadonlySet<string> } | { readonly ok: false; readonly message: string };

export function parseArgs(argv: readonly string[]): Parsed {
  if (argv.some(looksLikeSecret)) return { ok: false, message: "poc: refused: an argument looks like a private key or token. Put secrets in a file (chmod 600) and pass its path; never put them on the command line, where shell history and process listings keep them." };
  const [command, ...rest] = argv;
  if (command === undefined || !(command in VALUE_FLAGS)) return { ok: false, message: USAGE };
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS[command]!.includes(name)) {
      flags.add(name);
      continue;
    }
    // An unknown option is never echoed: it may be a secret typed as `--token=…` or similar.
    if (!VALUE_FLAGS[command]!.includes(name)) return { ok: false, message: `poc ${command}: unknown option (not repeated here)\n\n${USAGE}` };
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) return { ok: false, message: `poc ${command}: --${name} needs a value` };
    values[name] = value;
    index += 1;
  }
  if (command !== "audit" && positional.length > 0) return { ok: false, message: `poc ${command}: unexpected argument\n\n${USAGE}` };
  if (command === "audit" && positional.length > 1) return { ok: false, message: USAGE };
  return { ok: true, command, positional, values, flags };
}

export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-v") {
    process.stdout.write(`${TOOLKIT_VERSION}\n`);
    return 0;
  }
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(`${USAGE}\n`);
    return argv.length === 0 ? 2 : 0;
  }
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n`);
    return 2;
  }
  const dataDirGiven = parsed.values["data-dir"] !== undefined;
  const dataDir = dataDirGiven ? defaultDataDir({ POC_DATA_DIR: parsed.values["data-dir"] }) : defaultDataDir(env);
  if (parsed.command === "setup") {
    const value = (flag: string, ...names: string[]): string | undefined => parsed.values[flag] ?? names.map((name) => env[name]).find((entry) => entry !== undefined && entry.trim() !== "");
    const done = await setup({
      dataDir,
      dataDirGiven,
      ...optional("witnessOrigin", value("witness", "SUBETHA_WITNESS_ORIGIN")),
      ...optional("routerUrl", value("router-url")),
      ...optional("fundingKeyFile", value("funding-key-file")),
      ...optional("routerAccessFile", value("router-access-file")),
      ...optional("deliveryBin", value("delivery-bin", "SUBETHA_ZKTLS_DELIVERY_BIN")),
      ...optional("srsFile", value("srs", "DELIVERY_SRS_DAT", "SUBETHA_ZKTLS_SRS_DAT")),
      // From the flags only: an ENS_RPC_URL in the environment is read by poc mcp itself and never copied into the
      // configuration (it may carry an API key).
      ...optional("ensRpcUrl", value("ens-rpc-url")),
      ...optional("ensUniversalResolver", value("ens-universal-resolver")),
      requirePinned: parsed.flags.has("pinned-build"),
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      now: Date.now,
      print: (line) => void process.stdout.write(`${line}\n`),
    });
    return done ? 0 : 1;
  }
  if (parsed.command === "mcp") {
    await runMcp(dataDir, env);
    return -1; // keeps running; the server exits the process itself
  }
  const audited = await runAudit(dataDir, parsed.positional[0], env, (line) => void process.stdout.write(`${line}\n`));
  return audited ? 0 : 1;
}

function optional<K extends string>(key: K, value: string | undefined): { [P in K]?: string } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: string };
}

export function start(): void {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      if (code >= 0) process.exitCode = code;
    },
    (error: unknown) => {
      // Error text from dependencies can carry URLs or key material: print a fixed line only.
      process.stderr.write(`poc: failed (${error instanceof Error ? error.name : "error"})\n`);
      process.exit(1);
    },
  );
}

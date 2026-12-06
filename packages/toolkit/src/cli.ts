/**
 * `poc`: the SubEtha Proof of Call requester toolkit.
 *
 *   poc setup   check prerequisites, record the funding key file, the Router access file, the delivery binary and the
 *               SRS, read and show the witness identity, write the configuration
 *   poc mcp     the requester MCP server over stdio (each task's paid calls run in the execution mode the task was
 *               created in: on this machine through the witness's Verifier front, on SubEtha's executor, or on the
 *               hired worker's own host)
 *   poc audit <taskId>   read-only audit of a finished task from the saved evidence
 *   poc fetch-srs        download the BN254 SRS (size and sha256 checked), only when asked
 *   poc serve            the requester as a service (and its submit / status / result requests)
 *   poc quarantine-resolve <taskId>   with the requester stopped: lifts a task's quarantine once nothing of any
 *               recorded run is alive (`resolve.ts`: its locks, its check and its exit codes)
 *
 * Secrets are never taken from the command line: the funding key and the Router token are named by file path. An
 * argument that looks like a private key is refused before anything else happens.
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";

import type { InboundAsset } from "../../protocol/src/index.js";
import { privateDir } from "../../runtime/src/fsutil.js";
import { runAudit } from "./audit.js";
import { defaultDataDir } from "./config.js";
import { runMcp } from "./mcp.js";
import { TOOLKIT_VERSION } from "./pins.js";
import { runQuarantineResolve } from "./resolve.js";
import { runServe } from "./serve.js";
import { connectDaemon } from "./serve-client.js";
import { setup, type ModeSelection } from "./setup.js";
import { defaultSrsFile, runFetchSrs } from "./srs.js";

const VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  setup: ["data-dir", "witness", "router-url", "funding-key-file", "router-access-file", "delivery-bin", "srs", "ens-rpc-url", "ens-universal-resolver", "child-names", "mode", "inbound"],
  mcp: ["data-dir"],
  audit: ["data-dir"],
  "fetch-srs": ["data-dir", "out"],
  serve: ["data-dir", "name", "task", "apis", "per-call", "total", "max-calls", "expires-min", "max-children", "child-names", "wait"],
  // No option skips its check: there is none to give.
  "quarantine-resolve": ["data-dir", "child"],
});
const BOOLEAN_FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({ setup: ["pinned-build", "use-packaged-delivery", "acknowledge-executor-plaintext", "acknowledge-worker-executor", "acceptance"], mcp: [], audit: [], "fetch-srs": [], serve: ["delegated"], "quarantine-resolve": [] });
const SERVE_SUBCOMMANDS = ["submit", "status", "result"];

export const USAGE = [
  `poc ${TOOLKIT_VERSION}: SubEtha Proof of Call requester toolkit (Base Sepolia test funds only)`,
  "",
  "  poc setup --witness <https origin> --funding-key-file <path> --router-access-file <path>",
  "            [--delivery-bin <path> [--pinned-build] | --use-packaged-delivery] [--srs <path>]",
  "            [--ens-rpc-url <https Sepolia RPC>] [--ens-universal-resolver <address>]",
  "            [--router-url <https origin>] [--child-names <ens,…>] [--data-dir <dir>]",
  "            [--mode requester-executor [--acceptance] | --mode witness-executor --acknowledge-executor-plaintext",
  "             | --mode worker-executor --acknowledge-worker-executor [--acceptance]]",
  "            [--inbound usdc | --inbound zusdc]",
  "  poc fetch-srs [--out <file>] [--data-dir <dir>]   download the BN254 SRS (134,283,392 bytes, sha256 checked)",
  "  poc mcp [--data-dir <dir>]",
  "  poc audit <taskId> [--data-dir <dir>]",
  "  poc serve [--data-dir <dir>]          the requester as a service: hires keep running after your session closes",
  "  poc serve submit --name <ens> --task <text> --apis <id,…> --per-call <n> --total <n> --max-calls <n>",
  "            --expires-min <n> [--delegated --max-children <n> --child-names <ens,…>] [--data-dir <dir>]",
  "  poc serve status <taskId> [--wait <seconds>] [--data-dir <dir>]",
  "  poc serve result <taskId> [--data-dir <dir>]",
  "  poc quarantine-resolve <taskId> [--child <childId>] [--data-dir <dir>]",
  "            with the requester stopped: lifts a task's quarantine once nothing of any recorded run is alive",
  "",
  "The zkTLS delivery binary: the prebuilt one npm installs with this package (macOS arm64, Linux arm64; its sha256 is",
  "pinned), or your own build with --delivery-bin. Setup keeps the choice of the last setup; --use-packaged-delivery",
  "switches back to the npm package. The SRS: poc fetch-srs writes <data dir>/srs/bn254_g1.dat and setup finds it",
  "there; setup itself downloads nothing.",
  "Execution mode: setup selects requester-executor (this machine runs the TLS session and the proof of each paid",
  "call; about 2 GiB of free memory) when the witness offers it. When it does not, setup stops; it never selects the",
  "other mode on its own. witness-executor (SubEtha's executor will see the request and the response in plaintext) is",
  "selected only with --mode witness-executor --acknowledge-executor-plaintext. --acceptance is for a payer on the",
  "witness's published acceptance list while the mode is in restricted acceptance. A task keeps the mode it was",
  "created in; a call is never run in the other mode.",
  "worker-executor (the hired worker runs the TLS session and the proof on its own host) is selected only with",
  "--mode worker-executor --acknowledge-worker-executor, after setup prints what that mode means: while the witness",
  "offers it in restricted acceptance, also --acceptance for a payer on its list. Setup proposes it only at the",
  "mode's public stage; it never selects it, or any other mode, on its own.",
  "Inbound asset: tasks pay the witness Router in test USDC, to the Router recipient setup shows and pins. --inbound",
  "zusdc selects test zUSDC instead, only when the witness advertises it (with --acceptance while it is in restricted",
  "acceptance) and after setup prints what it means: each payment goes to its own order's address, taken from the",
  "witness Router's quote, with no pinned recipient. Setup never selects it on its own, and never changes a",
  "configuration's asset without --inbound. A task keeps the asset of its mandate; it is never paid in the other one.",
  "While poc serve runs, poc mcp on the same data directory is its front end (local socket only).",
  "Sub-workers (delegated mode) need their names in the configuration: poc setup --child-names <ens,…>.",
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
  if (command === "serve") {
    const [sub, ...more] = positional;
    if (sub !== undefined && !SERVE_SUBCOMMANDS.includes(sub)) return { ok: false, message: `poc serve: unknown subcommand (not repeated here)\n\n${USAGE}` };
    if (sub === undefined || sub === "submit" ? more.length > 0 : more.length !== 1) return { ok: false, message: USAGE };
    return { ok: true, command, positional, values, flags };
  }
  const takesTaskId = command === "audit" || command === "quarantine-resolve";
  if (!takesTaskId && positional.length > 0) return { ok: false, message: `poc ${command}: unexpected argument\n\n${USAGE}` };
  if (takesTaskId && positional.length > 1) return { ok: false, message: USAGE };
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
    // The mode comes from the flags only, never from the environment. Typing the acknowledged choice is offered
    // only when both ends are a terminal; otherwise setup is non-interactive and stops without the flags.
    const selection = setupSelection(parsed.values, parsed.flags, process.stdin.isTTY === true && process.stdout.isTTY === true ? askLine : undefined);
    if (!selection.ok) {
      process.stderr.write(`${selection.message}\n`);
      return 2;
    }
    // The inbound asset comes from the flag only, never from the environment; any other value is refused, not read
    // as USDC.
    const inbound = setupInbound(parsed.values);
    if (!inbound.ok) {
      process.stderr.write(`${inbound.message}\n`);
      return 2;
    }
    const done = await setup({
      selection: selection.selection,
      ...(inbound.inbound === undefined ? {} : { inbound: inbound.inbound }),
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
      ...optional("childNames", value("child-names")),
      requirePinned: parsed.flags.has("pinned-build"),
      usePackagedDelivery: parsed.flags.has("use-packaged-delivery"),
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      now: Date.now,
      print: (line) => void process.stdout.write(`${line}\n`),
    });
    return done ? 0 : 1;
  }
  if (parsed.command === "fetch-srs") {
    const out = parsed.values["out"];
    // The default location is inside the data directory, which is private (0700) like everything else in it.
    if (out === undefined) privateDir(dataDir);
    const fetched = await runFetchSrs(out === undefined ? defaultSrsFile(dataDir) : path.resolve(out), (line) => void process.stdout.write(`${line}\n`), (line) => void process.stderr.write(`${line}\n`));
    if (fetched && out !== undefined) process.stdout.write(`Use it with: poc setup --srs ${path.resolve(out)} …\n`);
    if (fetched && out === undefined) process.stdout.write("poc setup finds it there; no --srs is needed.\n");
    return fetched ? 0 : 1;
  }
  if (parsed.command === "mcp") {
    await runMcp(dataDir, env);
    return -1; // keeps running; the server exits the process itself
  }
  if (parsed.command === "serve") {
    const sub = parsed.positional[0];
    if (sub === undefined) {
      await runServe(dataDir, env);
      return -1; // keeps running until SIGTERM / SIGINT
    }
    return serveRequest(dataDir, sub, parsed.positional[1], parsed.values, parsed.flags.has("delegated"), (line) => void process.stdout.write(`${line}\n`));
  }
  if (parsed.command === "quarantine-resolve") {
    // Its exit code says what was and was not changed (0, 1, 2, 3, 4, 5: `resolve.ts`).
    return runQuarantineResolve(dataDir, parsed.positional[0], parsed.values["child"], (line) => void process.stdout.write(`${line}\n`));
  }
  const audited = await runAudit(dataDir, parsed.positional[0], env, (line) => void process.stdout.write(`${line}\n`));
  return audited ? 0 : 1;
}

/**
 * The mode selection of one `poc setup` run, from its flags. Always a selection, also when no mode flag was given:
 * setup then applies its mode rule (requester-executor when offered, else it stops) rather than skipping it.
 */
export function setupSelection(values: Readonly<Record<string, string>>, flags: ReadonlySet<string>, ask?: (question: string) => Promise<string>): { readonly ok: true; readonly selection: ModeSelection } | { readonly ok: false; readonly message: string } {
  const mode = values["mode"];
  // The message names the two modes it named before worker-executor existed (a test of the earlier task compares it
  // exactly); the usage text lists all three.
  if (mode !== undefined && mode !== "requester-executor" && mode !== "witness-executor" && mode !== "worker-executor") return { ok: false, message: "poc setup: --mode must be requester-executor or witness-executor" };
  return {
    ok: true,
    selection: {
      ...(mode === undefined ? {} : { mode }),
      acknowledgeExecutorPlaintext: flags.has("acknowledge-executor-plaintext"),
      // Present only when given: a selection without it is the one the earlier modes always had.
      ...(flags.has("acknowledge-worker-executor") ? { acknowledgeWorkerExecutor: true } : {}),
      acceptance: flags.has("acceptance"),
      ...(ask === undefined ? {} : { ask }),
    },
  };
}

/**
 * `--inbound` of one `poc setup` run: `usdc`, `zusdc`, or not given. Anything else is an error (the value is not
 * repeated), never a default.
 */
export function setupInbound(values: Readonly<Record<string, string>>): { readonly ok: true; readonly inbound?: InboundAsset } | { readonly ok: false; readonly message: string } {
  const inbound = values["inbound"];
  if (inbound === undefined) return { ok: true };
  if (inbound !== "usdc" && inbound !== "zusdc") return { ok: false, message: "poc setup: --inbound must be usdc or zusdc" };
  return { ok: true, inbound };
}

/** One line typed at the terminal (interactive setup only). */
async function askLine(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question(question);
  } finally {
    terminal.close();
  }
}

/** `poc serve submit|status|result`: one request to the running service over its local socket. */
export async function serveRequest(dataDir: string, sub: string, taskId: string | undefined, values: Readonly<Record<string, string>>, delegated: boolean, print: (line: string) => void): Promise<number> {
  const client = await connectDaemon(dataDir);
  if (client === undefined) {
    print("poc serve: no requester service is running on this data directory (start it with: poc serve)");
    return 1;
  }
  try {
    const list = (value: string | undefined): string[] => (value === undefined ? [] : value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""));
    const int = (value: string | undefined): number => (value !== undefined && /^[0-9]{1,9}$/.test(value) ? Number(value) : Number.NaN);
    let result;
    if (sub === "submit") {
      if (!delegated && (values["max-children"] !== undefined || values["child-names"] !== undefined)) {
        print("poc serve submit: --max-children and --child-names need --delegated");
        return 2;
      }
      result = await client.request("submit", {
        name: values["name"] ?? "",
        task: values["task"] ?? "",
        allowedApis: list(values["apis"]),
        perCallMax: values["per-call"] ?? "",
        totalMax: values["total"] ?? "",
        maxCalls: int(values["max-calls"]),
        expiresInMinutes: int(values["expires-min"]),
        ...(delegated ? { delegated: { maxChildren: int(values["max-children"] ?? "1"), childNames: list(values["child-names"]) } } : {}),
      });
    } else if (sub === "status") {
      result = await client.request("task_status", { taskId: taskId ?? "", ...(values["wait"] === undefined ? {} : { waitSeconds: int(values["wait"]) }) });
    } else {
      result = await client.request("get_result", { taskId: taskId ?? "" });
    }
    print(JSON.stringify(result.ok ? result.value : { error: result.error, detail: result.detail }, null, 2));
    return result.ok ? 0 : 1;
  } catch {
    print("poc serve: the requester service did not answer");
    return 1;
  } finally {
    client.close();
  }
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

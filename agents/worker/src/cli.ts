/**
 * Worker agent (B) command line.
 *
 *   work   run one handed-over API call under the Router's Verifier and return the proof bundle and a report
 *
 * The worker needs only the zkTLS lab binary and the SRS file. It has no Router credentials, no funding key and no
 * decryption key, and it never calls the Router API.
 *
 * Optional identity: `AGENT_WORKER_IDENTITY_KEY_FILE` names a file holding the worker's own key (the key of the
 * address its ENS name resolves to). When set, every result is signed with it. The key is read from the file, never
 * from an argument, and is never printed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { workerSignerFromKey } from "../../../packages/identity/src/sign.js";
import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { work } from "./work.js";

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "work") {
    process.stderr.write("usage: worker work --call N [--handoff DIR] [--work-dir DIR] [--skip-api]\n");
    process.exit(2);
  }
  const env = process.env;
  const handoffDir = path.resolve(argOf(args, "handoff") ?? env["AGENT_HANDOFF_DIR"] ?? "handoff");
  const workDir = path.resolve(argOf(args, "work-dir") ?? env["AGENT_WORKER_HOME"] ?? "worker-home");
  const call = Number(argOf(args, "call"));
  if (!Number.isSafeInteger(call) || call < 1) {
    process.stderr.write("worker: missing --call N\n");
    process.exit(2);
  }
  // Only the two lab variables and PATH are read; nothing else from the environment reaches the lab binary.
  const lab = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: env["SUBETHA_ZKTLS_DELIVERY_BIN"], SUBETHA_ZKTLS_LAB_DIR: env["SUBETHA_ZKTLS_LAB_DIR"], SUBETHA_ZKTLS_SRS_DAT: env["SUBETHA_ZKTLS_SRS_DAT"], PATH: env["PATH"] });
  if (!lab.ok) {
    process.stderr.write(`worker: ${lab.reason}\n`);
    process.exit(1);
  }
  let identity;
  const keyFile = env["AGENT_WORKER_IDENTITY_KEY_FILE"];
  if (keyFile !== undefined && keyFile !== "") {
    let keyText: string | undefined;
    try {
      keyText = readFileSync(keyFile, "utf8");
    } catch {
      keyText = undefined;
    }
    identity = keyText === undefined ? undefined : workerSignerFromKey(keyText);
    if (identity === undefined) {
      process.stderr.write("worker: AGENT_WORKER_IDENTITY_KEY_FILE does not hold a usable key\n");
      process.exit(1);
    }
    process.stderr.write(`worker: signing results as ${identity.address}\n`);
  }
  const result = await work(
    { lab: lab.lab, log: (line) => void process.stderr.write(`${line}\n`), ...(identity === undefined ? {} : { identity }) },
    { taskFile: path.join(handoffDir, "task.json"), handoffCallDir: path.join(handoffDir, `call-${call}`), workDir, skipApi: args.includes("--skip-api") },
  );
  process.stdout.write(`${JSON.stringify(result.ok ? { returned: result.resultFile, bundle: result.result.bundleFile ?? null, deliverable: result.result.deliverable, ...(result.result.identity === undefined ? {} : { signedBy: result.result.identity.signer }) } : result, null, 2)}\n`);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`worker: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

/**
 * Worker agent (B) command line.
 *
 *   work   run one handed-over API call under the Router's Verifier and return the proof bundle and a report
 *
 * The worker needs only the zkTLS lab binary and the SRS file. It has no Router credentials, no funding key and no
 * decryption key, and it never calls the Router API.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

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
  const handoffDir = path.resolve(argOf(args, "handoff") ?? env["DELEGATE_HANDOFF_DIR"] ?? "handoff");
  const workDir = path.resolve(argOf(args, "work-dir") ?? env["DELEGATE_WORKER_HOME"] ?? "worker-home");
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
  const result = await work(
    { lab: lab.lab, log: (line) => void process.stderr.write(`${line}\n`) },
    { taskFile: path.join(handoffDir, "task.json"), handoffCallDir: path.join(handoffDir, `call-${call}`), workDir, skipApi: args.includes("--skip-api") },
  );
  process.stdout.write(`${JSON.stringify(result.ok ? { returned: result.resultFile, bundle: result.result.bundleFile ?? null, deliverable: result.result.deliverable } : result, null, 2)}\n`);
  if (!result.ok) process.exit(1);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`worker: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

/**
 * One ENS resolution from the command line, for operators and the live check of task T5a:
 *
 *   ENS_RPC_URL=<https Sepolia RPC> npx tsx packages/identity/src/resolve-cli.ts <name>
 *
 * Prints the snapshot (or the refusal code) as JSON. The name and the RPC come from the command line and the
 * environment only.
 */
import { ensConfigFromEnv, resolveWorker, viemEnsReader } from "./ens.js";

async function main(): Promise<number> {
  const name = process.argv[2];
  if (name === undefined) {
    process.stderr.write("usage: ENS_RPC_URL=<https Sepolia RPC> resolve-cli <name>\n");
    return 2;
  }
  const config = ensConfigFromEnv(process.env);
  if (!config.ok) {
    process.stderr.write(`${config.reason}\n`);
    return 2;
  }
  const outcome = await resolveWorker(viemEnsReader(config.config), name);
  process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
  return outcome.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  () => {
    process.stderr.write("resolve failed\n");
    process.exit(1);
  },
);

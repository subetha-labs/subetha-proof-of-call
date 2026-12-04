import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ensHireSeam, ensResolutionFromEnv, type EnsHireSeam, type EnsResolutionPort, type EnsSeamDeps } from "../../../agents/requester/src/hire-ens.js";
import { routerFromAccess } from "../../../agents/requester/src/router.js";
import type { RequesterTransport } from "../../../agents/requester/src/transport-local.js";
import { WitnessTransport } from "../../../agents/requester/src/transport-witness.js";
import { ceilingFromEnv, HireBudget } from "../../../agents/requester-mcp/src/budget.js";
import { RequesterCore } from "../../../agents/requester-mcp/src/core.js";
import { exitWith, lockMessage, toolkitServerFor } from "../../../agents/requester-mcp/src/tools.js";
import { ensEnvOf, readConfig, readFundingKey, readRouterAccess, privateFileTrouble, tasksDir, type PocConfig } from "./config.js";
import { platformRefusal, trustedLab } from "./delivery.js";
import { DEFAULT_CEILINGS, INBOUND, TOOLKIT_VERSION } from "./pins.js";
import { fetchWitnessDescription, providersOfCatalogue } from "./witness-client.js";

/**
 * `poc mcp` (requirements P-1): the requester MCP server over stdio, configured for the witness transport. Everything
 * comes from `<data dir>/config.json` written by `poc setup`; nothing secret is taken from the command line. Standard
 * output carries the MCP protocol only: every message of this module goes to standard error.
 *
 * Before serving, it re-checks what setup trusted: the witness describes itself with the same origin and Router
 * recipient, the delivery binary has the same sha256, and the key and access files are still private.
 */
export async function runMcp(dataDir: string, env: Readonly<Record<string, string | undefined>>): Promise<void> {
  const die = (reason: string): never => {
    process.stderr.write(`poc mcp: ${reason}\n`);
    process.exit(1);
  };
  const refusal = platformRefusal();
  if (refusal !== undefined) return die(refusal);
  const config = readConfig(dataDir);
  if (config === undefined) return die(`no complete configuration in ${dataDir}; run: poc setup`);
  const keyTrouble = privateFileTrouble(config.fundingKeyFile);
  if (keyTrouble !== undefined) return die(`the funding key file ${keyTrouble}`);
  const access = readRouterAccess(config.routerAccessFile);
  if (!access.ok) return die(access.reason);
  const lab = await trustedLab(config, env["PATH"]);
  if (!lab.ok) return die(lab.reason);

  const maxTotal = ceilingFromEnv("REQUESTER_MAX_TOTAL_ATOMIC", env["REQUESTER_MAX_TOTAL_ATOMIC"], DEFAULT_CEILINGS.maxTotalAtomic);
  if (!maxTotal.ok) return die(maxTotal.reason);
  const maxPerCall = ceilingFromEnv("REQUESTER_MAX_PER_CALL_ATOMIC", env["REQUESTER_MAX_PER_CALL_ATOMIC"], DEFAULT_CEILINGS.maxPerCallAtomic);
  if (!maxPerCall.ok) return die(maxPerCall.reason);

  const described = await fetchWitnessDescription(config.witnessOrigin);
  if (!described.ok) return die(`could not read the witness description (${described.reason})`);
  if (described.value.routerRecipient !== config.witness.routerRecipient) return die("the witness's Router recipient differs from the one trusted at setup; nothing is served. Run poc setup again to review it.");
  const catalogue = providersOfCatalogue(described.value, maxPerCall.value);
  if (!catalogue.ok) return die(`the witness catalogue cannot be used (${catalogue.reason})`);

  // The key is read from its file each time something is signed, and dropped after. An inbound offer is signed only
  // when it pays the Router recipient trusted at setup, on Base Sepolia, in test USDC (checked before the key is read).
  const readKey = (): string | undefined => readFundingKey(config.fundingKeyFile);
  const router = routerFromAccess({ baseUrl: config.routerUrl, principalId: access.access.principalId, token: access.access.token }, readKey, { payTo: config.witness.routerRecipient, network: INBOUND.network, asset: INBOUND.asset });
  const signText = (text: string): Promise<string> => router.signPersonal!(text);

  const transportFor = (home: string): RequesterTransport => new WitnessTransport({ home, witnessOrigin: config.witnessOrigin, access: access.access, signText });
  // ENS settings are checked before the data directory is taken; an invalid one refuses to start.
  const ens = toolkitEns(config, env, { router, lab: lab.lab, transportFor, requester: config.payerAddress });
  if (!ens.ok) return die(ens.reason);

  const baseDir = tasksDir(dataDir);
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) return die(lockMessage(opened, "the toolkit's data directory"));
  const core = new RequesterCore({
    router,
    lab: lab.lab,
    providers: catalogue.providers,
    limits: { maxTotalAtomic: maxTotal.value, maxPerCallAtomic: maxPerCall.value, maxCalls: 6, maxExpiryMinutes: 60 },
    budget: opened.budget,
    baseDir,
    inbound: { network: INBOUND.network, asset: INBOUND.asset },
    trust: "mozilla",
    // No worker runs on this machine: workers are hired by ENS name (RequesterCore.hireEns).
    startWorker: () => {
      throw new Error("local workers are not part of the toolkit");
    },
    transportFor,
    ...(ens.seam === undefined ? {} : { hireEns: ens.seam }),
    secrets: [access.access.token],
    parties: { requester: config.payerAddress, routerInbound: config.witness.routerRecipient },
  });
  const server = toolkitServerFor(core, TOOLKIT_VERSION, ens.resolve === undefined ? {} : { resolve: ens.resolve });
  const transport = new StdioServerTransport();
  exitWith(core, transport);
  await server.connect(transport);
  process.stderr.write(`poc mcp: serving (witness ${config.witnessOrigin}, payer ${config.payerAddress}, ${catalogue.providers.length} paid API(s)${catalogue.leftOut.length === 0 ? "" : `, ${catalogue.leftOut.length} above the per-call ceiling left out`}, ENS ${ens.seam === undefined ? "not configured" : "on"})\n`);
}

/**
 * The ENS side of `poc mcp`: the resolution port (for `resolve_worker`) and the hire seam (`RequesterCore` deps
 * `hireEns`, over the same transport as every other paid call). The RPC comes from `ENS_RPC_URL` /
 * `ENS_UNIVERSAL_RESOLVER` when set, else from the configuration written by `poc setup`; with neither, both are absent
 * (the tools answer that ENS is not configured). A set but invalid value is a refusal.
 */
export function toolkitEns(
  config: Pick<PocConfig, "ensRpcUrl" | "ensUniversalResolver">,
  env: Readonly<Record<string, string | undefined>>,
  deps: Omit<EnsSeamDeps, "resolve"> & { readonly resolve?: EnsResolutionPort },
): { readonly ok: true; readonly resolve?: EnsResolutionPort; readonly seam?: EnsHireSeam } | { readonly ok: false; readonly reason: string } {
  const settings = ensEnvOf(config, env);
  let resolve = deps.resolve;
  if (resolve === undefined) {
    if (settings.ENS_RPC_URL === undefined) return { ok: true };
    const port = ensResolutionFromEnv(settings);
    if (!port.ok) return port;
    resolve = port.resolve;
  }
  return { ok: true, resolve, seam: ensHireSeam({ ...deps, resolve }) };
}

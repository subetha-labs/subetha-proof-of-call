import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ensHireSeam, ensResolutionFromEnv, type EnsHireSeam, type EnsResolutionPort, type EnsSeamDeps, type WorkerConnection } from "../../../agents/requester/src/hire-ens.js";
import { routerFromAccess, type RouterPort } from "../../../agents/requester/src/router.js";
import { httpGrantWitnessAccess } from "../../../agents/requester/src/worker-execution-port.js";
import { ceilingFromEnv, HireBudget } from "../../../agents/requester-mcp/src/budget.js";
import { RequesterCore, WORKER_EXECUTOR_MODE, type CoreDeps, type Provider, type Result } from "../../../agents/requester-mcp/src/core.js";
import { exitWith, lockMessage, toolkitServerFor, type ToolkitCore } from "../../../agents/requester-mcp/src/tools.js";
import type { Lab } from "../../runtime/src/lab.js";
import { ZUSDC_PIN, type InboundPin } from "../../protocol/src/index.js";
import { ensEnvOf, executionModeOf, inboundAssetChoice, readConfig, readFundingKey, readRouterAccess, privateFileTrouble, tasksDir, type PocConfig } from "./config.js";
import { platformRefusal, trustedLab } from "./delivery.js";
import { MODE_DETAIL_TEXT, modeDecision, modesAvailableText, transportForHome, workerExecutorFor, type InboundWiring, type ModeDeps } from "./mode.js";
import { DEFAULT_CEILINGS, DELIVERY_SHA256_PINS, INBOUND, INBOUND_ASSETS, TOOLKIT_VERSION } from "./pins.js";
import { connectDaemon, DaemonCore } from "./serve-client.js";
import { fetchWitnessDescription, providersOfCatalogue, type ModeAdvertisement, type WitnessDescription } from "./witness-client.js";

/** Everything a requester core needs except the data directory it owns. */
export interface PreparedRequester {
  readonly config: PocConfig;
  readonly deps: Omit<CoreDeps, "budget" | "baseDir">;
  readonly resolve?: EnsResolutionPort;
  /** Whether new work (listing the paid APIs, a mandate, a hire) can be taken now. Existing tasks never ask it. */
  readonly newWork: NewWorkGate;
  readonly summary: string;
}

/**
 * Tests only; the commands never set these. Stand-ins for what a test cannot have for real — the Router (its quote,
 * signing and purchase routes), the lab binaries, the ENS resolution and the worker connection's pin and CA — and the
 * clock of the hires. Everything else (the configuration, the key file read at signing time, the witness description
 * and grant routes over HTTP, the transports, the per-home mode selection, the ENS hire seam) is the production wiring.
 */
export interface TestPorts {
  readonly router?: RouterPort;
  readonly lab?: Lab;
  readonly ens?: { readonly resolve: EnsResolutionPort; readonly connection?: WorkerConnection };
  readonly clock?: { readonly now: () => number; readonly sleep: (ms: number) => Promise<void> };
}

/** How long a usable description answers the gate before it is read again (new hires and paid calls), ms. */
export const DESCRIPTION_FRESH_MS = 30_000;
/** After a failed read the refusal is repeated without asking the witness: 2 s, doubling per failure, at most 30 s. */
export const DESCRIPTION_RETRY_MIN_MS = 2_000;
export const DESCRIPTION_RETRY_MAX_MS = 30_000;

/** The refusal of new work while the witness catalogue is not known. */
export const NEW_WORK_REFUSED = "witness_description_unavailable";
export function newWorkRefusal(reason: string): string {
  return `${reason}. New hires are refused until the witness description can be read and used; tasks that already exist are still recovered, verified and audited.`;
}

export interface NewWorkGate {
  /** Reads the description again when the catalogue is not known yet. Never throws. */
  ready(): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: typeof NEW_WORK_REFUSED; readonly detail: string }>;
}

/**
 * The requester core as the tools see it, with new work behind the gate: `list_providers`, `create_mandate` and
 * `hire_worker` are refused with `witness_description_unavailable` while the catalogue is not known; everything
 * about existing tasks (status, result, audit) goes straight to the core.
 */
export function gatedCore(core: RequesterCore, gate: NewWorkGate): ToolkitCore {
  const through = async <T>(work: () => Result<T> | Promise<Result<T>>): Promise<Result<T>> => {
    const ready = await gate.ready();
    return ready.ok ? work() : core.guarded<T>(ready);
  };
  return {
    listProviders: () => through<unknown>(() => core.listProviders()),
    createMandate: (input) => through<unknown>(() => core.createMandate(input)),
    hireEns: (input) => through<unknown>(() => core.hireEns(input)),
    waitStatus: (taskId, waitSeconds) => core.waitStatus(taskId, waitSeconds),
    getResult: (taskId) => core.getResult(taskId),
    auditTask: (taskId) => core.auditTask(taskId),
    guarded: (result) => core.guarded(result),
  };
}

/**
 * The checks and wiring shared by `poc mcp` and `poc serve`: the configuration written by `poc setup`, re-checked
 * against what setup trusted (the witness describes itself with the same origin and Router recipient, the delivery
 * binary has the same sha256, the key and access files are still private), the ceilings, the witness catalogue, the
 * Router client (the key is read from its file at signing time only), the transport of each task's execution mode
 * (`transportForHome`), the mode of new tasks (`modeFor`) and the ENS seam. `die` never returns.
 */
export async function prepareRequester(dataDir: string, env: Readonly<Record<string, string | undefined>>, die: (reason: string) => never, options: { readonly log?: (line: string) => void; readonly fetch?: typeof fetch; readonly now?: () => number; readonly mode?: Pick<ModeDeps, "srsPin" | "deliveryPins" | "platform" | "now" | "request">; readonly ports?: TestPorts } = {}): Promise<PreparedRequester> {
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

  // The witness description gives what NEW work needs: the catalogue of paid APIs, checked against the Router
  // recipient trusted at setup. Tasks that already exist need none of it (their mandate, their mode and their call
  // records are on disk, and payments are pinned to the configured recipient), so a description that cannot be read
  // or used does not stop the start: existing tasks are recovered, verified and audited (requirement C-2), and new
  // hires are refused until a later read succeeds. A readable description that names ANOTHER Router recipient is
  // not unavailability: nothing is served, as before.
  const say = options.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const providers: Provider[] = [];
  let leftOut = 0;
  let lastAdvertisement: ModeAdvertisement | undefined;
  // The asset the tasks created by this configuration pay in (design 14.4): USDC unless setup recorded zUSDC. It
  // decides, together and never apart: the mandates' `inbound`, the Router profile of each paid API (the catalogue
  // entry of that asset), the one pin the signer holds, and what a task of the other asset is refused for.
  const inboundAsset = inboundAssetChoice(config);
  const inboundToken = INBOUND_ASSETS[inboundAsset];
  const membership = { acceptance: config.acceptance === true, payer: config.payerAddress };
  // The last description the gate found usable (the inbound check of a USDC task reads it; see `InboundWiring`).
  let lastDescription: WitnessDescription | undefined;
  type Load = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly recipientChanged?: true };
  const load = async (): Promise<Load> => {
    const described = await fetchWitnessDescription(config.witnessOrigin, options.fetch);
    if (!described.ok) return { ok: false, reason: `the witness description cannot be read (${described.reason})` };
    if (described.value.routerRecipient !== config.witness.routerRecipient) return { ok: false, recipientChanged: true, reason: "the witness's Router recipient differs from the one trusted at setup; run poc setup again to review it" };
    lastAdvertisement = described.value.executionModes;
    // USDC: the call as it always was (two arguments). zUSDC: only the APIs the catalogue advertises in zUSDC, each
    // on the Router profile of its zUSDC entry; an API without one is not offered at all, never in USDC instead.
    const catalogue = inboundAsset === "usdc" ? providersOfCatalogue(described.value, maxPerCall.value) : providersOfCatalogue(described.value, maxPerCall.value, inboundAsset, membership);
    if (!catalogue.ok) return { ok: false, reason: `the witness catalogue cannot be used (${catalogue.reason})` };
    // The core reads this array at every use: filling it is what makes the paid APIs known to it.
    providers.splice(0, providers.length, ...catalogue.providers);
    leftOut = catalogue.leftOut.length;
    lastDescription = described.value;
    return { ok: true };
  };
  const clock = options.now ?? Date.now;
  const first = await load();
  if (!first.ok && first.recipientChanged === true) return die("the witness's Router recipient differs from the one trusted at setup; nothing is served. Run poc setup again to review it.");
  // ONE gate for everything that could lead to a new purchase: new hires (the tools) and every paid call's `reserve`
  // (the transports, also of resumed tasks and of sub-workers). Its answer is the last read of the description — it
  // was readable, its catalogue usable, its Router recipient the trusted one — and is never a snapshot kept for
  // good: a good answer is used for DESCRIPTION_FRESH_MS, then read again; a refusal is repeated without asking the
  // witness for a wait that doubles from DESCRIPTION_RETRY_MIN_MS up to DESCRIPTION_RETRY_MAX_MS, then read again.
  // Overlapping requests share one read. Nothing here needs a restart.
  let last: Load = first;
  let readAt = clock();
  let failures = first.ok ? 0 : 1;
  let pending: Promise<Load> | undefined;
  const current = async (): Promise<Load> => {
    const wait = last.ok ? DESCRIPTION_FRESH_MS : Math.min(DESCRIPTION_RETRY_MAX_MS, DESCRIPTION_RETRY_MIN_MS * 2 ** Math.min(failures - 1, 10));
    if (clock() - readAt < wait) return last;
    pending ??= load()
      .then((result) => {
        if (result.ok && !last.ok) say(`poc: the witness description is usable again: ${providers.length} paid API(s); new hires and paid calls are accepted`);
        if (!result.ok && last.ok) say(`poc: ${newWorkRefusal(result.reason)}`);
        // A catalogue that is no longer vouched for is not offered: the core knows no paid API until a good read.
        if (!result.ok) providers.splice(0, providers.length);
        if (!result.ok) lastDescription = undefined;
        failures = result.ok ? 0 : failures + 1;
        last = result;
        readAt = clock();
        return result;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
  const newWork: NewWorkGate = {
    async ready() {
      const now = await current();
      return now.ok ? { ok: true } : { ok: false, error: NEW_WORK_REFUSED, detail: newWorkRefusal(now.reason) };
    },
  };
  /** The same gate as a transport's pre-quote check: no quote, signature or purchase while it refuses. */
  const spendGate = async (): Promise<{ ok: true } | { ok: false; reason: typeof NEW_WORK_REFUSED }> => {
    const now = await current();
    if (now.ok) return { ok: true };
    say(`poc: paid call refused before any quote: ${NEW_WORK_REFUSED} (${now.reason}). Nothing was quoted or signed. Calls that were already paid are still recovered, proved and verified.`);
    return { ok: false, reason: NEW_WORK_REFUSED };
  };

  // The key is read from its file each time something is signed, and dropped after. The signer holds ONE pin, the one
  // of the configured asset, checked before the key is read (design 14.3):
  //  - USDC: an inbound offer is signed only when it pays the Router recipient trusted at setup, on Base Sepolia, in
  //    test USDC;
  //  - zUSDC: there is no recipient to pin, so the signer applies every row of `ZUSDC_PIN` to the quote the offer
  //    belongs to (network, token, rail, domain, nonce, validity, the 150 s lifetime bound, the 0.02 cap, the
  //    recipient being the quote's own) and signs nothing in USDC.
  // No recipient check through the Coordinator is configured (`PlanCallDeps.recipientCheck` stays unset).
  const readKey = (): string | undefined => readFundingKey(config.fundingKeyFile);
  const inboundPin: InboundPin = inboundAsset === "zusdc" ? ZUSDC_PIN : { asset: "usdc", network: INBOUND.network, assetAddress: INBOUND.asset, payTo: config.witness.routerRecipient };
  const productionRouter = routerFromAccess({ baseUrl: config.routerUrl, principalId: access.access.principalId, token: access.access.token }, readKey, inboundPin, clock);
  const router = options.ports?.router ?? productionRouter;
  const labPort = options.ports?.lab ?? lab.lab;
  // The funding key's EIP-191 signature (execution requests, and the grants of worker-executor mode): always the
  // production client's, which reads the key from its file at signing time only. A test's Router stand-in never signs.
  const signText = (text: string): Promise<string> => productionRouter.signPersonal!(text);

  // The transport of each task is the one of the mode recorded in its home (requester-executor design 7): never the
  // other one, whatever the witness says now. A refusal for the mode is said on standard error (or in the service log).
  // Every transport also runs the inbound check before a quote (`inboundDecision`): the asset of the task's own
  // mandate against this configuration's, the zUSDC catalogue entry of the profile about to be quoted, and the
  // restricted profiles.
  const inboundWiring: InboundWiring = { asset: inboundAsset, described: () => lastDescription };
  const transportFor = transportForHome({ ...options.mode, config, access: access.access, signText, log: say, spendGate, inbound: inboundWiring, ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(env["PATH"] === undefined ? {} : { pathEnv: env["PATH"] }) });
  // Worker-executor mode, per home (tasks 4A, WT1): WR3's factory and mode members for a home recorded in that mode,
  // from what is built above for the other transports — the configured witness origin with the same Router access
  // (the owner credentials of the grant routes), the same `signText` (no second key read, no new secret), the payer
  // address — and the published delivery pins. Given whatever the configured mode is: a task keeps the mode it was
  // created in. No `WitnessTransport` is made for such a home (`transportFor` gives it one that refuses everything).
  const hireClock = options.ports?.clock;
  const workerExecutorForHome = workerExecutorFor({
    config,
    mode: { witness: httpGrantWitnessAccess({ origin: config.witnessOrigin, access: access.access }), signText, payerAddress: config.payerAddress, deliveryPins: DELIVERY_SHA256_PINS, ...(hireClock === undefined ? {} : { now: hireClock.now, sleep: hireClock.sleep }) },
    spendGate,
    log: say,
    inbound: inboundWiring,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  // New tasks are created in the configured mode. The server starts whatever the witness says about it; what a
  // requester-executor or worker-executor task will meet right now is only stated.
  const mode = executionModeOf(config);
  const offered = modeDecision({ mode, acceptance: config.acceptance === true, payer: config.payerAddress, advertisement: lastAdvertisement });
  // The description read NOW for a decision about a new hire's mode (not the gate's copy, which may be up to
  // DESCRIPTION_FRESH_MS old): bounded as every read of it (15 s, 256 KiB, no redirect). A read that fails, or a
  // description naming another Router recipient, is a refusal — never an older answer.
  const freshModes = async (): Promise<{ readonly ok: true; readonly advertisement: ModeAdvertisement } | { readonly ok: false; readonly detail: string }> => {
    const described = await fetchWitnessDescription(config.witnessOrigin, options.fetch);
    if (!described.ok) return { ok: false, detail: `The witness description cannot be read now (${described.reason}), so no mode is known to be available.` };
    if (described.value.routerRecipient !== config.witness.routerRecipient) return { ok: false, detail: "The witness's Router recipient differs from the one trusted at setup; run poc setup again to review it." };
    return { ok: true, advertisement: described.value.executionModes };
  };
  // Worker-executor mode: a new hire is refused `mode_unavailable` (with the modes offered now) before anything is
  // resolved or committed when the witness does not offer the mode to this configuration NOW (design 12, WC-2).
  const modeAvailability: CoreDeps["modeAvailability"] =
    mode === WORKER_EXECUTOR_MODE
      ? {
          check: async () => {
            const fresh = await freshModes();
            if (!fresh.ok) return { ok: false, detail: `Worker-executor mode cannot be confirmed: ${fresh.detail}` };
            const decision = modeDecision({ mode, ...membership, advertisement: fresh.advertisement });
            return decision.ok ? { ok: true } : { ok: false, detail: `Worker-executor mode is not available (${MODE_DETAIL_TEXT[decision.detail]}). ${modesAvailableText(fresh.advertisement, membership)}` };
          },
          note: () => `The hire could not be run in worker-executor mode (the worker did not commit to it for this witness and a published delivery binary, or the witness does not offer it). It was refused before anything was quoted, signed or paid, and nothing was run in another mode. ${modesAvailableText(lastAdvertisement, membership)}`,
        }
      : undefined;
  // Design 12: another mode named explicitly for ONE hire (`hire_worker`'s `mode`), read narrowly: only a mode that needs
  // no acknowledgement beyond what setup already showed for every configuration — requester-executor (setup prints its
  // lines and selects it without a flag) — and only when the witness offers it to this configuration now. The two modes
  // that setup selects only with an acknowledgement (witness-executor: the plaintext notice; worker-executor: the lines
  // of design 11.1) are never selected from a tool input: they need `poc setup` with that acknowledgement.
  const modeChoice: CoreDeps["modeChoice"] = {
    check: async (named) => {
      if (named !== "requester-executor") return { ok: false, detail: `${named} mode is selected only by poc setup with its acknowledgement (${named === WORKER_EXECUTOR_MODE ? "--mode worker-executor --acknowledge-worker-executor" : "--mode witness-executor --acknowledge-executor-plaintext"}), never from a tool input.` };
      const fresh = await freshModes();
      if (!fresh.ok) return { ok: false, detail: `requester-executor mode cannot be confirmed: ${fresh.detail}` };
      const decision = modeDecision({ mode: named, ...membership, advertisement: fresh.advertisement });
      return decision.ok ? { ok: true } : { ok: false, detail: `requester-executor mode is not available (${MODE_DETAIL_TEXT[decision.detail]}). ${modesAvailableText(fresh.advertisement, membership)}` };
    },
  };
  const apis = first.ok ? `${providers.length} paid API(s)${leftOut === 0 ? "" : `, ${leftOut} above the per-call ceiling left out`}` : `no paid APIs yet: ${newWorkRefusal(first.reason)}`;
  // ENS settings are checked before the data directory is taken; an invalid one refuses to start.
  const ens = toolkitEns(config, env, {
    router,
    lab: labPort,
    transportFor,
    workerExecutorFor: workerExecutorForHome,
    requester: config.payerAddress,
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.ports?.ens === undefined ? {} : { resolve: options.ports.ens.resolve, ...(options.ports.ens.connection === undefined ? {} : { connection: options.ports.ens.connection }) }),
    ...(hireClock === undefined ? {} : { now: hireClock.now, sleep: hireClock.sleep }),
  });
  if (!ens.ok) return die(ens.reason);
  const refusedText = offered.ok ? "" : ` (${MODE_DETAIL_TEXT[offered.detail]}: ${mode === WORKER_EXECUTOR_MODE ? "new hires and paid calls of such tasks are refused" : "paid calls of such tasks are refused"} ${offered.reason} until that changes; they are never run in ${mode === WORKER_EXECUTOR_MODE ? "another" : "the other"} mode)`;
  return {
    config,
    deps: {
      router,
      lab: labPort,
      providers,
      limits: { maxTotalAtomic: maxTotal.value, maxPerCallAtomic: maxPerCall.value, maxCalls: 6, maxExpiryMinutes: 60 },
      // The mandates' `inbound`: the token ADDRESS of the configured asset (`inboundAssetOf` maps it back).
      inbound: { network: inboundToken.network, asset: inboundToken.asset },
      trust: "mozilla",
      // No worker runs on this machine: workers are hired by ENS name (RequesterCore.hireEns).
      startWorker: () => {
        throw new Error("local workers are not part of the toolkit");
      },
      transportFor,
      modeFor: () => mode,
      ...(modeAvailability === undefined ? {} : { modeAvailability }),
      modeChoice,
      ...(ens.seam === undefined ? {} : { hireEns: ens.seam }),
      secrets: [access.access.token],
      parties: { requester: config.payerAddress, routerInbound: config.witness.routerRecipient },
      ...(config.childNames === undefined ? {} : { childNames: config.childNames }),
    },
    ...(ens.resolve === undefined ? {} : { resolve: ens.resolve }),
    newWork,
    summary: `witness ${config.witnessOrigin}, payer ${config.payerAddress}, ${apis}, ENS ${ens.seam === undefined ? "not configured" : "on"}, new tasks in ${mode} mode${refusedText}${inboundAsset === "zusdc" ? ", new tasks pay in test zUSDC (per-order recipient taken from the witness Router's quote; no pinned recipient)" : ""}`,
  };
}

/**
 * `poc mcp` (requirements P-1): the requester MCP server over stdio, against the configured witness. Everything
 * comes from `<data dir>/config.json` written by `poc setup`; nothing secret is taken from the command line. Standard
 * output carries the MCP protocol only: every message of this module goes to standard error.
 *
 * When a `poc serve` daemon owns the data directory (its local socket answers), `poc mcp` is only its front end:
 * every tool is answered by the daemon, which keeps running every accepted hire after this session closes
 * (specs/delegated-d.md DS-3). Otherwise it owns the data directory itself, as before.
 */
export async function runMcp(dataDir: string, env: Readonly<Record<string, string | undefined>>): Promise<void> {
  const die = (reason: string): never => {
    process.stderr.write(`poc mcp: ${reason}\n`);
    process.exit(1);
  };
  const daemon = await connectDaemon(dataDir);
  if (daemon !== undefined) {
    const core = new DaemonCore(daemon);
    const server = toolkitServerFor(core, TOOLKIT_VERSION);
    const transport = new StdioServerTransport();
    const end = (): void => {
      daemon.close();
      process.exit(0);
    };
    transport.onclose = end;
    process.stdin.once("end", end);
    process.once("SIGTERM", end);
    process.once("SIGINT", end);
    process.once("SIGHUP", end);
    await server.connect(transport);
    process.stderr.write("poc mcp: serving as the front end of the running poc serve (hires keep running after this session ends)\n");
    return;
  }
  const prepared = await prepareRequester(dataDir, env, die);
  const baseDir = tasksDir(dataDir);
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) return die(lockMessage(opened, "the toolkit's data directory"));
  const core = new RequesterCore({ ...prepared.deps, budget: opened.budget, baseDir });
  const server = toolkitServerFor(gatedCore(core, prepared.newWork), TOOLKIT_VERSION, prepared.resolve === undefined ? {} : { resolve: prepared.resolve });
  const transport = new StdioServerTransport();
  exitWith(core, transport);
  await server.connect(transport);
  process.stderr.write(`poc mcp: serving (${prepared.summary})\n`);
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

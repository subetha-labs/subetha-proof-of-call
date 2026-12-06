import { existsSync } from "node:fs";
import path from "node:path";

import { ensConfigFromEnv } from "../../identity/src/ens.js";
import { BODY_PRIVACY_STATE, isWitnessOrigin, type BodyPrivacyState, type InboundAsset } from "../../protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../runtime/src/fsutil.js";
import { WORKER_EXECUTOR_MODE, type TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";
import { workerExecutorDisclosureLines, ZUSDC_DISCLOSURES } from "../../../agents/requester/src/plan-call.js";
import { childNamesValid, CONFIG_VERSION, configFile, executionModeOf, fundingKeyAddress, inboundAssetChoice, readConfig, readRouterAccess, type PocConfig } from "./config.js";
import { absoluteAsWritten, buildSteps, checkDeliveryBinary, checkSrs, insideDeliveryPackage, packagedDeliveryBin } from "./delivery.js";
import { MODE_DETAIL_TEXT, modeDecision } from "./mode.js";
import { deliveryPackageName, INBOUND, INBOUND_ASSETS, PLATFORMS, ROUTER_SOURCE, TOOLKIT_VERSION } from "./pins.js";
import { defaultSrsFile } from "./srs.js";
import { fetchWitnessDescription, inboundEntriesOf, providersOfCatalogue, type ModeAdvertisement, type WitnessDescription } from "./witness-client.js";

/**
 * `poc setup` (requirements P-1, P-3): checks the prerequisites, records where the funding key, the Router access
 * file, the delivery binary and the SRS are, reads the witness's description and shows the identity it will trust,
 * and writes `<data dir>/config.json`. It never spends, never downloads or builds anything, and never prints or
 * copies a key or token: only file paths and public values are written. Re-running it re-checks and rewrites the
 * configuration.
 *
 * The delivery binary: the one named with `--delivery-bin`; else, with `--use-packaged-delivery`, the prebuilt one
 * npm installed for this platform; else the choice of the last setup (its own build at its path, or the npm package);
 * else the prebuilt one. A packaged binary is accepted only with the pinned sha256, a configured own build that is
 * gone is not replaced, and bytes other than the ones the last setup recorded need the binary named again. The
 * choice is recorded as `deliverySource`. The SRS: the file
 * named with `--srs`, else the one of the last setup, else `poc fetch-srs`'s default location when a file is there.
 *
 * The execution mode (requester-executor design 7, requirement C-1): `requester-executor` when the witness offers it
 * generally. When it does not (the statement is omitted, malformed, withdrawn or restricted, or the description cannot
 * be read) setup STOPS and writes nothing; it never selects `witness-executor` on its own. That mode is selected only
 * by `--mode witness-executor --acknowledge-executor-plaintext` (interactive: by typing its name after the notice).
 * `--mode requester-executor --acceptance` selects a mode in restricted acceptance, for a payer on the witness's
 * published list only. A setup that stops leaves an existing configuration file byte-identical.
 *
 * Worker-executor mode (worker-executor design 12; requirements WC-1, WDD-4, WO-2). The hired worker runs the TLS
 * session and the proof on its own host. It is selected only by `--mode worker-executor` with
 * `--acknowledge-worker-executor` (interactive: by typing its name), after the lines of design 11.1 are printed, and:
 *  - before the public stage, only with `--acceptance` for a payer on the witness's published list, while the witness
 *    offers the mode in restricted acceptance;
 *  - at the public stage, when the witness lists it in `modes` AND this release's body-privacy state is
 *    "demonstrated" (the public stage is closed in any other state: requirement WO-2). Only then, and only for a setup
 *    run without `--mode`, setup PROPOSES it: it prints the lines and selects it with the acknowledgement; without it
 *    setup stops and writes nothing (it never falls back to another mode, and an existing configuration stays
 *    byte-identical).
 * In every other case a setup without `--mode` behaves exactly as before this mode existed.
 */
export interface ModeSelection {
  /** `--mode`. */
  readonly mode?: TaskExecutionMode;
  /** `--acknowledge-executor-plaintext` (with `--mode witness-executor` only). */
  readonly acknowledgeExecutorPlaintext?: boolean;
  /** `--acknowledge-worker-executor` (with `--mode worker-executor`, or to accept setup's proposal of that mode). */
  readonly acknowledgeWorkerExecutor?: boolean;
  /** `--acceptance` (with `--mode requester-executor` or `--mode worker-executor` only). */
  readonly acceptance?: boolean;
  /** Interactive setup only: shows a question and resolves with the line typed. Absent: non-interactive. */
  readonly ask?: (question: string) => Promise<string>;
}

/** The notice of the acknowledged choice (design 7, verbatim). */
export const EXECUTOR_PLAINTEXT_NOTICE = "SubEtha's executor will see the request and the response in plaintext";
/** Why `--acceptance` is refused for an address the witness does not list (design 7, verbatim). */
export const ACCEPTANCE_REFUSAL = "this address is not on the witness's acceptance list";
/** What setup says when it stops for the mode. */
export const MODE_STOP = "Setup stops here: it never selects the other mode on its own.";
export const WITNESS_EXECUTOR_HINT = `To use witness-executor mode instead, run setup again with: --mode witness-executor --acknowledge-executor-plaintext (${EXECUTOR_PLAINTEXT_NOTICE}).`;

/** Both modes and what requester-executor costs (requirement C-4), shown where the user decides. */
export const MODE_LINES: readonly string[] = Object.freeze([
  "requester-executor (selected when the witness offers it): this machine runs the TLS session and the proof of each paid call, and SubEtha's executor is not used. The witness still sees the request, including its payment header, the status line and the receipt header.",
  "  Machine requirement: 2 GiB of free memory (measured on an Apple-silicon Mac: about 4.2 s and 1.5 GiB for the proof of one call). Supported platforms: those with a pinned delivery binary (darwin-arm64, linux-arm64).",
  "  Not recommended on links around 1 Mbit/s or below: there the session can take longer than the payment credential lasts, and a call can fail after it was paid. Nothing is refunded.",
  "  A session cannot be repeated: if the connection drops or this machine stops after the attach was sent, the call ends not verified although the Provider may have been paid.",
  `witness-executor (only by explicit choice): the executor on the witness host runs the TLS session and the proof. ${EXECUTOR_PLAINTEXT_NOTICE}.`,
]);

type ModeChoice = { readonly ok: true; readonly mode: TaskExecutionMode; readonly acceptance: boolean } | { readonly ok: false; readonly line: string; readonly hints: readonly string[] };

/** The flag that acknowledges worker-executor mode's lines (design 12). */
export const WORKER_EXECUTOR_ACKNOWLEDGEMENT = "--acknowledge-worker-executor";
/** What is printed before worker-executor mode is selected or proposed: the lines of design 11.1, for the state. */
export function workerExecutorNotice(state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  return workerExecutorDisclosureLines(state);
}
export const WORKER_EXECUTOR_HINT = `To use worker-executor mode, run setup again with: --mode worker-executor ${WORKER_EXECUTOR_ACKNOWLEDGEMENT} (and, while the witness offers it only in restricted acceptance, --acceptance for a payer on its list).`;

/**
 * Whether worker-executor mode is at its public stage for this toolkit: the witness lists it in `modes` AND this
 * release's body-privacy state is "demonstrated" (requirement WO-2: the public stage is closed in any other state).
 */
function workerExecutorPublic(advertisement: ModeAdvertisement | undefined, state: BodyPrivacyState): boolean {
  return state === "demonstrated" && advertisement?.ok === true && advertisement.modes.includes(WORKER_EXECUTOR_MODE);
}

/**
 * Worker-executor mode, selected by name (`--mode worker-executor`) or proposed (`proposed`). The lines of design 11.1
 * are printed first; the acknowledgement (flag, or the name typed) is required in every case; the mode must be
 * public, or offered in restricted acceptance to this configuration's listed payer with `--acceptance`.
 */
async function chooseWorkerExecutor(selection: ModeSelection, advertisement: ModeAdvertisement | undefined, payer: string | undefined, state: BodyPrivacyState, print: (line: string) => void, proposed: boolean): Promise<ModeChoice> {
  const stop = (line: string, hints: readonly string[] = []): ModeChoice => ({ ok: false, line, hints });
  const acceptance = selection.acceptance === true;
  if (selection.acknowledgeExecutorPlaintext === true) return stop("--acknowledge-executor-plaintext goes with --mode witness-executor only");
  if (payer === undefined) return stop("the execution mode was not selected: the payer address is not known (see the funding key above)");
  const restricted = advertisement?.ok === true ? advertisement.restricted : undefined;
  const listed = restricted !== undefined && restricted.payers.includes(payer);
  if (acceptance && advertisement?.ok === true && !listed) return stop(`--acceptance refused: ${ACCEPTANCE_REFUSAL}`);
  // Where the mode stands for this configuration: public, or restricted acceptance with membership, or neither.
  const isPublic = workerExecutorPublic(advertisement, state);
  const inRestricted = advertisement?.ok === true && advertisement.restricted?.modes.includes(WORKER_EXECUTOR_MODE) === true;
  if (!isPublic) {
    if (advertisement === undefined || !advertisement.ok) return stop(`worker-executor mode is not available (${MODE_DETAIL_TEXT[advertisement === undefined ? "description_unreadable" : advertisement.reason]}). ${MODE_STOP}`);
    if (advertisement.modes.includes(WORKER_EXECUTOR_MODE)) return stop(`worker-executor mode is not available: the witness lists it as public, but the public stage is closed in this toolkit's release (the body-privacy state is "${state}", not "demonstrated"). ${MODE_STOP}`);
    if (!inRestricted) return stop(`worker-executor mode is not available (${MODE_DETAIL_TEXT.worker_executor_not_offered}). ${MODE_STOP}`);
    if (!acceptance) return stop(`worker-executor mode is not available (${MODE_DETAIL_TEXT.worker_executor_restricted_acceptance_not_selected}). ${MODE_STOP}`, [listed ? `Your payer address is on the witness's acceptance list: to take part in restricted acceptance, run setup again with --mode worker-executor --acceptance ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}.` : "Restricted acceptance is for the payer addresses the witness lists; yours is not one of them."]);
    if (!listed) return stop(`--acceptance refused: ${ACCEPTANCE_REFUSAL}`);
  }
  // The lines the acknowledgement is about, for this release's body-privacy state.
  print(proposed ? "  Proposed: worker-executor (the witness offers it publicly). Before it is selected:" : "  worker-executor: before it is selected:");
  for (const line of workerExecutorNotice(state)) print(`    ${line}`);
  if (selection.acknowledgeWorkerExecutor === true) return { ok: true, mode: WORKER_EXECUTOR_MODE, acceptance };
  if (selection.ask !== undefined) {
    const answer = await selection.ask(`  Type worker-executor to select that mode with these lines acknowledged (anything else stops setup): `);
    if (answer.trim() === WORKER_EXECUTOR_MODE) return { ok: true, mode: WORKER_EXECUTOR_MODE, acceptance };
  }
  return stop(`worker-executor mode needs ${WORKER_EXECUTOR_ACKNOWLEDGEMENT} (the lines above acknowledged). ${MODE_STOP}`, proposed ? [`To accept the proposal, run setup again with ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}. To use another mode, name it: --mode requester-executor, or --mode witness-executor --acknowledge-executor-plaintext.`] : []);
}

/**
 * Why an existing worker-executor configuration is not touched by a setup that names no mode (review 1 of WT1): such a
 * setup never changes it or writes it again — not to requester-executor when that is offered, not to drop its
 * `acceptance` — it stops, writes nothing, and says which explicit option keeps it or changes it.
 */
export function workerExecutorKeptLine(acceptance: boolean): { readonly line: string; readonly hints: readonly string[] } {
  return {
    line: `this configuration is in worker-executor mode${acceptance ? " (restricted acceptance)" : ""}; a setup without --mode never changes it or writes it again. ${MODE_STOP}`,
    hints: [
      `To keep worker-executor mode and run setup again: --mode worker-executor ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}${acceptance ? " --acceptance" : ""}.`,
      "To change the mode for tasks created from now on, name it: --mode requester-executor, or --mode witness-executor --acknowledge-executor-plaintext. Existing tasks keep the mode they were created in.",
    ],
  };
}

/**
 * Design 7's setup rule. Nothing here falls back: every path to `witness-executor` passes the acknowledgement.
 *
 * An existing configuration (`previous`): for the two earlier modes C3's rule applies unchanged — a setup without
 * `--mode` applies the default rule again, so a witness-executor configuration becomes requester-executor when that mode
 * is offered (said with "the execution mode changes from …"), and a requester-executor one stops when it is not. A
 * worker-executor configuration is never changed by a setup without `--mode` (`workerExecutorKeptLine`), except by
 * accepting the public-stage proposal of that same mode with its acknowledgement.
 */
async function chooseMode(selection: ModeSelection, advertisement: ModeAdvertisement | undefined, payer: string | undefined, print: (line: string) => void, state: BodyPrivacyState = BODY_PRIVACY_STATE, previous?: { readonly mode: TaskExecutionMode; readonly acceptance: boolean }, profileAcceptance = false): Promise<ModeChoice> {
  const stop = (line: string, hints: readonly string[] = []): ModeChoice => ({ ok: false, line, hints });
  if (previous?.mode === WORKER_EXECUTOR_MODE && selection.mode === undefined && !(selection.acknowledgeWorkerExecutor === true && workerExecutorPublic(advertisement, state))) {
    const kept = workerExecutorKeptLine(previous.acceptance);
    return stop(kept.line, kept.hints);
  }
  const acknowledged = selection.acknowledgeExecutorPlaintext === true;
  const acceptance = selection.acceptance === true;
  const typed = async (): Promise<boolean> => {
    if (selection.ask === undefined) return false;
    print(`  ${EXECUTOR_PLAINTEXT_NOTICE}.`);
    return (await selection.ask("  Type witness-executor to select that mode with this acknowledgement (anything else stops setup): ")).trim() === "witness-executor";
  };
  // Worker-executor mode: named, or proposed at its public stage to a setup that names no mode.
  if (selection.mode === WORKER_EXECUTOR_MODE) return chooseWorkerExecutor(selection, advertisement, payer, state, print, false);
  if (selection.acknowledgeWorkerExecutor === true && (selection.mode !== undefined || !workerExecutorPublic(advertisement, state))) return stop(`${WORKER_EXECUTOR_ACKNOWLEDGEMENT} goes with --mode worker-executor only (or with setup's proposal of that mode at its public stage)`);
  if (selection.mode === undefined && !acknowledged && !acceptance && workerExecutorPublic(advertisement, state)) return chooseWorkerExecutor(selection, advertisement, payer, state, print, true);
  if (selection.mode === "witness-executor") {
    // `--acceptance` with this mode exists for one thing only: a RESTRICTED PROFILE (design 7's matrix, the
    // witness-executor rows) — a zUSDC entry in restricted acceptance (`--inbound zusdc`), or, in either asset, a
    // witness that publishes restricted profiles at all (`restricted.profiles`; a USDC profile can be one). Without
    // either there is nothing for it to select and it is refused as it always was. Where it applies it is held to the
    // same rule as everywhere: the payer must be on the witness's published list.
    const profilesRestricted = advertisement?.ok === true && advertisement.restricted !== undefined && advertisement.restricted.profiles.length > 0;
    if (acceptance && !profileAcceptance && !profilesRestricted) return stop("--acceptance goes with --mode requester-executor only");
    if (acceptance && !(payer !== undefined && advertisement?.ok === true && advertisement.restricted !== undefined && advertisement.restricted.payers.includes(payer))) return stop(`--acceptance refused: ${ACCEPTANCE_REFUSAL}`);
    if (acknowledged || (await typed())) return { ok: true, mode: "witness-executor", acceptance };
    return stop(`--mode witness-executor needs --acknowledge-executor-plaintext: ${EXECUTOR_PLAINTEXT_NOTICE}`);
  }
  if (acknowledged) return stop("--acknowledge-executor-plaintext goes with --mode witness-executor only");
  if (acceptance && selection.mode !== "requester-executor") return stop("--acceptance needs --mode requester-executor or --mode worker-executor");
  if (payer === undefined) return stop("the execution mode was not selected: the payer address is not known (see the funding key above)");
  const listed = advertisement?.ok === true && advertisement.restricted !== undefined && advertisement.restricted.payers.includes(payer);
  // The acceptance option is for a payer the witness lists, and for nobody else, whatever the mode's stage.
  if (acceptance && advertisement?.ok === true && !listed) return stop(`--acceptance refused: ${ACCEPTANCE_REFUSAL}`);
  const decision = modeDecision({ mode: "requester-executor", acceptance, payer, advertisement });
  if (decision.ok) return { ok: true, mode: "requester-executor", acceptance };
  const hints: string[] = [];
  if (decision.detail === "mode_restricted_acceptance_not_selected") {
    hints.push(listed ? "Your payer address is on the witness's acceptance list: to take part in restricted acceptance, run setup again with --mode requester-executor --acceptance." : "Restricted acceptance is for the payer addresses the witness lists; yours is not one of them.");
  }
  // Worker-executor mode in restricted acceptance for this payer: named as another explicit choice, never taken.
  if (listed && advertisement?.ok === true && advertisement.restricted?.modes.includes(WORKER_EXECUTOR_MODE) === true) hints.push(WORKER_EXECUTOR_HINT);
  const line = `requester-executor mode is not available (${MODE_DETAIL_TEXT[decision.detail]}). ${MODE_STOP}`;
  // Interactive, and no mode was named: the user may make the acknowledged choice now, by typing it.
  if (selection.mode === undefined && selection.ask !== undefined) {
    print(`  ! requester-executor mode is not available (${MODE_DETAIL_TEXT[decision.detail]}).`);
    if (await typed()) return { ok: true, mode: "witness-executor", acceptance: false };
  }
  return stop(line, [...hints, WITNESS_EXECUTOR_HINT]);
}

/**
 * What `poc setup --inbound zusdc` prints besides the two lines shown before every zUSDC signature
 * (`ZUSDC_DISCLOSURES`): requester-executor design 14.6, verbatim (requirement D-7).
 */
export const ZUSDC_SETUP_NOTICE =
  "Each order has its own receiving address, prepared by the SubEtha v2 Coordinator, so the Router's receipts do not collect at one public address. Your paying address, the receiving address, the amount, the token, the transaction and the time remain public on chain; the Coordinator sees the payment authorization and the order; the Router knows the destination and the price.";
/** Requirement D-6's last sentence (the quote window), with the bound this requester enforces itself (design 14.3). */
export const ZUSDC_WINDOW_NOTICE = "A zUSDC quote is paid within about 120 s of being issued. This requester signs a zUSDC authorization only while it stays valid for between 10 s and 150 s; otherwise the call is not signed.";
/** Why zUSDC is not selected; setup then stops and never selects USDC in its place. */
export const INBOUND_STOP = "Setup stops here: it never selects the other asset on its own.";
/**
 * Why an existing zUSDC configuration is not touched by a setup that names no asset: such a setup neither keeps
 * paying in zUSDC without the lines above having been shown in this run, nor changes the configuration to USDC. It
 * stops, writes nothing, and says which explicit option does which.
 */
export function zusdcKeptLine(): { readonly line: string; readonly hints: readonly string[] } {
  return {
    line: `this configuration pays in zUSDC; a setup without --inbound never changes it or writes it again. ${INBOUND_STOP}`,
    hints: [
      "To keep paying in zUSDC and run setup again: --inbound zusdc (with --acceptance while the witness offers zUSDC only in restricted acceptance).",
      "To pay in USDC for tasks created from now on: --inbound usdc. Existing tasks keep the asset of their mandate; a task of the other asset is refused, never paid in this one.",
    ],
  };
}

/**
 * Whether the witness offers zUSDC to this setup (design 14.4, requirement Z-9), and under which condition. zUSDC is
 * offered only for a description that states its modes and restrictions consistently and whose catalogue carries at
 * least one exact zUSDC entry (`inboundEntriesOf`). When every such entry is marked `restricted`, it is offered only
 * with `--acceptance` to a payer on the published list.
 */
function zusdcOffer(description: WitnessDescription | undefined, payer: string | undefined, acceptance: boolean): { readonly ok: true; readonly entries: number; readonly restrictedOnly: boolean } | { readonly ok: false; readonly line: string; readonly hints: readonly string[] } {
  const stop = (line: string, hints: readonly string[] = []): { readonly ok: false; readonly line: string; readonly hints: readonly string[] } => ({ ok: false, line: `${line} ${INBOUND_STOP}`, hints });
  if (description === undefined) return stop("zUSDC was not selected: the witness description could not be read, so it is not known whether the witness advertises zUSDC.");
  const advertisement = description.executionModes;
  if (!advertisement.ok) return stop(`zUSDC was not selected: ${MODE_DETAIL_TEXT[advertisement.reason]}, so its zUSDC entries are not used.`);
  const entries = description.catalogue.profiles.flatMap((profile) => {
    const read = inboundEntriesOf(profile);
    return read.ok ? read.entries.filter((entry) => entry.asset === "zusdc") : [];
  });
  if (entries.length === 0) return stop("zUSDC was not selected: the witness does not advertise zUSDC for any API in its catalogue.");
  const restrictedOnly = entries.every((entry) => entry.restricted === true);
  if (restrictedOnly) {
    const listed = payer !== undefined && advertisement.restricted !== undefined && advertisement.restricted.payers.includes(payer);
    if (!acceptance) return stop("zUSDC was not selected: the witness offers zUSDC only in restricted acceptance, which this setup did not select.", [listed ? "Your payer address is on the witness's acceptance list: to take part, run setup again with --inbound zusdc --acceptance (and the mode's own options)." : "Restricted acceptance is for the payer addresses the witness lists; yours is not one of them."]);
    if (!listed) return stop(`zUSDC was not selected: --acceptance refused: ${ACCEPTANCE_REFUSAL}.`);
  }
  return { ok: true, entries: entries.length, restrictedOnly };
}

export interface SetupInput {
  /**
   * `--inbound`: the asset the tasks created from now on pay in. Absent: USDC — unless the existing configuration pays
   * in zUSDC, which a setup without the option never changes (`zusdcKeptLine`).
   */
  readonly inbound?: InboundAsset;
  readonly dataDir: string;
  /** Whether the data directory was chosen explicitly (then `poc mcp` must be told it too). */
  readonly dataDirGiven: boolean;
  readonly witnessOrigin?: string;
  readonly routerUrl?: string;
  readonly fundingKeyFile?: string;
  readonly routerAccessFile?: string;
  readonly deliveryBin?: string;
  readonly srsFile?: string;
  /** A Sepolia https RPC for resolving workers' ENS names (optional). */
  readonly ensRpcUrl?: string;
  /** An override of the Sepolia Universal Resolver address (optional). */
  readonly ensUniversalResolver?: string;
  /** Delegated mode (specs/delegated-d.md OD-3): the ENS names R may hire as sub-workers, comma separated. */
  readonly childNames?: string;
  readonly requirePinned: boolean;
  /** `--use-packaged-delivery`: switch to (or re-accept) the prebuilt binary of the platform's npm package. */
  readonly usePackagedDelivery?: boolean;
  /**
   * The mode selection of this run. Required: empty (`{}`) when no mode flag was passed, and the mode rule above
   * then applies. There is no setup without mode selection; a caller that omits it gets an error, not a default.
   */
  readonly selection: ModeSelection;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly now: () => number;
  readonly fetch?: typeof fetch;
  /** Where the platform's prebuilt binary package put its binary, if npm installed it (default: `packagedDeliveryBin`). */
  readonly packagedDelivery?: (platform: string) => string | undefined;
  /** Tests only (a stand-in binary cannot have the real digest); the command never sets it. */
  readonly deliveryPins?: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>;
  /** Tests only (the real SRS is 134 MB); the command never sets it. */
  readonly srsPin?: { readonly sha256: string; readonly bytes: number };
  /**
   * Tests only (to simulate the public stage of worker-executor mode): the body-privacy state this setup assumes.
   * The command never sets it; the release's `BODY_PRIVACY_STATE` is used.
   */
  readonly bodyPrivacyState?: BodyPrivacyState;
  readonly print: (line: string) => void;
}

const abs = (value: string | undefined): string | undefined => (value === undefined ? undefined : path.resolve(value));

export async function setup(input: SetupInput): Promise<boolean> {
  const { print } = input;
  // Also for a caller the type checker did not see: nothing is read, checked or written without a mode selection.
  const selected: unknown = input.selection;
  if (typeof selected !== "object" || selected === null || Array.isArray(selected)) throw new Error("setup needs a mode selection (pass `selection: {}` to apply the default rule); it never runs without one");
  const previous = readConfig(input.dataDir);
  let ok = true;
  const fail = (line: string): void => {
    ok = false;
    print(`  ✗ ${line}`);
  };

  print("Prerequisites");
  const major = Number(/^v?(\d+)/.exec(input.nodeVersion)?.[1] ?? "0");
  if (major < 22) fail(`Node.js 22 or later is needed (this is ${input.nodeVersion})`);
  else print(`  ✓ Node.js ${input.nodeVersion}`);
  const support = PLATFORMS[input.platform];
  if (support === undefined) {
    print(`  ✗ ${input.platform} is not supported. Supported: macOS arm64 (darwin-arm64) and Linux arm64 (linux-arm64, glibc). Setup stops here.`);
    return false;
  }
  print(support === "supported" ? `  ✓ platform ${input.platform}` : `  ✓ platform ${input.platform} (with the prebuilt delivery binary; building it from source is not verified on this platform)`);

  print("Funding key (Base Sepolia test funds only)");
  const fundingKeyFile = abs(input.fundingKeyFile) ?? previous?.fundingKeyFile;
  let payerAddress: string | undefined;
  if (fundingKeyFile === undefined) fail("give --funding-key-file <path>: a file (chmod 600) holding one 0x-prefixed 32-byte hex key. Never put the key itself on the command line.");
  else {
    const derived = fundingKeyAddress(fundingKeyFile);
    if (!derived.ok) fail(derived.reason);
    else {
      payerAddress = derived.address;
      print(`  ✓ payer address ${payerAddress} (the key stays in its file; it is read only when a payment or an execution request is signed)`);
    }
  }
  // The asset named in THIS run (never the environment's, never carried over from the last setup: see below).
  const wantsZusdc = input.inbound === "zusdc";
  if (!wantsZusdc) print(`  testnet asset: ${INBOUND.symbol} ${INBOUND.asset} on ${INBOUND.chain} (${INBOUND.network}), ${INBOUND.decimals} decimals. Fund the payer address with test USDC from a Base Sepolia faucet; no real money is used.`);
  else {
    const token = INBOUND_ASSETS.zusdc;
    print(`  testnet asset: ${token.symbol} ${token.asset} on ${token.chain} (${token.network}), ${token.decimals} decimals. Fund the payer address with test zUSDC (test USDC wrapped into zUSDC; the payer needs test ETH for those transactions); no real money is used.`);
  }

  print("Witness");
  const witnessOrigin = input.witnessOrigin ?? previous?.witnessOrigin;
  const routerUrl = input.routerUrl ?? previous?.routerUrl ?? witnessOrigin;
  const routerAccessFile = abs(input.routerAccessFile) ?? previous?.routerAccessFile;
  let witness: PocConfig["witness"] | undefined;
  // What the description says about execution modes; stays undefined when the description could not be read.
  let advertisement: ModeAdvertisement | undefined;
  // The description itself (its catalogue's `inbound` entries decide whether zUSDC is offered).
  let description: WitnessDescription | undefined;
  if (witnessOrigin === undefined || !isWitnessOrigin(witnessOrigin)) fail("give --witness <origin> (https://host, no path)");
  else if (routerUrl === undefined || !isWitnessOrigin(routerUrl)) fail("--router-url must be an https origin (no path)");
  else {
    const described = await fetchWitnessDescription(witnessOrigin, input.fetch);
    if (!described.ok) fail(`could not read ${witnessOrigin}/v1/witness (${described.reason})`);
    else {
      const d = described.value;
      description = d;
      advertisement = d.executionModes;
      if (previous !== undefined && previous.witnessOrigin === witnessOrigin && previous.witness.routerRecipient !== d.routerRecipient) {
        print(`  ! the witness's Router recipient changed since the last setup (was ${previous.witness.routerRecipient})`);
      }
      print(`  witness origin:      ${d.origin}`);
      if (!wantsZusdc) print(`  Router recipient:    ${d.routerRecipient}   <- your payments go to this address`);
      else print(`  Router recipient:    ${d.routerRecipient}   <- the recipient of USDC payments; a zUSDC payment goes to the receiving address of its own order instead (see "Inbound asset" below)`);
      print(`  executor version:    ${d.executorVersion}`);
      print(`  admission:           ${d.admission}`);
      print(`  catalogue:           ${d.catalogue.version}, ${d.catalogue.profiles.length} profile(s)`);
      for (const [name, text] of Object.entries(d.disclosures)) print(`  disclosure (${name}): ${text}`);
      // Who sees the response depends on the execution mode, which is chosen (and described) further down.
      print("  Trust: this witness sees each paid call's request in plaintext; whether its executor also sees the response depends on the execution mode below. Your keys and your record stay on this machine.");
      // `poc mcp` refuses to serve a catalogue it cannot turn into paid APIs; say so here instead of writing a
      // configuration that cannot start (ceilings are applied by `poc mcp`, not here: 10^18 is above every amount a
      // provider entry may state, at most 18 digits).
      const usable = providersOfCatalogue(d, 10n ** 18n);
      if (!usable.ok) fail(`the witness catalogue cannot be used (${usable.reason}): its profiles are not paid-API entries (id, host, path, profileId, upstream terms)`);
      else witness = { routerRecipient: d.routerRecipient, executorVersion: d.executorVersion, catalogueVersion: d.catalogue.version, seenAtMs: input.now() };
    }
  }
  if (routerAccessFile === undefined) fail('give --router-access-file <path>: a file (chmod 600) with {"principalId": "…", "token": "…"}, the witness\'s published shared Router principal');
  else {
    const access = readRouterAccess(routerAccessFile);
    if (!access.ok) fail(access.reason);
    else print(`  ✓ Router principal ${access.access.principalId} (token kept in its file)`);
  }

  print("zkTLS delivery binary (verifies each proof on this machine before decrypting)");
  const packageName = deliveryPackageName(input.platform);
  const packaged = (input.packagedDelivery ?? packagedDeliveryBin)(input.platform);
  // Kept as written (`..` not collapsed): the path is resolved by the system, and judged, component by component.
  const given = input.deliveryBin === undefined ? undefined : absoluteAsWritten(input.deliveryBin);
  const usePackaged = input.usePackagedDelivery === true;
  // What the last setup chose. A binary inside a delivery package directory is the package's, whatever was recorded.
  const previousSource = previous === undefined ? undefined : previous.deliverySource === "package" || insideDeliveryPackage(previous.deliveryBin) ? "package" : "own";
  // `explicit`: the user named the binary in this run (--delivery-bin, its environment variable, or
  // --use-packaged-delivery). Only then may its bytes differ from the ones the last setup recorded.
  let deliveryBin: string | undefined;
  let explicit = false;
  let refusal: string | undefined;
  if (given !== undefined && usePackaged) refusal = "give either --delivery-bin (or SUBETHA_ZKTLS_DELIVERY_BIN) or --use-packaged-delivery, not both";
  else if (given !== undefined) [deliveryBin, explicit] = [given, true];
  else if (usePackaged) [deliveryBin, explicit] = [packaged, true];
  // The same choice as last time. For the npm package that is this installation's copy when there is one (an earlier
  // npx installation may be gone); a configured own build is never replaced by the package without being asked.
  else if (previous !== undefined) deliveryBin = previousSource === "package" && packaged !== undefined ? packaged : previous.deliveryBin;
  else deliveryBin = packaged;
  // A packaged binary is held to the pin however it was named: by the resolver, by the last setup, or by a path
  // (also through a symbolic link) into any installation of a delivery package.
  const fromPackage = deliveryBin !== undefined && (deliveryBin === packaged || (!explicit && previousSource === "package") || insideDeliveryPackage(deliveryBin));
  let deliverySha256: string | undefined;
  if (refusal !== undefined) fail(refusal);
  else if (deliveryBin !== undefined && !explicit && previous !== undefined && !existsSync(deliveryBin)) {
    fail(`the configured delivery binary is no longer at ${deliveryBin}`);
    if (fromPackage) print(`  It was the prebuilt binary of an npm installation that is gone. Install this package again (npm installs ${packageName} with it) and run setup again, or give your own build with --delivery-bin <path>.`);
    else print(`  It was your own build. Rebuild it there, name another one with --delivery-bin <path>, or switch to the prebuilt npm package with --use-packaged-delivery. Setup does not switch on its own.`);
  } else if (deliveryBin === undefined || !existsSync(deliveryBin)) {
    fail(given !== undefined ? "no delivery binary at the given path" : `the prebuilt delivery binary (${packageName}) is not installed${usePackaged ? "" : ", and no --delivery-bin (or SUBETHA_ZKTLS_DELIVERY_BIN) was given"}`);
    print(`  Install this package with npm on ${Object.keys(PLATFORMS).join(" or ")} without --omit=optional / --no-optional: npm then installs ${packageName} with it.`);
    print(`  Or build the binary from the public source (${ROUTER_SOURCE.repository} @ ${ROUTER_SOURCE.commit}, directory zktls/):`);
    for (const step of buildSteps()) print(`    ${step}`);
  } else {
    const checked = await checkDeliveryBinary(deliveryBin, {
      platform: input.platform,
      requirePinned: input.requirePinned,
      fromPackage,
      ...(explicit || previous === undefined ? {} : { unchangedFrom: previous.deliverySha256 }),
      ...(input.deliveryPins === undefined ? {} : { pins: input.deliveryPins }),
    });
    if (!checked.ok) {
      fail(checked.reason);
      if (checked.changed === true) print(`  ${deliveryBin}: if you replaced it on purpose, name it again with --delivery-bin <path>; to use the prebuilt npm package instead, pass --use-packaged-delivery.`);
    } else {
      deliverySha256 = checked.sha256;
      print(`  ✓ ${deliveryBin}`);
      if (fromPackage) print(`    the prebuilt binary of the npm package ${packageName} is used (give --delivery-bin to use your own build)`);
      print(`    sha256 ${checked.sha256}${checked.pinned === "matched" ? " (the pinned SubEtha build)" : checked.pinned === "no_pin_for_platform" ? " (no pinned build exists for this platform)" : " (your own build, NOT the pinned SubEtha build: trusting it is your decision; --pinned-build requires the pinned build instead)"}`);
      print(`    capabilities: ${checked.tlsModes.join(", ")}`);
    }
  }
  const srsDefault = defaultSrsFile(input.dataDir);
  const srsKept = previous !== undefined && existsSync(previous.srsFile) ? previous.srsFile : undefined;
  const srsFile = abs(input.srsFile) ?? srsKept ?? (existsSync(srsDefault) ? srsDefault : undefined);
  const fetchSrsLine = `poc fetch-srs${input.dataDirGiven ? ` --data-dir ${input.dataDir}` : ""}`;
  if (srsFile === undefined) {
    fail(`no SRS file: none at ${srsDefault}, and no --srs (or DELIVERY_SRS_DAT) was given`);
    print(`  Download it (134,283,392 bytes, sha256 checked; setup itself downloads nothing), then run setup again:`);
    print(`    ${fetchSrsLine}`);
  } else {
    const srs = await checkSrs(srsFile, input.srsPin === undefined ? {} : { pin: input.srsPin });
    if (!srs.ok) {
      fail(`${srs.reason}: ${srsFile}`);
      if (srsFile === srsDefault) print(`    ${fetchSrsLine}`);
    } else print(`  ✓ SRS ${srsFile} (sha256 checked)`);
  }

  // The mode of the tasks this configuration will create: always chosen in this run, never carried over or defaulted.
  let executionMode: TaskExecutionMode | undefined;
  let acceptance = false;
  {
    print("Execution mode (who runs the TLS session and the proof of each paid call)");
    for (const line of MODE_LINES) print(`  ${line}`);
    const chosen = await chooseMode(input.selection, advertisement, payerAddress, print, input.bodyPrivacyState ?? BODY_PRIVACY_STATE, previous === undefined ? undefined : { mode: executionModeOf(previous), acceptance: previous.acceptance === true }, wantsZusdc);
    if (!chosen.ok) {
      fail(chosen.line);
      for (const hint of chosen.hints) print(`  ${hint}`);
    } else if (chosen.mode === "requester-executor" && deliveryBin !== undefined && deliveryBin.includes("=")) {
      fail("requester-executor mode cannot run a delivery binary whose path contains '='; give one at another path with --delivery-bin");
    } else {
      if (previous !== undefined && executionModeOf(previous) !== chosen.mode) print(`  ! the execution mode changes from ${executionModeOf(previous)} to ${chosen.mode} for tasks created from now on; existing tasks keep the mode they were created in`);
      executionMode = chosen.mode;
      acceptance = chosen.acceptance;
      if (chosen.mode === "requester-executor") print(`  ✓ execution mode: requester-executor (this machine runs the TLS session and the proof)${chosen.acceptance ? "; restricted acceptance: your payer address is on the witness's published list" : ""}`);
      else if (chosen.mode === WORKER_EXECUTOR_MODE) print(`  ✓ execution mode: worker-executor (the hired worker runs the TLS session and the proof on its own host; the lines above acknowledged)${chosen.acceptance ? "; restricted acceptance: your payer address is on the witness's published list" : ""}`);
      else print(`  ✓ execution mode: witness-executor (acknowledged: ${EXECUTOR_PLAINTEXT_NOTICE})`);
    }
  }

  // The inbound asset of the tasks this configuration will create (design 14.4, requirement Z-9): USDC unless zUSDC is
  // named in THIS run. Nothing is printed here for a setup that neither names an asset nor meets a zUSDC configuration,
  // so such a setup reads exactly as before the asset could be chosen.
  let inboundAsset: InboundAsset | undefined;
  const previousAsset = previous === undefined ? undefined : inboundAssetChoice(previous);
  if (input.inbound === undefined && previousAsset === "zusdc") {
    print("Inbound asset (what your tasks pay the witness Router in)");
    const kept = zusdcKeptLine();
    fail(kept.line);
    for (const hint of kept.hints) print(`  ${hint}`);
  } else if (!wantsZusdc) {
    inboundAsset = "usdc";
    if (previousAsset === "zusdc") {
      print("Inbound asset (what your tasks pay the witness Router in)");
      print("  ! the inbound asset changes from zUSDC to USDC for tasks created from now on; existing tasks keep the asset of their mandate, and a zUSDC task is refused (never paid in USDC) while this configuration pays in USDC");
    }
  } else {
    print("Inbound asset (what your tasks pay the witness Router in)");
    const offer = zusdcOffer(description, payerAddress, input.selection.acceptance === true);
    if (!offer.ok) {
      fail(offer.line);
      for (const hint of offer.hints) print(`  ${hint}`);
    } else {
      // Requirement D-6 and D-7: said here, in full, before the choice is recorded.
      for (const line of ZUSDC_DISCLOSURES) print(`  ${line}`);
      print(`  ${ZUSDC_SETUP_NOTICE}`);
      print(`  ${ZUSDC_WINDOW_NOTICE}`);
      if (previousAsset !== "zusdc" && previous !== undefined) print("  ! the inbound asset changes from USDC to zUSDC for tasks created from now on; existing tasks keep the asset of their mandate, and a USDC task is refused (never paid in zUSDC) while this configuration pays in zUSDC");
      inboundAsset = "zusdc";
      print(`  ✓ inbound asset: zUSDC (test), advertised by the witness for ${offer.entries} API(s)${offer.restrictedOnly ? "; restricted acceptance: your payer address is on the witness's published list" : ""}. There is no pinned recipient for zUSDC.`);
    }
  }

  print("ENS (finding workers by name on Sepolia)");
  const ensRpcUrl = input.ensRpcUrl ?? previous?.ensRpcUrl;
  const ensUniversalResolver = input.ensUniversalResolver ?? previous?.ensUniversalResolver;
  let ens: Pick<PocConfig, "ensRpcUrl" | "ensUniversalResolver"> = {};
  if (ensRpcUrl === undefined) {
    if (ensUniversalResolver !== undefined) fail("--ens-universal-resolver needs --ens-rpc-url");
    else print("  ! no ENS RPC given (--ens-rpc-url <https Sepolia RPC>): resolve_worker and hire_worker will answer that ENS is not configured unless ENS_RPC_URL is set for poc mcp");
  } else {
    const checked = ensConfigFromEnv({ ENS_RPC_URL: ensRpcUrl, ...(ensUniversalResolver === undefined ? {} : { ENS_UNIVERSAL_RESOLVER: ensUniversalResolver }) });
    if (!checked.ok) fail(checked.reason.replace("ENS_RPC_URL", "--ens-rpc-url").replace("ENS_UNIVERSAL_RESOLVER", "--ens-universal-resolver"));
    else {
      ens = { ensRpcUrl: checked.config.rpcUrl, ...(checked.config.universalResolverAddress === undefined ? {} : { ensUniversalResolver: checked.config.universalResolverAddress }) };
      // Only the origin is shown: an RPC URL can carry an API key in its path or query.
      print(`  ✓ ENS RPC ${new URL(checked.config.rpcUrl).origin} (Sepolia; names are resolved afresh for every hire, at one pinned block)${checked.config.universalResolverAddress === undefined ? "" : `, Universal Resolver ${checked.config.universalResolverAddress}`}`);
      print("    The URL is kept in config.json (mode 600). If it carries an API key you would rather not store, leave it out here and set ENS_RPC_URL for poc mcp instead.");
    }
  }

  print("Sub-workers (delegated mode, off unless a hire asks for it)");
  let childNames: string[] | undefined = previous?.childNames === undefined ? undefined : [...previous.childNames];
  if (input.childNames !== undefined) {
    const names = input.childNames.split(",").map((name) => name.trim()).filter((name) => name !== "");
    if (!childNamesValid(names)) fail("--child-names must be 1 to 16 distinct lower-case ENS names, comma separated");
    else childNames = names;
  }
  if (childNames === undefined) print("  ! no sub-worker names (--child-names worker-01.<parent namespace>,…): a delegated hire is refused");
  else print(`  ✓ sub-workers R may hire: ${childNames.join(", ")}`);

  if (!ok || fundingKeyFile === undefined || payerAddress === undefined || witnessOrigin === undefined || routerUrl === undefined || routerAccessFile === undefined || witness === undefined || deliveryBin === undefined || deliverySha256 === undefined || srsFile === undefined || executionMode === undefined || inboundAsset === undefined) {
    print("Setup is not complete; nothing was written. Fix the lines marked ✗ and run setup again.");
    return false;
  }
  privateDir(input.dataDir);
  const config: PocConfig = { version: CONFIG_VERSION, witnessOrigin, routerUrl, fundingKeyFile, payerAddress, routerAccessFile, deliveryBin, deliverySha256, deliverySource: fromPackage ? "package" : "own", srsFile, witness, ...ens, ...(childNames === undefined ? {} : { childNames }), executionMode, ...(acceptance ? { acceptance: true as const } : {}), ...(inboundAsset === "zusdc" ? { inboundAsset: "zusdc" as const } : {}) };
  writePrivateJson(configFile(input.dataDir), config);
  print(`Setup complete. Configuration: ${configFile(input.dataDir)}`);
  const mcpArgs = `mcp${input.dataDirGiven ? ` --data-dir ${input.dataDir}` : ""}`;
  print(`Next: claude mcp add subetha-requester -- poc ${mcpArgs}`);
  print(`  (without a global install: claude mcp add subetha-requester -- npx -y @subetha/proof-of-call@${TOOLKIT_VERSION} ${mcpArgs})`);
  return true;
}

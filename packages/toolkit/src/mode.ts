/**
 * Execution mode at run time (requester-executor design 5.1 and 7; requirements C-1, C-2, E-9; worker-executor design
 * 9 and 12, requirements WC-1…WC-3).
 *
 * A task's mode is the one recorded in its home (`mode.json`, written once when the task is created and copied to its
 * sub-workers' homes). `transportForHome` reads it and gives the transport of that mode, and of no other:
 *
 * - `witness-executor` (or a home without the record: a task created before modes existed): the witness transport,
 *   as before. It never attaches a Verifier session.
 * - `requester-executor`: the requester-executor transport, with the preflight below. No object this home's calls go
 *   through can send `POST /v1/executions` or ask for an execution slot.
 * - `worker-executor`: no transport of this home's own. The transport of such a hire is built per hire, after its
 *   record exists, by WR3's factory (`workerExecutorFor` below hands the hire its two members); what `transportForHome`
 *   gives such a home is `WorkerExecutorHomeTransport`, which refuses everything and sends nothing — it is not a
 *   witness or requester-executor transport, so nothing of this home can reach `POST /v1/executions`, an execution
 *   slot or an attach by this machine.
 * - a record that cannot be read, or no record in a home that shows traces of requester-executor or worker-executor
 *   mode (its record was removed): a transport that refuses every new call and starts nothing.
 *
 * There is no fallback from one mode to the other, here or anywhere in the toolkit. When a `requester-executor` home
 * meets a witness that does not offer the mode (omitted, malformed, withdrawn, restricted without membership, or a
 * description that cannot be read), the call is refused `mode_unavailable` in `reserve`: before any quote, with
 * nothing signed, and with the task's `mode.json` and the configuration untouched.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import type { request as httpsRequest } from "node:https";
import path from "node:path";

import { readHomeMode, WORKER_EXECUTOR_MODE, type TaskExecutionMode } from "../../../agents/requester-mcp/src/core.js";
import { CHILDREN_DIR } from "../../../agents/requester/src/budget-tree.js";
import { readTaskMode } from "../../../agents/requester/src/child-runner.js";
import type { HireDeps } from "../../../agents/requester/src/hire.js";
import { workerExecutorHireDeps, type HireTransportFactory, type WorkerExecutorModeDeps } from "../../../agents/requester/src/hire-transport.js";
import type { RequesterTransport, TransportCall } from "../../../agents/requester/src/transport-local.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, RequesterExecutorTransport, SESSION_LOCK_FILE } from "../../../agents/requester/src/transport-requester-executor.js";
import { readJson } from "../../runtime/src/fsutil.js";
import { loadMandate } from "../../../agents/requester/src/plan-call.js";
import { WitnessTransport } from "../../../agents/requester/src/transport-witness.js";
import { inboundAssetOf, type InboundAsset, type TransportCollectResult, type TransportReserveResult, type TransportStartResult } from "../../protocol/src/index.js";
import type { PocConfig, RouterAccess } from "./config.js";
import { checkDeliveryBinary, checkSrs, insideDeliveryPackage } from "./delivery.js";
import type { PINNED_DELIVERY_BUILDS } from "./pins.js";
import { fetchWitnessDescription, inboundEntryFor, type ModeAdvertisement, type WitnessDescription } from "./witness-client.js";

/** The toolkit's own refusals before a quote (design 7's matrix, the "Toolkit, before quoting" column). */
export type ModeRefusal = "mode_unavailable" | "profile_restricted";

/** Why a decision is what it is: a fixed code, for the log line and for setup's text. Never a value of the witness's. */
export type ModeDetail =
  | "description_unreadable"
  | "modes_omitted"
  | "modes_malformed"
  | "restricted_malformed"
  | "verifier_sessions_malformed"
  | "mode_not_offered"
  | "mode_restricted_acceptance_not_selected"
  | "mode_restricted_payer_not_listed"
  | "profile_restricted_acceptance_not_selected"
  | "profile_restricted_payer_not_listed"
  | "worker_executor_not_offered"
  | "worker_executor_restricted_acceptance_not_selected"
  | "worker_executor_restricted_payer_not_listed";

export type ModeDecision = { readonly ok: true } | { readonly ok: false; readonly reason: ModeRefusal; readonly detail: ModeDetail };

export interface ModeDecisionInput {
  /** The mode of the task's home. */
  readonly mode: TaskExecutionMode;
  /** The configuration's `acceptance: true`. */
  readonly acceptance: boolean;
  /** The configuration's own payer address (EIP-55). */
  readonly payer: string;
  /** What the description read just now says; `undefined`: it could not be read. */
  readonly advertisement: ModeAdvertisement | undefined;
  /** Whether the catalogue entry about to be quoted is marked restricted (design 14.4). Default: not. */
  readonly profileRestricted?: boolean;
}

/**
 * Design 7's matrix, toolkit column: what a home may do before quoting. A `requester-executor` home needs the mode
 * in `modes`, or in `restricted.modes` with `acceptance` and its own payer listed; else `mode_unavailable`. Any home
 * about to quote a restricted profile needs `acceptance` and its own payer listed; else `profile_restricted`. The
 * mode is judged first. A `witness-executor` home is never refused for the mode (it never attaches a session).
 * A `worker-executor` home follows the same rule as a requester-executor one, with its own detail codes: the mode in
 * `modes`, or in `restricted.modes` with `acceptance` and its own payer listed.
 */
export function modeDecision(input: ModeDecisionInput): ModeDecision {
  const advertisement = input.advertisement;
  const restricted = advertisement?.ok === true ? advertisement.restricted : undefined;
  const listed = restricted !== undefined && restricted.payers.includes(input.payer);
  const membership = (kind: "mode" | "profile" | "worker_executor"): ModeDetail => (input.acceptance ? `${kind}_restricted_payer_not_listed` : `${kind}_restricted_acceptance_not_selected`);
  if (input.mode === "requester-executor") {
    if (advertisement === undefined) return { ok: false, reason: "mode_unavailable", detail: "description_unreadable" };
    if (!advertisement.ok) return { ok: false, reason: "mode_unavailable", detail: advertisement.reason };
    if (!advertisement.modes.includes("requester-executor")) {
      if (restricted?.modes.includes("requester-executor") !== true) return { ok: false, reason: "mode_unavailable", detail: "mode_not_offered" };
      if (!input.acceptance || !listed) return { ok: false, reason: "mode_unavailable", detail: membership("mode") };
    }
  }
  if (input.mode === WORKER_EXECUTOR_MODE) {
    if (advertisement === undefined) return { ok: false, reason: "mode_unavailable", detail: "description_unreadable" };
    if (!advertisement.ok) return { ok: false, reason: "mode_unavailable", detail: advertisement.reason };
    if (!advertisement.modes.includes(WORKER_EXECUTOR_MODE)) {
      if (restricted?.modes.includes(WORKER_EXECUTOR_MODE) !== true) return { ok: false, reason: "mode_unavailable", detail: "worker_executor_not_offered" };
      if (!input.acceptance || !listed) return { ok: false, reason: "mode_unavailable", detail: membership("worker_executor") };
    }
  }
  if (input.profileRestricted === true && (!input.acceptance || !listed)) return { ok: false, reason: "profile_restricted", detail: membership("profile") };
  return { ok: true };
}

/** One sentence per detail code, for people. */
export const MODE_DETAIL_TEXT: Readonly<Record<ModeDetail, string>> = Object.freeze({
  description_unreadable: "the witness description could not be read",
  modes_omitted: "the witness description does not state its execution modes",
  modes_malformed: "the execution modes in the witness description are malformed",
  restricted_malformed: "the restricted-access statement in the witness description is malformed or disagrees with itself",
  verifier_sessions_malformed: "the Verifier session limits in the witness description are missing or malformed",
  mode_not_offered: "the witness does not offer requester-executor mode now (off, paused or withdrawn)",
  mode_restricted_acceptance_not_selected: "the witness offers requester-executor mode only in restricted acceptance, which this configuration did not select",
  mode_restricted_payer_not_listed: "the witness offers requester-executor mode only in restricted acceptance, and this address is not on the witness's acceptance list",
  profile_restricted_acceptance_not_selected: "this API is in restricted acceptance, which this configuration did not select",
  profile_restricted_payer_not_listed: "this API is in restricted acceptance, and this address is not on the witness's acceptance list",
  worker_executor_not_offered: "the witness does not offer worker-executor mode now (off, paused or withdrawn)",
  worker_executor_restricted_acceptance_not_selected: "the witness offers worker-executor mode only in restricted acceptance, which this configuration did not select",
  worker_executor_restricted_payer_not_listed: "the witness offers worker-executor mode only in restricted acceptance, and this address is not on the witness's acceptance list",
});

/** What the user is told when a call of a requester-executor (or worker-executor) task is refused for the mode (C-2, WC-2). */
export function modeUnavailableLine(detail: ModeDetail, mode: "requester-executor" | "worker-executor" = "requester-executor"): string {
  if (mode === WORKER_EXECUTOR_MODE) return `poc: paid call refused before any quote: mode_unavailable (${MODE_DETAIL_TEXT[detail]}). Nothing was quoted or signed. This task stays in worker-executor mode; it is never run on this machine or through SubEtha's executor instead.`;
  return `poc: paid call refused before any quote: mode_unavailable (${MODE_DETAIL_TEXT[detail]}). Nothing was quoted or signed. This task stays in requester-executor mode; it is never run through SubEtha's executor instead.`;
}

/** The modes a description offers to this configuration now, in words (for a `mode_unavailable` answer). */
export function modesAvailableText(advertisement: ModeAdvertisement | undefined, config: { readonly acceptance: boolean; readonly payer: string }): string {
  if (advertisement === undefined || !advertisement.ok) return "The witness's execution modes cannot be read now, so no mode is known to be available.";
  const available = (["requester-executor", "witness-executor", WORKER_EXECUTOR_MODE] as const).filter((mode) => mode === "witness-executor" ? advertisement.modes.includes(mode) : modeDecision({ mode, acceptance: config.acceptance, payer: config.payer, advertisement }).ok);
  if (available.length === 0) return "The witness offers no execution mode to this configuration now.";
  return `Modes the witness offers to this configuration now: ${available.join(", ")}. Another mode is used only when you choose it explicitly (poc setup --mode <mode>, with that mode's acknowledgement), and a new hire is needed.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The inbound asset and the restricted profiles, before any quote (requester-executor design 7, 14.4)
// ---------------------------------------------------------------------------------------------------------------

/** The refusals of the inbound check before a quote (`reserve`'s reason; recorded as `execution_capacity:<reason>`). */
export type InboundRefusal = "inbound_asset_unavailable" | "profile_restricted";

export type InboundDetail =
  | "task_asset_unknown"
  | "task_asset_not_configured"
  | "description_unreadable"
  | "description_inconsistent"
  | "zusdc_entry_missing"
  | "profile_restricted_acceptance_not_selected"
  | "profile_restricted_payer_not_listed";

export type InboundDecision = { readonly ok: true } | { readonly ok: false; readonly reason: InboundRefusal; readonly detail: InboundDetail };

export interface InboundDecisionInput {
  /** The `inbound` of the task's own mandate (`{ network, asset: <token address> }`); `undefined`: it cannot be read. */
  readonly mandateInbound: { readonly network: string; readonly asset: string } | undefined;
  /** The asset this configuration (and so this process's signer pin) is set up for. */
  readonly configured: InboundAsset;
  /** The Router profile about to be quoted. */
  readonly profileId: string;
  /** The witness description to judge by; `undefined`: none could be read. */
  readonly description: Pick<WitnessDescription, "catalogue" | "executionModes"> | undefined;
  readonly acceptance: boolean;
  readonly payer: string;
}

/**
 * Whether a home may quote `profileId` now, as far as the asset and the profile's restriction go. Pure. Rules:
 *  1. The task's asset is its MANDATE's (`inboundAssetOf`), never the configuration's and never a quote's. A mandate
 *     whose asset is neither token is refused (`task_asset_unknown`).
 *  2. No fallback between assets, in either direction: a task whose asset is not the one this configuration is set up
 *     for is refused `inbound_asset_unavailable` (`task_asset_not_configured`) — the process signs for one asset only,
 *     and a zUSDC task is never paid in USDC nor a USDC task in zUSDC.
 *  3. zUSDC: the description must be readable and state its modes and restrictions consistently, and its catalogue
 *     must STILL carry the exact zUSDC entry for this very Router profile (`inboundEntryFor`); else
 *     `inbound_asset_unavailable` — a withdrawn or altered entry refuses the call, it never moves it to USDC.
 *  4. A restricted profile — the entry's own mark, or the profile id in the published `restricted.profiles` — needs
 *     `acceptance` and the own payer on the published list, whatever the mode's stage; else `profile_restricted`.
 *     For a USDC task this is judged only when a consistent description is at hand: without one the call goes on as
 *     it always did (the witness enforces the list itself).
 */
export function inboundDecision(input: InboundDecisionInput): InboundDecision {
  const refuse = (reason: InboundRefusal, detail: InboundDetail): InboundDecision => ({ ok: false, reason, detail });
  const chosen = input.mandateInbound === undefined ? undefined : inboundAssetOf(input.mandateInbound)?.asset;
  if (chosen === undefined) return refuse("inbound_asset_unavailable", "task_asset_unknown");
  if (chosen !== input.configured) return refuse("inbound_asset_unavailable", "task_asset_not_configured");
  const description = input.description;
  const advertisement = description?.executionModes;
  let restricted = false;
  if (chosen === "zusdc") {
    if (description === undefined || advertisement === undefined) return refuse("inbound_asset_unavailable", "description_unreadable");
    if (!advertisement.ok) return refuse("inbound_asset_unavailable", "description_inconsistent");
    const entry = inboundEntryFor(description.catalogue.profiles, "zusdc", input.profileId);
    if (entry === undefined) return refuse("inbound_asset_unavailable", "zusdc_entry_missing");
    restricted = entry.restricted === true;
  }
  // STATED EXCEPTION to "a USDC call behaves exactly as before the asset could be chosen" (coordinator decision, CZ1
  // review round 1; RT-28 requires the toolkit's profile row): a USDC call on a profile the witness publishes as
  // restricted is now refused HERE, before any quote, for a configuration that is not a member — `reserve` answers
  // `profile_restricted`, the planner ends at stage `capacity` with `execution_capacity:profile_restricted`, and the
  // ledger gets that one `call_refused` line. Before, the toolkit asked the witness and the witness refused. Nothing
  // is spent on either path. A USDC call on a profile that is not restricted, or with no consistent description at
  // hand, is untouched (`zusdc-toolkit.test.ts` compares both with a transport built without this check).
  if (advertisement?.ok === true && advertisement.restricted?.profiles.includes(input.profileId) === true) restricted = true;
  if (!restricted) return { ok: true };
  // The matrix's own rule (`modeDecision`), asked for the profile alone: the mode was judged where the mode is judged.
  const decision = modeDecision({ mode: "witness-executor", acceptance: input.acceptance, payer: input.payer, advertisement, profileRestricted: true });
  if (decision.ok) return { ok: true };
  return refuse("profile_restricted", input.acceptance ? "profile_restricted_payer_not_listed" : "profile_restricted_acceptance_not_selected");
}

/** One sentence per detail code, for people. */
export const INBOUND_DETAIL_TEXT: Readonly<Record<InboundDetail, string>> = Object.freeze({
  task_asset_unknown: "the asset this task's mandate pays in is not one this toolkit knows, or the mandate cannot be read",
  task_asset_not_configured: "this task pays in another asset than the one this configuration is set up for",
  description_unreadable: "the witness description could not be read, so its zUSDC entries are not known",
  description_inconsistent: "the witness description does not state its modes and restrictions consistently, so its zUSDC entries are not used",
  zusdc_entry_missing: "the witness no longer advertises zUSDC for this API's Router profile",
  profile_restricted_acceptance_not_selected: MODE_DETAIL_TEXT.profile_restricted_acceptance_not_selected,
  profile_restricted_payer_not_listed: MODE_DETAIL_TEXT.profile_restricted_payer_not_listed,
});

/** What the user is told when a call is refused for the asset or for a restricted profile. */
export function inboundRefusalLine(decision: Extract<InboundDecision, { ok: false }>): string {
  const tail = decision.reason === "inbound_asset_unavailable" ? " A task keeps the asset of its mandate: it is never paid in the other asset instead." : "";
  return `poc: paid call refused before any quote: ${decision.reason} (${INBOUND_DETAIL_TEXT[decision.detail]}). Nothing was quoted or signed.${tail}`;
}

/** What the inbound check needs besides the home and the profile (see `ModeDeps.inbound`). */
export interface InboundWiring {
  /** The asset of the configuration (`inboundAssetChoice`): the one asset this process's signer is pinned to. */
  readonly asset: InboundAsset;
  /**
   * The spend gate's last usable read of the witness description (at most `DESCRIPTION_FRESH_MS` old), or `undefined`.
   * A USDC task is judged by it and causes no request of its own; a zUSDC task is judged by a description read NOW.
   */
  readonly described?: () => Pick<WitnessDescription, "catalogue" | "executionModes"> | undefined;
}

type InboundGate = (home: string, profileId: string | undefined) => Promise<{ ok: true } | { ok: false; reason: string }>;

/**
 * The inbound check as a transport's `reserve` runs it (before any quote): the task's mandate is read from its home,
 * the description is the cached one for a USDC task and a fresh read for a zUSDC task, and `inboundDecision` decides.
 * A refusal is said on the log and returned as the reservation's refusal. It sends nothing but that one read.
 */
function inboundGateOf(deps: { readonly config: Pick<PocConfig, "witnessOrigin" | "payerAddress" | "acceptance">; readonly inbound: InboundWiring; readonly fetch?: typeof fetch; readonly log?: (line: string) => void }): InboundGate {
  return async (home, profileId) => {
    let decision: InboundDecision;
    try {
      const mandate = loadMandate(home);
      const zusdc = deps.inbound.asset === "zusdc" && mandate !== undefined && inboundAssetOf(mandate.inbound)?.asset === "zusdc";
      let description: Pick<WitnessDescription, "catalogue" | "executionModes"> | undefined;
      if (zusdc) {
        const described = await fetchWitnessDescription(deps.config.witnessOrigin, deps.fetch);
        description = described.ok ? described.value : undefined;
      } else description = deps.inbound.described?.();
      decision = profileId === undefined ? { ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_unknown" } : inboundDecision({ mandateInbound: mandate?.inbound, configured: deps.inbound.asset, profileId, description, acceptance: deps.config.acceptance === true, payer: deps.config.payerAddress });
    } catch {
      decision = { ok: false, reason: "inbound_asset_unavailable", detail: "task_asset_unknown" };
    }
    if (decision.ok) return { ok: true };
    deps.log?.(inboundRefusalLine(decision));
    return { ok: false, reason: decision.reason };
  };
}

/** The preflight's refusals (the reason of `reserve`; `plan-call` records it as `execution_capacity:<reason>`). */
export type PreflightRefusal = "delivery_path_unsupported" | "delivery_binary_changed" | "delivery_binary_unusable" | "srs_unusable" | "mode_unavailable";

export interface ModeDeps {
  readonly config: Pick<PocConfig, "witnessOrigin" | "payerAddress" | "deliveryBin" | "deliverySha256" | "deliverySource" | "srsFile" | "acceptance">;
  readonly access: RouterAccess;
  /** EIP-191 signature with the funding key (read from its file at signing time only). */
  readonly signText: (text: string) => Promise<string>;
  /** The `PATH` the delivery binary gets. */
  readonly pathEnv?: string;
  /** Where refusals are said (one line each; no secret, no value of the witness's). */
  readonly log?: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly platform?: string;
  /** Tests only (a stand-in binary or SRS cannot have the real digests); the commands never set these. */
  readonly deliveryPins?: typeof PINNED_DELIVERY_BUILDS;
  readonly srsPin?: { readonly sha256: string; readonly bytes: number };
  readonly request?: typeof httpsRequest;
  readonly now?: () => number;
  /**
   * The requester's gate before any new spending (`prepareRequester`: the witness description was read, its
   * catalogue is usable and its Router recipient is the trusted one). Asked in `reserve` — the hook before the
   * quote — of EVERY transport handed out, so a resumed sequence or a sub-worker's call cannot quote, sign or buy
   * while it refuses. `start`, `collect` and `resume` are not gated: a call that was already paid is still
   * recovered, proved and verified. Absent: no such gate (tests that build a transport directly).
   */
  readonly spendGate?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /**
   * The inbound asset of this configuration and where a recent description is (design 14.4). When given, `reserve` of
   * every transport handed out also runs the inbound check (`inboundDecision`) before any quote: a task of another
   * asset, a zUSDC task whose catalogue entry is gone, and a restricted profile without membership are refused there.
   * Absent: no such check (tests that build a transport directly), exactly as before the asset could be chosen.
   */
  readonly inbound?: InboundWiring;
}

/**
 * The witness transport with the toolkit's checks in front of its slot request: the spend gate, then the inbound
 * check for this home and the profile about to be quoted. Either may be absent. Nothing is asked of the witness's
 * slot route for a call one of them refuses.
 */
class GatedWitnessTransport extends WitnessTransport {
  readonly #gate: ModeDeps["spendGate"];
  readonly #inbound: InboundGate | undefined;
  readonly #home: string;

  constructor(options: ConstructorParameters<typeof WitnessTransport>[0], gate: ModeDeps["spendGate"], inbound?: InboundGate) {
    super(options);
    this.#gate = gate;
    this.#home = options.home;
    this.#inbound = inbound;
  }

  override async reserve(input: Parameters<WitnessTransport["reserve"]>[0]): Promise<TransportReserveResult> {
    if (this.#gate !== undefined) {
      let gate: { ok: true } | { ok: false; reason: string };
      try {
        gate = await this.#gate();
      } catch {
        gate = { ok: false, reason: "spend_gate_failed" };
      }
      if (!gate.ok) return { ok: false, reason: gate.reason };
    }
    if (this.#inbound !== undefined) {
      const checked = await this.#inbound(this.#home, input.profileId);
      if (!checked.ok) return { ok: false, reason: checked.reason };
    }
    return super.reserve(input);
  }
}

/**
 * The requester-executor transport with the inbound check after its own reservation checks (the quarantine read and
 * the preflight, which judges the MODE first, as design 7's matrix does) and still before any quote: this transport's
 * `reserve` asks nothing of the witness but descriptions, so nothing is held when the inbound check then refuses.
 */
class InboundCheckedRequesterExecutorTransport extends RequesterExecutorTransport {
  readonly #inbound: InboundGate;
  readonly #ownHome: string;

  constructor(options: ConstructorParameters<typeof RequesterExecutorTransport>[0], inbound: InboundGate) {
    super(options);
    this.#inbound = inbound;
    this.#ownHome = options.home;
  }

  override async reserve(input?: { readonly profileId?: string }): Promise<TransportReserveResult> {
    const base = await super.reserve();
    if (!base.ok) return base;
    const checked = await this.#inbound(this.#ownHome, input?.profileId);
    return checked.ok ? base : { ok: false, reason: checked.reason };
  }
}

/**
 * Design 5.1, run in `reserve` before every paid call of a requester-executor home, before any quote: the delivery
 * binary still has the sha256 setup recorded and offers the proxy TLS mode; the SRS file passes its pin; the witness
 * description, read now, offers the mode to this configuration (`modeDecision`). The first failure refuses the call.
 */
export function requesterExecutorPreflight(deps: ModeDeps): () => Promise<{ ok: true } | { ok: false; reason: PreflightRefusal | string }> {
  const { config } = deps;
  const refuse = (reason: PreflightRefusal, line: string): { ok: false; reason: PreflightRefusal } => {
    deps.log?.(line);
    return { ok: false, reason };
  };
  return async () => {
    // The requester's own gate first: nothing is checked, read or run for a call that may not be bought now.
    if (deps.spendGate !== undefined) {
      const gate = await deps.spendGate();
      if (!gate.ok) return { ok: false, reason: gate.reason };
    }
    // The gated supervisor passes the binary's path as an argument and refuses one containing "=".
    if (config.deliveryBin.includes("=")) return refuse("delivery_path_unsupported", "poc: paid call refused before any quote: the delivery binary's path contains '=', which requester-executor mode cannot run. Run poc setup again with a binary at another path.");
    const binary = await checkDeliveryBinary(config.deliveryBin, {
      platform: deps.platform ?? `${process.platform}-${process.arch}`,
      requirePinned: false,
      fromPackage: config.deliverySource === "package" || insideDeliveryPackage(config.deliveryBin),
      unchangedFrom: config.deliverySha256,
      ...(deps.deliveryPins === undefined ? {} : { pins: deps.deliveryPins }),
    });
    if (!binary.ok) {
      return binary.changed === true
        ? refuse("delivery_binary_changed", "poc: paid call refused before any quote: the delivery binary changed since setup (its sha256 differs) and was not run. Run poc setup again.")
        : refuse("delivery_binary_unusable", `poc: paid call refused before any quote: ${binary.reason}`);
    }
    const srs = await checkSrs(config.srsFile, deps.srsPin === undefined ? {} : { pin: deps.srsPin });
    if (!srs.ok) return refuse("srs_unusable", `poc: paid call refused before any quote: ${srs.reason}`);
    const described = await fetchWitnessDescription(config.witnessOrigin, deps.fetch);
    const decision = modeDecision({ mode: "requester-executor", acceptance: config.acceptance === true, payer: config.payerAddress, advertisement: described.ok ? described.value.executionModes : undefined });
    if (!decision.ok) return refuse("mode_unavailable", modeUnavailableLine(decision.detail));
    return { ok: true };
  };
}

/** Why a home whose mode record cannot be read does nothing. */
export const MODE_UNREADABLE = "mode_unreadable";

/**
 * The transport of a home whose `mode.json` is not a mode record. The task's mode is not known, so it is run under
 * neither: no new call (refused before any quote), nothing started, nothing collected. It sends nothing anywhere.
 */
class UnreadableModeTransport implements RequesterTransport {
  readonly kind = "requester-executor" as const;
  readonly witnessOrigin: string;
  readonly #log: ((line: string) => void) | undefined;

  constructor(witnessOrigin: string, log?: (line: string) => void) {
    this.witnessOrigin = witnessOrigin;
    this.#log = log;
  }

  async reserve(): Promise<TransportReserveResult> {
    this.#log?.("poc: paid call refused before any quote: this task's mode.json cannot be read, so its execution mode is not known. Nothing was quoted or signed, and the task is run under neither mode.");
    return { ok: false, reason: MODE_UNREADABLE };
  }

  /** Not a refusal of the purchase: nothing is known and nothing was sent. */
  async start(): Promise<TransportStartResult> {
    return { outcome: "unknown" };
  }

  async collect(): Promise<TransportCollectResult> {
    return { earlyReason: "execution_unreachable", detail: MODE_UNREADABLE };
  }
}

/**
 * What `transportForHome` gives a home recorded in worker-executor mode. Such a hire's calls go through the per-hire
 * transport that WR3's factory builds once the hire record exists (`HireDeps.transportForHire`), never through this:
 * the hire refuses (`mode_unavailable`) a home of this mode that arrives without the factory, and refuses this kind of
 * transport where the mode's members are missing. Should anything still call it, it refuses every new call before any
 * quote, starts nothing and sends nothing anywhere: no witness transport, no requester-executor transport, no slot
 * request, no `POST /v1/executions`, no attach.
 */
export class WorkerExecutorHomeTransport implements RequesterTransport {
  readonly kind = WORKER_EXECUTOR_MODE;
  readonly witnessOrigin: string;
  readonly #log: ((line: string) => void) | undefined;

  constructor(witnessOrigin: string, log?: (line: string) => void) {
    this.witnessOrigin = witnessOrigin;
    this.#log = log;
  }

  async reserve(): Promise<TransportReserveResult> {
    this.#log?.("poc: paid call refused before any quote: mode_unavailable (this worker-executor task was asked to run without the hire's own transport). Nothing was quoted or signed, and nothing is run in another mode.");
    return { ok: false, reason: "mode_unavailable" };
  }

  async start(): Promise<TransportStartResult> {
    return { outcome: "unknown" };
  }

  async collect(): Promise<TransportCollectResult> {
    return { earlyReason: "execution_unreachable", detail: "mode_unavailable" };
  }
}

/**
 * The per-hire transport of worker-executor mode with the toolkit's two checks in front of its reservation (the hook
 * before the quote): the requester's spend gate (the description was read, its catalogue is usable, its Router
 * recipient is the trusted one), then the toolkit's mode rule on a description read now (`modeDecision`: the mode in
 * `modes`, or in restricted acceptance with this configuration's `acceptance` and its payer listed). A refusal is
 * returned as the reservation's refusal, before anything is asked of the worker or the witness's grant routes, and
 * before any quote. `start` and `collect` are the inner transport's, unchanged: a call already paid is still handed
 * over, collected and verified.
 */
class GatedWorkerExecutorTransport implements RequesterTransport {
  readonly kind: RequesterTransport["kind"];
  readonly witnessOrigin?: string;
  readonly #inner: RequesterTransport;
  readonly #gate: (() => Promise<{ ok: true } | { ok: false; reason: string }>) | undefined;
  readonly #decide: () => Promise<ModeDecision>;
  readonly #log: ((line: string) => void) | undefined;
  /** The inbound check for this hire's home and the profile about to be quoted (after the mode; absent: none). */
  readonly #inbound: ((profileId: string | undefined) => Promise<{ ok: true } | { ok: false; reason: string }>) | undefined;

  constructor(inner: RequesterTransport, options: { readonly gate?: () => Promise<{ ok: true } | { ok: false; reason: string }>; readonly decide: () => Promise<ModeDecision>; readonly log?: (line: string) => void; readonly inbound?: (profileId: string | undefined) => Promise<{ ok: true } | { ok: false; reason: string }> }) {
    this.#inner = inner;
    this.kind = inner.kind;
    if (inner.witnessOrigin !== undefined) this.witnessOrigin = inner.witnessOrigin;
    this.#gate = options.gate;
    this.#decide = options.decide;
    this.#log = options.log;
    this.#inbound = options.inbound;
  }

  async reserve(input: Parameters<RequesterTransport["reserve"]>[0]): Promise<TransportReserveResult> {
    if (this.#gate !== undefined) {
      let gate: { ok: true } | { ok: false; reason: string };
      try {
        gate = await this.#gate();
      } catch {
        gate = { ok: false, reason: "spend_gate_failed" };
      }
      if (!gate.ok) return { ok: false, reason: gate.reason };
    }
    let decision: ModeDecision;
    try {
      decision = await this.#decide();
    } catch {
      decision = { ok: false, reason: "mode_unavailable", detail: "description_unreadable" };
    }
    if (!decision.ok) {
      this.#log?.(modeUnavailableLine(decision.detail, WORKER_EXECUTOR_MODE));
      return { ok: false, reason: decision.reason };
    }
    if (this.#inbound !== undefined) {
      const checked = await this.#inbound(input.profileId);
      if (!checked.ok) return { ok: false, reason: checked.reason };
    }
    return this.#inner.reserve(input);
  }

  start(call: TransportCall, ctx: Parameters<RequesterTransport["start"]>[1]): Promise<TransportStartResult> {
    return this.#inner.start(call, ctx);
  }

  collect(call: TransportCall, ctx: Parameters<RequesterTransport["collect"]>[1]): Promise<TransportCollectResult> {
    return this.#inner.collect(call, ctx);
  }
}

export interface WorkerExecutorWiring {
  /** The configuration's witness, payer and acceptance choice. */
  readonly config: Pick<PocConfig, "witnessOrigin" | "payerAddress" | "acceptance">;
  /** WR3's `WorkerExecutorModeDeps`: the witness access, the funding key's `signText`, the payer and the binary pins. */
  readonly mode: WorkerExecutorModeDeps;
  readonly spendGate?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  readonly log?: (line: string) => void;
  readonly fetch?: typeof fetch;
  /** As `ModeDeps.inbound`: the inbound check in front of each reservation of such a hire. Absent: none. */
  readonly inbound?: InboundWiring;
}

/**
 * Worker-executor mode per home (tasks section 4A, WT1; WR3's `EnsSeamDeps.workerExecutorFor`): for a home whose record
 * says `worker-executor`, the two `HireDeps` members of the mode — `transportForHire` (WR3's factory, with the
 * toolkit's checks in front of each reservation) and `workerExecutor` — built from ONE `workerExecutorHireDeps` call,
 * so the witness origin the acceptance is checked for and the one the transport registers at are the same. For every
 * other home (another mode, no record, an unreadable record) `undefined`: that hire runs in its own mode and never in
 * this one (and the hire itself refuses a home recorded in this mode that arrives without the members).
 */
export function workerExecutorFor(wiring: WorkerExecutorWiring): (home: string) => Pick<HireDeps, "transportForHire" | "workerExecutor"> | undefined {
  const members = workerExecutorHireDeps(wiring.mode);
  const decide = async (): Promise<ModeDecision> => {
    const described = await fetchWitnessDescription(wiring.config.witnessOrigin, wiring.fetch);
    return modeDecision({ mode: WORKER_EXECUTOR_MODE, acceptance: wiring.config.acceptance === true, payer: wiring.config.payerAddress, advertisement: described.ok ? described.value.executionModes : undefined });
  };
  const inbound = wiring.inbound === undefined ? undefined : inboundGateOf({ config: wiring.config, inbound: wiring.inbound, ...(wiring.fetch === undefined ? {} : { fetch: wiring.fetch }), ...(wiring.log === undefined ? {} : { log: wiring.log }) });
  const factory: HireTransportFactory = (ctx) =>
    new GatedWorkerExecutorTransport(members.transportForHire(ctx), {
      decide,
      ...(wiring.spendGate === undefined ? {} : { gate: wiring.spendGate }),
      ...(wiring.log === undefined ? {} : { log: wiring.log }),
      ...(inbound === undefined ? {} : { inbound: (profileId: string | undefined) => inbound(ctx.home, profileId) }),
    });
  const forHome = { transportForHire: factory, workerExecutor: members.workerExecutor };
  return (home) => {
    const recorded = readHomeMode(home);
    return recorded.state === "recorded" && recorded.mode === WORKER_EXECUTOR_MODE ? forHome : undefined;
  };
}

/**
 * Whether a home WITHOUT a mode record shows that it is a worker-executor home all the same (its record was removed):
 * its hire input names the mode, or a call record plans this transport. Anything that cannot be read counts as a trace.
 */
export function workerExecutorTraces(home: string): boolean {
  try {
    const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
    if (typeof input === "object" && input !== null && (input as { executor?: unknown }).executor !== undefined) return true;
    const calls = path.join(home, "calls");
    if (existsSync(calls)) {
      for (const entry of readdirSync(calls)) {
        const dir = path.join(calls, entry);
        if (!statSync(dir).isDirectory()) continue;
        const call = readJson(path.join(dir, "call.json"));
        const planned = typeof call === "object" && call !== null ? (call as { planned?: { transport?: unknown }; execution?: { transport?: unknown } }) : undefined;
        if (planned?.planned?.transport === WORKER_EXECUTOR_MODE || planned?.execution?.transport === WORKER_EXECUTOR_MODE) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether a home WITHOUT a mode record shows that it is a requester-executor home all the same (its record was
 * removed): what only that mode leaves behind — the home's cleanup marker or prove lock; in a call directory a call
 * or execution record naming that transport, a session lock, a locally proved bundle or a run directory — or, for a
 * sub-worker's home (`<root>/children/<id>`), a root that records that mode or shows such traces itself. A home
 * created before modes existed, or a witness-executor home, has none of these. Limit: a requester-executor home whose
 * record is removed before its first call left any trace is not recognised. Anything that cannot be read counts as
 * a trace (the home is then run under neither mode).
 */
/**
 * The name of a run directory exactly as the transport creates it: `executor-run-` and the supervisor token
 * (32 lowercase hex). The transport keeps its own pattern private; this is the same one.
 */
const RUN_DIRECTORY = /^executor-run-[0-9a-f]{32}$/;

export function requesterExecutorTraces(home: string, asChild = true): boolean {
  try {
    if (existsSync(path.join(home, CLEANUP_MARKER_FILE)) || existsSync(path.join(home, PROVE_LOCK_FILE))) return true;
    const calls = path.join(home, "calls");
    if (existsSync(calls)) {
      for (const entry of readdirSync(calls)) {
        const dir = path.join(calls, entry);
        if (!statSync(dir).isDirectory()) continue;
        if (existsSync(path.join(dir, SESSION_LOCK_FILE)) || existsSync(path.join(dir, LOCAL_BUNDLE_FILE))) return true;
        if (readdirSync(dir).some((name) => RUN_DIRECTORY.test(name))) return true;
        const call = readJson(path.join(dir, "call.json"));
        const execution = readJson(path.join(dir, "execution.json"), 64 * 1024);
        const transportOf = (value: unknown, nested: boolean): unknown => {
          if (typeof value !== "object" || value === null) return undefined;
          const holder = nested ? (value as { execution?: unknown }).execution : value;
          return typeof holder === "object" && holder !== null ? (holder as { transport?: unknown }).transport : undefined;
        };
        if (transportOf(call, true) === "requester-executor" || transportOf(execution, false) === "requester-executor") return true;
      }
    }
    if (asChild && path.basename(path.dirname(home)) === CHILDREN_DIR) {
      const root = path.dirname(path.dirname(home));
      const rootMode = readTaskMode(root);
      if (rootMode.state === "unreadable" || (rootMode.state === "recorded" && rootMode.mode === "requester-executor")) return true;
      if (rootMode.state === "absent" && requesterExecutorTraces(root, false)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * `transportFor(home)` of the toolkit: the transport of the mode recorded in that home (see the module comment).
 * A call is therefore always planned, resumed and verified through the mode its task was created in, whatever the
 * configuration or the witness says later.
 */
export function transportForHome(deps: ModeDeps): (home: string) => RequesterTransport {
  const { config, access, signText } = deps;
  const preflight = requesterExecutorPreflight(deps);
  const clock = deps.now === undefined ? {} : { now: deps.now };
  // The inbound check of every transport handed out (absent without `deps.inbound`: nothing changes then).
  const inbound = deps.inbound === undefined ? undefined : inboundGateOf({ config, inbound: deps.inbound, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }), ...(deps.log === undefined ? {} : { log: deps.log }) });
  return (home) => {
    const recorded = readHomeMode(home);
    if (recorded.state === "unreadable") return new UnreadableModeTransport(config.witnessOrigin, deps.log);
    // No record is `witness-executor` only for a home that shows no trace of another mode: a record that was there
    // and is gone must not move a requester-executor or worker-executor task to SubEtha's executor.
    if (recorded.state === "absent" && (requesterExecutorTraces(home) || workerExecutorTraces(home))) return new UnreadableModeTransport(config.witnessOrigin, deps.log);
    // Worker-executor: the hire builds its own transport (the factory); this home's transport refuses everything.
    if (recorded.state === "recorded" && recorded.mode === WORKER_EXECUTOR_MODE) return new WorkerExecutorHomeTransport(config.witnessOrigin, deps.log);
    if (recorded.state === "absent" || recorded.mode === "witness-executor") {
      const options = { home, witnessOrigin: config.witnessOrigin, access, signText, ...clock };
      return deps.spendGate === undefined && inbound === undefined ? new WitnessTransport(options) : new GatedWitnessTransport(options, deps.spendGate, inbound);
    }
    const options = {
      home,
      witnessOrigin: config.witnessOrigin,
      access,
      signText,
      delivery: { file: config.deliveryBin, srsFile: config.srsFile, ...(deps.pathEnv === undefined ? {} : { pathEnv: deps.pathEnv }) },
      preflight,
      ...(deps.request === undefined ? {} : { request: deps.request }),
      ...clock,
    };
    return inbound === undefined ? new RequesterExecutorTransport(options) : new InboundCheckedRequesterExecutorTransport(options, inbound);
  };
}

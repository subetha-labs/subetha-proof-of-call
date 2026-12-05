/**
 * Execution mode at run time (requester-executor design 5.1 and 7; requirements C-1, C-2, E-9).
 *
 * A task's mode is the one recorded in its home (`mode.json`, written once when the task is created and copied to its
 * sub-workers' homes). `transportForHome` reads it and gives the transport of that mode, and of no other:
 *
 * - `witness-executor` (or a home without the record: a task created before modes existed): the witness transport,
 *   as before. It never attaches a Verifier session.
 * - `requester-executor`: the requester-executor transport, with the preflight below. No object this home's calls go
 *   through can send `POST /v1/executions` or ask for an execution slot.
 * - a record that cannot be read, or no record in a home that shows traces of requester-executor mode (its record
 *   was removed, `requesterExecutorTraces`): a transport that refuses every new call and starts nothing.
 *
 * There is no fallback from one mode to the other, here or anywhere in the toolkit. When a `requester-executor` home
 * meets a witness that does not offer the mode (omitted, malformed, withdrawn, restricted without membership, or a
 * description that cannot be read), the call is refused `mode_unavailable` in `reserve`: before any quote, with
 * nothing signed, and with the task's `mode.json` and the configuration untouched.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import type { request as httpsRequest } from "node:https";
import path from "node:path";

import type { ExecutionMode } from "../../../agents/requester-mcp/src/core.js";
import { CHILDREN_DIR } from "../../../agents/requester/src/budget-tree.js";
import { readTaskMode } from "../../../agents/requester/src/child-runner.js";
import type { RequesterTransport } from "../../../agents/requester/src/transport-local.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, RequesterExecutorTransport, SESSION_LOCK_FILE } from "../../../agents/requester/src/transport-requester-executor.js";
import { readJson } from "../../runtime/src/fsutil.js";
import { WitnessTransport } from "../../../agents/requester/src/transport-witness.js";
import type { TransportCollectResult, TransportReserveResult, TransportStartResult } from "../../protocol/src/index.js";
import type { PocConfig, RouterAccess } from "./config.js";
import { checkDeliveryBinary, checkSrs, insideDeliveryPackage } from "./delivery.js";
import type { PINNED_DELIVERY_BUILDS } from "./pins.js";
import { fetchWitnessDescription, type ModeAdvertisement } from "./witness-client.js";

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
  | "profile_restricted_payer_not_listed";

export type ModeDecision = { readonly ok: true } | { readonly ok: false; readonly reason: ModeRefusal; readonly detail: ModeDetail };

export interface ModeDecisionInput {
  /** The mode of the task's home. */
  readonly mode: ExecutionMode;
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
 */
export function modeDecision(input: ModeDecisionInput): ModeDecision {
  const advertisement = input.advertisement;
  const restricted = advertisement?.ok === true ? advertisement.restricted : undefined;
  const listed = restricted !== undefined && restricted.payers.includes(input.payer);
  const membership = (kind: "mode" | "profile"): ModeDetail => (input.acceptance ? `${kind}_restricted_payer_not_listed` : `${kind}_restricted_acceptance_not_selected`);
  if (input.mode === "requester-executor") {
    if (advertisement === undefined) return { ok: false, reason: "mode_unavailable", detail: "description_unreadable" };
    if (!advertisement.ok) return { ok: false, reason: "mode_unavailable", detail: advertisement.reason };
    if (!advertisement.modes.includes("requester-executor")) {
      if (restricted?.modes.includes("requester-executor") !== true) return { ok: false, reason: "mode_unavailable", detail: "mode_not_offered" };
      if (!input.acceptance || !listed) return { ok: false, reason: "mode_unavailable", detail: membership("mode") };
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
});

/** What the user is told when a call of a requester-executor task is refused for the mode (requirement C-2). */
export function modeUnavailableLine(detail: ModeDetail): string {
  return `poc: paid call refused before any quote: mode_unavailable (${MODE_DETAIL_TEXT[detail]}). Nothing was quoted or signed. This task stays in requester-executor mode; it is never run through SubEtha's executor instead.`;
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
}

/** The witness transport with the spend gate in front of its slot request. */
class GatedWitnessTransport extends WitnessTransport {
  readonly #gate: NonNullable<ModeDeps["spendGate"]>;

  constructor(options: ConstructorParameters<typeof WitnessTransport>[0], gate: NonNullable<ModeDeps["spendGate"]>) {
    super(options);
    this.#gate = gate;
  }

  override async reserve(input: Parameters<WitnessTransport["reserve"]>[0]): Promise<TransportReserveResult> {
    let gate: { ok: true } | { ok: false; reason: string };
    try {
      gate = await this.#gate();
    } catch {
      gate = { ok: false, reason: "spend_gate_failed" };
    }
    return gate.ok ? super.reserve(input) : { ok: false, reason: gate.reason };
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
  return (home) => {
    const recorded = readTaskMode(home);
    if (recorded.state === "unreadable") return new UnreadableModeTransport(config.witnessOrigin, deps.log);
    // No record is `witness-executor` only for a home that shows no trace of the other mode: a record that was there
    // and is gone must not move a requester-executor task to SubEtha's executor.
    if (recorded.state === "absent" && requesterExecutorTraces(home)) return new UnreadableModeTransport(config.witnessOrigin, deps.log);
    if (recorded.state === "absent" || recorded.mode === "witness-executor") {
      const options = { home, witnessOrigin: config.witnessOrigin, access, signText, ...clock };
      return deps.spendGate === undefined ? new WitnessTransport(options) : new GatedWitnessTransport(options, deps.spendGate);
    }
    return new RequesterExecutorTransport({
      home,
      witnessOrigin: config.witnessOrigin,
      access,
      signText,
      delivery: { file: config.deliveryBin, srsFile: config.srsFile, ...(deps.pathEnv === undefined ? {} : { pathEnv: deps.pathEnv }) },
      preflight,
      ...(deps.request === undefined ? {} : { request: deps.request }),
      ...clock,
    });
  };
}

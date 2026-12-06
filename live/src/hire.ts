/**
 * `/hire` (witness design 10, requirements H-1..H-4, N-5): a walletless visitor hires an AI agent found by its ENS name
 * and watches the requester's own record of the hire.
 *
 * The requester here is the SPONSORED requester: an R that pays with the team's test funds and is operated by SubEtha.
 * It runs the same requester code a user's toolkit runs (`ensHireSeam` → `hireEns` → the hire orchestrator, the
 * witness transport against the witness gateway, the pinned transport to the worker), against the witness origin over
 * its public URL. Its orchestration runs outside the shared scheduler (design 4.5): it takes no lab ticket.
 *
 * Spending controls reuse the live service's gate: the per-address and global rate limits and the durable budget
 * reservation of `admitTask` (on disk before anything is signed), the pause after ambiguous endings, the kill switch,
 * and a settlement to what the requester's own ledgers say. On top: a sponsor allowlist of ENS names (N-5: any other
 * valid name is resolved and shown, then `not_sponsored`), one hire at a time, at most two APIs from the witness's
 * catalogue under fixed caps, a fixed instruction (the visitor chooses no text the worker reads), its own rate limits,
 * a quote pacing, and the paid gate checked again before every quote and every signature.
 *
 * Everything shown comes from R's records (hire record, ledger, per-call verdicts and execution records, task verdict),
 * built from named fields with checked shapes. ENS text records and the worker's answer are attacker-controllable: they
 * are cut, stripped of control and bidirectional-formatting characters, labelled untrusted, and never used as a link.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { BudgetTree, readHireSeqs } from "../../agents/requester/src/budget-tree.js";
import { delegatedSuppliedOf } from "../../agents/requester/src/child-runner.js";
import { decideDelegatedTaskVerdict, parseDelegatedAgentAnswer } from "../../agents/requester/src/child-verdict.js";
import { childPortsOf, ensHireSeam, hireEns, resolveForHire, type EnsResolutionPort, type WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { readHire, rootTermsOf, type HireApi, type HireDelegation } from "../../agents/requester/src/hire.js";
import { appendLedger, readLedger, summarize, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { loadMandate } from "../../agents/requester/src/plan-call.js";
import { formatUnits6 } from "../../agents/requester/src/report.js";
import type { RouterPort } from "../../agents/requester/src/router.js";
import { decideTaskVerdict, recordedCalls } from "../../agents/requester/src/task-verdict.js";
import { callDirFor, readExecution, type RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { delegatedAnswerTextFor } from "../../packages/identity/src/delegated-sign.js";
import { normalizeEnsName } from "../../packages/identity/src/ens.js";
import { recoverTextSignerSync } from "../../packages/identity/src/sign.js";
import { AGENT_ANSWER_VERSION, answerTextFor, BODY_PRIVACY_STATE, bodyPrivacySentence, MANDATE_VERSION, parseMandate, sha256Hex, taskNonClaims, type AllowedApi, type HireRecord, type Mandate } from "../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../packages/runtime/src/lab.js";
import { ConfigError, EXPLORER_TX, NETWORK, USDC } from "./config.js";
import type { OutputGuard } from "./guard.js";
import { directoryChainFromEnv, directoryConfigOf, HireDirectory, independentEnsCommands } from "./hire-directory.js";
import { RateLimiter } from "./limits.js";

// ---------------------------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------------------------

export interface HireConfig {
  /** The name pre-filled on the page (normalized; on the sponsor allowlist). */
  readonly defaultName: string;
  /** Names the sponsored requester hires with team funds (N-5). */
  readonly sponsoredNames: readonly string[];
  /** Names whose worker service SubEtha operates (H-3: the common operator is disclosed for these). */
  readonly operatedNames: readonly string[];
  /** The labelled no-call worker's ENS name (K-8, H-2). Absent: the contrast is the local labelled no-call worker. */
  readonly noCallName?: string;
  /** The witness origin the sponsored requester uses (its public URL; the 7.3 `witness` line). */
  readonly witnessOrigin: string;
  /** `sponsored:<live origin>` (design 7.1 `requester` line). */
  readonly requesterId: string;
  readonly maxApis: number;
  readonly maxCalls: number;
  readonly perCallMaxAtomic: bigint;
  readonly totalMaxAtomic: bigint;
  readonly mandateMinutes: number;
  readonly instruction: string;
  readonly hires: { readonly perIpPerHour: number; readonly perIpPerDay: number; readonly globalPerHour: number };
  readonly resolves: { readonly perIpPerHour: number; readonly perIpPerDay: number; readonly globalPerHour: number };
  readonly quotesPerMinute: number;
  readonly retain: number;
  readonly trust: "mozilla" | "lab-fixture-ca";
  /** The nested option (variant D, specs/delegated-d.md DU-1). Absent: off (the default). */
  readonly delegated?: DelegatedHireConfig;
  /**
   * What the operator says runs behind a worker's name (`HIRE_WORKER_NOTES`), by normalized ENS name. Shown as
   * `worker.operatorNote`, only for names SubEtha operates, always with `OPERATOR_NOTE_LABEL`: the requester cannot
   * check it.
   */
  readonly workerNotes?: Readonly<Record<string, string>>;
}

/**
 * The nested option of `/hire` (variant D): the sponsored requester hires a top worker in delegated mode; the worker may
 * ask it to hire ONE sub-worker from `childNames`. The requester resolves the sub-worker by ENS, runs and pays its calls
 * with its own key and checks every payment against the sub-worker's budget and the root's before signing.
 */
export interface DelegatedHireConfig {
  /** Top workers that may be hired in nested mode (each on the sponsor allowlist). */
  readonly rootNames: readonly string[];
  /** Configured sub-worker names (`checkHire`'s allowed names). */
  readonly childNames: readonly string[];
  /** One sub-worker per hire. */
  readonly maxChildren: 1;
  /**
   * The fixed sub-worker budget stated in the fixed instruction. The worker sizes the child budget it asks for; the
   * requester enforces the root's caps on every ancestor before signing, and the page flags a child whose caps differ.
   */
  readonly childBudget: { readonly maxCalls: number; readonly totalMaxAtomic: bigint; readonly perCallMaxAtomic: bigint };
  readonly instruction: string;
}

/** The fixed task of a nested hire (built from configuration only; the visitor chooses no text the worker reads). */
export function delegatedInstructionOf(childNames: readonly string[], childMaxCalls: number, childTotalAtomic: bigint): string {
  const names = childNames.join(" or ");
  return `Ask the requester to hire one sub-worker (${names}) for one of this task's paid APIs, with at most ${childMaxCalls} paid call${childMaxCalls === 1 ? "" : "s"} and a total budget of at most ${childTotalAtomic.toString()} in the asset's smallest unit. When it has answered, answer in two or three sentences and add one claim per value you state, quoting the value exactly as the sub-worker's call response gives it and citing that sub-worker's childTaskId and call number.`;
}

/** Shown wherever the nested option is shown: where the recorded real nested run is. */
export const DELEGATED_REAL_RUN = "A real nested run is recorded: research.subetha-agents.eth hired worker-01.subetha-agents.eth on 2026-12-04 (UTC), from poc serve on the project owner's own Mac, with the sub-worker's call verified (evidence/delegated-d-real-20261204T214337Z.md in the repository).";

/** What the nested option does, and does not, in one place (page, API, no-JavaScript view). */
export const DELEGATED_HOW =
  "Nested hire: the top worker may ask the requester to hire one sub-worker from the configured names. The requester resolves the sub-worker by ENS, runs and pays its calls with its own key, and checks every payment against the sub-worker's budget and the root's before signing. Nothing a worker holds can spend. One child level. A sub-worker's signed answer is attribution, not verification: only the calls the requester verified back a claim.";

/** The fixed task the sponsored requester gives every hired worker. The visitor chooses no text the worker reads. */
export const DEFAULT_INSTRUCTION =
  "Use the paid APIs of this task to report what they return right now. Call each API you need once, then answer in two or three sentences and add one claim per value you state, quoting the value exactly as the response gives it.";

type Env = Readonly<Record<string, string | undefined>>;

const value = (env: Env, name: string): string | undefined => {
  const text = (env[name] ?? "").trim();
  return text === "" ? undefined : text;
};
function intOf(env: Env, name: string, fallback: number, min: number, max: number): number {
  const text = value(env, name);
  if (text === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(text) || Number(text) < min || Number(text) > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return Number(text);
}
function atomicOf(env: Env, name: string, fallback: string): bigint {
  const text = value(env, name) ?? fallback;
  if (!/^[1-9][0-9]{0,17}$/.test(text)) throw new ConfigError(`${name} must be a positive whole number in the asset's smallest unit`);
  return BigInt(text);
}
function namesOf(env: Env, name: string): string[] | undefined {
  const text = value(env, name);
  if (text === undefined) return undefined;
  const out: string[] = [];
  for (const entry of text.split(",").map((part) => part.trim()).filter((part) => part !== "")) {
    const normalized = normalizeEnsName(entry);
    if (normalized === undefined || normalized !== entry) throw new ConfigError(`${name} must list normalized ENS names`);
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** One operator note: plain printable ASCII, 1 to 120 characters (and no `;`, which separates the pairs). */
const NOTE_TEXT = /^[\x20-\x3a\x3c-\x7e]{1,120}$/;

/** `HIRE_WORKER_NOTES`: `name=text;name=text` (normalized ENS names, each once). */
function workerNotesOf(env: Env): Record<string, string> | undefined {
  const text = value(env, "HIRE_WORKER_NOTES");
  if (text === undefined) return undefined;
  const bad = new ConfigError("HIRE_WORKER_NOTES must be name=text pairs separated by ';': each name a normalized ENS name listed once, each text 1 to 120 printable ASCII characters");
  const out: Record<string, string> = {};
  for (const entry of text.split(";").map((part) => part.trim()).filter((part) => part !== "")) {
    const at = entry.indexOf("=");
    if (at <= 0) throw bad;
    const name = entry.slice(0, at).trim();
    const note = entry.slice(at + 1).trim();
    if (normalizeEnsName(name) !== name || !ENS_NAME.test(name) || !NOTE_TEXT.test(note) || Object.hasOwn(out, name)) throw bad;
    out[name] = note;
  }
  if (Object.keys(out).length === 0 || Object.keys(out).length > 16) throw bad;
  return out;
}

/**
 * `/hire`'s configuration, or `undefined` when it is off (`HIRE_ENABLED` is not `1`; off by default). Throws a
 * `ConfigError` naming a variable (never its value) when it is on and incomplete.
 *
 *   HIRE_ENABLED=1                    turn /hire on (default off)
 *   HIRE_DEFAULT_NAME                 the name pre-filled on the page; must be sponsored
 *   HIRE_SPONSORED_NAMES              comma-separated sponsor allowlist (default: HIRE_DEFAULT_NAME)
 *   HIRE_OPERATED_NAMES               names whose worker SubEtha operates (default: the sponsored names)
 *   HIRE_WORKER_NOTES                 what the operator says runs each worker: name=text;name=text (optional; shown as
 *                                     worker.operatorNote for operated names, labelled as not verified by the requester)
 *   HIRE_NOCALL_NAME                  ENS name of the labelled no-call worker (optional; else a local labelled worker)
 *   HIRE_WITNESS_ORIGIN               the witness origin (default: WITNESS_ORIGIN)
 *   HIRE_MAX_CALLS                    paid calls per hire (default 2, at most 4)
 *   HIRE_PER_CALL_MAX_ATOMIC          per-call cap incl. the Router fee (default 20000 = 0.02 test USDC)
 *   HIRE_TOTAL_MAX_ATOMIC             cap per hire (default 40000)
 *   HIRE_MANDATE_MINUTES              mandate lifetime (default 20)
 *   HIRE_PER_IP_PER_HOUR / _PER_DAY   hires one address may start (default 3 / 6; never more than HIRE_PER_HOUR allows)
 *   HIRE_PER_HOUR                     hires everyone together may start an hour (default 10)
 *   HIRE_RESOLVES_PER_IP_PER_HOUR     ENS look-ups one address may make an hour (default 30; a day: 10x)
 *   HIRE_RESOLVES_PER_HOUR            ENS look-ups everyone together may make an hour (default 600)
 *   HIRE_QUOTES_PER_MINUTE            quotes the sponsored requester asks the witness Router for (default 4)
 *   HIRE_RETAIN                       finished hires kept (default 50)
 *   HIRE_DELEGATED_ENABLED=1          the nested option (variant D; default 0 = off)
 *   HIRE_DELEGATED_NAMES              top workers hireable in nested mode (default: HIRE_DEFAULT_NAME; each sponsored)
 *   HIRE_CHILD_NAMES                  comma-separated sub-worker names (required when nested is on)
 *   HIRE_CHILD_MAX_CALLS              sub-worker calls the fixed instruction asks for (default 1; at most HIRE_MAX_CALLS)
 *   HIRE_CHILD_TOTAL_MAX_ATOMIC       sub-worker total shown as the target (default HIRE_PER_CALL_MAX_ATOMIC; at most
 *                                     HIRE_TOTAL_MAX_ATOMIC). Targets: the enforced limits are the root caps above.
 * The secret and access variables (`HIRE_ROUTER_*`, `HIRE_PAYER_PRIVATE_KEY`, `ENS_RPC_URL`) are read by
 * `hireRuntimeFromEnv`, never here.
 */
export function hireConfigOf(env: Env, live: { readonly publicOrigin: string; readonly trust: "mozilla" | "lab-fixture-ca" }): HireConfig | undefined {
  if (value(env, "HIRE_ENABLED") !== "1") return undefined;
  if (!/^https:\/\/[A-Za-z0-9.-]{1,253}$/.test(live.publicOrigin)) throw new ConfigError("HIRE_ENABLED=1 needs LIVE_PUBLIC_ORIGIN to be an https origin (it names the sponsored requester)");
  const defaultName = value(env, "HIRE_DEFAULT_NAME");
  const normalized = defaultName === undefined ? undefined : normalizeEnsName(defaultName);
  if (normalized === undefined || normalized !== defaultName) throw new ConfigError("HIRE_DEFAULT_NAME must be a normalized ENS name");
  const sponsoredNames = namesOf(env, "HIRE_SPONSORED_NAMES") ?? [normalized];
  if (!sponsoredNames.includes(normalized)) throw new ConfigError("HIRE_DEFAULT_NAME must be on HIRE_SPONSORED_NAMES");
  const operatedNames = namesOf(env, "HIRE_OPERATED_NAMES") ?? sponsoredNames;
  const noCall = namesOf(env, "HIRE_NOCALL_NAME");
  if (noCall !== undefined && noCall.length !== 1) throw new ConfigError("HIRE_NOCALL_NAME must be one ENS name");
  const witnessOrigin = value(env, "HIRE_WITNESS_ORIGIN") ?? value(env, "WITNESS_ORIGIN");
  if (witnessOrigin === undefined || !/^https:\/\/[A-Za-z0-9.-]{1,253}$/.test(witnessOrigin)) throw new ConfigError("HIRE_ENABLED=1 needs HIRE_WITNESS_ORIGIN (or WITNESS_ORIGIN) as an https origin");
  const maxCalls = intOf(env, "HIRE_MAX_CALLS", 2, 1, 4);
  const perCallMaxAtomic = atomicOf(env, "HIRE_PER_CALL_MAX_ATOMIC", "20000");
  const totalMaxAtomic = atomicOf(env, "HIRE_TOTAL_MAX_ATOMIC", "40000");
  if (perCallMaxAtomic > totalMaxAtomic) throw new ConfigError("HIRE_PER_CALL_MAX_ATOMIC must not exceed HIRE_TOTAL_MAX_ATOMIC");
  if (totalMaxAtomic > 1_000_000n) throw new ConfigError("HIRE_TOTAL_MAX_ATOMIC must be at most 1000000 (1 test USDC)");
  // Several visitors can share one address (an office, a conference network): a little room per address, while the
  // global hourly limit, the one-hire-at-a-time rule and the daily budget still bound what the page can spend.
  const perIpPerHour = intOf(env, "HIRE_PER_IP_PER_HOUR", 3, 1, 1000);
  const resolvesPerIpPerHour = intOf(env, "HIRE_RESOLVES_PER_IP_PER_HOUR", 30, 1, 100_000);
  const delegated = delegatedConfigOf(env, { defaultName: normalized, sponsoredNames, maxCalls, perCallMaxAtomic, totalMaxAtomic });
  const workerNotes = workerNotesOf(env);
  return {
    defaultName: normalized,
    sponsoredNames,
    operatedNames,
    ...(noCall === undefined ? {} : { noCallName: noCall[0]! }),
    witnessOrigin,
    requesterId: `sponsored:${live.publicOrigin}`,
    maxApis: 2,
    maxCalls,
    perCallMaxAtomic,
    totalMaxAtomic,
    mandateMinutes: intOf(env, "HIRE_MANDATE_MINUTES", 20, 5, 60),
    instruction: DEFAULT_INSTRUCTION,
    hires: { perIpPerHour, perIpPerDay: intOf(env, "HIRE_PER_IP_PER_DAY", 6, 1, 10_000), globalPerHour: intOf(env, "HIRE_PER_HOUR", 10, 1, 10_000) },
    resolves: { perIpPerHour: resolvesPerIpPerHour, perIpPerDay: resolvesPerIpPerHour * 10, globalPerHour: intOf(env, "HIRE_RESOLVES_PER_HOUR", 600, 1, 1_000_000) },
    quotesPerMinute: intOf(env, "HIRE_QUOTES_PER_MINUTE", 4, 1, 60),
    retain: intOf(env, "HIRE_RETAIN", 50, 1, 10_000),
    trust: live.trust,
    ...(delegated === undefined ? {} : { delegated }),
    ...(workerNotes === undefined ? {} : { workerNotes }),
  };
}

/** The nested option, or `undefined` when `HIRE_DELEGATED_ENABLED` is not `1` (off by default). */
function delegatedConfigOf(env: Env, root: { readonly defaultName: string; readonly sponsoredNames: readonly string[]; readonly maxCalls: number; readonly perCallMaxAtomic: bigint; readonly totalMaxAtomic: bigint }): DelegatedHireConfig | undefined {
  const flag = value(env, "HIRE_DELEGATED_ENABLED");
  if (flag === undefined || flag === "0") return undefined;
  if (flag !== "1") throw new ConfigError("HIRE_DELEGATED_ENABLED must be 0 or 1");
  const rootNames = namesOf(env, "HIRE_DELEGATED_NAMES") ?? [root.defaultName];
  if (!rootNames.every((name) => root.sponsoredNames.includes(name))) throw new ConfigError("HIRE_DELEGATED_NAMES must be on HIRE_SPONSORED_NAMES");
  const childNames = namesOf(env, "HIRE_CHILD_NAMES") ?? [];
  if (childNames.length === 0 || childNames.length > 8) throw new ConfigError("HIRE_DELEGATED_ENABLED=1 needs HIRE_CHILD_NAMES (one to eight normalized ENS names)");
  if (childNames.some((name) => rootNames.includes(name))) throw new ConfigError("HIRE_CHILD_NAMES must not list a name of HIRE_DELEGATED_NAMES");
  const maxCalls = intOf(env, "HIRE_CHILD_MAX_CALLS", 1, 1, root.maxCalls);
  const totalMaxAtomic = atomicOf(env, "HIRE_CHILD_TOTAL_MAX_ATOMIC", root.perCallMaxAtomic.toString());
  if (totalMaxAtomic > root.totalMaxAtomic) throw new ConfigError("HIRE_CHILD_TOTAL_MAX_ATOMIC must not exceed HIRE_TOTAL_MAX_ATOMIC");
  const childBudget = { maxCalls, totalMaxAtomic, perCallMaxAtomic: totalMaxAtomic < root.perCallMaxAtomic ? totalMaxAtomic : root.perCallMaxAtomic };
  return { rootNames, childNames, maxChildren: 1, childBudget, instruction: delegatedInstructionOf(childNames, maxCalls, totalMaxAtomic) };
}

/** Names (never values) of the variables `/hire` reads that must never appear in anything the service emits. */
export const HIRE_SECRET_ENV_NAMES: readonly string[] = ["HIRE_ROUTER_TOKEN", "HIRE_PAYER_PRIVATE_KEY", "ENS_RPC_URL"];

// ---------------------------------------------------------------------------------------------------------------
// Fixed texts
// ---------------------------------------------------------------------------------------------------------------

/** What every /hire view states (requirements sections 5-6, H-1, H-3). Also printed on the page. */
export const HIRE_DISCLOSURES = Object.freeze({
  sponsoredRequester: "Sponsored requester; team test funds. On /hire the requester that pays, approves each call and keeps the record is operated by SubEtha, with the team's Base Sepolia test USDC. You need no wallet.",
  commonOperator:
    "Common operator: SubEtha runs the witness (gateway, executor, Router and Verifier), this sponsored requester, and the demonstration worker(s) named as operated by SubEtha. What this page shows is the protocol and the record, not independence of those parties.",
  workerKind:
    "What runs behind a worker's name (an LLM agent, a script) is the operator's statement. Where SubEtha operates the worker and has declared it, it is shown as worker.operatorNote. The requester cannot check it: it sees the worker's signatures and the calls it paid for and verified itself, not the program behind the endpoint.",
  executorSeesPlaintext: "SubEtha's executor sees the request and the response in plaintext: it runs the TLS client. The requester decrypts its own copy, but that hides nothing from SubEtha.",
  // The body-privacy sentence is the release state's (worker-executor WD-7); amended 2026-12-06 (coordinator decision, D1).
  verifierSees: `The Verifier sees the full GET request, including its payment header, and the status line and receipt header. ${bodyPrivacySentence(BODY_PRIVACY_STATE)}`,
  trust: "Call verification trusts SubEtha as the witness and, in proxy mode, its provider-facing network path. It is a statement to a requester who trusts SubEtha, not a portable or trustless proof.",
  ensSignature:
    "The ENS signature says only that the key this name resolved to when hired accepted this task and signed this answer. It does not establish who the signer is, who owns the name, who ran the TLS session, or that the answer is correct.",
  answer: "The answer's correctness is not checked. A sentence without a matched quote is not checked at all, and a real value can be quoted inside a false sentence.",
  noRefund: "A paid call can end without a proof bundle (the executor failed, a restart, a deadline). The payment is not refunded and the call is recorded as not verified.",
  plaintextHandling: "Removing the executor's plaintext after each execution is an operational control, not a cryptographic guarantee.",
  // Requester-executor design 8.4 (requirements C-3, D-4), as amended 2026-12-06: the body-privacy sentence is the
  // release state's (`bodyPrivacySentence`, worker-executor WD-7), and the toolkit sentence states that no released
  // toolkit has the mode. Task S updates that toolkit sentence at F2 (design 8.4).
  mode: `This page's sponsored requester uses witness-executor mode: SubEtha's executor runs the TLS client. The toolkit also has a requester-executor mode, where your own machine runs it; that mode is not yet in a released toolkit or enabled on the public witness. ${bodyPrivacySentence(BODY_PRIVACY_STATE)} On this page that would change nothing: SubEtha is the requester here and operates the demonstration workers, which receive the response.`,
});

/** The execution mode of every `/hire` hire (requirement C-3): shown with each hire, on the page and in its JSON. */
export const HIRE_EXECUTION_MODE = Object.freeze({
  mode: "witness-executor",
  label: "Execution mode: witness-executor (SubEtha's executor runs the TLS client and sees the request and the response in plaintext)",
} as const);

/** The `nonClaims` of a `/hire` view: the task list plus the witness, ENS signature and common-operator lines. */
export const HIRE_NON_CLAIMS: readonly string[] = taskNonClaims({ ensWorker: true, commonOperator: true });

/** Said with every `worker.operatorNote` (page, API, no-JavaScript view). */
export const OPERATOR_NOTE_LABEL =
  "Declared by the operator (SubEtha), as configured when this hire started. Not verified by the requester: it cannot check what runs behind a worker's endpoint.";

/** What a reader of a hire's public view can check alone, and what stays the requester's word. */
export const OUTSIDER_CHECK_SCOPE =
  "What an outsider can check from this page alone: the worker's signatures (and each sub-worker's), the ENS records at the pinned block, the two payment transactions of each paid call on the explorer, and that the published response hash (responseSha256) is the same every time the hire is read. What stays the requester's word: each call's verified verdict and the quote matches, because the response body and the proof bundle are not published. A requester running the toolkit checks those itself, and poc audit re-checks them from its own files.";

/** `"11000"` -> `"0.011 test USDC"` (6 decimals), for reading beside an amount in the smallest unit; never used in a decision. */
export function testUsdc(atomic: unknown): string | undefined {
  const units = typeof atomic === "bigint" ? formatUnits6(atomic.toString()) : typeof atomic === "string" ? formatUnits6(atomic) : undefined;
  return units === undefined ? undefined : `${units} test USDC`;
}

export const LOCAL_NOCALL_LABEL =
  "Local labelled no-call worker (no ENS name, no signature, run by this service): it hands in the hired worker's answer and claims word for word, without asking for any paid call.";

// ---------------------------------------------------------------------------------------------------------------
// Untrusted text and links
// ---------------------------------------------------------------------------------------------------------------

/** C0/C1 controls (newline kept where allowed), and the bidirectional-formatting and zero-width characters. */
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
const CONTROLS_NO_NEWLINE = /[\u0000-\u001f\u007f-\u009f]/g;
/** Code point ranges removed from untrusted text: bidirectional formatting, zero-width and interlinear characters. */
const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
];
const isInvisible = (code: number): boolean => INVISIBLE_RANGES.some(([low, high]) => code >= low && code <= high);

/** Untrusted text (an ENS record, the worker's answer) for display: invisible characters removed, cut to `max`. */
export function untrustedText(text: unknown, max: number, newlines = false): string {
  if (typeof text !== "string") return "";
  const cleaned = Array.from(text.replace(newlines ? CONTROLS : CONTROLS_NO_NEWLINE, ""))
    .filter((char) => !isInvisible(char.codePointAt(0)!))
    .join("");
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const BLOCK = /^[0-9]{1,12}$/;
const ENS_NAME = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*\.eth$/;

/** Explorer links, only from values of checked shape. Endpoint URLs of ENS records are never made into links. */
export function ensLinks(snapshot: { readonly ensName?: unknown; readonly address?: unknown; readonly blockNumber?: unknown }): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof snapshot.ensName === "string" && ENS_NAME.test(snapshot.ensName)) out["ensApp"] = `https://sepolia.app.ens.domains/${snapshot.ensName}`;
  if (typeof snapshot.address === "string" && ADDRESS.test(snapshot.address)) out["address"] = `https://sepolia.etherscan.io/address/${snapshot.address}`;
  if (typeof snapshot.blockNumber === "string" && BLOCK.test(snapshot.blockNumber)) out["block"] = `https://sepolia.etherscan.io/block/${snapshot.blockNumber}`;
  return out;
}
const txLink = (ref: unknown): string | undefined => (typeof ref === "string" && HASH.test(ref) ? `${EXPLORER_TX}${ref}` : undefined);

function isRecord(item: unknown): item is Record<string, unknown> {
  return typeof item === "object" && item !== null && !Array.isArray(item);
}
const str = (item: unknown, pattern: RegExp): string | undefined => (typeof item === "string" && pattern.test(item) ? item : undefined);
const DIGITS = /^[0-9]{1,30}$/;
const CODE = /^[A-Za-z0-9_:.-]{1,120}$/;

/** The snapshot as shown: every record field, untrusted text cleaned, links only from checked values. */
export function snapshotView(snapshot: { readonly ensName: string; readonly chainId: number; readonly address: string; readonly blockNumber: string; readonly blockHash: string; readonly agentContext: string; readonly endpoints: { readonly mcp: string; readonly web?: string } }, extra: { readonly pinnedAddress?: string } = {}): Record<string, unknown> {
  return {
    ensName: untrustedText(snapshot.ensName, 255),
    chainId: snapshot.chainId,
    records: {
      address: untrustedText(snapshot.address, 42),
      "agent-context": { untrusted: true, text: untrustedText(snapshot.agentContext, 4000, true) },
      "agent-endpoint[mcp]": { untrusted: true, text: untrustedText(snapshot.endpoints.mcp, 300) },
      ...(snapshot.endpoints.web === undefined ? {} : { "agent-endpoint[web]": { untrusted: true, text: untrustedText(snapshot.endpoints.web, 300) } }),
    },
    block: { number: untrustedText(snapshot.blockNumber, 20), hash: untrustedText(snapshot.blockHash, 66) },
    ...(extra.pinnedAddress === undefined ? {} : { pinnedAddress: untrustedText(extra.pinnedAddress, 45) }),
    links: ensLinks(snapshot),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The desk
// ---------------------------------------------------------------------------------------------------------------

/** The live service's gate (a `LiveService` subset). */
export interface HireGate {
  admitTask(address: string, id: string, cap: bigint): { readonly ok: true } | { readonly ok: false; readonly status: 429 | 503; readonly error: string; readonly detail: string };
  settleTask(id: string, spent: bigint, payment?: "none" | "known" | "unknown"): boolean;
  unresolvedTasks(): { readonly id: string; readonly amount: bigint }[];
  paidGate(): { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

/** A paid API of the witness catalogue (structurally the requester MCP server's `Provider`). */
export interface HireProvider {
  readonly id: string;
  readonly description: string;
  readonly method: "GET";
  readonly host: string;
  readonly path: string;
  readonly profileId: string;
  readonly upstream: AllowedApi["upstream"];
}

export type CatalogueOutcome = { readonly ok: true; readonly version: string; readonly providers: readonly HireProvider[] } | { readonly ok: false; readonly reason: string };

export interface HireRequester {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly transportFor: (home: string) => RequesterTransport;
  /** Tests only: let a loopback TLS worker through the pinned transport. */
  readonly connection?: WorkerConnection;
}

/** Everything one nested root hire needs: the same deps and options `hireEns` takes, plus the nested terms. */
export interface DelegatedRunInput {
  readonly deps: Parameters<typeof hireEns>[0];
  readonly options: Parameters<typeof hireEns>[1];
  /** The root's mandate (as written to `mandate.json`): the root terms are derived from it (`rootTermsOf`). */
  readonly mandate: Mandate;
  readonly childNames: readonly string[];
  readonly maxChildren: number;
  /** The execution transport of a child's own home (children run in `<root home>/children/<childTaskId>/`). */
  readonly transportFor: (home: string) => RequesterTransport;
  readonly requester: string;
  readonly trust: "mozilla" | "lab-fixture-ca";
}

/**
 * The requester side of a nested hire (lanes R1 and R2): ONE adapter, so `/hire` does not depend on how R1 and R2 are
 * laid out. `run` is R1's `hireEns` with `delegation` (`rootTermsOf` + `BudgetTree.open` + `childPortsOf`); `verdict` is
 * R2's `decideDelegatedTaskVerdict` over the root home (the task verdict with its `delegated` child section), read-only.
 * Tests pass doubles; production uses `loadDelegatedRequester`.
 */
export interface DelegatedRequester {
  run(input: DelegatedRunInput): Promise<{ readonly ok: true; readonly ended: string } | { readonly ok: false; readonly reason: string }>;
  /** The delegated task verdict of the root home, or `undefined` when it cannot be decided (yet). Never writes. */
  verdict(rootHome: string): unknown;
}

export interface HireDeskDeps {
  readonly config: HireConfig;
  /** The nested option's requester side; absent: a nested hire is refused as `delegated_unavailable`. */
  readonly delegatedRequester?: DelegatedRequester;
  readonly dataDir: string;
  readonly gate: HireGate;
  readonly resolve: EnsResolutionPort;
  readonly catalogue: () => Promise<CatalogueOutcome>;
  readonly requester: HireRequester;
  readonly guard: OutputGuard;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
  /** Tests: the requester's idle timeout toward the worker. */
  readonly idleTimeoutMs?: number;
  /** The agent directory (`HIRE_DIRECTORY_PARENT`); absent: `/api/hire/directory` says it is off. */
  readonly directory?: HireDirectory;
  /** Tests: called each time a finished hire's view is rebuilt from disk (a cache miss of the saved-view cache). */
  readonly onSavedViewRebuilt?: (id: string) => void;
}

/** How long a finished hire's recomputed view is served from memory before its records are read again. */
export const SAVED_VIEW_TTL_MS = 30_000;
/** At most this many finished hires are kept in that cache (and never more than `HIRE_RETAIN`). */
export const SAVED_VIEW_CACHE_MAX = 200;

export type DeskAnswer =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string; readonly retryAfterSeconds?: number; readonly watch?: RecentHire };

/** One entry of `GET /api/hires`: public fields of a hire only (no record text, no file names). */
export interface RecentHire {
  readonly id: string;
  readonly createdAt: string;
  readonly name: string;
  readonly apis: readonly string[];
  readonly state: "running" | "done";
  readonly phase?: string;
  /** A nested hire (variant D). */
  readonly nested?: true;
  /**
   * `reservedCalls`, `paidCalls` and `verifiedCalls` count the WHOLE hire. For a plain hire that is the hired worker's
   * calls. A nested hire counts its sub-workers' calls too (the figures of `tree`, each sub-worker call verified by
   * the requester itself), and gives the hired worker's own calls under `own`.
   */
  readonly result?: {
    readonly reservedCalls: number;
    readonly verifiedCalls: number;
    readonly paidCalls: number;
    /** A nested hire only: the hired worker's own calls (it may make none: its sub-worker makes them). */
    readonly own?: { readonly reservedCalls: number; readonly paidCalls: number; readonly verifiedCalls: number };
    readonly matchedQuotes: number;
    readonly claims: number;
    readonly answerSigned: boolean;
    readonly interrupted: boolean;
    /** The server's badge decision (`verificationOf`): every reserved call of the hire verified, records complete. */
    readonly allCallsVerified: boolean;
    readonly badge: "VERIFIED" | "FINISHED";
    readonly tree?: { readonly reservedCalls: number; readonly paidCalls: number; readonly verifiedCalls: number; readonly subWorkerVerifiedCalls: number };
  };
  readonly links: { readonly page: string; readonly api: string };
}

const HIRE_ID = /^[0-9a-f]{24}$/;
export const isHireId = (id: string): boolean => HIRE_ID.test(id);
const API_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

interface JobMeta {
  readonly version: "subetha-live-hire-v1";
  readonly id: string;
  readonly createdAt: string;
  readonly name: string;
  readonly apiIds: readonly string[];
  readonly reserved: string;
  readonly contrast: "ens" | "local";
  readonly noCallName?: string;
  /** A nested hire (variant D): the sub-worker names and count its terms allowed. No contrast is run for it. */
  readonly delegated?: { readonly childNames: readonly string[]; readonly maxChildren: number };
  /**
   * The operator's notes (`HIRE_WORKER_NOTES`) for this hire's operated names, as configured when it started: a later
   * change of the configuration does not relabel a recorded hire. Display only.
   */
  readonly operatorNotes?: Readonly<Record<string, string>>;
}

/** The notes of a job note as read from disk: names and texts of checked shape only. */
function operatorNotesOf(meta: JobMeta | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const raw: unknown = meta?.operatorNotes;
  if (!isRecord(raw)) return out;
  for (const [name, text] of Object.entries(raw)) if (ENS_NAME.test(name) && typeof text === "string" && NOTE_TEXT.test(text)) out[name] = text;
  return out;
}

/** A worker view (`snapshotView` shape) with the operator's note for its name, when there is one. */
function withOperatorNote(worker: unknown, notes: Readonly<Record<string, string>>): unknown {
  if (!isRecord(worker) || typeof worker["ensName"] !== "string" || !Object.hasOwn(notes, worker["ensName"])) return worker;
  return { ...worker, operatorNote: { text: notes[worker["ensName"]], declaredBy: "operator", verifiedByRequester: false, label: OPERATOR_NOTE_LABEL } };
}

/** A hire part (root or contrast) with its worker's operator note. */
function withPartNote(part: Record<string, unknown>, notes: Readonly<Record<string, string>>): Record<string, unknown> {
  return part["worker"] === undefined ? part : { ...part, worker: withOperatorNote(part["worker"], notes) };
}

/** The nested part with each sub-worker's operator note. */
function withChildNotes(delegated: Record<string, unknown>, notes: Readonly<Record<string, string>>): Record<string, unknown> {
  if (!Array.isArray(delegated["children"])) return delegated;
  return { ...delegated, children: (delegated["children"] as unknown[]).map((child) => (isRecord(child) && child["worker"] !== undefined ? { ...child, worker: withOperatorNote(child["worker"], notes) } : child)) };
}

interface PartOutcome {
  readonly error?: string;
  readonly ended?: string;
}

interface Job {
  readonly meta: JobMeta;
  readonly apis: readonly HireProvider[];
  phase: "main" | "contrast" | "closing" | "done";
  main?: PartOutcome;
  contrast?: PartOutcome;
}

/** Hires one at a time; every hire is admitted through the live service's gate. */
export class HireDesk {
  readonly #deps: HireDeskDeps;
  readonly #config: HireConfig;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  readonly #root: string;
  readonly #hireRate: RateLimiter;
  readonly #resolveRate: RateLimiter;
  readonly #jobs = new Map<string, Job>();
  #running: Promise<void> | undefined;
  #resolving = 0;
  #viewCache: { readonly id: string; readonly at: number; readonly view: unknown } | undefined;
  /** Dropped whenever a hire starts or ends; otherwise rebuilt at most every 2 seconds. */
  #recentCache: { readonly at: number; readonly list: RecentHire[] } | undefined;
  /** Finished hires' recomputed views (`#savedView`): bounded in number and in time. */
  readonly #savedCache = new Map<string, { readonly at: number; readonly stamp: string; readonly view: unknown }>();
  #quotes: number[] = [];
  #stopping = false;

  constructor(deps: HireDeskDeps) {
    this.#deps = deps;
    this.#config = deps.config;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = deps.log ?? (() => undefined);
    this.#root = privateDir(path.join(deps.dataDir, "hire"));
    this.#hireRate = new RateLimiter(this.#config.hires);
    this.#resolveRate = new RateLimiter(this.#config.resolves);
  }

  get config(): HireConfig {
    return this.#config;
  }

  /** The parent name of the on-chain agent directory, when one is configured. */
  get directoryParent(): string | undefined {
    return this.#deps.directory?.parent;
  }

  #dir(id: string): string {
    return path.join(this.#root, id);
  }
  #home(id: string, part: "main" | "contrast"): string {
    return path.join(this.#dir(id), part, `task-${id}`, "requester-home");
  }

  /** `GET /api/hire`: what the page needs before anything is asked: names, caps, the catalogue, the disclosures. */
  async info(): Promise<unknown> {
    const catalogue = await this.#catalogue();
    const gate = this.#deps.gate.paidGate();
    return {
      enabled: true,
      accepting: !this.#stopping && gate.ok && catalogue.ok,
      ...(gate.ok ? {} : { paidWorkOff: gate.reason }),
      busy: this.#running !== undefined,
      defaultName: this.#config.defaultName,
      sponsoredNames: this.#config.sponsoredNames,
      operatedBySubEtha: this.#config.operatedNames,
      // What the operator says runs each operated worker (HIRE_WORKER_NOTES): its statement, not a checked fact.
      operatorNotes: { label: OPERATOR_NOTE_LABEL, notes: this.#config.operatedNames.filter((name) => this.#config.workerNotes?.[name] !== undefined).map((name) => ({ name, text: this.#config.workerNotes![name] })) },
      noCallContrast: this.#config.noCallName === undefined ? { kind: "local", label: LOCAL_NOCALL_LABEL } : { kind: "ens", name: this.#config.noCallName, operatedBySubEtha: this.#config.operatedNames.includes(this.#config.noCallName) },
      requester: { id: this.#config.requesterId, label: "Sponsored requester; team test funds", operatedBy: "SubEtha" },
      witness: this.#config.witnessOrigin,
      caps: { maxApis: this.#config.maxApis, maxCalls: this.#config.maxCalls, perCallMaxAtomic: this.#config.perCallMaxAtomic.toString(), perCallMaxTestUsdc: testUsdc(this.#config.perCallMaxAtomic), totalMaxAtomic: this.#config.totalMaxAtomic.toString(), totalMaxTestUsdc: testUsdc(this.#config.totalMaxAtomic), asset: "test USDC (6 decimals)", network: NETWORK },
      instruction: this.#config.instruction,
      apis: catalogue.ok ? catalogue.providers.map((provider) => apiView(provider)) : [],
      ...(catalogue.ok ? { catalogueVersion: untrustedText(catalogue.version, 100) } : { catalogueUnavailable: catalogue.reason }),
      rateLimits: { hires: this.#config.hires, resolves: this.#config.resolves },
      recentHires: "/api/hires",
      directory: this.#deps.directory === undefined ? { enabled: false } : { enabled: true, parent: this.#deps.directory.parent, api: "/api/hire/directory" },
      ...(this.#config.delegated === undefined ? {} : { delegated: this.#delegatedInfo(this.#config.delegated) }),
      disclosures: HIRE_DISCLOSURES,
    };
  }

  #delegatedInfo(option: DelegatedHireConfig): Record<string, unknown> {
    return {
      enabled: true,
      available: this.#deps.delegatedRequester !== undefined,
      rootNames: option.rootNames,
      childNames: option.childNames,
      maxChildren: option.maxChildren,
      childBudget: { maxCalls: option.childBudget.maxCalls, totalMaxAtomic: option.childBudget.totalMaxAtomic.toString(), totalMaxTestUsdc: testUsdc(option.childBudget.totalMaxAtomic), perCallMaxAtomic: option.childBudget.perCallMaxAtomic.toString(), perCallMaxTestUsdc: testUsdc(option.childBudget.perCallMaxAtomic) },
      childBudgetNote: "The sub-worker budget the fixed task asks for: a target the worker sets in its hire request. The requester enforces this hire's caps (caps) on every payment of the worker and its sub-worker together, and the page flags a sub-worker whose caps exceed the target.",
      instruction: option.instruction,
      how: DELEGATED_HOW,
      realRun: DELEGATED_REAL_RUN,
    };
  }

  async #catalogue(): Promise<CatalogueOutcome> {
    try {
      const outcome = await this.#deps.catalogue();
      if (!outcome.ok) return outcome;
      // Under this page's per-call cap only; at most 16 shown.
      const providers = outcome.providers.filter((provider) => API_ID.test(provider.id) && DIGITS.test(provider.upstream.maxAmount) && BigInt(provider.upstream.maxAmount) < this.#config.perCallMaxAtomic).slice(0, 16);
      return providers.length === 0 ? { ok: false, reason: "witness_catalogue_above_ceiling" } : { ok: true, version: outcome.version, providers };
    } catch {
      return { ok: false, reason: "witness_catalogue_unavailable" };
    }
  }

  /** `POST /api/hire/resolve`: a fresh read at one pinned block. Nothing is contacted but the ENS RPC. */
  async resolve(input: unknown, address: string): Promise<DeskAnswer> {
    const raw = isRecord(input) ? input["name"] : undefined;
    if (typeof raw !== "string" || raw.length > 255) return { ok: false, status: 400, error: "bad_name", detail: "Send {\"name\": \"<an ENS name ending in .eth>\"}." };
    const name = normalizeEnsName(raw);
    if (name === undefined) return { ok: false, status: 400, error: "ens_name_invalid", detail: "That is not an ENS name this page accepts (letters, digits and dashes, ending in .eth)." };
    const now = this.#now();
    const rate = this.#resolveRate.check(address, now);
    if (!rate.ok) return { ok: false, status: 429, error: rate.reason, detail: "Too many ENS look-ups for now.", retryAfterSeconds: rate.retryAfterSeconds };
    if (this.#resolving >= 2) return { ok: false, status: 503, error: "resolve_busy", detail: "Other look-ups are in progress. Try again in a few seconds.", retryAfterSeconds: 3 };
    this.#resolveRate.record(address, now);
    this.#resolving += 1;
    let outcome: Awaited<ReturnType<EnsResolutionPort>>;
    try {
      outcome = await this.#deps.resolve(name);
    } catch {
      outcome = { ok: false, reason: "ens_unreachable" };
    } finally {
      this.#resolving -= 1;
    }
    if (!outcome.ok) return { ok: false, status: 422, error: untrustedText(outcome.reason, 60), detail: "The name does not resolve to a hireable worker (fixed reason code). Nothing was contacted or paid." };
    const sponsored = this.#config.sponsoredNames.includes(outcome.snapshot.ensName);
    return {
      ok: true,
      status: 200,
      body: {
        resolution: snapshotView(outcome.snapshot),
        sponsored,
        ...(sponsored ? {} : { notSponsored: "not_sponsored: this name resolves, but the sponsored requester hires only the names on its allowlist with team funds. This is sponsor policy, not an ENS failure." }),
        operatedBySubEtha: this.#config.operatedNames.includes(outcome.snapshot.ensName),
        note: "Read now at one pinned Sepolia block (CCIP-Read off). The worker's endpoint was not contacted. A hire resolves the name again and records its own snapshot; the worker must sign its acceptance with the address record before anything is paid.",
        whatTheSignatureSays: HIRE_DISCLOSURES.ensSignature,
      },
    };
  }

  /** `POST /api/hire`: admits and starts one hire. Answers at once; the hire runs in the background. */
  async start(input: unknown, address: string): Promise<DeskAnswer> {
    if (this.#stopping) return { ok: false, status: 503, error: "demo_stopping", detail: "The service is stopping and starts no new hire.", retryAfterSeconds: 120 };
    if (!isRecord(input)) return { ok: false, status: 400, error: "bad_json", detail: "Send {\"name\": \"<ENS name>\", \"apis\": [\"<api id>\", ...]}." };
    const rawName = input["name"];
    if (typeof rawName !== "string" || rawName.length > 255) return { ok: false, status: 400, error: "bad_name", detail: "name must be an ENS name." };
    const name = normalizeEnsName(rawName);
    if (name === undefined) return { ok: false, status: 400, error: "ens_name_invalid", detail: "That is not an ENS name this page accepts." };
    // N-5: sponsor policy, not an ENS failure. Nothing is resolved, contacted or reserved for another name.
    if (!this.#config.sponsoredNames.includes(name)) return { ok: false, status: 403, error: "not_sponsored", detail: "The sponsored requester hires only the names on its allowlist with team funds. Use the resolve step to see any other name's records." };
    const rawApis = input["apis"];
    if (!Array.isArray(rawApis) || rawApis.length === 0 || rawApis.length > this.#config.maxApis || rawApis.some((entry) => typeof entry !== "string" || !API_ID.test(entry)) || new Set(rawApis).size !== rawApis.length) {
      return { ok: false, status: 400, error: "bad_apis", detail: `apis must list 1 to ${this.#config.maxApis} different API ids from GET /api/hire.` };
    }
    // The nested option (variant D): explicit per hire, off unless configured; nothing is reserved for a refusal.
    const rawDelegated = input["delegated"];
    if (rawDelegated !== undefined && typeof rawDelegated !== "boolean") return { ok: false, status: 400, error: "bad_delegated", detail: "delegated must be true or false." };
    const option = rawDelegated === true ? this.#config.delegated : undefined;
    if (rawDelegated === true) {
      if (option === undefined) return { ok: false, status: 400, error: "delegated_off", detail: "The nested option is not enabled on this service." };
      if (!option.rootNames.includes(name)) return { ok: false, status: 403, error: "delegated_name_not_allowed", detail: `Nested hires start only with: ${option.rootNames.join(", ")}.` };
      if (this.#deps.delegatedRequester === undefined) return { ok: false, status: 503, error: "delegated_unavailable", detail: "The nested option's requester code is not available on this service; nothing was started." };
    }
    // Cheap refusals first (nothing fetched): busy, then the hire rate limit. Both are checked again after the
    // catalogue read, with no await between that re-check and the reservation (two POSTs at once: one wins).
    const refusal = this.#busyOrLimited(address);
    if (refusal !== undefined) return refusal;
    const catalogue = await this.#catalogue();
    if (!catalogue.ok) return { ok: false, status: 503, error: "catalogue_unavailable", detail: "The witness's catalogue of paid APIs cannot be read right now; nothing was started." };
    const apis = (rawApis as string[]).map((id) => catalogue.providers.find((provider) => provider.id === id));
    if (apis.some((api) => api === undefined)) return { ok: false, status: 400, error: "api_not_in_catalogue", detail: "Every API id must be one of the witness catalogue's (GET /api/hire)." };
    const again = this.#busyOrLimited(address);
    if (again !== undefined) return again;
    const now = this.#now();

    const id = randomBytes(12).toString("hex");
    // A nested hire runs no contrast (its no-call copy would cite sub-worker calls it cannot have).
    const contrast = this.#config.noCallName === undefined || option !== undefined ? "local" : "ens";
    // The whole cap of every hire that may run is held (the no-call worker's hire is a hire under the same mandate
    // terms: it asks for no call, but a reservation never assumes what a worker will do). A nested hire holds the
    // root's cap: the budget tree charges every sub-worker call to the root as well, so the root total bounds both.
    const reserved = this.#config.totalMaxAtomic * (contrast === "ens" ? 2n : 1n);
    // The operator's notes for this hire's names (only names SubEtha operates), fixed for the hire from here on.
    const operatorNotes: Record<string, string> = {};
    for (const each of [name, ...(option?.childNames ?? []), ...(contrast === "ens" && this.#config.noCallName !== undefined ? [this.#config.noCallName] : [])]) {
      const note = this.#config.workerNotes?.[each];
      if (note !== undefined && this.#config.operatedNames.includes(each)) operatorNotes[each] = note;
    }
    const meta: JobMeta = {
      version: "subetha-live-hire-v1",
      id,
      createdAt: new Date(now).toISOString(),
      name,
      apiIds: rawApis as string[],
      reserved: reserved.toString(),
      contrast,
      ...(contrast === "ens" && this.#config.noCallName !== undefined ? { noCallName: this.#config.noCallName } : {}),
      ...(option === undefined ? {} : { delegated: { childNames: [...option.childNames], maxChildren: option.maxChildren } }),
      ...(Object.keys(operatorNotes).length === 0 ? {} : { operatorNotes }),
    };
    // The directory and its note exist before the reservation, so a restart can tell this reservation is a hire's.
    try {
      privateDir(this.#dir(id));
      writePrivateJson(path.join(this.#dir(id), "job.json"), meta);
    } catch {
      return { ok: false, status: 503, error: "hire_not_created", detail: "The hire's files could not be written; nothing was started." };
    }
    const admitted = this.#deps.gate.admitTask(address, id, reserved);
    if (!admitted.ok) {
      rmSync(this.#dir(id), { recursive: true, force: true });
      // The service's own limits (shared with the demo runs) and pauses: point to a live hire to watch, too.
      const watch = this.recent(1)[0];
      return { ok: false, status: admitted.status, error: admitted.error, detail: watch === undefined ? admitted.detail : `${admitted.detail} Meanwhile, watch the last live hire: ${watch.links.page}`, ...(watch === undefined ? {} : { watch }) };
    }
    this.#hireRate.record(address, now);
    const job: Job = { meta, apis: apis as HireProvider[], phase: "main" };
    this.#jobs.set(id, job);
    this.#recentCache = undefined;
    this.#running = this.#run(job).finally(() => {
      this.#running = undefined;
      this.#recentCache = undefined;
    });
    return { ok: true, status: 202, body: { id, state: "running", ...(option === undefined ? {} : { mode: "nested" }), links: { self: `/api/hire/${id}`, page: `/hire/${id}` }, next: `Read /api/hire/${id} until state is "done".` } };
  }

  #busyOrLimited(address: string): DeskAnswer | undefined {
    if (this.#stopping) return { ok: false, status: 503, error: "demo_stopping", detail: "The service is stopping and starts no new hire.", retryAfterSeconds: 120 };
    // A refused visitor is pointed at a live hire to watch instead: the running one, or else the latest one.
    const watch = this.recent(1)[0];
    const watchText = watch === undefined ? "" : ` Meanwhile, watch the ${watch.state === "running" ? "hire running now" : "last live hire"}: ${watch.links.page}`;
    if (this.#running !== undefined) return { ok: false, status: 503, error: "hire_busy", detail: `One hire runs at a time. Watch it, or try again in a few minutes.${watchText}`, retryAfterSeconds: 60, ...(watch === undefined ? {} : { watch }) };
    const rate = this.#hireRate.check(address, this.#now());
    if (rate.ok) return undefined;
    const detail =
      rate.reason === "rate_limited_address"
        ? `This address has started the allowed number of hires for now (${this.#config.hires.perIpPerHour} an hour, ${this.#config.hires.perIpPerDay} a day; visitors on a shared network share this count).`
        : `The page has reached its hourly number of hires (${this.#config.hires.globalPerHour}).`;
    return { ok: false, status: 429, error: rate.reason, detail: `${detail}${watchText}`, retryAfterSeconds: rate.retryAfterSeconds, ...(watch === undefined ? {} : { watch }) };
  }

  /**
   * `GET /api/hires`: the latest hires, newest first, at most `limit` (at most 20): public fields only, from the job
   * notes and the published views. Hires that were never admitted are not listed. Rebuilt at most every 2 seconds.
   */
  recent(limit = 10): RecentHire[] {
    const max = Math.max(1, Math.min(20, Math.floor(limit)));
    const now = this.#now();
    const cached = this.#recentCache;
    if (cached === undefined || now < cached.at || now - cached.at >= 2_000) {
      this.#recentCache = { at: now, list: this.#recentList() };
    }
    return this.#recentCache!.list.slice(0, max);
  }

  #recentList(): RecentHire[] {
    let ids: string[];
    try {
      ids = readdirSync(this.#root).filter((entry) => HIRE_ID.test(entry));
    } catch {
      return [];
    }
    const metas: JobMeta[] = [];
    for (const id of ids) {
      const job = this.#jobs.get(id);
      const meta = job?.meta ?? readMeta(path.join(this.#dir(id), "job.json"));
      if (meta === undefined || meta.id !== id) continue;
      // Listed: a hire running in this process, or one whose view is published (admitted and closed).
      if (job === undefined && !existsSync(path.join(this.#dir(id), "view.json"))) continue;
      metas.push(meta);
    }
    metas.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return metas.slice(0, 20).map((meta) => {
      const job = this.#jobs.get(meta.id);
      const base = {
        id: meta.id,
        createdAt: untrustedText(meta.createdAt, 30),
        name: ENS_NAME.test(meta.name) ? meta.name : untrustedText(meta.name, 255),
        apis: meta.apiIds.filter((api) => typeof api === "string" && API_ID.test(api)).slice(0, 4),
        links: { page: `/hire/${meta.id}`, api: `/api/hire/${meta.id}` },
        ...(meta.delegated === undefined ? {} : { nested: true as const }),
      };
      if (job !== undefined && job.phase !== "done") return { ...base, state: "running" as const, phase: job.phase };
      // Never the stored badge: the view is recomputed as it is served (`#savedView`).
      const view = this.#savedView(meta.id);
      const part = isRecord(view) && isRecord(view["hire"]) ? view["hire"] : {};
      const summary = isRecord(part["summary"]) ? part["summary"] : {};
      const answer = isRecord(part["answer"]) ? part["answer"] : {};
      const signature = isRecord(answer["signature"]) ? answer["signature"] : {};
      const count = (item: unknown): number => (typeof item === "number" && Number.isInteger(item) && item >= 0 && item < 1000 ? item : 0);
      const tree = isRecord(summary["tree"]) ? summary["tree"] : undefined;
      const subWorkers = isRecord(tree?.["subWorkers"]) ? (tree!["subWorkers"] as Record<string, unknown>) : {};
      // The badge decision is the view's own (`verificationOf`); a view without one (withheld, unreadable) is not VERIFIED.
      const verification = isRecord(view) && isRecord(view["verification"]) ? view["verification"] : {};
      // The headline figures count the whole hire: a nested hire's sub-worker calls included (its tree totals).
      const spending = isRecord(part["spending"]) ? part["spending"] : {};
      const own = { reservedCalls: typeof summary["reservedCalls"] === "number" ? count(summary["reservedCalls"]) : count(spending["reservedCalls"]), paidCalls: count(summary["paidCalls"]), verifiedCalls: count(summary["verifiedCalls"]) };
      const whole = tree === undefined ? own : { reservedCalls: count(tree["reservedCalls"]), paidCalls: count(tree["paidCalls"]), verifiedCalls: count(tree["verifiedCalls"]) };
      return {
        ...base,
        state: "done" as const,
        result: {
          reservedCalls: whole.reservedCalls,
          verifiedCalls: whole.verifiedCalls,
          paidCalls: whole.paidCalls,
          ...(tree === undefined ? {} : { own }),
          matchedQuotes: count(summary["matchedQuotes"]),
          claims: count(summary["claims"]),
          answerSigned: answer["present"] === true && signature["valid"] === true,
          interrupted: isRecord(view) && typeof view["interrupted"] === "string",
          allCallsVerified: verification["allCallsVerified"] === true,
          badge: verification["allCallsVerified"] === true ? ("VERIFIED" as const) : ("FINISHED" as const),
          ...(tree === undefined ? {} : { tree: { reservedCalls: count(tree["reservedCalls"]), paidCalls: count(tree["paidCalls"]), verifiedCalls: count(tree["verifiedCalls"]), subWorkerVerifiedCalls: count(subWorkers["verifiedCalls"]) } }),
        },
      };
    });
  }

  /** `GET /api/hire/directory`: the agents found on chain under the configured parent name. */
  async directoryView(): Promise<unknown> {
    if (this.#deps.directory === undefined) return { enabled: false, detail: "No directory parent is configured on this service (HIRE_DIRECTORY_PARENT)." };
    return { enabled: true, ...(await this.#deps.directory.view()) };
  }

  /** The Router port the sponsored requester uses: the paid gate and the quote pacing before every quote and signature. */
  #gatedRouter(): RouterPort {
    const router = this.#deps.requester.router;
    const gateOrThrow = (): void => {
      const gate = this.#deps.gate.paidGate();
      if (this.#stopping || !gate.ok) throw new Error("paid_work_off");
    };
    return {
      privateQuote: async (input) => {
        for (let round = 0; round < 8; round += 1) {
          const now = this.#now();
          this.#quotes = this.#quotes.filter((at) => at > now - 60_000);
          if (this.#quotes.length < this.#config.quotesPerMinute) break;
          await this.#sleep(Math.max(1_000, this.#quotes[0]! + 60_000 - now));
        }
        const now = this.#now();
        this.#quotes = this.#quotes.filter((at) => at > now - 60_000);
        if (this.#quotes.length >= this.#config.quotesPerMinute) return { ok: false, error: "paced" };
        const gate = this.#deps.gate.paidGate();
        if (this.#stopping || !gate.ok) return { ok: false, error: "paid_work_off" };
        this.#quotes.push(now);
        return router.privateQuote(input);
      },
      privatePurchase: (input) => router.privatePurchase(input),
      privateAttest: (input) => router.privateAttest(input),
      privateRecord: (input) => router.privateRecord(input),
      status: (paymentId, ownerKey) => router.status(paymentId, ownerKey),
      signInbound: async (offer) => {
        gateOrThrow();
        return router.signInbound(offer);
      },
      ...(router.signPersonal === undefined ? {} : { signPersonal: (text: string) => router.signPersonal!(text) }),
      envelopeBytes: (order, outbound, inbound) => router.envelopeBytes(order, outbound, inbound),
    };
  }

  /**
   * One hire (the main one, or the no-call contrast) through the requester code a user's toolkit runs: the name is
   * resolved afresh and its endpoint pinned (a refusal writes nothing), the mandate is written into a fresh requester
   * home, then `hireEns` runs the hire orchestrator with the witness transport and the pinned worker transport.
   */
  async #part(job: Job, part: "main" | "contrast", name: string): Promise<PartOutcome> {
    const connection = this.#deps.requester.connection ?? {};
    try {
      const resolved = await resolveForHire(this.#deps.resolve, name, connection);
      if (!resolved.ok) return { error: untrustedText(resolved.reason, 80) };
      const first = job.apis[0];
      if (first === undefined) return { error: "bad_mandate" };
      const taskId = `task-${job.meta.id}`;
      const now = this.#now();
      const mandate = parseMandate({
        version: MANDATE_VERSION,
        taskId,
        worker: "ens-worker",
        profileId: first.profileId,
        inbound: { network: NETWORK, asset: USDC },
        allow: job.apis.map((api) => ({ method: api.method, host: api.host, path: api.path, upstream: api.upstream, ...(api.profileId === first.profileId ? {} : { profileId: api.profileId }) })),
        perCallMaxTotal: this.#config.perCallMaxAtomic.toString(),
        totalMax: this.#config.totalMaxAtomic.toString(),
        maxCalls: this.#config.maxCalls,
        acceptTlsModes: ["proxy"],
        createdAtMs: now,
        expiresAtMs: now + this.#config.mandateMinutes * 60_000,
      });
      if (!mandate.ok) return { error: "bad_mandate" };
      const dir = privateDir(path.join(this.#dir(job.meta.id), part, taskId));
      const home = privateDir(path.join(dir, "requester-home"));
      const handoffDir = privateDir(path.join(dir, "handoff"));
      writePrivateJson(path.join(home, "mandate.json"), mandate.value);
      appendLedger(path.join(home, "ledger.jsonl"), { type: "mandate_created", taskId }, this.#now);
      const apis: HireApi[] = job.apis.map((api) => ({ id: api.id, description: api.description, target: { method: "GET", host: api.host, path: api.path } }));
      const delegated = part === "main" ? job.meta.delegated : undefined;
      const instruction = delegated !== undefined && this.#config.delegated !== undefined ? this.#config.delegated.instruction : this.#config.instruction;
      const deps: Parameters<typeof hireEns>[0] = { router: this.#gatedRouter(), lab: this.#deps.requester.lab, transport: this.#deps.requester.transportFor(home), resolve: this.#deps.resolve, connection, now: this.#now, sleep: this.#sleep, log: this.#log, commonOperator: true };
      const options: Parameters<typeof hireEns>[1] = { home, handoffDir, trust: this.#config.trust, requester: this.#config.requesterId, name, resolved: resolved.worker, instruction, apis, ...(this.#deps.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.#deps.idleTimeoutMs }) };
      let result: { readonly ok: true; readonly ended: string } | { readonly ok: false; readonly reason: string };
      if (delegated !== undefined) {
        const requester = this.#deps.delegatedRequester;
        if (requester === undefined) return { error: "delegated_unavailable" };
        result = await requester.run({ deps, options, mandate: mandate.value, childNames: delegated.childNames, maxChildren: delegated.maxChildren, transportFor: this.#deps.requester.transportFor, requester: this.#config.requesterId, trust: this.#config.trust });
      } else {
        result = await hireEns(deps, options);
      }
      if (!result.ok) return { error: untrustedText(result.reason, 80) };
      return { ended: untrustedText(result.ended, 40) };
    } catch {
      return { error: "internal" };
    }
  }

  async #run(job: Job): Promise<void> {
    try {
      job.main = await this.#part(job, "main", job.meta.name);
      if (job.meta.contrast === "ens" && job.meta.noCallName !== undefined && job.meta.delegated === undefined && !this.#stopping) {
        job.phase = "contrast";
        job.contrast = await this.#part(job, "contrast", job.meta.noCallName);
      }
    } finally {
      job.phase = "closing";
      this.#close(job.meta, { main: job.main, contrast: job.contrast });
      job.phase = "done";
    }
  }

  /** Settles the reservation to what the requester's ledgers say, and publishes the final view. */
  #close(meta: JobMeta, outcomes: { readonly main?: PartOutcome | undefined; readonly contrast?: PartOutcome | undefined }, interrupted = false): boolean {
    const held = BigInt(meta.reserved);
    const { spent, payment } = this.#spentOf(meta.id, held);
    const view = this.#viewOf(meta, outcomes, "done", interrupted);
    const text = JSON.stringify(view);
    this.#savedCache.delete(meta.id);
    try {
      writePrivateJson(path.join(this.#dir(meta.id), "view.json"), this.#deps.guard.clean(text) ? view : { id: meta.id, state: "done", withheld: true, detail: "The service withheld this hire's details." });
    } catch {
      this.#log("live: hire: the final view could not be written");
    }
    const settled = this.#deps.gate.settleTask(meta.id, spent, payment);
    if (!settled) this.#log("live: hire: the reservation could not be settled; its files are kept");
    this.#prune();
    return settled;
  }

  #prune(): void {
    let entries: { id: string; at: number }[];
    try {
      entries = readdirSync(this.#root)
        .filter((entry) => HIRE_ID.test(entry) && existsSync(path.join(this.#root, entry, "view.json")))
        .map((entry) => ({ id: entry, at: statSync(path.join(this.#root, entry, "view.json")).mtimeMs }));
    } catch {
      return;
    }
    const open = new Set(this.#deps.gate.unresolvedTasks().map((entry) => entry.id));
    entries.sort((a, b) => b.at - a.at);
    for (const entry of entries.slice(this.#config.retain)) {
      const phase = this.#jobs.get(entry.id)?.phase;
      if (open.has(entry.id) || (phase !== undefined && phase !== "done")) continue;
      rmSync(path.join(this.#root, entry.id), { recursive: true, force: true });
      this.#savedCache.delete(entry.id);
      this.#jobs.delete(entry.id);
    }
  }

  /**
   * Call once at start, before the agent tasks' recovery: a hire an earlier process left open is not resumed (nothing
   * is ever bought again); its reservation is settled from its own ledgers (the whole reservation when they cannot be
   * read), and its view is published as interrupted.
   */
  recover(): void {
    const unresolved = new Map(this.#deps.gate.unresolvedTasks().map((entry) => [entry.id, entry.amount]));
    let entries: string[];
    try {
      entries = readdirSync(this.#root).filter((entry) => HIRE_ID.test(entry));
    } catch {
      return;
    }
    for (const id of entries) {
      if (existsSync(path.join(this.#dir(id), "view.json"))) {
        // Published; only the settlement may have been lost.
        if (unresolved.has(id)) this.#settleFromFiles(id, unresolved.get(id)!);
        continue;
      }
      const meta = readMeta(path.join(this.#dir(id), "job.json"));
      if (meta === undefined || meta.id !== id) {
        if (unresolved.has(id)) this.#deps.gate.settleTask(id, unresolved.get(id)!, "unknown");
        continue;
      }
      if (!unresolved.has(id)) {
        // Never admitted (the reservation was refused) or already settled: nothing to account for.
        rmSync(this.#dir(id), { recursive: true, force: true });
        continue;
      }
      this.#close(meta, {}, true);
      this.#log("live: a hire left open by an earlier process was closed from its own files (not resumed)");
    }
  }

  #settleFromFiles(id: string, held: bigint): void {
    const meta = readMeta(path.join(this.#dir(id), "job.json"));
    if (meta === undefined) {
      this.#deps.gate.settleTask(id, held, "unknown");
      return;
    }
    const { spent, payment } = this.#spentOf(id, held);
    this.#deps.gate.settleTask(id, spent, payment);
  }

  /**
   * What a hire committed, from the requester's own ledgers: each part's home and, for a nested hire, every sub-worker
   * home under it (`children/<childTaskId>/ledger.jsonl`; a sub-worker's calls are in its own ledger). A ledger that
   * cannot be read (or a children directory that cannot be listed) counts the whole reservation as spent, payment
   * unknown. Never more than the reservation.
   */
  #spentOf(id: string, held: bigint): { readonly spent: bigint; readonly payment: "none" | "known" | "unknown" } {
    let spent = 0n;
    let payment: "none" | "known" | "unknown" = "none";
    try {
      for (const part of ["main", "contrast"] as const) {
        for (const file of ledgerFilesOf(this.#home(id, part))) {
          const lines = readLedger(file);
          spent += summarize(lines).consumed;
          const each = paymentOf(lines);
          if (each === "unknown" || (each === "known" && payment === "none")) payment = each;
        }
      }
    } catch {
      return { spent: held, payment: "unknown" };
    }
    return { spent: spent > held ? held : spent, payment };
  }

  /** `GET /api/hire/{id}`. */
  view(id: string): unknown {
    if (!HIRE_ID.test(id)) return undefined;
    const job = this.#jobs.get(id);
    if (job !== undefined && job.phase !== "done") {
      // A running hire's view is rebuilt from its files at most once a second, however often it is polled.
      const now = this.#now();
      const cached = this.#viewCache;
      if (cached !== undefined && cached.id === id && now - cached.at < 1_000 && now >= cached.at) return cached.view;
      const view = this.#viewOf(job.meta, { main: job.main, contrast: job.contrast }, "running", false, job.phase);
      this.#viewCache = { id, at: now, view };
      return view;
    }
    const saved = this.#savedView(id);
    return isRecord(saved) && saved["id"] === id ? saved : undefined;
  }

  /**
   * A published view as served (`/api/hire/{id}`, the page's no-JavaScript view, `/api/hires`). The figures the badge
   * rests on are never taken from the file: they are read again from the requester's records in the hire's home
   * (`#fromRecords`), and the tree totals and `verification` are computed from those by the current rule
   * (`recomputedView`). Without the home, or without readable records, the view is served as unreadable
   * (`unreadableRecordsView`: FINISHED), never by its own fields.
   */
  #savedView(id: string): unknown {
    // One cache for the detail and the recent-list paths: a finished hire's recomputed view, kept for at most
    // SAVED_VIEW_TTL_MS (records could be damaged later) and for at most `retain` hires, and dropped at once when
    // the hire's view file is written again (its size or time differs), closed or removed.
    const file = path.join(this.#dir(id), "view.json");
    let stamp: string;
    try {
      const stat = statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.#savedCache.delete(id);
      return undefined;
    }
    const now = this.#now();
    const cached = this.#savedCache.get(id);
    if (cached !== undefined && cached.stamp === stamp && now >= cached.at && now - cached.at < SAVED_VIEW_TTL_MS) return cached.view;
    this.#savedCache.delete(id);
    const view = this.#rebuildSaved(id, file);
    this.#savedCache.set(id, { at: now, stamp, view });
    // Bounded: the oldest entries go first (a Map keeps insertion order).
    const max = Math.max(1, Math.min(this.#config.retain, SAVED_VIEW_CACHE_MAX));
    for (const key of this.#savedCache.keys()) {
      if (this.#savedCache.size <= max) break;
      this.#savedCache.delete(key);
    }
    return view;
  }

  /**
   * The disk work behind `#savedView`. Three cases, kept apart:
   * (a) the hire's requester home is gone: every record behind the badge is missing, so this is case (c) too (a
   *     finished hire keeps its home for as long as its view is kept; the two are pruned together);
   * (b) the home is there, its records were read and the result passes the output guard: the records decide;
   * (c) the home is there but a record is damaged, reading throws, or the re-read does not pass the guard: the
   *     records are UNREADABLE. The view keeps its published display fields, its records count as not complete and
   *     it is never VERIFIED (the published fields are not allowed to decide in this case).
   */
  #rebuildSaved(id: string, file: string): unknown {
    this.#deps.onSavedViewRebuilt?.(id);
    const saved = readJson(file, 2 * 1024 * 1024);
    if (!isRecord(saved) || saved["id"] !== id || saved["state"] !== "done" || !isRecord(saved["hire"])) return saved;
    if (!existsSync(this.#home(id, "main"))) return this.#withServedParts(id, unreadableRecordsView(saved));
    let fresh: Record<string, unknown> | undefined;
    try {
      fresh = this.#fromRecords(id, saved);
    } catch {
      fresh = undefined;
    }
    return this.#withServedParts(id, fresh === undefined ? unreadableRecordsView(saved) : recomputedView(fresh));
  }

  /**
   * Display parts built again whenever a published view is served, after its badge was decided (they take no part in
   * that decision): each sub-worker's operator note, from the hire's own job note (the root worker's note is in the
   * published view), and the copyable check commands (`independentCheck`), so that a hire published before those
   * commands covered sub-workers carries them too.
   */
  #withServedParts(id: string, view: unknown): unknown {
    if (!isRecord(view) || view["state"] !== "done" || !isRecord(view["hire"])) return view;
    const notes = operatorNotesOf(this.#jobs.get(id)?.meta ?? readMeta(path.join(this.#dir(id), "job.json")));
    const delegated = isRecord(view["delegated"]) ? withChildNotes(view["delegated"], notes) : undefined;
    const name = typeof view["name"] === "string" && ENS_NAME.test(view["name"]) ? view["name"] : undefined;
    return { ...view, ...(delegated === undefined ? {} : { delegated }), independentCheck: independentCheckOf(this.#config.requesterId, id, name, subWorkersOf(delegated)) };
  }

  /**
   * The saved view with what decides the badge read again from the requester's records on disk: the root's counts
   * (its task verdict's reserved, paid and verified calls) and its ledger figures, and for a nested hire the whole
   * delegated part (the delegated verdict, each sub-worker's ledger count and ending). How the hire ended
   * (`hire.ended`, `hire.refused`, `interrupted`) is the desk's own note and stays as published. Only called while
   * the home exists. Throws, or returns `undefined`, when a record is damaged or the result would not pass the
   * output guard: the caller then treats the records as unreadable (never as "use the published fields").
   */
  #fromRecords(id: string, saved: Record<string, unknown>): Record<string, unknown> | undefined {
    const home = this.#home(id, "main");
    if (!isRecord(saved["hire"])) return undefined;
    // A record file that is there but is not what it must be is damage, not absence.
    const homes = [home];
    if (existsSync(path.join(home, "children"))) {
      for (const entry of readdirSync(path.join(home, "children")).sort()) {
        const child = childHomeIn(home, entry);
        if (child === undefined) throw new Error("unexpected_child_entry");
        homes.push(child);
      }
    }
    for (const each of homes) {
      // Every requester home gets its ledger when it is created, before anything else is written: the desk appends
      // `mandate_created` to a root's ledger before the hire starts (`#part`), and the child runner does the same
      // for a sub-worker's home. So a home without a ledger file, with one that cannot be read, or with one that
      // lost that first line, has lost records: it is not "a hire that reserved nothing".
      if (!existsSync(path.join(each, "ledger.jsonl")) || !readLedger(path.join(each, "ledger.jsonl")).some((line) => line.type === "mandate_created")) throw new Error("ledger_missing_or_damaged");
      if (existsSync(path.join(each, "hire.json"))) {
        // More than the reader's version check: the parts every later read relies on must be there.
        const record = readHire(each) as unknown as Record<string, unknown> | undefined;
        if (record === undefined || !isRecord(record["worker"]) || typeof record["worker"]["kind"] !== "string" || !Array.isArray(record["seqs"]) || !Array.isArray(record["supplied"])) throw new Error("hire_record_damaged");
      }
      for (const name of ["hire.json", "task-verdict.json", "mandate.json"]) {
        if (existsSync(path.join(each, name)) && !isRecord(readJson(path.join(each, name), 1024 * 1024))) throw new Error("record_damaged");
      }
      // What the requester guarantees, in the order it writes a home (a missing file below is lost records, not a
      // shorter hire):
      // - `mandate.json` with the home itself, before its ledger: the desk for a root (`#part`), the child runner for
      //   a sub-worker (which writes `child-mandate.json` first). Required for every home.
      // - `hire-input.json`, then `hire.json`, when the hire orchestrator creates the hire: before the worker is
      //   asked anything, so before any reservation. Required for a home that reserved a call, and for the root of
      //   a hire published as ended "done".
      // - `worker-answer.json` when the worker handed in its answer, which is what the ending "done" means.
      //   Required for the root of a hire published as ended "done", together with the `task-verdict.json` the
      //   requester writes when it closes such a hire.
      const isRoot = each === home;
      const required = ["mandate.json", ...(isRoot ? [] : ["child-mandate.json"])];
      const endedDone = isRoot && saved["hire"]["ended"] === CLEAN_ENDING;
      if (currentCallCounts(each).reserved > 0 || endedDone) required.push("hire-input.json", "hire.json");
      if (endedDone) required.push("worker-answer.json", "task-verdict.json");
      for (const name of required) {
        if (!existsSync(path.join(each, name)) || !isRecord(readJson(path.join(each, name), 4 * 1024 * 1024))) throw new Error("record_missing_or_damaged");
      }
      // The requester's own note of how this home's hire ended must say what the published view says: for the root
      // that is the ending the badge rests on. (A home that never reached the hire has no such file; see above.)
      if (isRoot && required.includes("hire-input.json")) {
        const input = readJson(path.join(each, "hire-input.json"), 4 * 1024 * 1024);
        if (!isRecord(input) || input["ended"] !== saved["hire"]["ended"]) throw new Error("ending_differs_from_record");
      }
      // A sub-worker home that reserved a call: its hire ran, so the requester's note of it must carry an ending
      // (the tree totals then require that ending to be the clean one). A note without it is a damaged record.
      if (!isRoot && required.includes("hire-input.json")) {
        const input = readJson(path.join(each, "hire-input.json"), 4 * 1024 * 1024);
        if (!isRecord(input) || typeof input["ended"] !== "string" || !CODE.test(input["ended"])) throw new Error("sub_worker_ending_missing");
      }
    }
    const part = partView(home, new Map(), this.#config.operatedNames, undefined, "terminal");
    const freshSummary = isRecord(part["summary"]) ? part["summary"] : undefined;
    // The verified count behind the badge comes from the CURRENT per-call records, never from a stored summary:
    // `currentCallCounts` runs the requester's own `recordedCalls` over the home (read-only). The stored task
    // verdict must say the same; a call whose verdict record is gone or damaged no longer counts as verified, and the
    // disagreement that follows makes the records unreadable for the badge (FINISHED).
    const rootCounts = currentCallCounts(home);
    if (freshSummary === undefined ? rootCounts.reserved !== 0 : freshSummary["reservedCalls"] !== rootCounts.reserved || freshSummary["verifiedCalls"] !== rootCounts.verified) throw new Error("task_verdict_differs_from_call_records");
    const { reservedCalls: _r, paidCalls: _p, verifiedCalls: _v, tree: _t, ...kept } = isRecord(saved["hire"]["summary"]) ? saved["hire"]["summary"] : {};
    const hadSummary = isRecord(saved["hire"]["summary"]) || freshSummary !== undefined;
    const hire: Record<string, unknown> = {
      ...saved["hire"],
      spending: part["spending"],
      // Without a task verdict on disk the counts are absent, and the rule then finds the records incomplete.
      ...(hadSummary ? { summary: { ...kept, ...(freshSummary === undefined ? {} : { reservedCalls: freshSummary["reservedCalls"], paidCalls: freshSummary["paidCalls"], verifiedCalls: freshSummary["verifiedCalls"] }) } } : {}),
    };
    let out: Record<string, unknown> = { ...saved, hire };
    const allowed = (this.#jobs.get(id)?.meta ?? readMeta(path.join(this.#dir(id), "job.json")))?.delegated;
    // A nested hire (by its published view, its job note, or sub-worker homes on disk): the delegated part is ALWAYS
    // read again from the records. The verdict over a root home is read-only and does not depend on whether this
    // service still starts nested hires (`HIRE_DELEGATED_ENABLED`). Without the verdict code, or without the job
    // note's terms, the records cannot be read: that is an error here (the caller serves the view as unreadable),
    // never a reason to keep the published `delegated` fields.
    if (saved["mode"] === "nested" || allowed !== undefined || existsSync(path.join(home, "children"))) {
      const requester = this.#deps.delegatedRequester;
      if (requester === undefined || allowed === undefined || !Array.isArray(allowed.childNames) || typeof allowed.maxChildren !== "number") throw new Error("delegated_records_unreadable");
      let verdict: unknown;
      try {
        verdict = requester.verdict(home);
      } catch {
        verdict = undefined;
      }
      out = { ...out, delegated: delegatedView({ rootHome: home, verdict, active: false, allowed, ...(this.#config.delegated === undefined ? {} : { childBudget: this.#config.delegated.childBudget }), operated: this.#config.operatedNames }) };
      // The same for every sub-worker: its section's counts must be what its own per-call records show now, every
      // sub-worker home on disk must have a section, and a section that reserved a call must have its home.
      const sections = isRecord(out["delegated"]) && Array.isArray(out["delegated"]["children"]) ? (out["delegated"]["children"] as unknown[]).filter(isRecord) : [];
      const seen = new Set<string>();
      for (const section of sections) {
        const childHome = childHomeIn(home, section["childTaskId"]);
        const summary = isRecord(section["summary"]) ? section["summary"] : {};
        if (childHome === undefined || !existsSync(childHome)) {
          if (summary["reservedCalls"] !== 0) throw new Error("sub_worker_home_missing");
          continue;
        }
        seen.add(childHome);
        // A sub-worker shown as answered handed in an answer, and the requester wrote its result for the parent.
        if (section["status"] === "answered") {
          for (const name of ["worker-answer.json", "child-result.json"]) {
            if (!existsSync(path.join(childHome, name)) || !isRecord(readJson(path.join(childHome, name), 4 * 1024 * 1024))) throw new Error("sub_worker_record_missing_or_damaged");
          }
        }
        const counts = currentCallCounts(childHome);
        if (summary["reservedCalls"] !== counts.reserved || summary["verifiedCalls"] !== counts.verified) throw new Error("sub_worker_section_differs_from_call_records");
      }
      if (homes.slice(1).some((each) => !seen.has(each)) && isRecord(out["delegated"]) && out["delegated"]["available"] === true) throw new Error("sub_worker_home_without_section");
    }
    return this.#deps.guard.clean(JSON.stringify(out)) ? out : undefined;
  }

  /** Resolves when no hire is running (tests). */
  async idle(): Promise<void> {
    while (this.#running !== undefined) await this.#running;
  }

  /** No new hire; resolves when the running one has ended (its paid steps stop at the gate, which is off by now). */
  async stop(): Promise<void> {
    this.#stopping = true;
    await this.#running;
  }

  #viewOf(meta: JobMeta, outcomes: { readonly main?: PartOutcome | undefined; readonly contrast?: PartOutcome | undefined }, state: "running" | "done", interrupted: boolean, phase?: Job["phase"]): Record<string, unknown> {
    const apis = new Map(this.#jobs.get(meta.id)?.apis.map((api) => [api.id, api]) ?? []);
    // The main hire runs first; once the desk is past it (contrast, closing, done) it will not move any more.
    const mainMode: PartMode = state === "running" && phase === "main" ? "active" : "terminal";
    const contrastMode: PartMode = state !== "running" || phase === "closing" ? "terminal" : phase === "contrast" ? "active" : "waiting";
    // What the operator declared for this hire's names when it started (`worker.operatorNote`; display only).
    const notes = operatorNotesOf(meta);
    let main = withPartNote(partView(this.#home(meta.id, "main"), apis, this.#config.operatedNames, outcomes.main, mainMode), notes);
    let delegated: Record<string, unknown> | undefined;
    if (meta.delegated !== undefined) {
      const rootHome = this.#home(meta.id, "main");
      let verdict: unknown;
      try {
        verdict = existsSync(rootHome) ? this.#deps.delegatedRequester?.verdict(rootHome) : undefined;
      } catch {
        verdict = undefined;
      }
      main = withNestedAnswerText(withDelegatedClaims(main, verdict), existsSync(rootHome) ? rootHome : undefined);
      delegated = withChildNotes(delegatedView({ rootHome, verdict, active: mainMode === "active", allowed: meta.delegated, ...(this.#config.delegated === undefined ? {} : { childBudget: this.#config.delegated.childBudget }), operated: this.#config.operatedNames }), notes);
      main = withTreeTotals(main, delegated);
    }
    // Presentation only: `summary.wholeHire`, the amounts in test USDC, and for a hire still running the note that
    // its totals are provisional. The badge rule reads none of these.
    main = withWholeHire(main, meta.delegated !== undefined, state === "running");
    let contrast: Record<string, unknown>;
    if (meta.delegated !== undefined) {
      contrast = { kind: "none", available: false, label: "No no-call contrast for a nested hire.", detail: "A nested hire runs no contrast: a no-call copy of the answer would cite sub-worker calls it never had." };
    } else if (meta.contrast === "ens") {
      contrast = { kind: "ens", label: "Labelled no-call worker, found by its ENS name: it answers from memory and never asks for a paid call. Same task, same caps, same requester.", ...withPartNote(partView(this.#home(meta.id, "contrast"), apis, this.#config.operatedNames, outcomes.contrast, contrastMode), notes) };
    } else {
      contrast = localContrast(this.#home(meta.id, "main"));
    }
    const view: Record<string, unknown> = {
      id: meta.id,
      state,
      ...(phase === undefined || state === "done" ? {} : { phase }),
      ...(interrupted ? { interrupted: "The service restarted during this hire. It was not resumed (nothing is bought again); the record below is what the requester had written." } : {}),
      createdAt: meta.createdAt,
      name: meta.name,
      apis: meta.apiIds.map((apiId) => {
        const api = apis.get(apiId);
        return api === undefined ? { id: apiId } : apiView(api);
      }),
      caps: { maxCalls: this.#config.maxCalls, perCallMaxAtomic: this.#config.perCallMaxAtomic.toString(), perCallMaxTestUsdc: testUsdc(this.#config.perCallMaxAtomic), totalMaxAtomic: this.#config.totalMaxAtomic.toString(), totalMaxTestUsdc: testUsdc(this.#config.totalMaxAtomic) },
      requester: { id: this.#config.requesterId, label: "Sponsored requester; team test funds", operatedBy: "SubEtha" },
      instruction: meta.delegated !== undefined && this.#config.delegated !== undefined ? this.#config.delegated.instruction : this.#config.instruction,
      ...(delegated === undefined ? {} : { mode: "nested" }),
      executionMode: HIRE_EXECUTION_MODE,
      hire: main,
      ...(delegated === undefined ? {} : { delegated }),
      contrast,
      disclosures: HIRE_DISCLOSURES,
      // Every /hire call runs through the witness, the worker is found by ENS, and SubEtha runs the requester too.
      nonClaims: HIRE_NON_CLAIMS,
      independentCheck: independentCheckOf(this.#config.requesterId, meta.id, ENS_NAME.test(meta.name) ? meta.name : undefined, subWorkersOf(delegated)),
      links: { self: `/api/hire/${meta.id}`, page: `/hire/${meta.id}` },
      ...(state === "running" ? { next: `Read /api/hire/${meta.id} again until state is "done".` } : {}),
    };
    // The badge decision of a finished hire, made here once (the page and the recent list only read it).
    return state === "done" ? { ...view, verification: verificationOf(view) } : view;
  }
}

/**
 * Copyable commands that check a hire's signatures without this service's word: recover the signer of each signed
 * text from `hire.signedTexts` (cast or viem), then read the name's address record yourself (the ENS one-liners).
 */
export function independentCheckOf(requesterId: string, id: string, ensName: string | undefined, subWorkers: readonly { readonly ensName?: string | undefined }[] = []): Record<string, unknown> {
  const origin = /^sponsored:(https:\/\/[A-Za-z0-9.-]{1,253})$/.exec(requesterId)?.[1] ?? "<this site>";
  const url = `${origin}/api/hire/${isHireId(id) ? id : "<id>"}`;
  const field = (base: string, key: string): string => `"$(jq -r '${base}.${key}' hire.json)"`;
  const verifyLines = (base: string): string[] => [
    `cast wallet verify --address ${field(base, "signer")} ${field(base, "acceptance.text")} ${field(base, "acceptance.signature")}`,
    `cast wallet verify --address ${field(base, "signer")} ${field(base, "answer.text")} ${field(base, "answer.signature")}`,
  ];
  return {
    what: "hire.signedTexts has the exact EIP-191 (personal_sign) texts the worker signed, the raw signatures and the address the requester checked them against (the ENS address record it resolved at hire.signedTexts.ensBlock). Recover the signer yourself, then read the address record yourself.",
    scope: OUTSIDER_CHECK_SCOPE,
    cast: [`curl -s ${url} > hire.json`, ...verifyLines(".hire.signedTexts")],
    viem: `curl -s ${url} | node --input-type=module -e "import {recoverMessageAddress as r} from 'viem'; import {readFileSync} from 'node:fs'; const s=JSON.parse(readFileSync(0,'utf8')).hire.signedTexts; for (const k of ['acceptance','answer']) if (s[k]?.text) console.log(k, await r({message:s[k].text, signature:s[k].signature}), 'expected', s.signer)"`,
    nested: "In a nested hire, delegated.children[].signedTexts has the same for each sub-worker (its own signer, acceptance and answer), and subWorkers[] here has the commands filled in for each, by its index in delegated.children.",
    // One entry per sub-worker of a nested hire, in the order of delegated.children: the same two checks against that
    // sub-worker's own signer (after the curl line above), and the ENS one-liners for its name.
    ...(subWorkers.length === 0
      ? {}
      : {
          subWorkers: subWorkers.slice(0, 8).map((sub, index) => {
            const name = typeof sub.ensName === "string" && ENS_NAME.test(sub.ensName) ? sub.ensName : undefined;
            return { index, ...(name === undefined ? {} : { ensName: name }), signedTexts: `delegated.children[${index}].signedTexts`, cast: verifyLines(`.delegated.children[${index}].signedTexts`), ...(name === undefined ? {} : { ens: independentEnsCommands(name) }) };
          }),
        }),
    answerText: "The answer text binds sha256 digests: of the acceptance text, of the worker's exact answer (hire.signedTexts.answer.answerSha256), of its claims (canonical JSON) and of the requester's supplied-results transcript. hire.answer.text is cleaned for display and may differ from the exact answer when it held control characters or was cut.",
    ...(ensName === undefined ? {} : { ens: independentEnsCommands(ensName) }),
  };
}

/** The sub-workers of a nested part, in order, for `independentCheckOf`. */
function subWorkersOf(delegated: unknown): { readonly ensName?: string }[] {
  if (!isRecord(delegated) || !Array.isArray(delegated["children"])) return [];
  return (delegated["children"] as unknown[]).map((child) => (isRecord(child) && typeof child["ensName"] === "string" ? { ensName: child["ensName"] } : {}));
}

/**
 * How many calls a requester home reserved, and how many of them are verified, by its per-call records as they are on
 * disk NOW: the requester's own `recordedCalls` (the ledger says which calls exist; a call counts as verified only
 * when its `verdict.json` is this call's and says verified, the ledger recorded that verdict, and the response the
 * requester decrypted is still there). Read-only; throws when the ledger cannot be read.
 */
export function currentCallCounts(home: string): { readonly reserved: number; readonly verified: number } {
  const calls = recordedCalls(home, readLedger(path.join(home, "ledger.jsonl")));
  return { reserved: calls.length, verified: calls.filter((call) => call.verified && responseMatchesVerdict(home, call.callNumber)).length };
}

/**
 * The response file of a verified call must still be the bytes its verdict recorded: same length and same sha256
 * (`verdict.json` `local.responseBytes` / `local.responseSha256`). A verdict without those figures, or a file that
 * is shorter, longer or different, is not counted as verified.
 */
function responseMatchesVerdict(home: string, callNumber: number): boolean {
  try {
    const dir = callDirFor(home, callNumber);
    const verdict = readJson(path.join(dir, "verdict.json"), 256 * 1024);
    const local = isRecord(verdict) && isRecord(verdict["local"]) ? verdict["local"] : undefined;
    const sha = local?.["responseSha256"];
    const bytes = local?.["responseBytes"];
    if (typeof sha !== "string" || !SHA256_HEX.test(sha) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return false;
    const file = path.join(dir, "response.bin");
    if (statSync(file).size !== bytes || bytes > 16 * 1024 * 1024) return false;
    return createHash("sha256").update(readFileSync(file)).digest("hex") === sha;
  } catch {
    return false;
  }
}

/**
 * A published view whose requester records are on disk but could not be read (a damaged record, a read that threw, a
 * re-read the output guard rejected). It keeps its published display fields; whatever those fields say, its records
 * count as not complete and it is not VERIFIED.
 */
export function unreadableRecordsView(saved: Record<string, unknown>): unknown {
  const view = recomputedView(saved);
  if (!isRecord(view) || !isRecord(view["verification"])) return view;
  const hire = isRecord(view["hire"]) ? view["hire"] : {};
  const summary = isRecord(hire["summary"]) ? hire["summary"] : undefined;
  const tree = isRecord(summary?.["tree"]) ? (summary!["tree"] as Record<string, unknown>) : undefined;
  return {
    ...view,
    ...(tree === undefined ? {} : { hire: { ...hire, summary: { ...summary, tree: { ...tree, complete: false, note: `${TREE_TOTALS_NOTE} ${RECORDS_UNREADABLE_NOTE}` } } } }),
    verification: { ...view["verification"], allCallsVerified: false, badge: "FINISHED", recordsComplete: false, recordsUnreadable: RECORDS_UNREADABLE_NOTE },
  };
}

/** Said with a view whose records on disk could not be read when it was served. */
export const RECORDS_UNREADABLE_NOTE =
  "The requester's records of this hire could not be read when this view was served, or they no longer agree with each other (a record is missing, damaged, or says something else than the hire's verdict). The figures shown are the ones published when the hire ended; they are not confirmed against the records now, so the records count as not complete and the hire is shown as FINISHED, not VERIFIED.";

/** A sub-worker's task id (`childTaskIdOf`): the only names accepted under `<root home>/children/`. */
const CHILD_TASK_ID = /^c-[0-9a-f]{32}$/;

/** `<root home>/children/<childTaskId>`, or `undefined` for anything that is not a child task id (never a path). */
export function childHomeIn(rootHome: string, childTaskId: unknown): string | undefined {
  return typeof childTaskId === "string" && CHILD_TASK_ID.test(childTaskId) ? path.join(rootHome, "children", childTaskId) : undefined;
}

/**
 * The ledgers of one requester home: its own and every sub-worker home's under `children/` (variant D). Throws when
 * `children/` exists but cannot be listed, or holds an entry that is not a child task id (the caller then counts the
 * whole reservation).
 */
export function ledgerFilesOf(home: string): string[] {
  const files = [path.join(home, "ledger.jsonl")];
  const children = path.join(home, "children");
  if (!existsSync(children)) return files;
  for (const entry of readdirSync(children).sort()) {
    const child = childHomeIn(home, entry);
    if (child === undefined) throw new Error("unexpected_child_entry");
    files.push(path.join(child, "ledger.jsonl"));
  }
  return files;
}

function readMeta(file: string): JobMeta | undefined {
  const raw = readJson(file, 16 * 1024);
  if (!isRecord(raw) || raw["version"] !== "subetha-live-hire-v1" || typeof raw["id"] !== "string" || typeof raw["name"] !== "string" || !Array.isArray(raw["apiIds"]) || typeof raw["reserved"] !== "string" || !DIGITS.test(raw["reserved"])) return undefined;
  return raw as unknown as JobMeta;
}

/**
 * What the requester knows about a SIGNED call's inbound payment, from the last purchase outcome it recorded (one
 * mapping for the display and the accounting):
 * - `paid`: the Router handed over the session (`awaiting_session`, and `finalize_failed` after it) or reported a
 *   paid purchase whose data is unavailable (`paid_data_unavailable`);
 * - `refused_by_router`: the credential was refused before or by the Router with a definite answer;
 * - `uncertain`: everything else — no answer recorded, a lost or unreadable answer (`response_lost`, `unknown`,
 *   `uncertain`) or any outcome this code does not know. Uncertain is never shown as paid or as refused.
 */
export function signedPaymentOf(outcome: string | undefined): "paid" | "refused_by_router" | "uncertain" {
  if (outcome === "awaiting_session" || outcome === "finalize_failed" || outcome === "paid_data_unavailable") return "paid";
  if (outcome === "rejected" || outcome === "payment_required" || outcome === "not_approved" || outcome === "approval_mismatch" || outcome === "resource_mismatch") return "refused_by_router";
  return "uncertain";
}

function lastPurchase(lines: readonly LedgerLine[], callNumber: number): { readonly outcome?: string; readonly reason?: string } | undefined {
  return lines.filter((line) => line.type === "call_purchase" && (line as { callNumber: number }).callNumber === callNumber).pop() as { outcome?: string; reason?: string } | undefined;
}

/** Whether a ledger shows a signature whose payment outcome is not established (feeds the service's pause). */
function paymentOf(lines: readonly LedgerLine[]): "none" | "known" | "unknown" {
  const signed = lines.filter((line) => line.type === "call_signed").map((line) => (line as { callNumber: number }).callNumber);
  if (signed.length === 0) return "none";
  for (const callNumber of signed) if (signedPaymentOf(lastPurchase(lines, callNumber)?.outcome) === "uncertain") return "unknown";
  return "known";
}

function apiView(provider: HireProvider): Record<string, unknown> {
  return { id: provider.id, description: untrustedText(provider.description, 200), url: `https://${provider.host}${provider.path}`, upstreamMaxAtomic: provider.upstream.maxAmount };
}

/**
 * Whether a hire part is running now (`active`), has not started yet (`waiting`), or will not move any more
 * (`terminal`: finished, refused, or interrupted by a restart and not resumed). A terminal part never shows a state as
 * pending: what did not happen is shown as not reached, not signed, without a bundle, or not verified.
 */
type PartMode = "active" | "waiting" | "terminal";
const openState = (mode: PartMode, terminal: string): string => (mode === "active" ? "running" : mode === "waiting" ? "pending" : terminal);

/** One requester home (one hire) as shown: from its records only. */
function partView(home: string, apis: ReadonlyMap<string, HireProvider>, operated: readonly string[], outcome: PartOutcome | undefined, mode: PartMode): Record<string, unknown> {
  const record = readHire(home);
  let ledger: LedgerLine[] = [];
  let ledgerReadable = true;
  try {
    ledger = readLedger(path.join(home, "ledger.jsonl"));
  } catch {
    ledgerReadable = false;
  }
  const verdictRaw = readJson(path.join(home, "task-verdict.json"), 1024 * 1024);
  const verdict = isRecord(verdictRaw) ? verdictRaw : undefined;
  const answerRaw = readJson(path.join(home, "worker-answer.json"), 64 * 1024);
  const answer = isRecord(answerRaw) && answerRaw["version"] === AGENT_ANSWER_VERSION ? answerRaw : undefined;
  const worker = record?.worker.kind === "ens" ? record.worker : undefined;

  const steps: Record<string, unknown>[] = [];
  steps.push({ step: "resolve", state: worker !== undefined ? "done" : outcome?.error !== undefined ? "failed" : openState(mode, "not_reached"), ...(worker === undefined && outcome?.error !== undefined ? { reason: outcome.error } : {}) });
  const acceptance = record?.acceptance;
  steps.push({
    step: "challenge_signed",
    state: acceptance === undefined ? (worker === undefined && mode === "active" ? "pending" : openState(mode, "not_reached")) : acceptance.valid ? "pass" : "fail",
    detail: "The worker signed a fresh challenge (nonce) for this task; the requester rebuilt the text from its own values and checked the signer against the name's address record, before anything was quoted or paid.",
    ...(worker === undefined ? {} : { expectedSigner: worker.address }),
  });

  const calls = (record?.seqs ?? []).map((seq) => {
    const last = seq.history[seq.history.length - 1];
    const planned = [...seq.history].reverse().find((entry) => entry.state === "planning" || entry.state === "call_ended") as { callNumber?: number } | undefined;
    const callNumber = planned?.callNumber;
    const refused = seq.history.find((entry) => entry.state === "refused") as { reason?: string } | undefined;
    const api = apis.get(seq.apiId);
    const base: Record<string, unknown> = { seq: seq.seq, apiId: untrustedText(seq.apiId, 64), ...(api === undefined ? {} : { url: `https://${api.host}${api.path}` }), lastState: last?.state ?? "received" };
    if (refused !== undefined) return { ...base, policy: { state: "refused", reason: untrustedText(refused.reason, 120) }, paid: { state: "none" }, witnessed: { state: "none" }, verified: { state: "none" } };
    if (callNumber === undefined) {
      const later = openState(mode === "active" ? "waiting" : mode, "not_reached");
      return { ...base, policy: { state: openState(mode, "not_reached") }, paid: { state: later }, witnessed: { state: later }, verified: { state: later } };
    }
    return { ...base, callNumber, ...callView(home, ledger, callNumber, mode) };
  });

  const result = record?.result;
  const claimsRaw = Array.isArray(verdict?.["claims"]) ? (verdict!["claims"] as unknown[]) : [];
  const summary = isRecord(verdict?.["summary"]) ? (verdict!["summary"] as Record<string, unknown>) : undefined;
  const verdictWorker = isRecord(verdict?.["worker"]) ? (verdict!["worker"] as Record<string, unknown>) : undefined;
  const ledgerSummary = ledgerReadable ? summarize(ledger) : undefined;
  // Calls whose inbound payment the Router confirmed (handover or a paid outcome), as opposed to calls reserved.
  const confirmedPaid = calls.filter((call) => isRecord((call as Record<string, unknown>)["paid"]) && ((call as Record<string, unknown>)["paid"] as Record<string, unknown>)["state"] === "paid").length;
  return {
    ...(worker === undefined ? {} : { worker: { ...snapshotView(worker, { pinnedAddress: worker.pinnedAddress }), operatedBySubEtha: operated.includes(worker.ensName) } }),
    ...(outcome?.error === undefined ? {} : { refused: { reason: outcome.error, note: "The hire did not run past this point. Nothing was paid after the refusal." } }),
    ...(outcome?.ended === undefined ? {} : { ended: outcome.ended }),
    steps,
    calls,
    answer:
      answer === undefined
        ? { present: false, ...(result === undefined ? {} : { signature: { valid: result.valid, ...(result.reason === undefined ? {} : { reason: untrustedText(result.reason, 60) }) } }) }
        : {
            present: true,
            untrusted: true,
            text: untrustedText(answer["answer"], 4000, true),
            signature: {
              checkedAgainst: worker?.address,
              valid: result?.valid === true,
              ...(result?.reason === undefined ? {} : { reason: untrustedText(result.reason, 60) }),
              meaning: HIRE_DISCLOSURES.ensSignature,
            },
          },
    claims: claimsRaw.filter(isRecord).slice(0, 20).map((claim) => ({
      text: untrustedText(claim["text"], 500),
      callNumber: typeof claim["callNumber"] === "number" ? claim["callNumber"] : null,
      quote: untrustedText(claim["quote"], 200),
      status: untrustedText(claim["status"], 40),
      matched: claim["status"] === "backed",
    })),
    ...(summary === undefined
      ? {}
      : {
          summary: {
            // `reservedCalls`: every call the requester reserved budget for (the task verdict's call records);
            // `paidCalls`: those whose inbound payment the Router confirmed; `verifiedCalls`: verified by the requester.
            reservedCalls: summary["paidCalls"],
            paidCalls: confirmedPaid,
            verifiedCalls: summary["verifiedCalls"],
            claims: summary["claims"],
            matchedQuotes: summary["backedClaims"],
            quotes: untrustedText(summary["quotes"], 30),
            uncheckedSentences: summary["uncheckedSentences"],
          },
        }),
    ...(verdictWorker === undefined ? {} : { workerChecks: { acceptanceValid: verdictWorker["acceptanceValid"] === true, answerSignatureValid: verdictWorker["answerSignatureValid"] === true, ...(typeof verdictWorker["reason"] === "string" ? { reason: untrustedText(verdictWorker["reason"], 60) } : {}) } }),
    spending: ledgerSummary === undefined ? { readable: false } : { fromRequesterLedger: true, committedAtomic: ledgerSummary.consumed.toString(), committedTestUsdc: testUsdc(ledgerSummary.consumed.toString()), reservedCalls: ledgerSummary.calls, routerConfirmedPaidCalls: confirmedPaid, note: SPENDING_NOTE },
    ...signedTextsOf(record, answer),
  };
}

const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
/** A signing text is printable ASCII lines (the protocol builders refuse anything else); shown exactly, or not at all. */
const signedText = (text: unknown): string | null => (typeof text === "string" && /^[\x20-\x7e]+(\n[\x20-\x7e]+)*$/.test(text) && text.length <= 8000 ? text : null);

/**
 * The exact texts the worker signed (7.1 acceptance, 7.2 answer), the raw signatures and the address they were
 * checked against, so that anyone can recover the signer independently. The acceptance text is the one the requester
 * rebuilt from its own values; the answer text is rebuilt here, as the requester did, from the acceptance text, the
 * worker's exact answer and claims, and the requester's own supplied-results transcript.
 */
export function signedTextsOf(record: HireRecord | undefined, answer: Record<string, unknown> | undefined): Record<string, unknown> {
  if (record === undefined || record.worker.kind !== "ens" || record.acceptance === undefined) return {};
  const acceptance = record.acceptance;
  const out: Record<string, unknown> = {
    signer: str(record.worker.address, ADDRESS),
    ensName: str(record.worker.ensName, ENS_NAME),
    ensBlock: str(record.worker.blockNumber, BLOCK),
    acceptance: { text: signedText(acceptance.text), signature: str(acceptance.signature, SIGNATURE) ?? "", validByRequester: acceptance.valid },
  };
  const result = record.result;
  if (result !== undefined && answer !== undefined && typeof answer["taskId"] === "string" && typeof answer["answer"] === "string" && Array.isArray(answer["claims"])) {
    try {
      // As the requester rebuilt it: from the stored TEXTS only. A missing text or a digest that differs from its text
      // made the requester's check fail; no text is offered as "what was signed" then.
      const supplied = record.supplied.map((item) => {
        if (item.text === undefined || item.textSha256 !== sha256Hex(item.text)) throw new Error("supplied_text");
        return { seq: item.seq, outcome: item.outcome, ...(item.callNumber === undefined ? {} : { callNumber: item.callNumber }), textSha256: sha256Hex(item.text) };
      }) as never;
      const text = answerTextFor(acceptance.text, { taskId: answer["taskId"], answer: answer["answer"], claims: answer["claims"] as never }, supplied);
      out["answer"] = { text: signedText(text), signature: str(result.signature, SIGNATURE) ?? "", validByRequester: result.valid, answerSha256: str(result.answerSha256, /^[0-9a-f]{64}$/), claimsSha256: str(result.claimsSha256, /^[0-9a-f]{64}$/) };
    } catch {
      out["answer"] = { text: null, signature: str(result.signature, SIGNATURE) ?? "", validByRequester: result.valid, detail: "The signed answer text could not be rebuilt from the records." };
    }
  }
  return { signedTexts: out };
}

/** What the ledger figure is, and is not (requirements section 5). */
export const SPENDING_NOTE =
  "Committed against the cap: every call the requester reserved budget for before signing, from its own ledger, whether or not the payment settled. It is not a statement that every reserved amount was paid on chain.";

/** One paid call's evidence, step by step, from the ledger, the execution record and the per-call verdict. */
function callView(home: string, ledger: readonly LedgerLine[], callNumber: number, mode: PartMode): Record<string, unknown> {
  const active = mode === "active";
  const terminal = mode === "terminal";
  const mine = ledger.filter((line) => (line as { callNumber?: number }).callNumber === callNumber);
  const reserved = mine.find((line) => line.type === "call_reserved") as Extract<LedgerLine, { type: "call_reserved" }> | undefined;
  const signed = mine.some((line) => line.type === "call_signed");
  const purchase = lastPurchase(ledger, callNumber);
  const execution = readExecution(callDirFor(home, callNumber));
  const verdictRaw = readJson(path.join(callDirFor(home, callNumber), "verdict.json"), 256 * 1024);
  const verdict = isRecord(verdictRaw) && verdictRaw["callNumber"] === callNumber ? verdictRaw : undefined;
  const router = isRecord(verdict?.["router"]) ? (verdict!["router"] as Record<string, unknown>) : {};
  const proofCheck = isRecord(verdict?.["proofCheck"]) ? (verdict!["proofCheck"] as Record<string, unknown>) : undefined;
  const pending = active ? "running" : "pending";
  const lastExec = execution?.lastState;
  // Not signed: either the record says so, or the hire will not move any more (a reservation that was never signed).
  const paidState = !signed
    ? reserved === undefined
      ? terminal ? "not_reached" : pending
      : purchase?.outcome === "not_signed" || terminal ? "not_signed" : pending
    : purchase === undefined
      ? active ? "running" : "uncertain"
      : signedPaymentOf(purchase.outcome);
  // A terminal part whose session never produced a bundle shows that, not "pending".
  const witnessedState =
    lastExec === undefined
      ? paidState === "paid" ? (terminal ? "no_bundle" : pending) : "none"
      : lastExec === "bundle_ready" ? "pass" : /^(failed|expired|refused:)/.test(lastExec) ? "fail" : terminal ? "no_bundle" : pending;
  // The digest of the response the requester decrypted itself, for a call it verified (its own per-call verdict).
  const local = isRecord(verdict?.["local"]) ? (verdict!["local"] as Record<string, unknown>) : {};
  const responseSha256 = verdict?.["verified"] === true ? str(local["responseSha256"], SHA256_HEX) : undefined;
  return {
    policy: reserved === undefined ? { state: terminal ? "not_reserved" : pending } : { state: "pass", detail: "Inside the mandate (API, per-call and total caps); reserved in the requester's ledger before signing.", totalAtomic: str(reserved.total, DIGITS), totalTestUsdc: testUsdc(str(reserved.total, DIGITS)), upstreamAtomic: str(reserved.upstream, DIGITS), upstreamTestUsdc: testUsdc(str(reserved.upstream, DIGITS)), routerFeeAtomic: str(reserved.routerFee, DIGITS), routerFeeTestUsdc: testUsdc(str(reserved.routerFee, DIGITS)) },
    paid: {
      state: paidState,
      ...(purchase?.outcome === undefined ? {} : { routerPurchaseOutcome: untrustedText(purchase.outcome, 40), routerPurchaseOutcomeMeaning: purchaseOutcomeMeaning(purchase.outcome) }),
      ...(txLink(router["inboundTxRef"]) === undefined ? {} : { inboundTx: txLink(router["inboundTxRef"]) }),
      ...(txLink(router["outboundTxRef"]) === undefined ? {} : { outboundTx: txLink(router["outboundTxRef"]) }),
    },
    witnessed: { state: witnessedState, ...(lastExec === undefined ? {} : { executionState: untrustedText(lastExec, 60) }) },
    verified:
      verdict === undefined
        ? terminal
          ? { state: "fail", reason: reserved === undefined || paidState === "not_signed" ? "not_paid" : "interrupted_no_verdict" }
          : { state: witnessedState === "fail" || paidState === "uncertain" || paidState === "refused_by_router" || paidState === "not_signed" ? "pending_verdict" : pending }
        : {
            state: verdict["verified"] === true ? "pass" : "fail",
            ...(verdict["verified"] === true ? {} : { reason: str(verdict["unverifiedReason"], CODE) ?? "not_verified" }),
            ...(proofCheck?.["by"] === "requester" || proofCheck?.["by"] === "router" ? { proofCheckedBy: proofCheck["by"] } : {}),
          },
    ...(responseSha256 === undefined ? {} : { responseSha256, ...(typeof local["responseBytes"] === "number" && Number.isSafeInteger(local["responseBytes"]) && local["responseBytes"] >= 0 ? { responseBytes: local["responseBytes"] } : {}) }),
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * One line on what a recorded purchase outcome (`paid.routerPurchaseOutcome`) means. The outcome is the Router's
 * answer to the purchase at payment time, as the requester wrote it in its ledger; it is not the state of the call
 * (that is under `witnessed` and `verified`).
 */
export function purchaseOutcomeMeaning(outcome: string | undefined): string {
  if (outcome === "awaiting_session") return "The Router's answer to the purchase at payment time: payment accepted, and the TLS session handed over to be run. This is the normal answer for a paid private purchase, not an unfinished state; what happened next is under witnessed and verified.";
  if (outcome === "finalize_failed") return "The Router accepted the payment and handed over the session; the requester then could not finalize the order, so no session was run.";
  if (outcome === "paid_data_unavailable") return "The Router reported the purchase as paid, with no data available for it.";
  if (outcome === "not_signed") return "The requester did not sign a payment for this call.";
  if (signedPaymentOf(outcome) === "refused_by_router") return "The Router refused the purchase with a definite answer.";
  return "No definite answer about the purchase was recorded. Whether the payment was made is not known here; this is not a statement that nothing was paid.";
}

// ---------------------------------------------------------------------------------------------------------------
// The nested hire (variant D): the tree, from the delegated task verdict and the requester's own child homes
// ---------------------------------------------------------------------------------------------------------------

const TASK_ID = /^(task-[0-9a-f]{24}|c-[0-9a-f]{32}|[A-Za-z0-9_-]{1,80})$/;
const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const URL_PATH = /^\/[A-Za-z0-9._~\/-]{0,200}$/;

const count = (item: unknown, max = 100_000): number => (typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && item <= max ? item : 0);
const digits = (item: unknown): string => (typeof item === "string" && DIGITS.test(item) ? item : "0");
const codes = (items: unknown, max = 20): string[] => (Array.isArray(items) ? items.filter((item): item is string => typeof item === "string" && CODE.test(item)).slice(0, max) : []);

function budgetView(item: unknown): Record<string, unknown> {
  const b = isRecord(item) ? item : {};
  return { totalAtomic: digits(b["total"]), totalTestUsdc: testUsdc(digits(b["total"])), perCallAtomic: digits(b["perCall"]), perCallTestUsdc: testUsdc(digits(b["perCall"])), maxCalls: count(b["maxCalls"]), expiresAtMs: typeof b["expiresAtMs"] === "number" && Number.isSafeInteger(b["expiresAtMs"]) ? b["expiresAtMs"] : null };
}

/** One claim of a task verdict as shown (own call, or a sub-worker's call when it carries `childTaskId`). */
function claimView(claim: Record<string, unknown>): Record<string, unknown> {
  const child = typeof claim["childTaskId"] === "string" && CHILD_TASK_ID.test(claim["childTaskId"]) ? claim["childTaskId"] : null;
  return {
    text: untrustedText(claim["text"], 500),
    callNumber: typeof claim["callNumber"] === "number" && Number.isSafeInteger(claim["callNumber"]) ? claim["callNumber"] : null,
    quote: untrustedText(claim["quote"], 200),
    status: str(claim["status"], CODE) ?? "unknown",
    matched: claim["status"] === "backed",
    source: child === null ? "own_call" : "sub_worker_call",
    ...(child === null ? {} : { childTaskId: child }),
  };
}

export interface DelegatedViewInput {
  readonly rootHome: string;
  /** R2's delegated task verdict (`decideDelegatedTaskVerdict`), as data: every field is checked here. */
  readonly verdict: unknown;
  /** Whether the root hire is still running (a child the journal shows running is then active). */
  readonly active: boolean;
  readonly allowed: { readonly childNames: readonly string[]; readonly maxChildren: number };
  readonly childBudget?: DelegatedHireConfig["childBudget"];
  readonly operated: readonly string[];
}

/**
 * The nested part of a hire view: the budget tree (usage against caps per node), each sub-worker (its ENS snapshot from
 * the requester's own hire record of it, the signature checks as attribution only, its calls step by step with tx
 * links, its answer and claims as untrusted text), the refused hires, and what the delegated verdict found wrong.
 * Rendered from the delegated verdict section and the child homes; nothing from a worker is trusted or made a link.
 */
export function delegatedView(input: DelegatedViewInput): Record<string, unknown> {
  const base = {
    how: DELEGATED_HOW,
    realRun: DELEGATED_REAL_RUN,
    allowed: {
      childNames: input.allowed.childNames.filter((name) => ENS_NAME.test(name)),
      maxChildren: input.allowed.maxChildren,
      ...(input.childBudget === undefined ? {} : { childBudget: { maxCalls: input.childBudget.maxCalls, totalMaxAtomic: input.childBudget.totalMaxAtomic.toString(), totalMaxTestUsdc: testUsdc(input.childBudget.totalMaxAtomic), perCallMaxAtomic: input.childBudget.perCallMaxAtomic.toString(), perCallMaxTestUsdc: testUsdc(input.childBudget.perCallMaxAtomic) } }),
    },
    attribution: "A sub-worker's signed answer is attribution, not verification: its signature says only that the key its ENS name resolved to when hired wrote that answer. Only calls the requester paid for and verified itself back a claim.",
  };
  const verdict = isRecord(input.verdict) ? input.verdict : undefined;
  const section = isRecord(verdict?.["delegated"]) ? (verdict!["delegated"] as Record<string, unknown>) : undefined;
  if (section === undefined) return { ...base, available: false, detail: "The requester has no delegated verdict for this hire yet (nothing has been hired under it, or its records cannot be read)." };
  const treeRaw = isRecord(section["tree"]) ? section["tree"] : undefined;
  const nodes = Array.isArray(treeRaw?.["nodes"]) ? (treeRaw!["nodes"] as unknown[]).filter(isRecord).slice(0, 8) : [];
  const tree =
    treeRaw === undefined
      ? null
      : {
          nodes: nodes.map((node) => {
            const used = isRecord(node["used"]) ? node["used"] : {};
            const depth = count(node["depth"], 8);
            return {
              taskId: str(node["taskId"], TASK_ID) ?? "",
              parentTaskId: str(node["parentTaskId"], TASK_ID) ?? null,
              depth,
              role: depth === 0 ? "root" : "sub_worker",
              caps: budgetView(node["caps"]),
              used: { consumedAtomic: digits(used["consumed"]), consumedTestUsdc: testUsdc(digits(used["consumed"])), calls: count(used["calls"]), children: count(used["children"]) },
            };
          }),
        };
  const children = (Array.isArray(section["children"]) ? (section["children"] as unknown[]) : []).filter(isRecord).slice(0, 4).map((child) => childView(input, child));
  const refusedHires = (Array.isArray(section["refusedHires"]) ? (section["refusedHires"] as unknown[]) : []).filter(isRecord).slice(0, 8).map((entry) => ({ parentTaskId: str(entry["parentTaskId"], TASK_ID) ?? "", seq: count(entry["seq"]), reason: str(entry["reason"], CODE) ?? "refused", note: "Refused before anything was resolved or signed for it." }));
  const claims = (Array.isArray(verdict!["claims"]) ? (verdict!["claims"] as unknown[]) : []).filter(isRecord).slice(0, 20).map(claimView);
  return {
    ...base,
    available: true,
    rootTaskId: str(section["rootTaskId"], TASK_ID) ?? "",
    tree,
    children,
    refusedHires,
    problems: codes(section["problems"]),
    // From the verdict's own lists, before they are cut to fixed codes: no problem here or in any sub-worker section,
    // and the budget journal was read.
    recordsComplete: tree !== null && Array.isArray(section["problems"]) && section["problems"].length === 0 && children.every((child) => child["recordsComplete"] === true),
    citedSubWorkerCalls: { claims: claims.filter((claim) => claim["source"] === "sub_worker_call").length, matched: claims.filter((claim) => claim["source"] === "sub_worker_call" && claim["matched"] === true).length },
  };
}

function childView(input: DelegatedViewInput, child: Record<string, unknown>): Record<string, unknown> {
  const childTaskId = str(child["childTaskId"], CHILD_TASK_ID);
  const home = childHomeIn(input.rootHome, childTaskId);
  const status = child["status"] === "answered" || child["status"] === "no_answer" || child["status"] === "running" ? child["status"] : "unknown";
  const mode: PartMode = status === "running" && input.active ? "active" : "terminal";
  // The ENS snapshot the requester recorded when it hired the sub-worker (its own hire record of the child's home).
  const record = home === undefined ? undefined : readHire(home);
  const worker = isRecord(record?.worker) && record.worker.kind === "ens" ? record.worker : undefined;
  let workerView: Record<string, unknown> | undefined;
  try {
    workerView = worker === undefined ? undefined : { ...snapshotView(worker, { pinnedAddress: worker.pinnedAddress }), operatedBySubEtha: input.operated.includes(worker.ensName) };
  } catch {
    workerView = undefined;
  }
  let ledger: LedgerLine[] = [];
  // How many calls the sub-worker's own ledger shows reserved (null: no home, no ledger file, or unreadable).
  let ledgerReservedCalls: number | null = null;
  try {
    ledger = home === undefined ? [] : readLedger(path.join(home, "ledger.jsonl"));
    if (home !== undefined && existsSync(path.join(home, "ledger.jsonl"))) ledgerReservedCalls = summarize(ledger).calls;
  } catch {
    ledger = [];
  }
  // How the requester's hire of this sub-worker ended, from its own record of it (the ending code only).
  let ended: string | undefined;
  try {
    const input = home === undefined ? undefined : readJson(path.join(home, "hire-input.json"), 256 * 1024);
    ended = isRecord(input) && input["version"] === "subetha-hire-input-v1" ? str(input["ended"], CODE) : undefined;
  } catch {
    ended = undefined;
  }
  const snapshot = isRecord(child["snapshot"]) ? child["snapshot"] : undefined;
  const attribution = isRecord(child["attribution"]) ? child["attribution"] : {};
  const answer = isRecord(child["answer"]) ? child["answer"] : {};
  const summary = isRecord(child["summary"]) ? child["summary"] : {};
  const budget = isRecord(child["budget"]) ? child["budget"] : {};
  const used = isRecord(budget["used"]) ? budget["used"] : {};
  const caps = budgetView(budget["caps"]);
  const configured = input.childBudget;
  const calls = (Array.isArray(child["calls"]) ? (child["calls"] as unknown[]) : []).filter(isRecord).slice(0, 8).map((call) => {
    const callNumber = typeof call["callNumber"] === "number" && Number.isSafeInteger(call["callNumber"]) && call["callNumber"] > 0 ? call["callNumber"] : undefined;
    const api = isRecord(call["api"]) ? call["api"] : {};
    const host = str(api["host"], HOST);
    const apiPath = str(api["path"], URL_PATH);
    return {
      callNumber: callNumber ?? null,
      ...(host === undefined || apiPath === undefined ? {} : { url: `https://${host}${apiPath}` }),
      ...(home === undefined || callNumber === undefined
        ? { verified: { state: call["verified"] === true ? "pass" : "fail" }, ...(call["verified"] === true && str(call["responseSha256"], SHA256_HEX) !== undefined ? { responseSha256: call["responseSha256"] } : {}) }
        : callView(home, ledger, callNumber, mode)),
    };
  });
  const ensName = typeof child["ensName"] === "string" && ENS_NAME.test(child["ensName"]) ? child["ensName"] : untrustedText(child["ensName"], 255);
  return {
    childTaskId: childTaskId ?? "",
    parentTaskId: str(child["parentTaskId"], TASK_ID) ?? "",
    parentSeq: count(child["parentSeq"]),
    ensName,
    status,
    reason: str(child["reason"], CODE) ?? null,
    ...(workerView === undefined ? {} : { worker: workerView }),
    snapshot:
      snapshot === undefined
        ? null
        : { address: str(snapshot["address"], ADDRESS) ?? null, block: str(snapshot["block"], BLOCK) ?? null, blockHash: str(snapshot["blockHash"], HASH) ?? null, links: ensLinks({ ensName, address: snapshot["address"], blockNumber: snapshot["block"] }) },
    attribution: { acceptanceValid: attribution["acceptanceValid"] === true, answerSignatureValid: attribution["answerSignatureValid"] === true, meaning: "Attribution only: the signature says which key wrote this, not that it is true." },
    answer: answer["present"] === true ? { present: true, untrusted: true, text: untrustedText(answer["text"], 4000, true) } : { present: false },
    claims: (Array.isArray(child["claims"]) ? (child["claims"] as unknown[]) : []).filter(isRecord).slice(0, 20).map(claimView),
    calls,
    summary: { reservedCalls: count(summary["paidCalls"]), verifiedCalls: count(summary["verifiedCalls"]), committedAtomic: digits(summary["consumed"]), committedTestUsdc: testUsdc(digits(summary["consumed"])) },
    budget: {
      caps,
      used: { consumedAtomic: digits(used["consumed"]), consumedTestUsdc: testUsdc(digits(used["consumed"])), calls: count(used["calls"]) },
      ...(configured === undefined ? {} : { withinConfigured: caps["maxCalls"] as number <= configured.maxCalls && BigInt(caps["totalAtomic"] as string) <= configured.totalMaxAtomic && BigInt(caps["perCallAtomic"] as string) <= configured.perCallMaxAtomic }),
    },
    problems: codes(child["problems"]),
    recordsComplete: home !== undefined && Array.isArray(child["problems"]) && child["problems"].length === 0,
    ledgerReservedCalls,
    ...(ended === undefined ? {} : { ended }),
    // The exact texts the sub-worker signed, from the requester's own records of the child's home (as for the root).
    ...childSignedTexts(home, record),
  };
}

function childSignedTexts(home: string | undefined, record: HireRecord | undefined): Record<string, unknown> {
  if (home === undefined) return {};
  try {
    const raw = readJson(path.join(home, "worker-answer.json"), 64 * 1024);
    return withNestedAnswerText(signedTextsOf(record, isRecord(raw) && raw["version"] === AGENT_ANSWER_VERSION ? raw : undefined), home);
  } catch {
    return {};
  }
}

/**
 * In a nested hire the worker signs the 7.2 text over the DELEGATED claims and supplied digests (child-result rows
 * included), which `signedTextsOf` does not rebuild. It is rebuilt here exactly as the requester checked it: from the
 * acceptance text of its own hire record, the worker's whole answer (`worker-answer.json`), its supplied call rows
 * and the hire seqs it persisted (`hire-seqs.json`, each digest recomputed from the stored payload). When any of these
 * is missing or a stored digest differs from its text, no text is offered as "what was signed"; the signature and
 * the requester's own check of it stay. The acceptance text is unchanged.
 */
export function withNestedAnswerText(part: Record<string, unknown>, home: string | undefined): Record<string, unknown> {
  const signed = isRecord(part["signedTexts"]) ? part["signedTexts"] : undefined;
  const answer = isRecord(signed?.["answer"]) ? (signed!["answer"] as Record<string, unknown>) : undefined;
  if (signed === undefined || answer === undefined) return part;
  let text: string | null = null;
  // The digests the answer text binds, from the requester's own hire record (as `signedTextsOf` gives them).
  let digests: Record<string, unknown> = {};
  try {
    const record = home === undefined ? undefined : readHire(home);
    if (record?.result !== undefined) digests = { answerSha256: str(record.result.answerSha256, SHA256_HEX), claimsSha256: str(record.result.claimsSha256, SHA256_HEX) };
    const parsed = home === undefined ? undefined : parseDelegatedAgentAnswer(delegatedAnswerOf(home));
    // Only for an answer the requester's own check passed, and only a text whose signer, recovered here from the
    // recorded signature, is the address the requester resolved: a lost or edited record then yields no text.
    if (record?.acceptance !== undefined && record.worker.kind === "ens" && record.result?.valid === true && parsed?.ok === true) {
      const supplied = delegatedSuppliedOf(record, readHireSeqs(home!, parsed.value.taskId));
      const rebuilt = supplied.consistent ? signedText(delegatedAnswerTextFor(record.acceptance.text, { taskId: parsed.value.taskId, answer: parsed.value.answer, claims: parsed.value.claims }, supplied.entries)) : null;
      if (rebuilt !== null && recoverTextSignerSync(rebuilt, record.result.signature) === record.worker.address) text = rebuilt;
    }
  } catch {
    text = null;
  }
  const { detail: _detail, ...rest } = answer;
  return {
    ...part,
    signedTexts: {
      ...signed,
      answer:
        text === null
          ? { text: null, signature: answer["signature"], validByRequester: answer["validByRequester"], detail: "Nested hire: the signed answer text covers the sub-worker results the requester supplied (delegated digests) and is not shown: the check by the requester of it did not pass, or the text could not be rebuilt from the records so that it recovers to the resolved address." }
          : { ...rest, text, ...digests, detail: "Nested hire: the claims and supplied digests in this text are the delegated ones (a claim may cite a sub-worker's call; a hire request's row carries the digest of the sub-worker result the requester supplied)." },
    },
  };
}

/** The root's claims and quote counts from the delegated verdict (a claim citing a sub-worker call is checked there). */
function withDelegatedClaims(part: Record<string, unknown>, verdict: unknown): Record<string, unknown> {
  if (!isRecord(verdict) || !Array.isArray(verdict["claims"])) return part;
  const claims = (verdict["claims"] as unknown[]).filter(isRecord).slice(0, 20).map(claimView);
  const summary = isRecord(verdict["summary"]) ? verdict["summary"] : {};
  const previous = isRecord(part["summary"]) ? part["summary"] : {};
  return {
    ...part,
    claims,
    summary: { ...previous, claims: count(summary["claims"]), matchedQuotes: count(summary["backedClaims"]), quotes: untrustedText(summary["quotes"], 30), uncheckedSentences: count(summary["uncheckedSentences"]) },
  };
}

/** What `summary.tree` counts (page, API, no-JavaScript view). */
export const TREE_TOTALS_NOTE =
  "Whole hire: the hired worker's own calls (own) plus its sub-workers' calls (subWorkers), from the requester's own records: its ledgers, its per-call records and its delegated task verdict. A sub-worker's call is counted as verified only when the requester verified it itself; a sub-worker's signature or word adds nothing here.";

/**
 * The whole-hire totals of a nested hire, as `summary.tree`: the root worker's own figures (unchanged beside it) plus
 * every sub-worker's, each from the requester's own records. Reserved and committed come from the sub-worker's ledger
 * and verified from the delegated task verdict (both through `childView`'s `summary`); paid counts the sub-worker
 * calls whose inbound payment the Router confirmed (`callView`). When the delegated verdict cannot be read, only the
 * root's own calls are counted and `complete` is false.
 */
export function withTreeTotals(part: Record<string, unknown>, delegated: Record<string, unknown>): Record<string, unknown> {
  const summary = isRecord(part["summary"]) ? part["summary"] : {};
  const spending = isRecord(part["spending"]) ? part["spending"] : {};
  const ownCalls = Array.isArray(part["calls"]) ? (part["calls"] as unknown[]).filter(isRecord) : [];
  const paidOf = (calls: readonly Record<string, unknown>[]): number => calls.filter((call) => isRecord(call["paid"]) && call["paid"]["state"] === "paid").length;
  const own = {
    reservedCalls: typeof summary["reservedCalls"] === "number" ? count(summary["reservedCalls"]) : count(spending["reservedCalls"]),
    paidCalls: paidOf(ownCalls),
    verifiedCalls: count(summary["verifiedCalls"]),
    committedAtomic: digits(spending["committedAtomic"]),
  };
  const available = delegated["available"] === true;
  const children = available && Array.isArray(delegated["children"]) ? (delegated["children"] as unknown[]).filter(isRecord) : [];
  const sub = { count: children.length, reservedCalls: 0, paidCalls: 0, verifiedCalls: 0, committedAtomic: 0n };
  // Every node's reserved calls are verified, and every sub-worker that reserved a call handed in an answer.
  let everyNodeVerified = own.verifiedCalls === own.reservedCalls;
  // The counts of reserved calls agree between the records that hold them (verdict and ledger), for every node.
  let countsAgree = true;
  for (const child of children) {
    const each = isRecord(child["summary"]) ? child["summary"] : {};
    const reserved = count(each["reservedCalls"]);
    // Never more verified calls than calls the requester reserved for this sub-worker.
    const verified = Math.min(count(each["verifiedCalls"]), reserved);
    sub.reservedCalls += reserved;
    sub.paidCalls += paidOf(Array.isArray(child["calls"]) ? (child["calls"] as unknown[]).filter(isRecord) : []);
    sub.verifiedCalls += verified;
    sub.committedAtomic += BigInt(digits(each["committedAtomic"]));
    // A sub-worker that reserved a call must have answered, and where the requester's record of its hire carries an
    // ending, that ending must be the clean one.
    const uncleanEnd = reserved > 0 && typeof child["ended"] === "string" && child["ended"] !== CLEAN_ENDING;
    if (verified !== reserved || (reserved > 0 && child["status"] !== "answered") || uncleanEnd || child["status"] === "running" || child["status"] === "unknown") everyNodeVerified = false;
    // The delegated verdict's count of this sub-worker's reserved calls against its own ledger's count
    // (`ledgerReservedCalls`, which `childView` always sets). Fail closed: without that count (the ledger could not
    // be read, or the section does not carry the field) a sub-worker that reserved a call never agrees.
    const budget = isRecord(child["budget"]) && isRecord(child["budget"]["used"]) ? child["budget"]["used"] : {};
    const other = typeof child["ledgerReservedCalls"] === "number" ? child["ledgerReservedCalls"] : undefined;
    if (typeof each["reservedCalls"] !== "number") countsAgree = false;
    else if (other === undefined ? each["reservedCalls"] !== 0 : other !== each["reservedCalls"]) countsAgree = false;
    // The budget journal's figures for this sub-worker (written before every signature), where the view has them:
    // they must equal its ledger's reserved calls and committed amount.
    if (typeof budget["calls"] === "number" && budget["calls"] !== each["reservedCalls"]) countsAgree = false;
    if (typeof budget["consumedAtomic"] === "string" && budget["consumedAtomic"] !== digits(each["committedAtomic"])) countsAgree = false;
  }
  // The root: its task verdict's count of reserved calls must be there and equal its ledger's (as for a plain hire).
  if (typeof summary["reservedCalls"] !== "number" || typeof summary["verifiedCalls"] !== "number" || summary["reservedCalls"] !== spending["reservedCalls"]) countsAgree = false;
  // The budget journal charges every reservation of the tree to the root node as well (before the signature), so the
  // root node's used calls and amount must equal the sums over the root's and the sub-workers' ledgers. A deleted or
  // truncated ledger (also the root's own, which may legitimately hold no reservation) shows up here.
  if (available) {
    const nodes = isRecord(delegated["tree"]) && Array.isArray(delegated["tree"]["nodes"]) ? (delegated["tree"]["nodes"] as unknown[]).filter(isRecord) : [];
    const roots = nodes.filter((node) => node["role"] === "root");
    const used = roots.length === 1 && isRecord(roots[0]!["used"]) ? (roots[0]!["used"] as Record<string, unknown>) : undefined;
    if (used === undefined || used["calls"] !== own.reservedCalls + sub.reservedCalls || used["consumedAtomic"] !== (BigInt(own.committedAtomic) + sub.committedAtomic).toString() || used["children"] !== children.length) countsAgree = false;
  }
  // Complete: the root's ledger was read, the delegated verdict exists, its budget journal was read (tree is not
  // null), neither it nor any sub-worker section reports a problem (an unreadable child ledger, a missing or
  // differing record), and for every node the verdict and the ledger show the same number of reserved calls. Otherwise a figure here may be missing calls or spending, and the totals say so.
  const complete = available && countsAgree && spending["fromRequesterLedger"] === true && isRecord(delegated["tree"]) && sectionRecordsComplete(delegated) && Array.isArray(delegated["children"]) && (delegated["children"] as unknown[]).every((child) => isRecord(child) && sectionRecordsComplete(child));
  const tree = {
    reservedCalls: own.reservedCalls + sub.reservedCalls,
    paidCalls: own.paidCalls + sub.paidCalls,
    verifiedCalls: own.verifiedCalls + sub.verifiedCalls,
    committedAtomic: (BigInt(own.committedAtomic) + sub.committedAtomic).toString(),
    own,
    subWorkers: { ...sub, committedAtomic: sub.committedAtomic.toString() },
    complete,
    everyNodeVerified,
    note: complete ? TREE_TOTALS_NOTE : `${TREE_TOTALS_NOTE} ${available ? TREE_INCOMPLETE_NOTE : "The requester has no delegated verdict for this hire (yet): only the hired worker's own calls are counted here, and the totals are not complete."}`,
  };
  return { ...part, summary: { ...summary, tree } };
}

/** Said with tree totals whose records could not all be read, or disagree. */
export const TREE_INCOMPLETE_NOTE =
  "These totals are NOT complete: some of the requester's records of this hire could not be read or disagree (see delegated.problems, delegated.children[].problems and delegated.tree). A figure shown here may be missing calls or spending; a zero is not a statement that nothing was reserved or paid.";

/** Said with the tree totals of a hire that is still running (instead of any statement about its records). */
export const TREE_IN_PROGRESS_NOTE =
  'This hire is still in progress: these totals are provisional and count only what the requester has recorded so far. They are final when state is "done".';

/** Said with `summary.wholeHire` of a nested hire. */
export const WHOLE_HIRE_NOTE =
  "The whole hire: the hired worker's own calls plus its sub-workers' calls, counted from the requester's own records. A call is counted as paid or verified only when the requester's records say so, so reservedCalls can be larger than verifiedCalls. Read this first. reservedCalls, paidCalls and verifiedCalls directly under summary are the hired worker's OWN calls only (it may make none: its sub-worker makes them); summary.tree has the same totals with their parts and whether the records are complete.";

/**
 * Presentation of a hire part's totals, applied after the totals were computed (`withTreeTotals`) and read by no
 * decision: `summary.wholeHire` (the tree totals of a nested hire; `null` for a plain hire, whose summary is itself
 * the whole hire), each committed amount also in test USDC, and, for a hire that is still running, `inProgress` with
 * a note that the totals are provisional (`complete` stays as computed).
 */
export function withWholeHire(part: Record<string, unknown>, nested: boolean, running = false): Record<string, unknown> {
  if (!isRecord(part["summary"])) return part;
  const { wholeHire: _previous, ...summary } = part["summary"];
  const raw = isRecord(summary["tree"]) ? summary["tree"] : undefined;
  if (raw === undefined) return { ...part, summary: nested ? summary : { ...summary, wholeHire: null } };
  const withUsdc = (node: unknown): unknown => (isRecord(node) ? { ...node, committedTestUsdc: testUsdc(node["committedAtomic"]) } : node);
  const tree = {
    ...(withUsdc(raw) as Record<string, unknown>),
    own: withUsdc(raw["own"]),
    subWorkers: withUsdc(raw["subWorkers"]),
    ...(running ? { inProgress: true, note: `${TREE_TOTALS_NOTE} ${TREE_IN_PROGRESS_NOTE}` } : {}),
  };
  const wholeHire = {
    reservedCalls: count(raw["reservedCalls"]),
    paidCalls: count(raw["paidCalls"]),
    verifiedCalls: count(raw["verifiedCalls"]),
    committedAtomic: digits(raw["committedAtomic"]),
    committedTestUsdc: testUsdc(digits(raw["committedAtomic"])),
    ...(running ? { inProgress: true } : {}),
    note: WHOLE_HIRE_NOTE,
  };
  return { ...part, summary: { ...summary, wholeHire, tree } };
}

/**
 * Whether a delegated section (the whole one, or one sub-worker's) reports no problem. `recordsComplete` is set by
 * `delegatedView` / `childView` from the verdict's own problem list (before it is cut to fixed codes for display). A
 * section without that field is not complete (a published view is never judged by its own stored fields: its
 * delegated part is always built again from the records, or the view is served as unreadable).
 */
function sectionRecordsComplete(section: Record<string, unknown>): boolean {
  return section["recordsComplete"] === true;
}

/** The one ending of the requester's hire orchestrator (`HireEnd`) that is a completed hire; every other is not. */
const CLEAN_ENDING = "done";

/** The rule behind `verification.allCallsVerified` and the VERIFIED badge, in words (API and guides). */
export const VERIFICATION_RULE = [
  "VERIFIED: the hire ended done, at least one call was reserved, every reserved call of the worker and its sub-workers was verified by the requester, and the requester's records are all present and agree with each other. Otherwise FINISHED. In detail, allCallsVerified is true only when all four of these hold:",
  '1. Ending. The hire is finished, was not interrupted or refused, and the requester recorded the ending "done" for it (hire.ended). Any other ending, such as worker_gone, idle_timeout or mandate_expired, is not enough.',
  "2. Records. The requester's records of the hire are complete. Its ledger was read, and its task verdict's count of reserved calls equals its ledger's. In a nested hire also: the delegated verdict and the budget journal were read; no record problem is reported; each sub-worker's count of reserved calls agrees with its own ledger; and the budget journal's figures (calls and amount charged to the root, and to each sub-worker) equal the sums of the ledgers. Not complete: a hire whose requester home is no longer on disk; a home that is there without its ledger, or with a missing or damaged record; per-call records (each reserved call's own verdict and decrypted response, as they are when the view is served) that do not give the same reserved and verified counts as the stored verdicts.",
  "3. Calls. At least one paid call was reserved.",
  '4. Verification. Every reserved call was verified by the requester itself: the hired worker\'s own and, in a nested hire, every sub-worker\'s. Every sub-worker that reserved a call handed in its answer and, where an ending is recorded for it, ended "done".',
  "verifiedCalls and reservedCalls are the counts themselves and never decide the badge alone. A hire request the requester refused before anything was reserved does not count against this.",
].join("\n");

/**
 * The one decision behind the VERIFIED badge, for plain and nested hires alike, from a finished view's own parts. A
 * hire with one verified and one unverified call, with an unreadable or disagreeing record, without any reserved call,
 * interrupted or refused is never VERIFIED. The counts are given separately and never decide the badge alone.
 */
export function verificationOf(view: Record<string, unknown>): Record<string, unknown> {
  const part = isRecord(view["hire"]) ? view["hire"] : {};
  const summary = isRecord(part["summary"]) ? part["summary"] : {};
  const spending = isRecord(part["spending"]) ? part["spending"] : {};
  const nested = view["mode"] === "nested";
  const tree = isRecord(summary["tree"]) ? summary["tree"] : undefined;
  // `state: "done"` only says the desk finished. The requester's own ending must be the clean one: any other ending
  // (worker_gone, idle_timeout, mandate_expired, ...) or none at all is never VERIFIED.
  const ended = view["state"] === "done" && typeof view["interrupted"] !== "string" && part["refused"] === undefined && view["withheld"] !== true && part["ended"] === CLEAN_ENDING;
  let reservedCalls: number;
  let verifiedCalls: number;
  let recordsComplete: boolean;
  let everyCallVerified: boolean;
  if (nested) {
    reservedCalls = count(tree?.["reservedCalls"]);
    verifiedCalls = count(tree?.["verifiedCalls"]);
    recordsComplete = tree?.["complete"] === true;
    everyCallVerified = tree?.["everyNodeVerified"] === true && verifiedCalls === reservedCalls;
  } else {
    // A plain hire: the task verdict's counts, with the ledger read and agreeing on how many calls were reserved.
    recordsComplete = spending["fromRequesterLedger"] === true && typeof summary["reservedCalls"] === "number" && typeof summary["verifiedCalls"] === "number" && summary["reservedCalls"] === spending["reservedCalls"];
    reservedCalls = typeof summary["reservedCalls"] === "number" ? count(summary["reservedCalls"]) : count(spending["reservedCalls"]);
    verifiedCalls = count(summary["verifiedCalls"]);
    everyCallVerified = verifiedCalls === reservedCalls;
  }
  const allCallsVerified = ended && recordsComplete && reservedCalls >= 1 && everyCallVerified;
  return { allCallsVerified, badge: allCallsVerified ? "VERIFIED" : "FINISHED", verifiedCalls, reservedCalls, recordsComplete, rule: VERIFICATION_RULE };
}

/**
 * The last step of serving a published view: its tree totals (nested) and its `verification` are ALWAYS computed
 * again here, by the current rule, from the `hire` and `delegated` parts it is given. The desk gives it parts just
 * read from the requester's records (`#fromRecords`); `unreadableRecordsView` gives it the published parts and then
 * overrides the result to FINISHED. A `verification` or `summary.tree` stored in the file is never kept. Anything
 * that is not a finished hire view (a withheld one, a damaged file) is returned as is and carries no badge.
 */
export function recomputedView(view: unknown): unknown {
  if (!isRecord(view) || view["state"] !== "done" || !isRecord(view["hire"])) return view;
  const { verification: _stored, ...rest } = view;
  let hire: Record<string, unknown> = view["hire"];
  if (isRecord(hire["summary"]) && "tree" in hire["summary"]) {
    const { tree: _tree, ...summary } = hire["summary"];
    hire = { ...hire, summary };
  }
  if (view["mode"] === "nested" && isRecord(view["delegated"])) hire = withTreeTotals(hire, view["delegated"]);
  // Presentation only (the rule below reads none of it): `summary.wholeHire` and the amounts in test USDC.
  hire = withWholeHire(hire, view["mode"] === "nested");
  const out = { ...rest, hire };
  return { ...out, verification: verificationOf(out) };
}

// ---------------------------------------------------------------------------------------------------------------
// The no-JavaScript rendering
// ---------------------------------------------------------------------------------------------------------------

const escapeHtml = (text: unknown): string => String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const SAFE_LINK = /^https:\/\/(sepolia\.app\.ens\.domains\/[a-z0-9.-]{1,255}|sepolia\.etherscan\.io\/(address\/0x[0-9a-fA-F]{40}|block\/[0-9]{1,12})|sepolia\.basescan\.org\/tx\/0x[0-9a-fA-F]{64})$/;
const safeLink = (href: unknown, text: string): string => (typeof href === "string" && SAFE_LINK.test(href) ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(text)}</a>` : "");

/** An amount for people, escaped: the smallest-unit figure and the same in test USDC (`11000 smallest units (0.011 test USDC)`). */
const amountHtml = (atomic: unknown): string => {
  const decimal = testUsdc(atomic);
  return decimal === undefined ? `${escapeHtml(atomic)} smallest units of test USDC` : `${escapeHtml(atomic)} smallest units (${escapeHtml(decimal)})`;
};

/** The operator's note of a worker view as an escaped row, when it has one (label fixed; the text is configuration). */
function operatorNoteRow(worker: unknown, who: string, row: (label: string, html: string) => void): void {
  const note = isRecord(worker) && isRecord(worker["operatorNote"]) ? worker["operatorNote"] : undefined;
  if (note === undefined || typeof note["text"] !== "string") return;
  row(`What runs ${who} (the operator's statement)`, `${escapeHtml(note["text"])} <em>${escapeHtml(OPERATOR_NOTE_LABEL)}</em>`);
}

/** The digest of the response the requester decrypted for a verified call, as escaped HTML (or nothing). */
const responseHashHtml = (call: Record<string, unknown>): string => (typeof call["responseSha256"] === "string" && SHA256_HEX.test(call["responseSha256"]) ? `; proven response sha256 <code>${escapeHtml(call["responseSha256"])}</code>` : "");

/**
 * The essentials of a hire as plain HTML, for a reader without JavaScript. Every value is escaped; the only links are
 * explorer links of checked shape. ENS records and the worker's answer are untrusted text and are never links.
 */
export function hireNoscript(view: unknown): string {
  const v = isRecord(view) ? view : {};
  const part = isRecord(v["hire"]) ? v["hire"] : {};
  const worker = isRecord(part["worker"]) ? part["worker"] : undefined;
  const records = isRecord(worker?.["records"]) ? (worker!["records"] as Record<string, unknown>) : {};
  const block = isRecord(worker?.["block"]) ? (worker!["block"] as Record<string, unknown>) : {};
  const links = isRecord(worker?.["links"]) ? (worker!["links"] as Record<string, unknown>) : {};
  const rows: string[] = [];
  const row = (label: string, html: string): void => void rows.push(`<li><strong>${escapeHtml(label)}:</strong> ${html}</li>`);
  const textOf = (record: unknown): string => (isRecord(record) ? escapeHtml(record["text"]) : escapeHtml(record));
  row("Hire", `<code>${escapeHtml(v["id"])}</code> (${escapeHtml(v["state"])})`);
  row("Requester", "Sponsored requester; team test funds (operated by SubEtha)");
  row("Execution mode", escapeHtml(HIRE_EXECUTION_MODE.label));
  // The server's own decision (`verificationOf`), only read here.
  const verification = isRecord(v["verification"]) ? v["verification"] : undefined;
  if (verification !== undefined) {
    row(
      "Calls verified",
      `${verification["allCallsVerified"] === true ? "<strong>VERIFIED</strong>: every reserved call was verified by the requester" : "<strong>FINISHED</strong>, not all verified"} (${count(verification["verifiedCalls"])} of ${count(verification["reservedCalls"])} reserved call(s) verified${verification["recordsComplete"] === true ? "" : "; the requester's records of this hire are not complete"})`,
    );
  }
  row("ENS name", `<code>${escapeHtml(v["name"])}</code> ${safeLink(links["ensApp"], "ENS app")}`);
  if (worker !== undefined) {
    row("Address record (the worker's signing key)", `<code>${escapeHtml(records["address"])}</code> ${safeLink(links["address"], "Etherscan")}`);
    row("Read at block", `${escapeHtml(block["number"])} (hash <code>${escapeHtml(block["hash"])}</code>) ${safeLink(links["block"], "Etherscan")}`);
    row("agent-context (untrusted text)", textOf(records["agent-context"]));
    row("agent-endpoint[mcp] (untrusted text)", `<code>${textOf(records["agent-endpoint[mcp]"])}</code>`);
    if (records["agent-endpoint[web]"] !== undefined) row("agent-endpoint[web] (untrusted text)", `<code>${textOf(records["agent-endpoint[web]"])}</code>`);
    operatorNoteRow(worker, "this worker", row);
  }
  const steps = Array.isArray(part["steps"]) ? part["steps"].filter(isRecord) : [];
  for (const step of steps) row(`Step ${String(step["step"])}`, escapeHtml(step["state"]));
  const calls = Array.isArray(part["calls"]) ? part["calls"].filter(isRecord) : [];
  for (const call of calls) {
    const paid = isRecord(call["paid"]) ? call["paid"] : {};
    const stateOf = (key: string): string => escapeHtml(isRecord(call[key]) ? (call[key] as Record<string, unknown>)["state"] : "");
    row(`Request ${String(call["seq"])} (${escapeHtml(call["apiId"])})`, `policy ${stateOf("policy")}, paid ${stateOf("paid")}, witnessed ${stateOf("witnessed")}, verified ${stateOf("verified")} ${safeLink(paid["inboundTx"], "requester → Router tx")} ${safeLink(paid["outboundTx"], "Router credential → API tx")}${responseHashHtml(call)}`);
  }
  const answer = isRecord(part["answer"]) ? part["answer"] : {};
  if (answer["present"] === true) {
    const signature = isRecord(answer["signature"]) ? answer["signature"] : {};
    row("Worker's answer (untrusted text)", escapeHtml(answer["text"]));
    row("Answer signature by the address record", signature["valid"] === true ? "valid" : `not valid${signature["reason"] === undefined ? "" : ` (${escapeHtml(signature["reason"])})`}`);
  }
  const signed = isRecord(part["signedTexts"]) ? part["signedTexts"] : undefined;
  if (signed !== undefined) {
    for (const key of ["acceptance", "answer"] as const) {
      const entry = isRecord(signed[key]) ? signed[key] : undefined;
      if (entry === undefined || typeof entry["text"] !== "string") continue;
      row(`Exact ${key} text the worker signed (EIP-191)`, `<pre>${escapeHtml(entry["text"])}</pre> signature <code>${escapeHtml(entry["signature"])}</code>, expected signer <code>${escapeHtml(signed["signer"])}</code>`);
    }
  }
  const summary = isRecord(part["summary"]) ? part["summary"] : undefined;
  const tree = isRecord(summary?.["tree"]) ? (summary!["tree"] as Record<string, unknown>) : undefined;
  const sub = isRecord(tree?.["subWorkers"]) ? (tree!["subWorkers"] as Record<string, unknown>) : {};
  const n = (item: unknown): number => count(item);
  // A nested hire: the whole hire first (the worker's own calls plus its sub-workers'), then the worker's own figures.
  if (tree !== undefined) {
    row(
      "Whole hire (the worker and its sub-workers)",
      `${n(tree["verifiedCalls"])} verified call(s), ${n(tree["paidCalls"])} paid as the Router confirmed, ${n(tree["reservedCalls"])} reserved; of these, by its sub-worker(s): ${n(sub["verifiedCalls"])} verified, ${n(sub["paidCalls"])} paid, ${n(sub["reservedCalls"])} reserved. Committed against the cap: ${amountHtml(digits(tree["committedAtomic"]))}. ${escapeHtml(tree["note"])}`,
    );
  }
  const ownWord = tree === undefined ? "calls" : "the worker's own calls";
  if (summary !== undefined) row("Quotes and calls", `${escapeHtml(summary["matchedQuotes"])} of ${escapeHtml(summary["claims"])} quotes matched (${escapeHtml(summary["quotes"])}); ${ownWord}: ${escapeHtml(summary["reservedCalls"] ?? 0)} reserved, ${escapeHtml(summary["paidCalls"] ?? 0)} paid as the Router confirmed, ${escapeHtml(summary["verifiedCalls"] ?? 0)} verified`);
  const spending = isRecord(part["spending"]) ? part["spending"] : undefined;
  if (spending?.["committedAtomic"] !== undefined) row(tree === undefined ? "Committed against the cap (requester's ledger)" : "Committed by the worker's own calls (requester's ledger)", `${amountHtml(spending["committedAtomic"])}. ${escapeHtml(SPENDING_NOTE)}`);
  if (isRecord(v["delegated"])) delegatedNoscriptRows(v["delegated"], row);
  // The copyable checks (`independentCheck`): the signature lines for the worker and each sub-worker, the ENS
  // one-liner for each name, and what an outsider can and cannot check from this page.
  const check = isRecord(v["independentCheck"]) ? v["independentCheck"] : undefined;
  if (check !== undefined && signed !== undefined) {
    const lines = (item: unknown): string => (Array.isArray(item) ? item.filter((line): line is string => typeof line === "string").join("\n") : "");
    const ensLines = (item: unknown): string => (isRecord(item) && isRecord(item["cast"]) && typeof item["cast"]["address"] === "string" ? `${typeof item["rpcCheck"] === "string" ? `${item["rpcCheck"]}\n` : ""}${item["cast"]["address"]}` : "");
    row("Check the signatures yourself (cast and jq)", `<pre>${escapeHtml(lines(check["cast"]))}</pre>`);
    if (ensLines(check["ens"]) !== "") row("Read the worker's address record yourself", `<pre>${escapeHtml(ensLines(check["ens"]))}</pre>`);
    for (const sub of Array.isArray(check["subWorkers"]) ? check["subWorkers"].filter(isRecord) : []) {
      row(`Check sub-worker ${String(sub["ensName"] ?? sub["index"] ?? "")} yourself (after the curl line above)`, `<pre>${escapeHtml(lines(sub["cast"]))}${ensLines(sub["ens"]) === "" ? "" : `\n${escapeHtml(ensLines(sub["ens"]))}`}</pre>`);
    }
    if (typeof check["scope"] === "string") row("What you can check from this page", escapeHtml(check["scope"]));
  }
  const contrast = isRecord(v["contrast"]) ? v["contrast"] : {};
  const contrastSummary = isRecord(contrast["summary"]) ? contrast["summary"] : undefined;
  const contrastAnswer = isRecord(contrast["answer"]) ? contrast["answer"] : undefined;
  row("No-call contrast", `${escapeHtml(contrast["label"])}${contrastAnswer?.["present"] === true ? ` Its answer (untrusted text): ${escapeHtml(contrastAnswer["text"])}` : ""}${contrastSummary === undefined ? "" : ` Quotes matched: ${escapeHtml(contrastSummary["matchedQuotes"])} of ${escapeHtml(contrastSummary["claims"])}; calls reserved: ${escapeHtml(contrastSummary["reservedCalls"])}.`}`);
  row("As JSON", `<a href="/api/hire/${escapeHtml(isHireId(String(v["id"])) ? v["id"] : "")}">/api/hire/${escapeHtml(isHireId(String(v["id"])) ? v["id"] : "")}</a>`);
  return `<noscript><section class="panel"><h2>Hire ${escapeHtml(v["id"])}</h2><p>This page updates itself with JavaScript. Without it, this is the hire as the service has it right now (reload to see it change):</p><ul>${rows.join("")}</ul></section></noscript>`;
}

/** The nested part of a hire as escaped rows (the budget tree, each sub-worker and its calls, refused hires). */
function delegatedNoscriptRows(d: Record<string, unknown>, row: (label: string, html: string) => void): void {
  row("Nested hire", `${escapeHtml(d["how"])} <em>${escapeHtml(d["realRun"])}</em>`);
  if (d["available"] !== true) {
    row("Sub-workers", escapeHtml(d["detail"]));
    return;
  }
  const tree = isRecord(d["tree"]) && Array.isArray(d["tree"]["nodes"]) ? (d["tree"]["nodes"] as unknown[]).filter(isRecord) : [];
  for (const node of tree) {
    const caps = isRecord(node["caps"]) ? node["caps"] : {};
    const used = isRecord(node["used"]) ? node["used"] : {};
    // Labels are plain text (`row` escapes them); values are escaped here.
    row(`Budget of the ${node["role"] === "root" ? "root" : "sub-worker"} ${String(node["taskId"] ?? "")}`, `used ${amountHtml(used["consumedAtomic"])} of ${amountHtml(caps["totalAtomic"])}, ${escapeHtml(used["calls"])} of ${escapeHtml(caps["maxCalls"])} calls, per call at most ${amountHtml(caps["perCallAtomic"])}`);
  }
  const children = Array.isArray(d["children"]) ? (d["children"] as unknown[]).filter(isRecord) : [];
  for (const child of children) {
    const snapshot = isRecord(child["snapshot"]) ? child["snapshot"] : {};
    const links = isRecord(snapshot["links"]) ? snapshot["links"] : {};
    const attribution = isRecord(child["attribution"]) ? child["attribution"] : {};
    row(
      `Sub-worker ${String(child["ensName"] ?? "")} (hire seq ${String(child["parentSeq"] ?? "")})`,
      `task <code>${escapeHtml(child["childTaskId"])}</code>, ${escapeHtml(child["status"])}${child["reason"] === null || child["reason"] === undefined ? "" : ` (${escapeHtml(child["reason"])})`}; address record <code>${escapeHtml(snapshot["address"])}</code> at block ${escapeHtml(snapshot["block"])} ${safeLink(links["address"], "Etherscan")} ${safeLink(links["block"], "block")}; acceptance signature ${attribution["acceptanceValid"] === true ? "valid" : "not valid"}, answer signature ${attribution["answerSignatureValid"] === true ? "valid" : "not valid"} (attribution only)`,
    );
    operatorNoteRow(child["worker"], `sub-worker ${String(child["ensName"] ?? "")}`, row);
    const calls = Array.isArray(child["calls"]) ? (child["calls"] as unknown[]).filter(isRecord) : [];
    for (const call of calls) {
      const paid = isRecord(call["paid"]) ? call["paid"] : {};
      const stateOf = (key: string): string => escapeHtml(isRecord(call[key]) ? (call[key] as Record<string, unknown>)["state"] : "");
      row(`Sub-worker call ${String(call["callNumber"] ?? "")}`, `paid ${stateOf("paid")}, witnessed ${stateOf("witnessed")}, verified ${stateOf("verified")} ${safeLink(paid["inboundTx"], "requester → Router tx")} ${safeLink(paid["outboundTx"], "Router credential → API tx")}${responseHashHtml(call)}`);
    }
    const answer = isRecord(child["answer"]) ? child["answer"] : {};
    if (answer["present"] === true) row("Sub-worker's answer (untrusted text)", escapeHtml(answer["text"]));
  }
  const refused = Array.isArray(d["refusedHires"]) ? (d["refusedHires"] as unknown[]).filter(isRecord) : [];
  for (const entry of refused) row(`Refused hire (seq ${String(entry["seq"] ?? "")})`, escapeHtml(entry["reason"]));
  const cited = isRecord(d["citedSubWorkerCalls"]) ? d["citedSubWorkerCalls"] : {};
  row("Claims citing sub-worker calls", `${escapeHtml(cited["matched"])} of ${escapeHtml(cited["claims"])} matched a response the requester verified itself`);
}

/** The recent hires as plain HTML for `/hire` without JavaScript: only this service's own paths are links. */
export function recentNoscript(list: readonly RecentHire[]): string {
  const rows = list
    .filter((entry) => isHireId(entry.id))
    .map((entry) => {
      const tree = entry.result?.tree;
      // `result.verifiedCalls` and `result.reservedCalls` count the whole hire (a nested hire's sub-worker calls included).
      const verified = `${escapeHtml(entry.result?.verifiedCalls)} verified call(s)${tree !== undefined && tree.subWorkerVerifiedCalls > 0 ? ` (${escapeHtml(tree.subWorkerVerifiedCalls)} by its sub-worker)` : ""}`;
      const result = entry.result === undefined ? escapeHtml(entry.state) : `<strong>${entry.result.badge === "VERIFIED" && entry.result.allCallsVerified ? "VERIFIED" : "FINISHED"}</strong> · ${verified}, ${escapeHtml(entry.result.matchedQuotes)} of ${escapeHtml(entry.result.claims)} quotes matched${entry.result.answerSigned ? ", answer signed by the name's key" : ""}`;
      return `<li><a href="/hire/${entry.id}">${escapeHtml(entry.name)}</a> · ${escapeHtml(entry.createdAt)} · ${result}</li>`;
    });
  return `<noscript><section class="panel"><h2>Recent live hires</h2>${rows.length === 0 ? "<p>No hire yet.</p>" : `<ul>${rows.join("")}</ul>`}</section></noscript>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------------------------------------------

/**
 * The sponsored requester of this host, from the environment (secrets are read here and passed to the requester code
 * only; nothing of them is returned or logged):
 *
 *   ENS_RPC_URL, ENS_UNIVERSAL_RESOLVER   the Sepolia ENS reads (design 8)
 *   HIRE_ROUTER_URL                       the witness Router as a remote requester reaches it (default: the witness origin)
 *   HIRE_ROUTER_PRINCIPAL, HIRE_ROUTER_TOKEN   the witness Router access of the sponsored requester
 *   HIRE_ROUTER_RECIPIENT                 the witness Router's inbound recipient (EIP-55): an offer paying anyone else is
 *                                         refused before the key is read, and the witness must describe itself with it
 *   HIRE_PAYER_PRIVATE_KEY                the sponsored requester's Base Sepolia funding key (team test funds)
 *   SUBETHA_ZKTLS_DELIVERY_BIN / _LAB_DIR, SUBETHA_ZKTLS_SRS_DAT   the requester-side lab binary (D2-A)
 */
export async function hireDeskFromEnv(env: Env, config: HireConfig, live: { readonly dataDir: string; readonly guard: OutputGuard; readonly gate: HireGate; readonly log: (line: string) => void }): Promise<HireDesk> {
  const { ensResolutionFromEnv } = await import("../../agents/requester/src/hire-ens.js");
  const { routerFromAccess } = await import("../../agents/requester/src/router.js");
  const { WitnessTransport } = await import("../../agents/requester/src/transport-witness.js");
  const { labFromEnv } = await import("../../packages/runtime/src/lab.js");
  const { fetchWitnessDescription, providersOfCatalogue } = await import("../../packages/toolkit/src/witness-client.js");
  const { isChecksumAddress } = await import("../../packages/protocol/src/index.js");
  const ens = ensResolutionFromEnv(env);
  if (!ens.ok) throw new ConfigError("HIRE_ENABLED=1 needs ENS_RPC_URL (https) for the Sepolia ENS reads");
  const principalId = value(env, "HIRE_ROUTER_PRINCIPAL");
  const token = value(env, "HIRE_ROUTER_TOKEN");
  if (principalId === undefined || token === undefined) throw new ConfigError("HIRE_ENABLED=1 needs HIRE_ROUTER_PRINCIPAL and HIRE_ROUTER_TOKEN");
  const routerUrl = value(env, "HIRE_ROUTER_URL") ?? config.witnessOrigin;
  if (!/^https:\/\/[A-Za-z0-9.-]{1,253}(\/[A-Za-z0-9._~\/-]{0,100})?$/.test(routerUrl)) throw new ConfigError("HIRE_ROUTER_URL must be an https URL");
  const recipient = value(env, "HIRE_ROUTER_RECIPIENT");
  if (!isChecksumAddress(recipient)) throw new ConfigError("HIRE_ROUTER_RECIPIENT must be the witness Router's inbound recipient (EIP-55)");
  if (!/^0x[0-9a-fA-F]{64}$/.test(value(env, "HIRE_PAYER_PRIVATE_KEY") ?? "")) throw new ConfigError("HIRE_PAYER_PRIVATE_KEY must be a 32-byte hex key");
  const lab = labFromEnv(env);
  if (!lab.ok) throw new ConfigError("HIRE_ENABLED=1 needs the requester-side lab binary (SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR, and SUBETHA_ZKTLS_SRS_DAT)");
  // The key is read from the environment at signing time only, and only for an offer that pays the trusted recipient.
  const router = routerFromAccess({ baseUrl: routerUrl, principalId, token }, () => value(env, "HIRE_PAYER_PRIVATE_KEY"), { payTo: recipient, network: NETWORK, asset: USDC });
  const signText = (text: string): Promise<string> => router.signPersonal!(text);
  let cached: { readonly at: number; readonly outcome: CatalogueOutcome } | undefined;
  // One refresh at a time: concurrent readers share the fetch in flight (no stampede on the witness).
  let refreshing: Promise<CatalogueOutcome> | undefined;
  const refresh = async (): Promise<CatalogueOutcome> => {
    const described = await fetchWitnessDescription(config.witnessOrigin);
    let outcome: CatalogueOutcome;
    if (!described.ok) outcome = { ok: false, reason: described.reason };
    else if (described.value.routerRecipient !== recipient) outcome = { ok: false, reason: "witness_recipient_mismatch" };
    else {
      const providers = providersOfCatalogue(described.value, config.perCallMaxAtomic);
      outcome = providers.ok ? { ok: true, version: described.value.catalogue.version, providers: providers.providers } : { ok: false, reason: providers.reason };
    }
    cached = { at: Date.now(), outcome };
    return outcome;
  };
  const catalogue = (): Promise<CatalogueOutcome> => {
    if (cached !== undefined && Date.now() - cached.at < (cached.outcome.ok ? 60_000 : 10_000)) return Promise.resolve(cached.outcome);
    refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
  // The agent directory (optional): HIRE_DIRECTORY_PARENT, HIRE_DIRECTORY_FROM_BLOCK, ENS_ROOT_REGISTRY.
  const directoryConfig = directoryConfigOf(env);
  const directory =
    directoryConfig === undefined
      ? undefined
      : new HireDirectory({ config: directoryConfig, chain: directoryChainFromEnv(env), resolve: ens.resolve, sponsoredNames: config.sponsoredNames, operatedNames: config.operatedNames, text: { untrustedText, ensLinks } });
  // R1's and R2's code through one adapter, loaded whether or not the nested option is on: its read-only verdict over
  // a root home is what the nested hires already published are judged by, also after the option is switched off.
  // STARTING a nested hire still needs `config.delegated` (`start` answers delegated_off without it).
  const delegatedRequester = await loadDelegatedRequester(live.log);
  return new HireDesk({
    config,
    ...(delegatedRequester === undefined ? {} : { delegatedRequester }),
    dataDir: live.dataDir,
    gate: live.gate,
    resolve: ens.resolve,
    ...(directory === undefined ? {} : { directory }),
    catalogue,
    requester: { router, lab: lab.lab, transportFor: (home) => new WitnessTransport({ home, witnessOrigin: config.witnessOrigin, access: { principalId, token }, signText }) },
    guard: live.guard,
    log: live.log,
  });
}

/**
 * The root worker's whole answer for the delegated verdict: `worker-answer.json` only. R1 writes the FULL answer (own
 * claims and those citing a sub-worker's call) there in delegated mode, and it is the one file the hire view
 * (`partView`), the task verdict and the delegated audit read, so the page, the verdict and the audit judge the same
 * claims. R1's `delegated-answer.json` copy is never read here: a missing or malformed `worker-answer.json` means no
 * answer (`parseDelegatedAgentAnswer` refuses it and no claim is shown as backed).
 */
export function delegatedAnswerOf(rootHome: string): unknown {
  return readJson(path.join(rootHome, "worker-answer.json"), 64 * 1024);
}

/**
 * The production `DelegatedRequester`: R1's nested hire (`rootTermsOf`, `BudgetTree.open`, `ensHireSeam` +
 * `childPortsOf`, `hireEns` with `delegation`) and R2's `decideDelegatedTaskVerdict` over the root home.
 */
export function productionDelegatedRequester(): DelegatedRequester {
  return {
    run: async (input) => {
      const { transport: _transport, ...seamDeps } = input.deps;
      const seam = ensHireSeam({ ...seamDeps, transportFor: input.transportFor, requester: input.requester, ...(input.options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.options.idleTimeoutMs }) });
      const delegation: HireDelegation = {
        terms: rootTermsOf(input.mandate, { maxChildren: input.maxChildren, childNames: input.childNames }),
        tree: BudgetTree.open(input.options.home, input.deps.now ?? Date.now),
        allowedNames: input.childNames,
        children: childPortsOf(seam, input.trust),
      };
      return hireEns(input.deps, { ...input.options, delegation });
    },
    verdict: (rootHome) => {
      const mandate = loadMandate(rootHome);
      if (mandate === undefined) return undefined;
      const ledger = readLedger(path.join(rootHome, "ledger.jsonl"));
      const parsed = parseDelegatedAgentAnswer(delegatedAnswerOf(rootHome));
      return decideDelegatedTaskVerdict({ mandate, ledger, calls: recordedCalls(rootHome, ledger), ...(parsed.ok ? { answer: parsed.value } : {}), witness: { ensWorker: true, commonOperator: true }, rootHome });
    },
  };
}

/**
 * Kept as the start-up seam of `hireDeskFromEnv`: R1's and R2's code is now part of this build (static imports), so
 * this always returns the production adapter.
 */
export async function loadDelegatedRequester(_log: (line: string) => void = () => undefined): Promise<DelegatedRequester | undefined> {
  return productionDelegatedRequester();
}

/** The local labelled no-call worker: the hired worker's answer and claims, with no call, judged by the same rules. */
function localContrast(mainHome: string): Record<string, unknown> {
  const base = { kind: "local", label: LOCAL_NOCALL_LABEL };
  const answerRaw = readJson(path.join(mainHome, "worker-answer.json"), 64 * 1024);
  const mandateRaw = readJson(path.join(mainHome, "mandate.json"), 64 * 1024);
  if (!isRecord(answerRaw) || answerRaw["version"] !== AGENT_ANSWER_VERSION || !isRecord(mandateRaw) || !Array.isArray(answerRaw["claims"]) || typeof answerRaw["answer"] !== "string") {
    return { ...base, available: false, detail: "The hired worker handed in no answer, so there is nothing to copy." };
  }
  try {
    const mandate = mandateRaw as unknown as Mandate;
    const verdict = decideTaskVerdict({ mandate, ledger: [], calls: [], answer: answerRaw as never });
    return {
      ...base,
      available: true,
      answer: { present: true, untrusted: true, text: untrustedText(answerRaw["answer"], 4000, true), signature: { valid: false, reason: "no_signature_local_worker" } },
      calls: [],
      claims: verdict.claims.slice(0, 20).map((claim) => ({ text: untrustedText(claim.text, 500), callNumber: claim.callNumber, quote: untrustedText(claim.quote, 200), status: claim.status, matched: claim.status === "backed" })),
      summary: { reservedCalls: verdict.summary.paidCalls, paidCalls: 0, verifiedCalls: verdict.summary.verifiedCalls, claims: verdict.summary.claims, matchedQuotes: verdict.summary.backedClaims, quotes: verdict.summary.quotes, uncheckedSentences: verdict.summary.uncheckedSentences },
      spending: { fromRequesterLedger: true, committedAtomic: "0", reservedCalls: 0, routerConfirmedPaidCalls: 0, note: "This worker asked for no call: nothing was reserved or paid for it." },
    };
  } catch {
    return { ...base, available: false, detail: "The contrast could not be computed." };
  }
}

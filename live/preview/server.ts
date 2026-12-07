/**
 * SubEtha Proof of Call: the public preview front.
 *
 * One page and a small JSON API that let a visitor with a browser start ONE fixed, real testnet run of the
 * worker-executor flow (the requester service hires the configured worker, paying test zUSDC) and see a filtered
 * outcome. It talks to the running requester service (`poc serve`) over that service's local socket, the same channel
 * `poc serve submit|status|result` uses: nothing is spawned and no shell is involved.
 *
 * - Every parameter of a run comes from the server configuration (environment at start). A request carries nothing
 *   that reaches the requester: its body, query and headers are only checked, never read into a run.
 * - Limits are enforced here: one run at a time, per visitor (hour, day), global (hour, day) and a lifetime cap. The
 *   counters and the recent runs live in one JSON state file, created once by `init`, written atomically and checked
 *   in full on load, so a restart never resets them and a missing or malformed file stops the preview.
 * - The preview is busy while the requester may still be working: an admission is recorded (with its own deadline)
 *   before the requester is asked, and an admission whose answer was lost stays busy until that deadline. A failed
 *   write of the state file stops new admissions until a restart; it never ends a run in progress.
 * - What is stored and answered is rebuilt field by field, each value checked against the shape it must have (an
 *   address, a transaction link, a reason code...). Persisted runs go through the same rebuild before they are
 *   answered. The worker's answer is shown only when it passes a strict character whitelist.
 * - It listens on loopback only and is meant to sit behind a TLS reverse proxy.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { connectDaemon } from "../../packages/toolkit/src/serve-client.js";

// ---------------------------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------------------------

/** The one run this preview can start. Frozen; nothing of a request is ever merged into it. */
export interface FixedRun {
  readonly name: string;
  readonly task: string;
  readonly allowedApis: readonly string[];
  readonly perCallMax: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly expiresInMinutes: number;
}

export interface Limits {
  readonly perIpHour: number;
  readonly perIpDay: number;
  readonly globalHour: number;
  readonly globalDay: number;
  readonly lifetime: number;
}

export interface PreviewConfig {
  readonly host: string;
  readonly port: number;
  readonly stateDir: string;
  /** The requester service's data directory (its socket is there). Never shown. */
  readonly pocDataDir: string;
  readonly trustProxy: boolean;
  /** The exact https origin visitors use. Required unless `dev`. */
  readonly publicOrigin?: string;
  /** PREVIEW_DEV=1: without a public origin, a start must come from exactly `http://<Host>`. Shown on the page. */
  readonly dev: boolean;
  readonly fixed: FixedRun;
  readonly limits: Limits;
  /** Shown as a fallback link when a call's transactions are not in the requester's records. */
  readonly payerAddress?: string;
  /** A link to the main public demo, shown on the page (optional). */
  readonly mainDemoUrl?: string;
}

export class PreviewConfigError extends Error {}

export const ASSET_LABEL = "test zUSDC";
const ENS_NAME = /^(?=.{3,255}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+eth$/;
const API_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** True only for a literal loopback IP address (127.0.0.0/8 or ::1). Names, even `localhost`, are refused. */
export function isLoopbackHost(host: string): boolean {
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) === 6) return host === "::1" || host === "0:0:0:0:0:0:0:1";
  return false;
}

export function assertLoopbackHost(host: string): void {
  if (!isLoopbackHost(host)) throw new PreviewConfigError("PREVIEW_HOST must be a loopback address (127.0.0.1 or ::1): this preview is meant to sit behind a TLS reverse proxy on the same host");
}

/** An exact serialized https origin: scheme, host and optional port, no credentials, path, query or fragment. */
export function isExactHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.origin === value;
  } catch {
    return false;
  }
}

function intOf(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]{1,9}$/.test(raw.trim())) throw new PreviewConfigError(`${name} must be a whole number`);
  const value = Number(raw.trim());
  if (value < min || value > max) throw new PreviewConfigError(`${name} must be between ${min} and ${max}`);
  return value;
}

/** Hard ceilings on what configuration may set, whatever the environment says. */
export const CEILINGS = Object.freeze({ perCallMax: 100_000n, maxCalls: 3, expiresInMinutes: 60, lifetime: 1000 });

export function configFromEnv(env: Readonly<Record<string, string | undefined>>): PreviewConfig {
  const host = env["PREVIEW_HOST"]?.trim() || "127.0.0.1";
  assertLoopbackHost(host);
  const stateDir = env["PREVIEW_STATE_DIR"]?.trim();
  if (!stateDir) throw new PreviewConfigError("PREVIEW_STATE_DIR is required (a private directory for the counters and the recent runs)");
  const pocDataDir = env["PREVIEW_POC_DATA_DIR"]?.trim();
  if (!pocDataDir) throw new PreviewConfigError("PREVIEW_POC_DATA_DIR is required (the data directory of the running requester service)");
  const name = env["PREVIEW_WORKER_NAME"]?.trim() || "worker-local.subetha-agents.eth";
  if (!ENS_NAME.test(name)) throw new PreviewConfigError("PREVIEW_WORKER_NAME must be a lower-case .eth name");
  const task = env["PREVIEW_TASK_TEXT"]?.trim() || "Report the current ETH perpetual mark price and its 24h change, using the eth-snapshot API once.";
  if (task.length > 400 || !/^[A-Za-z0-9 .,;:=()\-_%'?]+$/.test(task)) throw new PreviewConfigError("PREVIEW_TASK_TEXT must be one plain line of at most 400 characters (letters, digits, spaces and . , ; : = ( ) - _ % ' ?)");
  const api = env["PREVIEW_API_ID"]?.trim() || "eth-snapshot";
  if (!API_ID.test(api)) throw new PreviewConfigError("PREVIEW_API_ID must be one API id such as eth-snapshot");
  const perCall = BigInt(intOf(env, "PREVIEW_PER_CALL", 11_000, 1, Number(CEILINGS.perCallMax)));
  const maxCalls = intOf(env, "PREVIEW_MAX_CALLS", 1, 1, CEILINGS.maxCalls);
  const total = BigInt(intOf(env, "PREVIEW_TOTAL", Number(perCall) * maxCalls, 1, Number(CEILINGS.perCallMax) * CEILINGS.maxCalls));
  if (total > perCall * BigInt(maxCalls)) throw new PreviewConfigError("PREVIEW_TOTAL must not exceed PREVIEW_PER_CALL x PREVIEW_MAX_CALLS");
  const expiresInMinutes = intOf(env, "PREVIEW_EXPIRES_MIN", 20, 5, CEILINGS.expiresInMinutes);
  const dev = env["PREVIEW_DEV"] === "1";
  const publicOrigin = env["PREVIEW_PUBLIC_ORIGIN"]?.trim();
  if (publicOrigin && !isExactHttpsOrigin(publicOrigin)) throw new PreviewConfigError("PREVIEW_PUBLIC_ORIGIN must be an exact https origin such as https://preview.example.org (no path, credentials or trailing slash)");
  if (!publicOrigin && !dev) throw new PreviewConfigError("PREVIEW_PUBLIC_ORIGIN is required (the exact https origin visitors use); only PREVIEW_DEV=1 runs without it");
  const payerAddress = env["PREVIEW_PAYER_ADDRESS"]?.trim();
  if (payerAddress && !ADDRESS.test(payerAddress)) throw new PreviewConfigError("PREVIEW_PAYER_ADDRESS must be a 0x address");
  const mainDemoUrl = env["PREVIEW_MAIN_DEMO_URL"]?.trim();
  if (mainDemoUrl && !/^https:\/\/[a-z0-9.-]{1,253}(?:\/[A-Za-z0-9._~\/-]{0,200})?$/.test(mainDemoUrl)) throw new PreviewConfigError("PREVIEW_MAIN_DEMO_URL must be a plain https URL");
  return Object.freeze({
    host,
    port: intOf(env, "PREVIEW_PORT", 8790, 1, 65535),
    stateDir,
    pocDataDir,
    trustProxy: env["PREVIEW_TRUST_PROXY"] === "1",
    ...(publicOrigin ? { publicOrigin } : {}),
    dev,
    fixed: Object.freeze({ name, task, allowedApis: Object.freeze([api]), perCallMax: perCall.toString(), totalMax: total.toString(), maxCalls, expiresInMinutes }),
    limits: Object.freeze({
      perIpHour: intOf(env, "PREVIEW_LIMIT_IP_HOUR", 2, 1, 100),
      perIpDay: intOf(env, "PREVIEW_LIMIT_IP_DAY", 4, 1, 1000),
      globalHour: intOf(env, "PREVIEW_LIMIT_GLOBAL_HOUR", 8, 1, 1000),
      globalDay: intOf(env, "PREVIEW_LIMIT_GLOBAL_DAY", 40, 1, 10_000),
      lifetime: intOf(env, "PREVIEW_LIFETIME_CAP", 60, 1, CEILINGS.lifetime),
    }),
    ...(payerAddress ? { payerAddress } : {}),
    ...(mainDemoUrl ? { mainDemoUrl } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The requester seam
// ---------------------------------------------------------------------------------------------------------------

/**
 * `answer_lost`: the request was sent but no answer arrived (timeout, disconnect). The requester may have acted on it.
 * `requester_service_unreachable`: nothing was sent. Any other error is the requester's own answer.
 */
export type PortResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

export interface SubmitArgs {
  readonly name: string;
  readonly task: string;
  readonly allowedApis: readonly string[];
  readonly perCallMax: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly expiresInMinutes: number;
}

/** What the preview asks of the requester service. Tests inject a double; production uses the local socket. */
export interface RequesterPort {
  ping(): Promise<boolean>;
  /** `notAfterMs`: the requester creates nothing once this absolute time has passed (`submission_stale`). */
  submit(args: SubmitArgs, notAfterMs: number): Promise<PortResult>;
  status(taskId: string, waitSeconds: number): Promise<PortResult>;
  result(taskId: string): Promise<PortResult>;
  audit(taskId: string): Promise<PortResult>;
}

/** The requester service's own local socket (`poc serve`): one short connection per request. */
export function socketPort(pocDataDir: string): RequesterPort {
  const ask = async (op: string, args: Record<string, unknown>): Promise<PortResult> => {
    const client = await connectDaemon(pocDataDir).catch(() => undefined);
    if (client === undefined) return { ok: false, error: "requester_service_unreachable" };
    try {
      const result = await client.request(op, args);
      return result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error };
    } catch {
      // Sent, but no answer: the requester may have acted on it.
      return { ok: false, error: "answer_lost" };
    } finally {
      client.close();
    }
  };
  return {
    async ping() {
      const client = await connectDaemon(pocDataDir).catch(() => undefined);
      client?.close();
      return client !== undefined;
    },
    submit: (args, notAfterMs) => ask("submit", { ...args, allowedApis: [...args.allowedApis], notAfterMs }),
    status: (taskId, waitSeconds) => ask("task_status", { taskId, waitSeconds }),
    result: (taskId) => ask("get_result", { taskId }),
    audit: (taskId) => ask("audit_task", { taskId }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Filtering: every value shown is rebuilt and checked against the shape it must have
// ---------------------------------------------------------------------------------------------------------------

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const TASK_ID = /^task-[a-z0-9-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGITS = /^[0-9]{1,30}$/;
const TX_LINK = /^https:\/\/sepolia\.basescan\.org\/tx\/(0x[0-9a-fA-F]{64})$/;
const ADDRESS_LINK = /^https:\/\/sepolia\.basescan\.org\/address\/(0x[0-9a-fA-F]{40})$/;
const API_LINE = /^(GET|POST) https:\/\/[a-z0-9.-]{1,253}\/[A-Za-z0-9._~/-]{0,200}$/;
const EXPLORER = "https://sepolia.basescan.org";
const ENS_APP = "https://sepolia.app.ens.domains";
export const ANSWER_WITHHELD = "answer withheld by the preview's filter";
export const TX_NOTE = "Not every transaction of this call is in the requester's records; the payment id and the payer's address are shown instead.";

/** Patterns that must never appear in an answer (tx hashes and block hashes are fine; paths and credentials are not). */
export function finalGuardHits(text: string): boolean {
  return [/\/(?:Users|home|private|var|tmp|root|Volumes)\//, /\bbearer\b/i, /authori[sz]ation/i, /token/i, /secret/i, /principal/i, /payment_header/i, /-----BEGIN/, /\.poc-live/, /serve\.sock/, /node:internal/, /reportFile/].some((pattern) => pattern.test(text));
}

/**
 * The worker's answer is shown only when it is at most 300 characters of letters, digits, spaces and
 * `. , ; : = ( ) - _ %`, with no unbroken run of 24 or more letters and digits. Anything else is withheld.
 */
export function answerShown(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.length > 300) return undefined;
  if (!/^[A-Za-z0-9 .,;:=()\-_%]+$/.test(trimmed)) return undefined;
  if (/[A-Za-z0-9]{24,}/.test(trimmed)) return undefined;
  // Text that passes the characters but trips the last output check is withheld as this one field, never stored.
  if (finalGuardHits(trimmed)) return undefined;
  return trimmed;
}

/**
 * Requester answers to `submit` that prove no task was queued (packages/toolkit/src/serve.ts `answer`, and
 * agents/requester-mcp/src/core.ts `createMandate` and `hireEns`, every refusal returned before the task is queued),
 * plus `requester_service_unreachable` (nothing was sent). Anything else, including `withheld` (the core's output
 * guard runs after the task is queued), `requester_error`, `daemon_answer_invalid`, `answer_lost` and every code not
 * listed (for example an ENS resolution reason), leaves the run uncertain.
 */
export const PRE_ADMISSION_REFUSALS: ReadonlySet<string> = new Set([
  // the preview's own seam: the connection was never made
  "requester_service_unreachable",
  // serve.ts answer(): the readiness gate, a stopping service, the notAfterMs check
  "witness_description_unavailable",
  "stopping",
  "submission_stale",
  "bad_not_after",
  // core.createMandate
  "bad_mandate",
  "unknown_provider",
  "over_ceiling",
  // core.hireEns before the task is queued (#hiringOff, #hireMode, #roomFor and its own checks)
  "worker_cleanup_failed",
  "hiring_disabled",
  "budget_unavailable",
  "unknown_mandate",
  "bad_mode",
  "mode_not_allowed",
  "mode_unavailable",
  "delegation_not_configured",
  "bad_delegation",
  "hire_not_allowed",
  "bad_worker",
  "bad_task",
  "mandate_expired",
  "ens_worker_not_available",
  "busy",
  "task_not_created",
]);

const rec = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** A value of the expected shape that also carries nothing the last output check refuses; else undefined. */
const match = (value: unknown, pattern: RegExp): string | undefined => (typeof value === "string" && pattern.test(value) && !finalGuardHits(value) ? value : undefined);
const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);
const int = (value: unknown, max = 1_000_000): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined);
type Compact<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };
/** Drops the keys whose value is undefined (the shown shapes have optional fields, never undefined ones). */
function compact<T extends Record<string, unknown>>(value: T): Compact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Compact<T>;
}

/** Base units with 6 decimals (USDC and zUSDC) as a decimal string. */
export function units6(atomic: string): string {
  const value = BigInt(atomic);
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}

function txLink(value: unknown): string | undefined {
  const hash = typeof value === "string" ? TX_LINK.exec(value)?.[1] : undefined;
  return hash === undefined ? undefined : `${EXPLORER}/tx/${hash}`;
}

function addressLink(value: unknown): string | undefined {
  const address = typeof value === "string" ? ADDRESS_LINK.exec(value)?.[1] : undefined;
  return address === undefined ? undefined : `${EXPLORER}/address/${address}`;
}

export interface PublicEvent {
  readonly type: string;
  readonly signatureValid?: boolean;
  readonly seq?: number;
  readonly apiId?: string;
  readonly callNumber?: number;
  readonly verified?: boolean;
  readonly outcome?: string;
  readonly why?: string;
}

/** The events of a status answer (or of a persisted run, `{ events }`), rebuilt field by field. */
export function filterEvents(status: unknown): PublicEvent[] {
  return arr(rec(status)["events"])
    .slice(0, 40)
    .map((raw): PublicEvent | undefined => {
      const event = rec(raw);
      const type = match(event["type"], CODE);
      if (type === undefined) return undefined;
      return compact({ type, signatureValid: bool(event["signatureValid"]), seq: int(event["seq"], 1000), apiId: match(event["apiId"], API_ID), callNumber: int(event["callNumber"], 1000), verified: bool(event["verified"]), outcome: match(event["outcome"], CODE), why: match(event["why"], CODE) });
    })
    .filter((event): event is PublicEvent => event !== undefined);
}

export interface PublicCall {
  readonly callNumber?: number;
  readonly api?: string;
  readonly verdict?: string;
  readonly reason?: string;
  readonly amountAtomic?: string;
  readonly amount?: string;
  readonly asset: string;
  readonly paymentId?: string;
  readonly inboundTx?: string;
  readonly upstreamTx?: string;
  readonly txNote?: string;
  readonly payerLink?: string;
}

export interface PublicAudit {
  readonly disagreements?: number;
  readonly hire: { readonly acceptanceValid?: boolean; readonly answerSignatureValid?: boolean };
  readonly calls: readonly { readonly callNumber?: number; readonly verified?: boolean; readonly proofVerifiedByBinary?: boolean; readonly attribution: { readonly attributed?: boolean; readonly grant?: boolean; readonly sessionRecord?: boolean; readonly statement?: boolean }; readonly disagreements?: number }[];
}

export interface PublicOutcome {
  readonly taskId?: string;
  readonly taskState?: string;
  readonly endedBecause?: string;
  readonly failure?: string;
  readonly worker: { readonly ensName?: string; readonly address?: string; readonly resolvedAtBlock?: string; readonly ensLink?: string; readonly addressLink?: string };
  readonly signatures: { readonly acceptance?: string; readonly answer?: string };
  readonly calls: readonly PublicCall[];
  readonly claims: { readonly total?: number; readonly backed?: number; readonly quotes?: string };
  readonly answer: { readonly text?: string; readonly withheld: boolean };
  readonly spent?: { readonly amountAtomic: string; readonly amount: string; readonly asset: string };
  readonly audit?: PublicAudit;
}

/** The public audit shape, rebuilt from an object of that shape. */
function publicAudit(value: unknown): PublicAudit {
  const view = rec(value);
  const hire = rec(view["hire"]);
  return {
    ...compact({ disagreements: int(view["disagreements"]) }),
    hire: compact({ acceptanceValid: bool(hire["acceptanceValid"]), answerSignatureValid: bool(hire["answerSignatureValid"]) }),
    calls: arr(view["calls"])
      .slice(0, 10)
      .map((raw) => {
        const call = rec(raw);
        const attribution = rec(call["attribution"]);
        return {
          ...compact({ callNumber: int(call["callNumber"], 1000), verified: bool(call["verified"]), proofVerifiedByBinary: bool(call["proofVerifiedByBinary"]), disagreements: int(call["disagreements"], 1000) }),
          attribution: compact({ attributed: bool(attribution["attributed"]), grant: bool(attribution["grant"]), sessionRecord: bool(attribution["sessionRecord"]), statement: bool(attribution["statement"]) }),
        };
      }),
  };
}

function publicCall(raw: unknown): PublicCall {
  const call = rec(raw);
  const amountAtomic = match(call["amountAtomic"], DIGITS);
  const inboundTx = txLink(call["inboundTx"]);
  const upstreamTx = txLink(call["upstreamTx"]);
  const missing = inboundTx === undefined || upstreamTx === undefined;
  return compact({
    callNumber: int(call["callNumber"], 1000),
    api: match(call["api"], API_LINE),
    verdict: match(call["verdict"], CODE),
    reason: match(call["reason"], CODE),
    amountAtomic,
    amount: amountAtomic === undefined ? undefined : units6(amountAtomic),
    asset: ASSET_LABEL,
    paymentId: match(call["paymentId"], UUID),
    inboundTx,
    upstreamTx,
    txNote: missing ? TX_NOTE : undefined,
    payerLink: missing ? addressLink(call["payerLink"]) : undefined,
  });
}

/**
 * The public outcome, rebuilt from an object of the public shape: used for fresh outcomes and for every persisted one
 * before it is answered. Unknown fields are dropped; links are rebuilt from the hash or address they carry.
 */
export function publicOutcome(value: unknown): PublicOutcome {
  const view = rec(value);
  const worker = rec(view["worker"]);
  const signatures = rec(view["signatures"]);
  const claims = rec(view["claims"]);
  const answer = rec(view["answer"]);
  const spent = rec(view["spent"]);
  const ensName = match(worker["ensName"], ENS_NAME);
  const address = match(worker["address"], ADDRESS);
  const text = answerShown(answer["text"]);
  const amountAtomic = match(spent["amountAtomic"], DIGITS);
  return {
    ...compact({ taskId: match(view["taskId"], TASK_ID), taskState: match(view["taskState"], CODE), endedBecause: match(view["endedBecause"], CODE), failure: match(view["failure"], CODE) }),
    worker: compact({ ensName, address, resolvedAtBlock: match(worker["resolvedAtBlock"], DIGITS), ensLink: ensName === undefined ? undefined : `${ENS_APP}/${ensName}`, addressLink: address === undefined ? undefined : `${EXPLORER}/address/${address}` }),
    signatures: compact({ acceptance: match(signatures["acceptance"], CODE), answer: match(signatures["answer"], CODE) }),
    calls: arr(view["calls"]).slice(0, 10).map(publicCall),
    claims: compact({ total: int(claims["total"]), backed: int(claims["backed"]), quotes: match(claims["quotes"], CODE) }),
    answer: compact({ text, withheld: text === undefined && (answer["withheld"] === true || (typeof answer["text"] === "string" && answer["text"].trim() !== "")) }),
    ...(amountAtomic === undefined ? {} : { spent: { amountAtomic, amount: units6(amountAtomic), asset: ASSET_LABEL } }),
    ...(view["audit"] === undefined ? {} : { audit: publicAudit(view["audit"]) }),
  };
}

/** The requester's `audit_task` answer in the public audit shape. */
export function filterAudit(audit: unknown): PublicAudit | undefined {
  const view = rec(audit);
  if (Object.keys(view).length === 0) return undefined;
  const hire = rec(view["hire"]);
  return publicAudit({
    disagreements: view["disagreements"],
    hire: { acceptanceValid: hire["acceptanceValid"], answerSignatureValid: hire["answerSignatureValid"] },
    calls: arr(view["calls"]).map((raw) => {
      const call = rec(raw);
      return { callNumber: call["callNumber"], verified: call["derivedVerified"], proofVerifiedByBinary: rec(call["checks"])["proofVerifiedByBinary"], disagreements: Array.isArray(call["disagreements"]) ? call["disagreements"].length : undefined, attribution: call["attribution"] };
    }),
  });
}

/** The requester's `get_result` (and `audit_task`) answers as the public outcome. */
export function filterOutcome(result: unknown, audit: unknown, config: Pick<PreviewConfig, "payerAddress">): PublicOutcome {
  const view = rec(result);
  const hire = rec(view["hire"]);
  const snapshot = rec(hire["ensSnapshot"]);
  const signatures = rec(hire["signatureChecks"]);
  const summary = rec(view["summary"]);
  const answer = rec(view["answerFromWorker"]);
  const filtered = filterAudit(audit);
  return publicOutcome({
    taskId: view["taskId"],
    taskState: view["state"],
    endedBecause: view["endedBecause"],
    failure: view["failure"],
    worker: { ensName: snapshot["ensName"], address: snapshot["address"], resolvedAtBlock: snapshot["blockNumber"] },
    signatures: { acceptance: signatures["acceptance"], answer: signatures["answer"] },
    calls: arr(view["reservedCalls"]).map((raw) => {
      const call = rec(raw);
      return { callNumber: call["callNumber"], api: call["api"], verdict: call["zkTlsVerdict"], reason: call["reason"], amountAtomic: call["totalAtomic"], paymentId: call["paymentId"], inboundTx: call["requesterToRouterTx"], upstreamTx: call["routerToApiTx"], payerLink: config.payerAddress === undefined ? undefined : `${EXPLORER}/address/${config.payerAddress}` };
    }),
    claims: { total: summary["claims"], backed: summary["backedClaims"], quotes: summary["quotes"] },
    answer: { text: answer["text"] },
    spent: { amountAtomic: rec(view["spent"])["consumedAtomic"] },
    ...(filtered === undefined ? {} : { audit: filtered }),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// IP canonicalization
// ---------------------------------------------------------------------------------------------------------------

/** The eight 16-bit groups of an IPv6 address (dotted IPv4 tail and zone id handled), or undefined. */
function ipv6Words(address: string): number[] | undefined {
  if (isIP(address) !== 6) return undefined;
  let text = address.toLowerCase().replace(/%.*$/, "");
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const parts = tail.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
    text = `${text.slice(0, lastColon + 1)}${((parts[0]! << 8) | parts[1]!).toString(16)}:${((parts[2]! << 8) | parts[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 1 || halves[1] === "" ? [] : halves[1]!.split(":");
  const groups = halves.length === 2 ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  if (groups.length !== 8) return undefined;
  const words = groups.map((group) => Number.parseInt(group, 16));
  return words.some((word) => !Number.isInteger(word) || word < 0 || word > 0xffff) ? undefined : words;
}

/**
 * The key a visitor is counted under, from the parsed address: IPv4 as dotted decimal, IPv4-mapped IPv6 as its IPv4
 * address, other IPv6 per /64. Anything else is returned as it is (it is hashed before it is stored).
 */
export function limitKeyOf(address: string): string {
  if (isIP(address) === 4) return address.split(".").map((part) => String(Number(part))).join(".");
  const words = ipv6Words(address);
  if (words === undefined) return address;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) return [words[6]! >> 8, words[6]! & 0xff, words[7]! >> 8, words[7]! & 0xff].join(".");
  return `${words.slice(0, 4).map((word) => word.toString(16)).join(":")}::/64`;
}

/**
 * The address a request is counted under: the socket's address, or, only when PREVIEW_TRUST_PROXY=1 and the
 * connection comes from loopback (the proxy), the LAST X-Forwarded-For entry (the one the proxy wrote).
 */
export function clientAddressOf(peer: string | undefined, forwarded: string | readonly string[] | undefined, trustProxy: boolean): string {
  const own = peer ?? "unknown";
  const ownKey = limitKeyOf(own);
  const loopback = ownKey === "::1" || ownKey.startsWith("127.") || own === "::1";
  if (!trustProxy || !loopback) return own;
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : ((forwarded as string | undefined) ?? "")).split(",").map((part) => part.trim()).filter((part) => part !== "").pop();
  return last !== undefined && isIP(last) !== 0 ? last : own;
}

// ---------------------------------------------------------------------------------------------------------------
// State: counters and recent runs, one JSON file created by `init`, written atomically, checked in full on load
// ---------------------------------------------------------------------------------------------------------------

export type RunState = "submitting" | "running" | "uncertain" | "finished" | "refused" | "timed_out" | "error";
const RUN_STATES: readonly RunState[] = ["submitting", "running", "uncertain", "finished", "refused", "timed_out", "error"];

export interface RunRecord {
  readonly id: string;
  taskId?: string;
  state: RunState;
  readonly startedAt: number;
  /** Absolute time (ms) sent with the submit: the requester creates no mandate after it. */
  readonly notAfter: number;
  /** notAfter + mandate lifetime + margin: no mandate of this run outlives it. Recorded at admission. */
  readonly deadline: number;
  endedAt?: number;
  taskState?: string;
  events: PublicEvent[];
  problem?: string;
  outcome?: PublicOutcome;
}

interface Start {
  readonly at: number;
  readonly who: string;
}

interface StateFile {
  readonly version: "subetha-preview-state-v1";
  readonly salt: string;
  /** The latest wall-clock time any process of this preview has seen (only ever raised). */
  lastSeenWall: number;
  lifetimeRuns: number;
  starts: Start[];
  runs: RunRecord[];
}

export const STATE_FILE = "preview-state.json";
const KEEP_RUNS = 100;
export const LIST_RUNS = 20;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RUN_ID = /^r[A-Za-z0-9_-]{22}$/;
const HEX32 = /^[0-9a-f]{32}$/;
/** Timestamps from 2020 to 2100. */
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1_577_836_800_000 && value <= 4_102_444_800_000;

export class PreviewStateError extends Error {}

/** Deep equality of JSON values, ignoring object key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((entry, index) => sameJson(entry, b[index]));
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const left = Object.keys(a);
    const right = Object.keys(b);
    return left.length === right.length && left.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  return a === b;
}

/** Checks the whole persisted state; throws on anything malformed (the file is never reset). */
export function validateState(value: unknown): StateFile {
  const fail = (what: string): never => {
    throw new PreviewStateError(`the preview state file is malformed (${what}); it was left as it is`);
  };
  const state = rec(value);
  if (state["version"] !== "subetha-preview-state-v1") fail("version");
  if (typeof state["salt"] !== "string" || !HEX32.test(state["salt"])) fail("salt");
  if (!isTime(state["lastSeenWall"])) fail("lastSeenWall");
  const lifetime = state["lifetimeRuns"];
  if (typeof lifetime !== "number" || !Number.isSafeInteger(lifetime) || lifetime < 0) fail("lifetimeRuns");
  if (!Array.isArray(state["starts"]) || !Array.isArray(state["runs"])) fail("lists");
  const starts = state["starts"] as unknown[];
  const runs = state["runs"] as unknown[];
  for (const raw of starts) {
    const start = rec(raw);
    if (!isTime(start["at"]) || typeof start["who"] !== "string" || !HEX32.test(start["who"]) || Object.keys(start).length !== 2) fail("starts");
  }
  if (runs.length > KEEP_RUNS) fail("too many runs");
  const ids = new Set<string>();
  let open = 0;
  for (const raw of runs) {
    const run = rec(raw);
    const known = new Set(["id", "taskId", "state", "startedAt", "notAfter", "deadline", "endedAt", "taskState", "events", "problem", "outcome"]);
    if (Object.keys(run).some((key) => !known.has(key))) fail("unknown run field");
    if (typeof run["id"] !== "string" || !RUN_ID.test(run["id"]) || ids.has(run["id"])) fail("run id");
    ids.add(run["id"] as string);
    if (run["taskId"] !== undefined && (typeof run["taskId"] !== "string" || !TASK_ID.test(run["taskId"]))) fail("task id");
    if (typeof run["state"] !== "string" || !RUN_STATES.includes(run["state"] as RunState)) fail("run state");
    if (!isTime(run["startedAt"]) || !isTime(run["notAfter"]) || !isTime(run["deadline"]) || (run["notAfter"] as number) < (run["startedAt"] as number) || (run["deadline"] as number) < (run["notAfter"] as number)) fail("run times");
    if (run["endedAt"] !== undefined && (!isTime(run["endedAt"]) || (run["endedAt"] as number) < (run["startedAt"] as number))) fail("run end");
    for (const key of ["taskState", "problem"]) if (run[key] !== undefined && (typeof run[key] !== "string" || !CODE.test(run[key] as string))) fail(key);
    // Deep: the persisted events and outcome must be exactly what the whitelist functions produce from them.
    if (!Array.isArray(run["events"]) || run["events"].length > 40 || !sameJson(run["events"], filterEvents({ events: run["events"] }))) fail("events");
    if (run["outcome"] !== undefined && (typeof run["outcome"] !== "object" || run["outcome"] === null || Array.isArray(run["outcome"]) || !sameJson(run["outcome"], publicOutcome(run["outcome"])))) fail("outcome");
    if (run["state"] === "running" && run["taskId"] === undefined) fail("running run without a task");
    if (run["state"] === "submitting" || run["state"] === "running") open += 1;
  }
  if (open > 1) fail("more than one open run");
  if (runs.length > (lifetime as number) || starts.length > (lifetime as number)) fail("counts below the recorded runs");
  return value as StateFile;
}

/** Writes `text` to `file` atomically: temp file, fsync, rename, fsync of the directory. The temp file is removed on failure. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Not created, or already renamed.
    }
    throw error;
  }
  const dir = openSync(path.dirname(file), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** Removes temp files a failed save may have left (only this file's own temp names). */
function removeStaleTemps(dir: string): void {
  for (const name of readdirSync(dir)) if (name.startsWith(`${STATE_FILE}.tmp-`)) unlinkSync(path.join(dir, name));
}

/** `init`: creates the state file of a new deployment. Refuses when one exists. */
export function initState(dir: string, now: number = Date.now()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, STATE_FILE);
  if (existsSync(file)) throw new PreviewStateError("a preview state file already exists here; init is only for a new deployment and never replaces it");
  removeStaleTemps(dir);
  const fresh: StateFile = { version: "subetha-preview-state-v1", salt: randomBytes(16).toString("hex"), lastSeenWall: now, lifetimeRuns: 0, starts: [], runs: [] };
  writeAtomic(file, `${JSON.stringify(fresh, null, 1)}\n`);
  return file;
}

export class StateStore {
  readonly file: string;
  readonly data: StateFile;

  /** Opens an existing state file. A missing one is an error: only `init` creates it. */
  constructor(dir: string) {
    this.file = path.join(dir, STATE_FILE);
    if (!existsSync(this.file)) throw new PreviewStateError("no preview state file in PREVIEW_STATE_DIR. For a new deployment run `init` once; if this deployment ran before, its state is missing: restore it (an older backup restores an older counter) rather than initializing");
    removeStaleTemps(dir);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new PreviewStateError("the preview state file is not readable JSON; it was left as it is");
    }
    this.data = validateState(parsed);
  }

  save(): void {
    this.data.runs = this.data.runs.slice(0, KEEP_RUNS);
    writeAtomic(this.file, `${JSON.stringify(this.data, null, 1)}\n`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The service: admission, one watcher at a time
// ---------------------------------------------------------------------------------------------------------------

/** How long after admission the requester may still create the mandate (sent as `notAfterMs`). */
export const SUBMIT_WINDOW_MS = 60_000;
/** Added after the mandate's lifetime: a call in flight at expiry is finished and verified. */
export const DEADLINE_MARGIN_MS = 120_000;
/** How far the wall clock may move against the monotonic clock before admissions stop (until a restart). */
export const CLOCK_DRIFT_LIMIT_MS = 30_000;

export type StartAnswer = { readonly ok: true; readonly run: PublicRun } | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string; readonly retryAfter?: number };

export interface PublicRun {
  readonly id: string;
  readonly taskId?: string;
  readonly state: RunState;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly elapsedSeconds: number;
  readonly taskState?: string;
  readonly events: readonly PublicEvent[];
  readonly problem?: string;
  readonly outcome?: PublicOutcome;
}

export interface ServiceOptions {
  readonly config: PreviewConfig;
  readonly port: RequesterPort;
  /** Wall clock (ms): timestamps, limit windows and persisted deadlines. */
  readonly now?: () => number;
  /** Monotonic clock (ms): waits inside this process. */
  readonly mono?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Seconds each status request waits for the task to end (the requester caps it at 50). The wait returns early only
   * when the task ends, so it is kept short: the page shows each step about when it happens, not all of them at the end.
   */
  readonly pollWaitSeconds?: number;
}

export class PreviewService {
  readonly config: PreviewConfig;
  readonly store: StateStore;
  readonly #port: RequesterPort;
  readonly #now: () => number;
  readonly #mono: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #pollWait: number;
  #active: string | undefined;
  /** Why new admissions stopped (until a restart): a failed state write, or a changed system clock. */
  #stopped: "state_unwritable" | "clock_changed" | undefined;
  /** Wall minus monotonic time at start; a later difference of more than CLOCK_DRIFT_LIMIT_MS means the clock moved. */
  readonly #offset: number;
  /** The highest wall-clock time this process has observed (written as `lastSeenWall`, never lowered). */
  #maxWall: number;
  #watching: Promise<void> = Promise.resolve();
  /** Monotonic deadlines of the runs that can still keep the preview busy: set at admission, or once at start. */
  readonly #monoDeadline = new Map<string, number>();

  constructor(options: ServiceOptions) {
    this.config = options.config;
    this.#port = options.port;
    this.#now = options.now ?? Date.now;
    this.#mono = options.mono ?? (() => performance.now());
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#pollWait = options.pollWaitSeconds ?? 1;
    this.store = new StateStore(options.config.stateDir);
    this.#offset = this.#now() - this.#mono();
    this.#maxWall = Math.max(this.store.data.lastSeenWall, this.#now());
    // The wall clock is behind a time an earlier process saw: the requester's wall-clock expiries may now lie further
    // ahead than the recorded deadlines say. No new admission in this process.
    if (this.store.data.lastSeenWall > this.#now() + CLOCK_DRIFT_LIMIT_MS) this.#stopped = "clock_changed";
    // An admission whose submit answer an earlier process never recorded: the requester may have taken it, so it
    // stays busy until its recorded deadline. A run with a known task is watched again.
    for (const run of this.store.data.runs) {
      if (run.state === "submitting") {
        run.state = "uncertain";
        run.problem = "preview_restarted_during_submit";
      }
    }
    // The persisted wall-clock deadlines are turned into monotonic ones once, here; waits in this process use those.
    const monoNow = this.#mono();
    const wallNow = this.#now();
    for (const run of this.store.data.runs) if (run.state === "uncertain" || run.state === "running") this.#monoDeadline.set(run.id, monoNow + Math.max(0, run.deadline - wallNow));
    const pending = this.store.data.runs.find((run) => run.state === "running");
    this.#persist();
    if (pending !== undefined) {
      this.#active = pending.id;
      this.#watching = this.#watch(pending);
    }
  }

  /** True while a run is watched, or an uncertain admission's deadline has not passed. */
  get busy(): boolean {
    this.#checkClock();
    return this.#active !== undefined || this.#uncertainUntil() > this.#mono();
  }

  /** New admissions are refused after a failed write of the state file or a clock change, until a restart. */
  get disabled(): boolean {
    this.#checkClock();
    return this.#stopped !== undefined;
  }

  /** Why admissions stopped, if they did. */
  get stoppedBecause(): "state_unwritable" | "clock_changed" | undefined {
    this.#checkClock();
    return this.#stopped;
  }

  /**
   * The requester's expiries use the wall clock; the preview's busy uses the monotonic clock. Once the two have moved
   * apart by more than CLOCK_DRIFT_LIMIT_MS, a busy period can end while a mandate is still spendable (or the other
   * way round), so new admissions stop until a restart.
   */
  #checkClock(): void {
    const wall = this.#now();
    // The highest wall time ever observed is kept, also from checks that save nothing.
    if (wall > this.#maxWall) this.#maxWall = wall;
    if (this.#stopped === "clock_changed") return;
    if (Math.abs(wall - this.#mono() - this.#offset) > CLOCK_DRIFT_LIMIT_MS) this.#stopped = "clock_changed";
  }

  get activeId(): string | undefined {
    return this.#active;
  }

  /** Resolves when the current watcher (if any) has ended. For tests and a graceful stop. */
  idle(): Promise<void> {
    return this.#watching;
  }

  /** The latest monotonic deadline of an uncertain run (or -Infinity). */
  #uncertainUntil(): number {
    return this.store.data.runs.filter((run) => run.state === "uncertain").reduce((max, run) => Math.max(max, this.#monoDeadline.get(run.id) ?? Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);
  }

  #persist(): void {
    try {
      this.#save();
    } catch {
      this.#stopped ??= "state_unwritable";
    }
  }

  /** Saves the state with the latest wall-clock time seen (never lowered). */
  #save(): void {
    this.#checkClock();
    this.store.data.lastSeenWall = Math.max(this.store.data.lastSeenWall, this.#maxWall);
    this.store.save();
  }

  whoKey(clientKey: string): string {
    return createHash("sha256").update(`${this.store.data.salt}:${clientKey}`).digest("hex").slice(0, 32);
  }

  /** The limit a new run from `who` would break, or undefined. Refusals are never counted. */
  refusal(who: string): Exclude<StartAnswer, { ok: true }> | undefined {
    const now = this.#now();
    const { limits } = this.config;
    this.#checkClock();
    if (this.#stopped === "clock_changed") return { ok: false, status: 503, error: "admissions_disabled", message: "The system clock of the preview changed, so it starts no more runs until it is restarted with a correct clock. Recorded runs are still shown." };
    if (this.#stopped !== undefined) return { ok: false, status: 503, error: "admissions_disabled", message: "The preview could not record its state, so it starts no more runs until it is restarted. Recorded runs are still shown." };
    if (this.busy) {
      const uncertain = this.#active === undefined;
      return { ok: false, status: 429, error: "busy", message: uncertain ? "An earlier run may still be in progress at the requester. Only one runs at a time: try again later." : "A run is in progress right now. Only one runs at a time: try again in a minute.", retryAfter: uncertain ? Math.max(1, Math.ceil((this.#uncertainUntil() - this.#mono()) / 1000)) : 60 };
    }
    if (this.store.data.lifetimeRuns >= limits.lifetime) return { ok: false, status: 429, error: "lifetime_cap_reached", message: `This preview has used all of its ${limits.lifetime} runs and starts no more. The recorded runs stay listed on this page (and at /api/runs).` };
    const starts = this.store.data.starts;
    const within = (window: number, mine: boolean): Start[] => starts.filter((start) => start.at > now - window && (!mine || start.who === who));
    const retry = (window: number, mine: boolean): number => Math.max(1, Math.ceil((within(window, mine).reduce((min, start) => Math.min(min, start.at), now) + window - now) / 1000));
    if (within(HOUR, false).length >= limits.globalHour) return { ok: false, status: 429, error: "global_hour_limit", message: `This preview runs at most ${limits.globalHour} times an hour in total. Try again later.`, retryAfter: retry(HOUR, false) };
    if (within(DAY, false).length >= limits.globalDay) return { ok: false, status: 429, error: "global_day_limit", message: `This preview runs at most ${limits.globalDay} times a day in total. Try again later.`, retryAfter: retry(DAY, false) };
    if (within(HOUR, true).length >= limits.perIpHour) return { ok: false, status: 429, error: "visitor_hour_limit", message: `Each visitor can start at most ${limits.perIpHour} runs an hour. Try again later.`, retryAfter: retry(HOUR, true) };
    if (within(DAY, true).length >= limits.perIpDay) return { ok: false, status: 429, error: "visitor_day_limit", message: `Each visitor can start at most ${limits.perIpDay} runs a day. Try again tomorrow.`, retryAfter: retry(DAY, true) };
    return undefined;
  }

  /** Starts the one fixed run. Takes nothing from the visitor except the key its limits are counted under. */
  async start(clientKey: string): Promise<StartAnswer> {
    const who = this.whoKey(clientKey);
    const early = this.refusal(who);
    if (early !== undefined) return early;
    if (!(await this.#port.ping())) return { ok: false, status: 503, error: "requester_unavailable", message: "The requester service of this preview is not reachable right now. Nothing was started or counted; try again later." };
    // Checked again after the wait, then taken synchronously: nothing can start in between.
    const refused = this.refusal(who);
    if (refused !== undefined) return refused;
    const now = this.#now();
    // The requester creates no mandate after notAfter, and a mandate lives expires-min from its creation: nothing of
    // this run can spend after the deadline.
    const notAfter = now + SUBMIT_WINDOW_MS;
    const window = SUBMIT_WINDOW_MS + this.config.fixed.expiresInMinutes * 60_000 + DEADLINE_MARGIN_MS;
    const run: RunRecord = { id: `r${randomBytes(16).toString("base64url").slice(0, 22)}`, state: "submitting", startedAt: now, notAfter, deadline: now + window, events: [] };
    this.store.data.lifetimeRuns += 1;
    this.store.data.starts = [...this.store.data.starts.filter((start) => start.at > now - DAY), { at: now, who }];
    this.store.data.runs.unshift(run);
    // The admission is on disk before the requester is asked; otherwise nothing is asked at all.
    try {
      this.#save();
    } catch {
      this.#stopped ??= "state_unwritable";
      return { ok: false, status: 503, error: "admissions_disabled", message: "The preview could not record the run, so it did not start it, and it starts no more runs until it is restarted." };
    }
    this.#active = run.id;
    this.#monoDeadline.set(run.id, this.#mono() + window);
    this.#watching = this.#run(run);
    return { ok: true, run: this.view(run) };
  }

  async #run(run: RunRecord): Promise<void> {
    let submitted: PortResult;
    try {
      submitted = await this.#port.submit(this.config.fixed, run.notAfter);
    } catch {
      submitted = { ok: false, error: "answer_lost" };
    }
    if (!submitted.ok) {
      // Only an answer that proves no task was queued ends the run; anything else may hide an accepted hire.
      if (PRE_ADMISSION_REFUSALS.has(submitted.error)) this.#end(run, "refused", submitted.error);
      else this.#uncertain(run, submitted.error === "answer_lost" ? "submit_answer_lost" : (match(submitted.error, CODE) ?? "submit_answer_unclear"));
      return;
    }
    const taskId = match(rec(submitted.value)["taskId"], TASK_ID);
    if (taskId === undefined) {
      this.#uncertain(run, "requester_answer_unexpected");
      return;
    }
    run.taskId = taskId;
    run.state = "running";
    this.#persist();
    await this.#watch(run);
  }

  async #watch(run: RunRecord): Promise<void> {
    try {
      const taskId = run.taskId!;
      // The monotonic deadline set at admission (or once at start, from the recorded one).
      const end = this.#monoDeadline.get(run.id) ?? this.#mono();
      let finished = false;
      while (this.#mono() < end) {
        this.#checkClock();
        const status = await this.#port.status(taskId, this.#pollWait);
        if (status.ok) {
          const view = rec(status.value);
          run.events = filterEvents(view);
          const taskState = match(view["state"], CODE);
          if (taskState !== undefined) run.taskState = taskState;
          this.#persist();
          if (run.taskState === "done" || run.taskState === "failed") {
            finished = true;
            break;
          }
          if (this.#pollWait <= 0) await this.#sleep(2000);
        } else {
          await this.#sleep(5000);
        }
      }
      if (!finished) {
        // The monotonic deadline has passed. If the run's wall-clock deadline (the one the requester's expiry follows)
        // is still ahead, the wall clock was moved back: the run stays uncertain with its original wall deadline, so a
        // restart keeps blocking until that deadline has passed.
        this.#checkClock();
        if (this.#now() < run.deadline) this.#uncertain(run, "no_end_before_deadline");
        else this.#end(run, "timed_out", "no_end_before_deadline");
        return;
      }
      const result = await this.#port.result(taskId);
      const audit = result.ok ? await this.#port.audit(taskId) : undefined;
      run.outcome = filterOutcome(result.ok ? result.value : {}, audit?.ok === true ? audit.value : undefined, this.config);
      this.#end(run, "finished", result.ok ? undefined : (match(result.error, CODE) ?? "result_unavailable"));
    } catch {
      this.#uncertain(run, "preview_error");
    }
  }

  /** The requester may still be working on this run: busy until its recorded deadline. */
  #uncertain(run: RunRecord, problem: string): void {
    run.state = "uncertain";
    run.problem = problem;
    if (this.#active === run.id) this.#active = undefined;
    this.#persist();
  }

  #end(run: RunRecord, state: RunState, problem: string | undefined): void {
    run.state = state;
    run.endedAt = Math.max(run.startedAt, this.#now());
    if (problem !== undefined) run.problem = problem;
    if (this.#active === run.id) this.#active = undefined;
    this.#persist();
  }

  /** A run as answered: every public object rebuilt through the whitelist functions. */
  view(run: RunRecord): PublicRun {
    const end = run.endedAt ?? Math.min(this.#now(), run.deadline);
    return {
      id: run.id,
      ...(run.taskId === undefined ? {} : { taskId: run.taskId }),
      state: run.state,
      startedAt: new Date(run.startedAt).toISOString(),
      ...(run.endedAt === undefined ? {} : { endedAt: new Date(run.endedAt).toISOString() }),
      elapsedSeconds: Math.max(0, Math.round((end - run.startedAt) / 1000)),
      ...(run.taskState === undefined || !CODE.test(run.taskState) ? {} : { taskState: run.taskState }),
      events: filterEvents({ events: run.events }),
      ...(run.problem === undefined || !CODE.test(run.problem) ? {} : { problem: run.problem }),
      ...(run.outcome === undefined ? {} : { outcome: publicOutcome(run.outcome) }),
    };
  }

  get(id: string): PublicRun | undefined {
    if (!RUN_ID.test(id)) return undefined;
    const run = this.store.data.runs.find((entry) => entry.id === id);
    return run === undefined ? undefined : this.view(run);
  }

  list(): { runs: PublicRun[]; active: string | null; busy: boolean; limits: Limits; lifetimeUsed: number } {
    return { runs: this.store.data.runs.slice(0, LIST_RUNS).map((run) => this.view(run)), active: this.#active ?? null, busy: this.busy, limits: this.config.limits, lifetimeUsed: this.store.data.lifetimeRuns };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------

const MAX_BODY = 1024;
const MAX_URL = 512;

function sha256b64(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("base64");
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export const PAGE_STYLE = `
:root{--paper:#f6f3ec;--surface:#fffdf8;--ink:#14161a;--muted:#5b616b;--line:#d8d2c3;--line-strong:#b9b2a0;--call:#1b3a9c;--call-tint:#e8ecfa;--warn:#8a4a00;--warn-tint:#fbefdc;--slate:#39424f;--serif:"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,ui-serif,serif;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}
*{box-sizing:border-box}html{font-size:17px;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Arial,system-ui,sans-serif;line-height:1.5}
:focus-visible{outline:3px solid var(--call);outline-offset:2px;border-radius:3px}
.masthead{border-bottom:1px solid var(--line)}
.masthead-row{max-width:900px;margin:0 auto;padding:16px 20px 14px;display:flex;justify-content:space-between;align-items:baseline;gap:12px 24px;flex-wrap:wrap}
.brand{margin:0;display:flex;gap:14px;align-items:baseline;flex-wrap:wrap;font-weight:700}
.brand span{font-family:var(--mono);font-size:.8rem;font-weight:400;color:var(--muted)}
.masthead-nav{font-size:.88rem}.masthead-nav a{color:var(--muted);text-decoration:none}.masthead-nav a:hover{color:var(--ink);text-decoration:underline}
main{max-width:900px;margin:0 auto;padding:36px 20px 64px}
h1{font-family:var(--serif);font-weight:600;font-size:2.5rem;line-height:1.08;margin:8px 0 14px;letter-spacing:-.015em}
h2{font-family:var(--serif);font-weight:600;font-size:1.6rem;line-height:1.15;margin:44px 0 12px}
h3{font-family:var(--serif);font-weight:600;font-size:1.25rem;margin:22px 0 4px}
p{margin:8px 0}a{color:var(--call);text-underline-offset:3px}code,.mono{font-family:var(--mono);font-size:.86em;overflow-wrap:anywhere}
.eyebrow{margin:0;color:var(--muted);font-family:var(--mono);font-size:.74rem;letter-spacing:.12em;text-transform:uppercase}
.lede{margin:0 0 16px;font-size:1.08rem;color:#2f343c;max-width:44em}
.disclosure-line{margin:0 0 14px;padding:8px 12px;border-left:4px solid var(--slate);background:var(--surface);font-size:.92rem;max-width:44em}
.muted{color:var(--muted)}.hint{margin:8px 0 0;color:var(--muted);font-size:.86rem}.hidden{display:none}
.box{background:var(--surface);border:1px solid var(--line-strong);border-radius:6px;padding:22px 24px;margin-top:24px}
.box ul{margin:0;padding-left:20px;font-size:.93rem}.box li{margin:5px 0}
.step-title{display:flex;align-items:center;gap:10px;margin:0 0 12px;font-size:1.35rem}
.step-no{display:inline-grid;place-items:center;width:1.7em;height:1.7em;border-radius:50%;background:var(--ink);color:var(--paper);font-family:var(--mono);font-size:.85rem}
dl.facts{display:grid;grid-template-columns:210px minmax(0,1fr);gap:0;margin:12px 0 0}
dl.facts dt,dl.facts dd{margin:0;padding:8px 0;border-top:1px solid var(--line)}
dl.facts dt{font-weight:650;padding-right:16px}dl.facts dd{overflow-wrap:anywhere}
button{font:inherit;font-weight:700;font-size:1.02rem;padding:13px 28px;border:2px solid var(--ink);border-radius:4px;background:var(--ink);color:var(--paper);cursor:pointer}
button:hover{background:#000}button:disabled{background:#9a9fa8;border-color:#9a9fa8;cursor:not-allowed}
button.plain,#ack{font-weight:600;font-size:.92rem;padding:8px 14px;background:var(--surface);color:var(--ink)}button.plain:hover,#ack:hover{background:var(--paper)}
.go-row{margin:18px 0 0;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
#msg{min-height:1.5em;margin:10px 0 0;color:var(--warn);font-weight:600}
#progress{border-left:6px solid var(--ink)}#progress.verified{border-left-color:var(--call)}#progress.not_verified{border-left-color:var(--warn);border-left-style:dashed}
#progress h2{margin:2px 0 6px}
.live-tag{margin:0;font-family:var(--mono);font-size:.74rem;letter-spacing:.12em;font-weight:700;text-transform:uppercase}
.meta{margin:4px 0;color:var(--muted);font-size:.9rem;overflow-wrap:anywhere}
.timeline{list-style:none;margin:16px 0;padding:0}
.timeline>li{display:grid;grid-template-columns:120px minmax(0,1fr);gap:12px;padding:10px 0;border-top:1px solid var(--line)}
.timeline>li:first-child{border-top:0}.timeline strong{font-weight:650}.timeline li.next strong{font-weight:400;color:var(--muted)}
.timeline .note{display:block;color:var(--muted);font-size:.88rem;overflow-wrap:anywhere}
.badge{display:inline-block;align-self:start;justify-self:start;text-align:center;font-family:var(--mono);padding:4px 9px 3px;border-radius:3px;border:1px solid var(--line-strong);font-size:.68rem;font-weight:700;letter-spacing:.09em;color:var(--muted);white-space:nowrap;line-height:1.2;text-transform:uppercase}
.badge.running{border:2px solid var(--ink);color:var(--ink);animation:pulse 1.2s ease-in-out infinite}
.badge.done{border-color:var(--ink);color:var(--ink)}
.badge.pass{border:2px solid var(--call);color:var(--call);background:var(--call-tint)}
.badge.fail{border:2px dashed var(--warn);color:var(--warn);background:var(--warn-tint)}
.badge.none{border:1px dashed var(--muted);color:var(--muted)}
.badge.paid{border:1px solid var(--muted);color:#454a53;font-weight:600}
@keyframes pulse{50%{opacity:.35}}
.marks{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0 10px}.marks .badge{font-size:.74rem;padding:5px 10px 4px}.marks .badge,dl.facts .badge{white-space:normal;max-width:100%;overflow-wrap:anywhere;text-align:left}
.answer-text{margin:10px 0;padding:10px 14px;border-left:3px solid var(--line-strong);background:#fffefb;display:flex;flex-direction:column;gap:4px;white-space:pre-wrap;overflow-wrap:anywhere}
.untrusted-tag{font-family:var(--mono);font-size:.66rem;letter-spacing:.08em;text-transform:uppercase;color:var(--warn)}
.recent-list{list-style:none;padding:0;margin:10px 0 0}
.recent-list>li{border-top:1px solid var(--line);padding:10px 0;display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;font-size:.93rem;overflow-wrap:anywhere}
.recent-list .when{color:var(--muted)}.recent-list button.plain{border:1px solid var(--line-strong);padding:4px 10px;font-size:.84rem}
footer{margin-top:40px;color:var(--muted);font-size:.88rem}
@media (max-width:640px){html{font-size:16px}h1{font-size:2rem}dl.facts{grid-template-columns:1fr}dl.facts dd{border-top:0;padding-top:0}.timeline>li{grid-template-columns:1fr;gap:4px}button{width:100%}}
@media (prefers-reduced-motion:reduce){.badge.running{animation:none}}
`;

/**
 * The page's logic, as pure functions (the same source runs in the page and in the tests):
 * - `classifyPost(status, body)`: "accepted" only for a 202 with a well-formed run, "refused" only for a structured
 *   refusal this server sends before anything is admitted; everything else (an unreadable 202, a proxy's error page, a
 *   network failure) is "ambiguous".
 * - `pageStep(state, event)`: the page's state machine. An ambiguous start sets a flag that only the acknowledgement
 *   button clears; polling and reconciliation keep it. The start button is enabled only when idle and not ambiguous.
 * - `paymentRows(call)`: a reservation is shown as "Reserved budget"; "Paid" only with the zUSDC inbound transaction.
 */
export const PAGE_LOGIC_SOURCE = `
var RUN_ID_RE = /^r[A-Za-z0-9_-]{22}$/;
var TX_PREFIX = "https://sepolia.basescan.org/tx/0x";
var PRE_ADMISSION_ERRORS = ["busy", "lifetime_cap_reached", "global_hour_limit", "global_day_limit", "visitor_hour_limit", "visitor_day_limit", "admissions_disabled", "requester_unavailable", "cross_origin", "json_required", "body_too_large", "bad_json"];
var REFUSAL_STATUSES = [400, 403, 413, 415, 429, 503];
var TEXT = {
  ambiguous: "Connection problem while starting: it is not known whether that start was accepted. Checking the recorded runs...",
  acknowledge: "It is not known whether your last start was accepted. Check the recent runs below; another start is possible after you confirm you have checked them.",
  wait: "An earlier run may still be in progress at the requester. Starting is possible again once it is over.",
  unknown: "The state of the preview is unknown right now: it could not be reached. Reload the page to check.",
  retry: "Connection problem; trying again...",
  lost: "The connection to the preview was lost. Reload the page to see the run's outcome.",
  refused: "The run was not started.",
  reservationOnly: "No payment transaction is recorded for this call. A reservation alone does not establish that a payment was made."
};
function classifyPost(status, body) {
  var obj = body !== null && typeof body === "object" && !Array.isArray(body);
  if (status === 202 && obj && typeof body.id === "string" && RUN_ID_RE.test(body.id) && typeof body.state === "string" && typeof body.startedAt === "string") return "accepted";
  if (REFUSAL_STATUSES.indexOf(status) >= 0 && obj && typeof body.error === "string" && PRE_ADMISSION_ERRORS.indexOf(body.error) >= 0) return "refused";
  return "ambiguous";
}
function pageStep(state, event) {
  var s = { phase: state.phase, ambiguous: state.ambiguous === true, runId: state.runId || null, failures: state.failures || 0 };
  var out = { state: s, enable: false, showAck: false, message: null, next: null };
  function list(delay) { out.next = { fetch: "list", delay: delay }; }
  function poll(delay) { out.next = { fetch: "run", runId: s.runId, delay: delay }; }
  if (event.type === "check") { s.phase = "checking"; list(0); }
  else if (event.type === "start") {
    if (s.phase === "idle" && !s.ambiguous) { s.phase = "starting"; out.message = "Starting..."; out.next = { fetch: "post", delay: 0 }; }
  } else if (event.type === "post") {
    var kind = classifyPost(event.status, event.body);
    if (kind === "accepted") { s.phase = "following"; s.runId = event.body.id; s.failures = 0; out.message = ""; poll(500); }
    else if (kind === "refused") { s.phase = "checking"; out.message = typeof event.body.message === "string" ? event.body.message : TEXT.refused; list(0); }
    else { s.ambiguous = true; s.phase = "checking"; out.message = TEXT.ambiguous; list(0); }
  } else if (event.type === "list") {
    var b = event.status === 200 && event.body !== null && typeof event.body === "object" && Array.isArray(event.body.runs) ? event.body : null;
    if (!b) { s.phase = "unknown"; out.message = TEXT.unknown; }
    else if (typeof b.active === "string" && RUN_ID_RE.test(b.active)) { s.phase = "following"; s.runId = b.active; s.failures = 0; poll(0); }
    else if (b.busy === true) { s.phase = "waiting"; out.message = TEXT.wait; list(30000); }
    else if (s.ambiguous) { s.phase = "blocked"; out.message = TEXT.acknowledge; }
    else { s.phase = "idle"; }
  } else if (event.type === "run") {
    if (event.status === 200 && event.body !== null && typeof event.body === "object" && event.body.id === s.runId) {
      if (s.failures > 0) out.message = "";
      s.failures = 0;
      if (event.body.state === "submitting" || event.body.state === "running") poll(1000);
      else { s.phase = "checking"; list(0); }
    } else if (event.status === 0 || event.status >= 500) {
      s.failures += 1;
      if (s.failures <= 10) { out.message = TEXT.retry; poll(Math.min(3000 * Math.pow(2, s.failures), 30000)); }
      else { s.phase = "unknown"; out.message = TEXT.lost; }
    } else { s.phase = "checking"; list(0); }
  } else if (event.type === "ack") {
    if (s.phase === "blocked") { s.ambiguous = false; s.phase = "checking"; out.message = ""; list(0); }
  }
  out.enable = s.phase === "idle" && !s.ambiguous;
  out.showAck = s.phase === "blocked";
  return out;
}
function paymentRows(c) {
  var rows = [["Reserved budget", (c.amount || "-") + " " + c.asset + (c.amountAtomic ? " (" + c.amountAtomic + " base units)" : "")]];
  if (c.paymentId) rows.push(["Payment id", c.paymentId]);
  if (typeof c.inboundTx === "string" && c.inboundTx.indexOf(TX_PREFIX) === 0) {
    rows.push(["Paid (zUSDC to the Router)", c.inboundTx.slice(TX_PREFIX.length - 2), c.inboundTx]);
    if (typeof c.upstreamTx === "string" && c.upstreamTx.indexOf(TX_PREFIX) === 0) rows.push(["Router's USDC payment upstream", c.upstreamTx.slice(TX_PREFIX.length - 2), c.upstreamTx]);
  } else {
    rows.push(["Payment", TEXT.reservationOnly]);
  }
  if (c.payerLink) rows.push(["Payer address", "on the explorer", c.payerLink]);
  return rows;
}
`;

export type PagePhase = "checking" | "idle" | "starting" | "following" | "waiting" | "blocked" | "unknown";
export interface PageState {
  readonly phase: PagePhase;
  readonly ambiguous: boolean;
  readonly runId: string | null;
  readonly failures: number;
}
export type PageEvent = { readonly type: "check" | "start" | "ack" } | { readonly type: "post" | "list" | "run"; readonly status: number; readonly body: unknown };
export interface PageStepOut {
  readonly state: PageState;
  readonly enable: boolean;
  readonly showAck: boolean;
  readonly message: string | null;
  readonly next: { readonly fetch: "list" | "run" | "post"; readonly delay: number; readonly runId?: string } | null;
}
const pageLogic = new Function(`${PAGE_LOGIC_SOURCE}\nreturn { classifyPost: classifyPost, pageStep: pageStep, paymentRows: paymentRows };`)() as {
  classifyPost(status: number, body: unknown): "accepted" | "refused" | "ambiguous";
  pageStep(state: PageState, event: PageEvent): PageStepOut;
  paymentRows(call: PublicCall): [string, string, string?][];
};
/** The page's functions, built from the very source the page runs. */
export const { classifyPost, pageStep, paymentRows } = pageLogic;
export const PAGE_INITIAL_STATE: PageState = { phase: "checking", ambiguous: false, runId: null, failures: 0 };

export const PAGE_SCRIPT = `
(function () {
  "use strict";
  ${PAGE_LOGIC_SOURCE}
  var EXPLORER = "https://sepolia.basescan.org/";
  var ENS = "https://sepolia.app.ens.domains/";
  var WITHHELD = "answer withheld by the preview's filter";
  function $(id) { return document.getElementById(id); }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, text, cls) { var n = document.createElement(tag); if (text !== undefined && text !== null) n.textContent = String(text); if (cls) n.className = cls; return n; }
  function link(url, text) {
    if (typeof url !== "string" || (url.indexOf(EXPLORER) !== 0 && url.indexOf(ENS) !== 0)) return el("span", text || "");
    var a = el("a", text || url); a.href = url; a.rel = "noopener noreferrer"; a.target = "_blank"; return a;
  }
  function row(dl, label, value) { dl.appendChild(el("dt", label)); var dd = el("dd"); if (value instanceof Node) dd.appendChild(value); else dd.textContent = value === undefined || value === null ? "-" : String(value); dl.appendChild(dd); }
  function yes(v) { return v === true ? "yes" : v === false ? "no" : "-"; }
  function badge(kind, text) { return el("span", text, "badge " + kind); }
  function mark(v, text) { return badge(v ? "pass" : "fail", text); }
  function say(text) { $("msg").textContent = text || ""; }
  function facts() { return el("dl", null, "facts"); }
  var EVENT = {
    worker_accepted: function (e) { return "The worker accepted the task (signature " + (e.signatureValid ? "valid" : "NOT valid") + ")"; },
    worker_asked: function (e) { return "The worker asked for a paid call to " + (e.apiId || "the API"); },
    call_verdict: function (e) { return "Call " + (e.callNumber || "") + ": the requester checked the worker's zkTLS proof: " + (e.verified ? "verified" : "NOT verified"); },
    result_supplied_to_worker: function (e) { return "The requester handed the call's result to the worker (" + (e.outcome || "") + ")"; },
    worker_answered: function (e) { return "The worker answered (signature " + (e.signatureValid ? "valid" : "NOT valid") + ")"; },
    ended: function (e) { return "The task ended (" + (e.why || "") + ")"; }
  };
  /* The steps of a run of the fixed task that goes through, in order: shown ahead of time as "next", never as done. */
  var ORDER = ["worker_accepted", "worker_asked", "call_verdict", "result_supplied_to_worker", "worker_answered", "ended"];
  var AHEAD = {
    worker_accepted: "The worker accepts the task and signs its acceptance",
    worker_asked: "The worker asks for a call to the API it was allowed",
    call_verdict: "The requester checks the worker's zkTLS proof of the call",
    result_supplied_to_worker: "The requester hands the call's result to the worker",
    worker_answered: "The worker answers and signs its answer",
    ended: "The task ends"
  };
  var AHEAD_NOTE = { call_verdict: "In this mode the worker makes the call to the API and builds its zkTLS proof before this step." };
  /* The mark of a step that happened: a check by the requester passes or fails; anything else is only done. */
  function stepBadge(e) {
    if (e.type === "worker_accepted" || e.type === "worker_answered") return e.signatureValid ? badge("pass", "✓ pass") : badge("fail", "✗ fail");
    if (e.type === "call_verdict") return e.verified ? badge("pass", "✓ pass") : badge("fail", "✗ fail");
    return badge("done", "✓ done");
  }
  function step(list, mark, title, note, cls) {
    var li = el("li", null, cls || ""); li.appendChild(mark);
    var body = el("div"); body.appendChild(el("strong", title)); if (note) body.appendChild(el("span", note, "note"));
    li.appendChild(body); list.appendChild(li);
  }
  var STATE = { submitting: "starting", running: "running", uncertain: "uncertain (the requester may still be working on it)", finished: "finished", refused: "not started by the requester", timed_out: "timed out", error: "stopped by an error" };
  function verdictOf(run) { var c = run.outcome && run.outcome.calls && run.outcome.calls[0]; return c ? (c.verdict === "verified" ? "verified" : "not_verified") : ""; }
  async function api(method, url) {
    var init = { method: method, cache: "no-store", credentials: "same-origin", headers: {} };
    if (method === "POST") { init.headers["Content-Type"] = "application/json"; init.body = "{}"; }
    try {
      var r = await fetch(url, init); var body = null;
      try { body = await r.json(); } catch (e) { body = null; }
      return { status: r.status, body: body };
    } catch (e) { return { status: 0, body: null }; }
  }
  function renderProgress(run) {
    var panel = $("progress"); panel.classList.remove("hidden");
    var verdict = verdictOf(run);
    panel.classList.toggle("verified", verdict === "verified"); panel.classList.toggle("not_verified", verdict === "not_verified");
    $("progress-tag").textContent = "Hire · " + (STATE[run.state] || run.state) + (verdict ? " · call " + (verdict === "verified" ? "verified" : "not verified") : "");
    /* "Hired" only once the worker has accepted with a valid signature. */
    var title = $("progress-title"); var accepted = (run.events || []).some(function (e) { return e.type === "worker_accepted" && e.signatureValid === true; });
    title.textContent = (accepted ? "Hired " : "Hire ") + title.getAttribute("data-name");
    var head = $("progress-head"); clear(head);
    head.appendChild(el("span", "Run " + run.id.slice(0, 8) + (run.taskId ? " (requester task " + run.taskId + ")" : "") + ": " + (STATE[run.state] || run.state) + ", " + run.elapsedSeconds + " s"));
    var list = $("events"); clear(list);
    var events = run.events || [];
    var live = run.state === "submitting" || run.state === "running";
    if (run.state === "submitting") step(list, badge("running", "running"), "Asking the requester service to hire the worker...");
    events.forEach(function (e) { var f = EVENT[e.type]; step(list, stepBadge(e), f ? f(e) : e.type); });
    if (live) {
      /* Only while the steps so far are the expected ones, in order: otherwise nothing is shown ahead. */
      var expected = events.every(function (e, i) { return e.type === ORDER[i]; });
      if (expected) ORDER.slice(events.length).forEach(function (type, i) {
        var now = i === 0 && run.state === "running";
        step(list, now ? badge("running", "running") : badge("none", "next"), AHEAD[type], now ? "Waiting for the next step..." + (AHEAD_NOTE[type] ? " " + AHEAD_NOTE[type] : "") : null, now ? "" : "next");
      });
      else if (run.state === "running") step(list, badge("running", "running"), "Waiting for the next step...");
    }
    if (run.problem) step(list, badge("fail", "note"), "Note: " + run.problem);
    renderOutcome(run);
  }
  function renderOutcome(run) {
    var box = $("outcome"); clear(box);
    var o = run.outcome; if (!o) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    var first = (o.calls || [])[0];
    var audited = o.audit && (o.audit.calls || [])[0];
    var marks = el("div", null, "marks");
    if (first) marks.appendChild(mark(first.verdict === "verified", first.verdict === "verified" ? "call verified" : "call not verified"));
    if (first) marks.appendChild(paymentRows(first).some(function (r) { return r[0].indexOf("Paid") === 0; }) ? badge("paid", "paid in " + first.asset) : badge("none", "budget reserved"));
    if (audited && audited.attribution) marks.appendChild(audited.attribution.attributed === true ? badge("pass", "attributed to the worker") : badge("none", "not attributed"));
    if (o.audit && o.audit.hire) marks.appendChild(o.audit.hire.acceptanceValid === true && o.audit.hire.answerSignatureValid === true ? badge("pass", "signed by the name's key") : badge("none", "no valid signature pair"));
    if (o.claims && o.claims.total !== undefined) marks.appendChild(badge(o.claims.total > 0 && o.claims.backed === o.claims.total ? "pass" : "none", o.claims.backed + " of " + o.claims.total + " quotes backed"));
    box.appendChild(marks);
    box.appendChild(el("h3", "The worker's answer (untrusted text)"));
    var answer = el("div", null, "answer-text");
    answer.appendChild(el("span", "The worker's text, untrusted", "untrusted-tag"));
    answer.appendChild(el("span", o.answer && o.answer.text ? o.answer.text : (o.answer && o.answer.withheld ? WITHHELD : "No answer.")));
    box.appendChild(answer);
    if (o.claims && o.claims.total !== undefined) box.appendChild(el("p", "Quoted values backed by the proven response: " + o.claims.backed + " of " + o.claims.total + ".", "muted"));
    box.appendChild(el("h3", "Outcome"));
    var dl = facts();
    row(dl, "Requester task", o.taskId);
    row(dl, "Task state", (o.taskState || "-") + (o.failure ? " (" + o.failure + ")" : ""));
    row(dl, "Worker (ENS, Sepolia)", o.worker && o.worker.ensName ? link(o.worker.ensLink, o.worker.ensName) : "-");
    row(dl, "Address it resolved to", o.worker && o.worker.address ? link(o.worker.addressLink, o.worker.address) : "-");
    row(dl, "Resolved at block", o.worker && o.worker.resolvedAtBlock);
    row(dl, "Acceptance signature", o.signatures && o.signatures.acceptance);
    row(dl, "Answer signature", o.signatures && o.signatures.answer);
    row(dl, "Elapsed", run.elapsedSeconds + " s");
    box.appendChild(dl);
    (o.calls || []).forEach(function (c) {
      box.appendChild(el("h3", "Call " + (c.callNumber || "")));
      var d = facts();
      row(d, "API", c.api);
      row(d, "Verdict", mark(c.verdict === "verified", (c.verdict === "verified" ? "verified" : "not verified") + (c.reason ? " (" + c.reason + ")" : "")));
      paymentRows(c).forEach(function (r) { row(d, r[0], r[2] ? link(r[2], r[1]) : r[1]); });
      box.appendChild(d);
    });
    if (o.audit) {
      box.appendChild(el("h3", "Audit (re-derived from the requester's saved evidence)"));
      var a = facts();
      row(a, "Disagreements", o.audit.disagreements);
      (o.audit.calls || []).forEach(function (c) {
        row(a, "Call " + (c.callNumber || "") + ": proof verified by the binary", mark(c.proofVerifiedByBinary === true, yes(c.proofVerifiedByBinary)));
        var at = c.attribution || {};
        row(a, "Call " + (c.callNumber || "") + ": attribution", "grant " + yes(at.grant) + ", session record " + yes(at.sessionRecord) + ", worker statement " + yes(at.statement) + " (attributed: " + yes(at.attributed) + ")");
      });
      row(a, "Acceptance / answer signatures", yes(o.audit.hire.acceptanceValid) + " / " + yes(o.audit.hire.answerSignatureValid));
      box.appendChild(a);
    }
  }
  function renderList(b) {
    $("used").textContent = b.lifetimeUsed + " of " + b.limits.lifetime;
    var list = $("runs"); clear(list);
    if (!b.runs.length) list.appendChild(el("li", "No runs yet.", "muted"));
    b.runs.forEach(function (run) {
      var li = el("li");
      var verdict = verdictOf(run);
      li.appendChild(verdict === "verified" ? badge("pass", "verified") : verdict === "not_verified" ? badge("fail", "not verified") : badge("none", run.state === "finished" ? "no call recorded" : (run.state === "submitting" || run.state === "running" ? "running" : "no result")));
      var open = el("button", run.taskId || "run " + run.id.slice(0, 8), "plain mono"); open.type = "button";
      open.addEventListener("click", function () { renderProgress(run); $("progress").scrollIntoView(); });
      li.appendChild(open);
      li.appendChild(el("span", run.startedAt.replace("T", " ").slice(0, 19) + " UTC · " + (STATE[run.state] || run.state) + " · " + run.elapsedSeconds + " s", "when"));
      list.appendChild(li);
    });
  }
  /* One state machine (pageStep) drives the buttons, the messages and the next request; at most one request chain. */
  var st = { phase: "checking", ambiguous: false, runId: null, failures: 0 };
  function dispatch(event) {
    var out = pageStep(st, event); st = out.state;
    $("go").disabled = !out.enable;
    $("ack").classList.toggle("hidden", !out.showAck);
    if (out.message !== null) say(out.message);
    var n = out.next; if (!n) return;
    setTimeout(async function () {
      if (n.fetch === "list") {
        var r = await api("GET", "/api/runs");
        if (r.status === 200 && r.body && Array.isArray(r.body.runs)) renderList(r.body);
        dispatch({ type: "list", status: r.status, body: r.body });
      } else if (n.fetch === "run") {
        var p = await api("GET", "/api/runs/" + encodeURIComponent(n.runId));
        if (p.status === 200 && p.body && p.body.id === n.runId) renderProgress(p.body);
        dispatch({ type: "run", status: p.status, body: p.body });
      } else if (n.fetch === "post") {
        var q = await api("POST", "/api/runs");
        if (classifyPost(q.status, q.body) === "accepted") { renderProgress(q.body); $("progress").scrollIntoView(); }
        dispatch({ type: "post", status: q.status, body: q.body });
      }
    }, n.delay || 0);
  }
  $("go").addEventListener("click", function () { dispatch({ type: "start" }); });
  $("ack").addEventListener("click", function () { dispatch({ type: "ack" }); });
  dispatch({ type: "check" });
})();
`;

export const PAGE_CSP = `default-src 'none'; script-src 'sha256-${sha256b64(PAGE_SCRIPT)}'; style-src 'sha256-${sha256b64(PAGE_STYLE)}'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export function pageHtml(config: PreviewConfig): string {
  const f = config.fixed;
  const l = config.limits;
  const t = escapeHtml;
  const main = config.mainDemoUrl === undefined ? "the main public demo" : `the main public demo (<a href="${t(config.mainDemoUrl)}" rel="noopener noreferrer">${t(config.mainDemoUrl)}</a>)`;
  const nav = config.mainDemoUrl === undefined ? "" : `<nav class="masthead-nav"><a href="${t(config.mainDemoUrl)}" rel="noopener noreferrer">Main public demo</a></nav>`;
  const devNote = config.dev ? `\n<p class="muted">Development mode (PREVIEW_DEV=1): starts are accepted from this page's own http origin; a public deployment sets PREVIEW_PUBLIC_ORIGIN instead.</p>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>SubEtha Proof of Call preview</title><style>${PAGE_STYLE}</style></head>
<body>
<header class="masthead"><div class="masthead-row"><p class="brand">SubEtha Proof of Call <span>preview: the worker makes the call</span></p>${nav}</div></header>
<main>
<p class="eyebrow">Live &middot; ENS on Sepolia &middot; paid on Base Sepolia with team test funds &middot; no wallet</p>
<h1>SubEtha Proof of Call: preview</h1>
<p class="lede">An agent hires another agent and names the paid API it must use. The call is paid through the SubEtha Router and checked afterwards with zkTLS.</p>
<p class="disclosure-line"><strong>SubEtha operates every party here:</strong> the requester, the Router, the witness and the worker. Each run is paid from SubEtha's own test funds.</p>
<section class="box"><h2 class="step-title"><span class="step-no">1</span> The fixed task</h2>
<dl class="facts">
<dt>Worker hired</dt><dd><code>${t(f.name)}</code> (worker-executor mode)</dd>
<dt>Task</dt><dd>${t(f.task)}</dd>
<dt>Paid API allowed</dt><dd><code>${t(f.allowedApis.join(", "))}</code>, at most ${f.maxCalls} call${f.maxCalls === 1 ? "" : "s"}</dd>
<dt>Budget</dt><dd>${t(units6(f.totalMax))} ${ASSET_LABEL} (${t(f.totalMax)} base units), Router fee included</dd>
</dl><p class="hint">You choose nothing: every run uses exactly these settings.</p>
<p class="go-row"><button id="go" type="button" disabled>Hire the worker (one real testnet run)</button></p><p id="msg" role="status"></p>
<p><button id="ack" type="button" class="hidden">I have checked the recent runs: allow another start</button></p></section>
<section id="progress" class="box hidden"><p id="progress-tag" class="live-tag"></p><h2 id="progress-title" data-name="${t(f.name)}">Hire ${t(f.name)}</h2><p id="progress-head" class="meta"></p><ol id="events" class="timeline"></ol><div id="outcome" class="hidden"></div></section>
<h2>Recent runs</h2>
<p class="muted">Runs started on this page, newest first. Select a run to see its outcome.</p>
<ul id="runs" class="recent-list"></ul>
<h2>What this preview is</h2>
<section class="box"><ul>
<li>Testnets only: Base Sepolia (test zUSDC in, test USDC upstream) and Sepolia ENS. No real money moves.</li>
<li>The hired worker runs the TLS session to the API and builds the zkTLS proof on its own host; the requester verifies that proof before it hands the result to the worker.</li>
<li>The requester pays the Router in test zUSDC. The receiving address is taken from the Router's quote; it is not checked against the Coordinator.</li>
<li>This page makes no claim that the request or response bodies stay private.</li>
<li>This preview is a separate instance from ${main}.</li>
<li>Limits: one run at a time; ${l.perIpHour} runs an hour and ${l.perIpDay} a day per visitor; ${l.globalHour} an hour and ${l.globalDay} a day in total; ${l.lifetime} runs over the life of this preview (used so far: <span id="used">-</span>).</li>
</ul></section>${devNote}
</main><script>${PAGE_SCRIPT}</script></body></html>
`;
}

function baseHeaders(res: ServerResponse, csp: string): void {
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  let text = JSON.stringify(body);
  // Last guard: if anything path- or credential-like is still found, the answer is withheld as a whole.
  if (finalGuardHits(text)) {
    status = 500;
    text = JSON.stringify({ error: "withheld", message: "This answer was withheld by the preview's output check." });
  }
  baseHeaders(res, API_CSP);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), ...extra });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (value: string | undefined): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        finish(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(undefined));
  });
}

const CROSS = { status: 403, error: "cross_origin", message: "Runs can only be started from this page." } as const;

/** The POST checks: JSON content type, fetch metadata if sent, and the exact expected origin. */
export function crossOriginRefusal(req: IncomingMessage, config: PreviewConfig): { status: number; error: string; message: string } | undefined {
  const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "json_required", message: "Send the request as application/json." };
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return CROSS;
  const origin = req.headers["origin"];
  if (typeof origin !== "string") return CROSS;
  let expected = config.publicOrigin;
  if (expected === undefined && config.dev) {
    const host = req.headers["host"];
    if (typeof host === "string" && /^[A-Za-z0-9.:[\]-]{1,260}$/.test(host)) expected = `http://${host.toLowerCase()}`;
  }
  return expected !== undefined && origin === expected ? undefined : CROSS;
}

export function createPreviewServer(service: PreviewService): Server {
  const config = service.config;
  const html = pageHtml(config);
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal", message: "The preview could not answer." });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 256;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    if (rawUrl.length > MAX_URL) return sendJson(res, 414, { error: "url_too_long" });
    const pathname = new URL(rawUrl, "http://preview.invalid").pathname; // the query is never read
    const method = req.method ?? "";
    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
    const allowed = pathname === "/api/runs" ? ["GET", "POST"] : pathname === "/" || pathname === "/healthz" || runMatch !== null ? ["GET"] : undefined;
    if (allowed === undefined) return sendJson(res, 404, { error: "not_found" });
    if (!allowed.includes(method)) return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: allowed.join(", ") });
    if (pathname === "/") {
      baseHeaders(res, PAGE_CSP);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html) });
      res.end(html);
      return;
    }
    if (pathname === "/healthz") return sendJson(res, 200, { ok: true, busy: service.busy, acceptingRuns: !service.disabled, stoppedBecause: service.stoppedBecause ?? null });
    if (runMatch !== null) {
      const run = service.get(runMatch[1]!);
      return run === undefined ? sendJson(res, 404, { error: "unknown_run" }) : sendJson(res, 200, run);
    }
    if (method === "GET") return sendJson(res, 200, service.list());
    // POST /api/runs
    const refused = crossOriginRefusal(req, config);
    if (refused !== undefined) {
      req.resume();
      return sendJson(res, refused.status, { error: refused.error, message: refused.message });
    }
    const declared = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY) {
      // Answered without reading; the connection closes after the answer (the request timeout bounds the rest).
      res.setHeader("Connection", "close");
      req.resume();
      return sendJson(res, 413, { error: "body_too_large" });
    }
    const body = await readBody(req);
    if (body === undefined) {
      res.setHeader("Connection", "close");
      return sendJson(res, 413, { error: "body_too_large" });
    }
    // The body must be a JSON object; its content is ignored.
    try {
      const parsed: unknown = body.trim() === "" ? {} : JSON.parse(body);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    } catch {
      return sendJson(res, 400, { error: "bad_json", message: "Send an empty JSON object." });
    }
    const who = limitKeyOf(clientAddressOf(req.socket.remoteAddress, req.headers["x-forwarded-for"], config.trustProxy));
    const started = await service.start(who);
    if (!started.ok) return sendJson(res, started.status, { error: started.error, message: started.message }, started.retryAfter === undefined ? {} : { "Retry-After": String(started.retryAfter) });
    return sendJson(res, 202, started.run);
  }

  return server;
}

/** Listens on the configured loopback address (checked again here). */
export async function listen(server: Server, config: Pick<PreviewConfig, "host" | "port">): Promise<AddressInfo> {
  assertLoopbackHost(config.host);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address() as AddressInfo;
}

/** Reads only the public fields the preview depends on from the requester's configuration. */
export function requesterSettings(pocDataDir: string): { inboundAsset?: string; executionMode?: string; payerAddress?: string } {
  const raw = rec(JSON.parse(readFileSync(path.join(pocDataDir, "config.json"), "utf8")));
  return compact({ inboundAsset: match(raw["inboundAsset"], CODE), executionMode: match(raw["executionMode"], /^[a-z-]{1,40}$/), payerAddress: match(raw["payerAddress"], ADDRESS) });
}

const known = (error: unknown): string | undefined => (error instanceof PreviewConfigError || error instanceof PreviewStateError ? error.message : undefined);

export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<void> {
  if (argv[0] === "init") {
    const dir = env["PREVIEW_STATE_DIR"]?.trim();
    if (!dir) {
      process.stderr.write("preview init: PREVIEW_STATE_DIR is required\n");
      process.exit(2);
    }
    try {
      initState(dir);
    } catch (error) {
      process.stderr.write(`preview init: ${known(error) ?? "the state directory could not be used"}\n`);
      process.exit(2);
    }
    process.stdout.write("preview init: state file created (lifetime runs used: 0)\n");
    return;
  }
  if (argv.length > 0) {
    process.stderr.write("usage: server.ts [init]\n");
    process.exit(2);
  }
  let config: PreviewConfig;
  let settings: ReturnType<typeof requesterSettings>;
  try {
    config = configFromEnv(env);
    settings = requesterSettings(config.pocDataDir);
  } catch (error) {
    process.stderr.write(`preview: ${known(error) ?? "the configuration or the requester's configuration could not be read"}\n`);
    process.exit(2);
  }
  // The page says the run pays test zUSDC in worker-executor mode: the requester must be set up that way.
  if (settings.inboundAsset !== "zusdc" || settings.executionMode !== "worker-executor") {
    process.stderr.write("preview: the requester service is not set up for worker-executor mode paying test zUSDC; not starting\n");
    process.exit(2);
  }
  if (config.payerAddress === undefined && settings.payerAddress !== undefined) config = Object.freeze({ ...config, payerAddress: settings.payerAddress });
  let service: PreviewService;
  try {
    service = new PreviewService({ config, port: socketPort(config.pocDataDir) });
  } catch (error) {
    process.stderr.write(`preview: ${known(error) ?? "the state directory could not be used"}\n`);
    process.exit(2);
  }
  const server = createPreviewServer(service);
  const address = await listen(server, config);
  process.stdout.write(`preview: listening on ${address.address}:${address.port} (lifetime runs used: ${service.store.data.lifetimeRuns} of ${config.limits.lifetime}${config.dev ? "; development mode" : ""})\n`);
  const stop = (): void => {
    process.stdout.write("preview: stopping (a run in progress keeps running in the requester service and is watched again at the next start)\n");
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main(process.argv.slice(2), process.env);

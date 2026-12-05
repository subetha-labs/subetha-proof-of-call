import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";

import { callNonClaims, canonicalJson, parseInboundRecord, parseProofCheck, routerBundleBound, VERDICT_VERSION, type RouterChecks, type TransportCollectResult, type Verdict, type WorkResult } from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { callDirOf, cleanUpDecidedCall, loadCall, QUARANTINE_MESSAGE, sessionPhase, transportOf, type CallRecord } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import { readExecution, type RequesterTransport } from "./transport-local.js";
import { LOCAL_BUNDLE_FILE } from "./transport-requester-executor.js";
import { decideVerdict, failedRouterCheck, proofCheckFailure, routerChecksOf, type DecryptOutcome, type Expectation } from "./verdict.js";

const MAX_BUNDLE_BYTES = 256 * 1024;
const TERMINAL = new Set(["delivered_private", "unknown", "paid_data_unavailable", "rejected", "delivered"]);

export interface VerifyDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  /** Design 6.1. Default: the local hand-off (`options.handoffDir`). */
  readonly transport?: RequesterTransport;
  /**
   * Who verifies the proof (witness design 6.3). `requester` (D2-A, default): the lab binary on R. `router` (D2-B) is a
   * seam only: it needs the TS crypto, which is not built while D2 is open.
   */
  readonly proofMode?: "requester" | "router";
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface VerifyOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly callNumber: number;
}

/**
 * `recorded` says whether this run decided and recorded the verdict ("now") or returned the verified verdict an
 * earlier run had already recorded for this call ("earlier": nothing was asked of the Router and nothing was written).
 */
export type VerifyResult = { readonly ok: true; readonly verdict: Verdict; readonly verdictFile: string; readonly recorded: "now" | "earlier" } | { readonly ok: false; readonly reason: string };

/** Requester-executor transport: the pauses between two `collect` calls while the answer is not an ending. */
const PENDING_POLL_MS = 2_000;
const PENDING_POLL_MAX_MS = 15_000;
const LOCK_POLLS = 20;
const LOCK_POLL_MS = 500;
/** Verifications of the same call in this process run one after another. */
const inProcess = new Map<string, Promise<unknown>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Records a not-verified verdict for a call that ended without an execution (resume table of design 6.1: the session
 * deadline passed, the hand-over artifacts are missing, finalize failed). Asks nobody; never touches a call that
 * already has a verdict line.
 */
export function recordUnverified(options: { readonly home: string; readonly callNumber: number }, reason: string, now: () => number = Date.now): { ok: true; verdict: Verdict } | { ok: false; reason: string } {
  const dir = callDirOf(options.home, options.callNumber);
  const call = readJson(path.join(dir, "call.json")) as CallRecord | undefined;
  if (!isRecord(call) || call.version !== "subetha-call-v1") return { ok: false, reason: "call_record_missing_or_modified" };
  // The same exclusion as `verifyCall`: never decide a call another verification is deciding.
  const lockFile = path.join(dir, "verify.lock");
  let lockFd: number;
  try {
    lockFd = openSync(lockFile, "wx", 0o600);
  } catch {
    return { ok: false, reason: "verification_in_progress" };
  }
  try {
    const ledgerFile = path.join(options.home, "ledger.jsonl");
    if (readLedger(ledgerFile).some((line) => line.type === "call_verdict" && line.callNumber === options.callNumber)) return { ok: false, reason: "already_decided" };
    // Requester-executor: also a saved verdict whose ledger line was never written counts (and gets its line).
    if (call.execution?.transport === "requester-executor") {
      const existing = existingVerdict(dir, call, ledgerFile, now);
      if (existing.found) {
        // A record that does not validate is reported as such, not passed off as a decision. A verified verdict
        // file without its ledger line is for `verifyCall` to check against the saved evidence; nothing is written.
        if ("broken" in existing) return { ok: false, reason: existing.broken };
        if ("orphanVerified" in existing) return { ok: false, reason: "verdict_ledger_line_missing" };
        return { ok: false, reason: "already_decided" };
      }
    }
    const verdict = decideVerdict({
      expect: { taskId: call.taskId, callNumber: call.callNumber, orderId: call.orderId, paymentId: call.paymentId, intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode, amounts: { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network } },
      earlyReason: reason,
      alreadyVerified: false,
      transport: call.execution?.transport === "witness" || call.execution?.transport === "requester-executor" ? call.execution.transport : "local",
    });
    writePrivateJson(path.join(dir, "verdict.json"), verdict);
    appendLedger(ledgerFile, { type: "call_verdict", callNumber: call.callNumber, orderId: call.orderId, verified: false, unverifiedReason: reason }, now);
    return { ok: true, verdict };
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(lockFile);
    } catch {
      // Reported by the next run.
    }
  }
}

/**
 * `recordUnverified`, then — the verdict being durable — the cleanup a decided call of the requester-executor
 * transport is owed (design 5.5: nothing of its session is kept). `recordUnverified` itself stays synchronous and
 * cannot wait for the transport; every caller that can await uses this instead, so that an uncontended decision
 * leaves no session output behind without any later call or resume. For the other transports it is `recordUnverified`.
 */
export async function recordUnverifiedThenCleanUp(transport: RequesterTransport | undefined, options: { readonly home: string; readonly callNumber: number }, reason: string, now: () => number = Date.now): Promise<{ ok: true; verdict: Verdict } | { ok: false; reason: string }> {
  const recorded = recordUnverified(options, reason, now);
  // Also when the call had been decided before (`already_decided`): cleaning again is harmless and may be a retry.
  if (transport !== undefined && (recorded.ok || recorded.reason === "already_decided")) await cleanUpDecidedCall(transport, options.home, options.callNumber);
  return recorded;
}

/**
 * The transport a call must be verified through: the one its execution was requested with (witness design 6.1).
 * A call without execution metadata predates the transport and is local. A mismatch is refused before collecting,
 * so a witness call can never be verified under the local rules (or another witness origin).
 */
function transportMismatch(call: CallRecord, transport: RequesterTransport): boolean {
  const recorded = call.execution?.transport ?? "local";
  if (recorded !== transport.kind) return true;
  // Both remote kinds are bound to one witness origin (it is in the text the payer signed).
  return recorded !== "local" && call.execution?.witnessOrigin !== transport.witnessOrigin;
}

/**
 * Requester-executor transport: whether a `collect` answer is NOT yet an ending of the call. `execution_unreachable`
 * (the session is still unknown, another process owns the session or the prove, or proving is held back) can still
 * be resolved by a later attempt; so can a `cleanup_unconfirmed` that is not this call's own recorded ending — the
 * data directory is quarantined because of another run and this call was only held back (requirements E-5). No
 * verdict is recorded for such an answer while a later attempt can still change it.
 */
function collectPending(collected: TransportCollectResult, dir: string): boolean {
  if ("bundle" in collected) return false;
  if (collected.earlyReason === "execution_unreachable") return true;
  return collected.earlyReason === "execution_failed" && collected.detail === "cleanup_unconfirmed" && readExecution(dir)?.session?.state !== "failed:cleanup_unconfirmed";
}

/**
 * Requester-executor transport: a verdict this call already has, whatever it says. In this mode a call is decided
 * once: a recorded verdict — verified or not — is returned as it was saved, nothing is collected, attested or
 * decided again, and no second line is written (so a call recorded as not verified never becomes verified later).
 * The saved `verdict.json` must be this call's and agree with the ledger's line. A verdict file without its ledger
 * line (the process died between the two writes) is completed with the line it was about to get, not decided anew.
 */
const BROKEN_VERDICT = "verdict_record_missing_or_modified";
type ExistingVerdict =
  | { readonly found: false }
  /** Recorded: the saved file validates and agrees with its ledger line (or was an unverified orphan, now completed). */
  | { readonly found: true; readonly verdict: Verdict }
  | { readonly found: true; readonly broken: string }
  /** A VERIFIED verdict file without a ledger line: recorded only if the saved evidence supports it (`verifyCall`). */
  | { readonly found: true; readonly orphanVerified: Verdict };

const VERDICT_KEYS: readonly string[] = ["version", "taskId", "callNumber", "orderId", "paymentId", "verified", "deliverable", "amounts", "unverifiedReason", "nonClaims"];
const VERDICT_OPTIONAL_KEYS: readonly string[] = ["router", "local", "proofCheck", "inboundPayment"];

/**
 * A saved verdict, validated as a whole before anything in it is used. Rules: a JSON object with exactly the keys of
 * a verdict; the version; this call's four identifiers; `verified` a boolean and `unverifiedReason` null or a
 * non-empty string, with `verified === true` exactly when the reason is null; `deliverable`, `amounts` and
 * `nonClaims` of their types; a verified verdict also carries the Router's checks, the local decryption (ok, with the
 * response digest) and a well-formed proof check. Anything else is not a verdict of this call.
 */
function parseSavedVerdict(saved: unknown, call: CallRecord, dir: string): Verdict | undefined {
  if (!isRecord(saved)) return undefined;
  const keys = Object.keys(saved);
  if (!VERDICT_KEYS.every((key) => Object.hasOwn(saved, key)) || !keys.every((key) => VERDICT_KEYS.includes(key) || VERDICT_OPTIONAL_KEYS.includes(key))) return undefined;
  if (saved["version"] !== VERDICT_VERSION) return undefined;
  if (saved["taskId"] !== call.taskId || saved["callNumber"] !== call.callNumber || saved["orderId"] !== call.orderId || saved["paymentId"] !== call.paymentId) return undefined;
  const verified = saved["verified"];
  const reason = saved["unverifiedReason"];
  if (typeof verified !== "boolean" || !(reason === null || (typeof reason === "string" && reason.length > 0))) return undefined;
  if (verified !== (reason === null)) return undefined;
  const deliverable = saved["deliverable"];
  if (!isRecord(deliverable) || !exactly(deliverable, ["present", "referencesResponse"]) || typeof deliverable["present"] !== "boolean" || typeof deliverable["referencesResponse"] !== "boolean") return undefined;
  if (deliverable["referencesResponse"] === true && !verified) return undefined;

  // The amounts are the call's own (R's record), field for field.
  const amounts = saved["amounts"];
  const expectedAmounts = { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network };
  if (!isRecord(amounts) || !sameJson(amounts, expectedAmounts)) return undefined;

  // The non-claims are this mode's list (a zUSDC call's payment lines may follow it).
  const nonClaims = saved["nonClaims"];
  if (!Array.isArray(nonClaims) || !nonClaims.every((line) => typeof line === "string" && line.length > 0)) return undefined;
  // The payment record is the call's own (R's `call.json`, the authority; written for a zUSDC call only): the verdict
  // carries exactly that record or none, and the list is the complete list `callNonClaims` gives for it — no line
  // more, none less. A verdict cannot add a payment record, a recipient check or a non-claim of its own.
  const recorded = (call as { readonly inboundPayment?: unknown }).inboundPayment;
  const callPayment = recorded === undefined ? undefined : parseInboundRecord(recorded);
  if (recorded !== undefined && callPayment === undefined) return undefined;
  const payment = saved["inboundPayment"];
  if ((payment === undefined) !== (callPayment === undefined) || (payment !== undefined && !sameJson(payment, callPayment))) return undefined;
  const expectedNonClaims = callNonClaims("requester-executor", callPayment);
  if (nonClaims.length !== expectedNonClaims.length || !expectedNonClaims.every((line, index) => nonClaims[index] === line)) return undefined;

  // The Router's checks: every member typed, and equal to what the SAVED Router projection (`status.json`, written
  // with the decision) yields by the same derivation. A verdict cannot state a status the saved evidence does not.
  const router = saved["router"];
  if (router !== undefined) {
    if (!isRecord(router) || !exactly(router, ROUTER_KEYS, ROUTER_OPTIONAL_KEYS)) return undefined;
    if (typeof router["status"] !== "string" || typeof router["tlsMode"] !== "string") return undefined;
    if (!ROUTER_FLAGS.every((key) => typeof router[key] === "boolean")) return undefined;
    if (!ROUTER_OPTIONAL_KEYS.every((key) => router[key] === undefined || typeof router[key] === "string")) return undefined;
    const projection = readJson(path.join(dir, "status.json"));
    if (projection === undefined || !sameJson(router, routerChecksOf(projection, { intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode }))) return undefined;
  }

  // The local decryption: typed; a response digest is 64 hex, a size a non-negative integer.
  const local = saved["local"];
  if (local !== undefined) {
    if (!isRecord(local) || !exactly(local, ["decryptOk", "verifiedBundleBeforeDecrypt"], ["responseSha256", "responseBytes"])) return undefined;
    if (typeof local["decryptOk"] !== "boolean" || typeof local["verifiedBundleBeforeDecrypt"] !== "boolean") return undefined;
    if (local["responseSha256"] !== undefined && !(typeof local["responseSha256"] === "string" && /^[0-9a-f]{64}$/.test(local["responseSha256"]))) return undefined;
    if (local["responseBytes"] !== undefined && !(typeof local["responseBytes"] === "number" && Number.isSafeInteger(local["responseBytes"]) && local["responseBytes"] >= 0)) return undefined;
  }
  const proofCheck = saved["proofCheck"];
  if (proofCheck !== undefined && (!verified || !parseProofCheck(proofCheck).ok)) return undefined;

  if (verified) {
    // The predicates a verified verdict was decided by, applied to the saved values: the Router's full predicate,
    // a successful decryption in which the binary verified the proof first, the proof check, and the saved response
    // being the bytes whose digest and size the verdict states.
    if (!isRecord(router) || failedRouterCheck(router as unknown as RouterChecks) !== undefined) return undefined;
    if (!isRecord(local) || local["decryptOk"] !== true || local["verifiedBundleBeforeDecrypt"] !== true || typeof local["responseSha256"] !== "string" || typeof local["responseBytes"] !== "number") return undefined;
    const response = readBounded(path.join(dir, "response.bin"), 64 * 1024);
    if (response === undefined || sha256Hex(response) !== local["responseSha256"] || response.length !== local["responseBytes"]) return undefined;
    const bundle = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    if (bundle === undefined || proofCheck === undefined) return undefined;
    if (proofCheckFailure(proofCheck, { paymentId: call.paymentId, decrypt: { ok: true, verifiedBundleBeforeDecrypt: true, responseSha256: local["responseSha256"], responseBytes: local["responseBytes"] }, decryptedBundleSha256: sha256Hex(bundle) }) !== undefined) return undefined;
    // The bundle binding (requirements E-7), with the audit's rule for this transport, on every return of a verified
    // verdict — recorded or not: the saved bundle is the one this requester published (the digest in its session
    // record, which is this call's and says `bundle_ready`), and the Router's saved projection attests exactly that
    // digest as `delivered_private`. The published file may be gone (it is not needed any more); a published file
    // that differs is a failure.
    const record = readExecution(dir);
    const session = record?.session;
    if (record === undefined || record.transport !== "requester-executor" || record.idempotencyKey !== call.execution?.idempotencyKey || record.witnessOrigin === undefined || record.witnessOrigin !== call.execution.witnessOrigin) return undefined;
    if (session?.state !== "bundle_ready" || typeof session.bundleSha256 !== "string" || session.bundleSha256 !== sha256Hex(bundle)) return undefined;
    const publishedFile = path.join(dir, LOCAL_BUNDLE_FILE);
    const published = readBounded(publishedFile, MAX_BUNDLE_BYTES);
    if (published === undefined ? existsSync(publishedFile) : !published.equals(bundle)) return undefined;
    const projection = readJson(path.join(dir, "status.json"));
    const priv = isRecord(projection) && isRecord(projection["private"]) ? projection["private"] : {};
    if (!isRecord(projection) || !routerBundleBound({ paymentId: projection["paymentId"], status: projection["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: bundle, gatewaySha256: session.bundleSha256 }).ok) return undefined;
  }
  return saved as unknown as Verdict;
}

const ROUTER_FLAGS: readonly string[] = ["intentMatches", "targetMatches", "requestLineMatches", "status200", "receiptRecorded", "deliveryProof", "tlsModeMatches"];
const ROUTER_KEYS: readonly string[] = ["status", "tlsMode", ...ROUTER_FLAGS];
const ROUTER_OPTIONAL_KEYS: readonly string[] = ["terminalReason", "inboundTxRef", "outboundTxRef"];
/** Exactly the required keys, plus any of the optional ones, and nothing else. */
function exactly(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}
/** Equal as saved JSON (absent members dropped, key order irrelevant). */
function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJson(JSON.parse(JSON.stringify(left)) as unknown) === canonicalJson(JSON.parse(JSON.stringify(right)) as unknown);
  } catch {
    return false;
  }
}

/** The ledger line a validated verdict gets. */
function appendVerdictLine(ledgerFile: string, call: CallRecord, verdict: Verdict, now: () => number): void {
  appendLedger(ledgerFile, { type: "call_verdict", callNumber: call.callNumber, orderId: call.orderId, verified: verdict.verified, ...(verdict.unverifiedReason === null ? {} : { unverifiedReason: verdict.unverifiedReason }), ...(verdict.router === undefined ? {} : { routerStatus: verdict.router.status }) }, now);
}

function existingVerdict(dir: string, call: CallRecord, ledgerFile: string, now: () => number): ExistingVerdict {
  const line = readLedger(ledgerFile)
    .filter((entry): entry is Extract<typeof entry, { type: "call_verdict" }> => entry.type === "call_verdict" && entry.callNumber === call.callNumber)
    .at(-1);
  const raw = readJson(path.join(dir, "verdict.json"));
  if (line === undefined && raw === undefined) return { found: false };
  const verdict = parseSavedVerdict(raw, call, dir);
  if (verdict === undefined) return { found: true, broken: BROKEN_VERDICT };
  if (line !== undefined) {
    // The validated file and the ledger must say the same thing: the same order, the same outcome, the same reason
    // and the same Router status.
    if (line.orderId !== call.orderId || line.verified !== verdict.verified || (line.unverifiedReason ?? null) !== verdict.unverifiedReason || line.routerStatus !== verdict.router?.status) return { found: true, broken: BROKEN_VERDICT };
    return { found: true, verdict };
  }
  // No ledger line: the process died between the two writes. A not-verified verdict claims nothing and is completed
  // from the file alone (its Router status, if it has one, was reconciled with the saved projection above). A
  // verified one is not taken on the file's word.
  //
  // Prerequisite for reaching this path after a REAL process death: `verify.lock` of this call. That lock has no
  // stale-owner detection (it is only an in-use marker, see `verifyExclusive`); a process that dies between the
  // verdict file and the ledger line leaves it behind, and every later verification answers
  // `verification_in_progress` until the lock file is removed by hand. Only then does this recovery run. (The
  // in-process tests reach it because their simulated death still runs the `finally` that removes the lock.)
  if (verdict.verified) return { found: true, orphanVerified: verdict };
  appendVerdictLine(ledgerFile, call, verdict, now);
  return { found: true, verdict };
}

/**
 * Whether the saved evidence supports a verified verdict file that has no ledger line: the read-only audit's own
 * derivation for this call (the Router's saved projection with its full predicate and the attested digest, the saved
 * bundle with that digest, the session record, the release, and a fresh decryption in which the binary verifies the
 * proof), with no disagreement between that evidence and the saved verdict.
 */
async function evidenceSupports(lab: Lab, home: string, call: CallRecord, ledgerFile: string): Promise<boolean> {
  try {
    const ledger = readLedger(ledgerFile);
    const reservation = ledger.find((line): line is Extract<typeof line, { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === call.callNumber);
    if (reservation === undefined) return false;
    // Loaded here, not at the top: the audit module reaches this one again through the hire orchestrator.
    const { auditCall } = await import("./audit.js");
    const { audit } = await auditCall(lab, home, reservation, ledger);
    return audit.derivedVerified && audit.savedVerified === true && audit.disagreements.length === 0;
  } catch {
    return false;
  }
}

/** The verified verdict saved for this call, if it is intact and is the verdict of this very call. */
function savedVerifiedVerdict(verdictFile: string, call: { taskId: string; callNumber: number; orderId: string; paymentId: string }): Verdict | undefined {
  const saved = readJson(verdictFile);
  if (!isRecord(saved) || saved["verified"] !== true || saved["unverifiedReason"] !== null) return undefined;
  if (saved["taskId"] !== call.taskId || saved["callNumber"] !== call.callNumber || saved["orderId"] !== call.orderId || saved["paymentId"] !== call.paymentId) return undefined;
  return saved as unknown as Verdict;
}

/**
 * Steps 8–10 of one call (design section 6): attest, read status and record from the Router, decrypt locally with
 * `--intent` and `--release`, and decide. The worker's statements are never an input; a call is verified only when
 * the Router's verification and the requester's own decryption both hold. Always ends with a recorded verdict.
 *
 * One verification per call at a time: runs in this process are queued, and a lock file in the call's private
 * directory keeps other processes out. Verifying a call that already has a recorded verified verdict returns that
 * verdict unchanged: it is not decided again, not replaced, and no second verified line is written.
 */
export async function verifyCall(deps: VerifyDeps, options: VerifyOptions): Promise<VerifyResult> {
  const key = path.resolve(callDirOf(options.home, options.callNumber));
  const previous = inProcess.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => verifyExclusive(deps, options));
  inProcess.set(key, run);
  try {
    return await run;
  } finally {
    if (inProcess.get(key) === run) inProcess.delete(key);
  }
}

async function verifyExclusive(deps: VerifyDeps, options: VerifyOptions): Promise<VerifyResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const loaded = loadCall(options.home, options.callNumber);
  if (loaded === undefined) return { ok: false, reason: "call_record_missing_or_modified" };
  if (loaded.call.deadlines === undefined) return { ok: false, reason: "call_was_not_handed_over" };

  // Cross-process exclusion. The lock is only an in-use marker: a lock left behind by a crashed run is not taken
  // over automatically (two runs could then both believe they hold it); it is reported and removed by hand.
  const lockFile = path.join(loaded.dir, "verify.lock");
  let lockFd: number | undefined;
  for (let attempt = 0; lockFd === undefined; attempt += 1) {
    try {
      lockFd = openSync(lockFile, "wx", 0o600);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      if (attempt >= LOCK_POLLS) return { ok: false, reason: "verification_in_progress" };
      await sleep(LOCK_POLL_MS);
    }
  }
  try {
    return await verifyLocked(deps, options, loaded, sleep);
  } finally {
    closeSync(lockFd);
    try {
      unlinkSync(lockFile);
    } catch {
      // The next run reports a lock it cannot take.
    }
  }
}

async function verifyLocked(deps: VerifyDeps, options: VerifyOptions, loaded: NonNullable<ReturnType<typeof loadCall>>, sleep: (ms: number) => Promise<void>): Promise<VerifyResult> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const { call, ownerKey, dir } = loaded;
  if (call.deadlines === undefined) return { ok: false, reason: "call_was_not_handed_over" };
  const ledgerFile = path.join(options.home, "ledger.jsonl");
  const verdictFile = path.join(dir, "verdict.json");
  if (call.execution?.transport === "requester-executor") {
    // Read under the lock: in this mode ANY verdict an earlier or concurrent run recorded is the call's verdict.
    const existing = existingVerdict(dir, call, ledgerFile, now);
    if (existing.found) {
      if ("broken" in existing) return { ok: false, reason: existing.broken };
      let verdict: Verdict;
      if ("orphanVerified" in existing) {
        // A verified verdict file whose ledger line was never written. It is recorded only if the saved evidence
        // supports it by the audit's own checks; otherwise nothing is appended and the record is reported.
        if (!(await evidenceSupports(deps.lab, options.home, call, ledgerFile))) return { ok: false, reason: BROKEN_VERDICT };
        appendVerdictLine(ledgerFile, call, existing.orphanVerified, now);
        verdict = existing.orphanVerified;
      } else {
        verdict = existing.verdict;
      }
      log(`requester: call ${call.callNumber} was already decided; returning the recorded verdict`);
      // A decided call keeps nothing of its session (design 5.5); asked again here in case an earlier attempt could not.
      await cleanUpDecidedCall(transportOf(deps, options), options.home, call.callNumber);
      return { ok: true, verdict, verdictFile, recorded: "earlier" };
    }
  }
  // Read under the lock: whatever an earlier or concurrent run recorded is visible here.
  const alreadyVerified = summarize(readLedger(ledgerFile)).verifiedOrderIds.has(call.orderId);
  if (alreadyVerified) {
    const saved = savedVerifiedVerdict(verdictFile, call);
    // The ledger says verified but the saved verdict is gone or is not this call's: report it; never decide again.
    if (saved === undefined) return { ok: false, reason: "verified_verdict_record_missing_or_modified" };
    log(`requester: call ${call.callNumber} was already VERIFIED; returning the recorded verdict`);
    return { ok: true, verdict: saved, verdictFile, recorded: "earlier" };
  }

  const expect: Expectation = {
    taskId: call.taskId,
    callNumber: call.callNumber,
    orderId: call.orderId,
    paymentId: call.paymentId,
    intentSha256: call.intentSha256,
    host: call.api.host,
    path: call.api.path,
    tlsMode: call.tls.mode,
    amounts: { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network },
  };

  // The bundle comes through the transport (design 6.1): the local worker's result, or the witness gateway's view.
  const transport = transportOf(deps, options);
  if (transportMismatch(call, transport)) return { ok: false, reason: "execution_transport_mismatch" };
  if (deps.proofMode === "router") {
    // D2-B seam: TS decryption and the Router-bound proof check are not built (D2 open; D2-A is the plan).
    return { ok: false, reason: "proof_mode_router_not_available" };
  }
  const collectOnce = async (): Promise<TransportCollectResult> => {
    try {
      return await transport.collect(call, { ownerKey });
    } catch {
      return { earlyReason: "execution_unreachable" };
    }
  };
  let collected = await collectOnce();
  if (transport.kind === "requester-executor") {
    // An answer that is not an ending is asked again, with pauses, for as long as a later attempt can still change
    // it. Only when that time has passed is it recorded: nothing can verify the call any more then.
    // "Can still change" is read from the transport's own durable state after EVERY answer, the last one included:
    // a session that has not started, one that is running (here or under another process), a finished one waiting
    // for its proof and a published bundle each have their own last moment (`sessionPhase`).
    let wait = PENDING_POLL_MS;
    while (collectPending(collected, dir)) {
      if (!("bundle" in collected) && collected.detail?.includes("cleanup_unconfirmed") === true) log(`requester: ${QUARANTINE_MESSAGE}`);
      const before = sessionPhase(dir, call.deadlines);
      if (now() >= before.until) {
        // One last look after the time has passed: the transport ends and cleans what it can by itself.
        collected = await collectOnce();
        if (!collectPending(collected, dir)) break;
        // That look may itself have moved the call on (a session found finished, a bundle found published): then
        // its new phase decides, with its own deadline.
        const after = sessionPhase(dir, call.deadlines);
        if (now() < after.until) continue;
        // Final. A call whose own record already says how it ended is recorded with that ending, not with the
        // fact that its record could not be collected at this moment.
        if (after.phase === "ended" && after.state !== undefined) collected = { earlyReason: "execution_failed", detail: after.state.slice(after.state.indexOf(":") + 1) };
        break;
      }
      log(`requester: call ${call.callNumber} is not decided yet (${"bundle" in collected ? "" : (collected.detail ?? collected.earlyReason)}); asking again`);
      await sleep(Math.min(wait, Math.max(1, before.until - now())));
      wait = Math.min(wait * 2, PENDING_POLL_MAX_MS);
      collected = await collectOnce();
    }
  }
  const worker: { result?: WorkResult; bundle?: Buffer; bundleSha256?: string; earlyReason?: string } =
    "bundle" in collected
      ? { bundle: collected.bundle, bundleSha256: collected.bundleSha256, ...(collected.result === undefined ? {} : { result: collected.result }) }
      : {
          // The local flow keeps its established reason codes (no_result, invalid_result, no_bundle).
          earlyReason: transport.kind === "local" ? (collected.detail ?? collected.earlyReason) : collected.detail === undefined ? collected.earlyReason : `${collected.earlyReason}:${collected.detail}`,
          ...(collected.result === undefined ? {} : { result: collected.result }),
        };
  if (worker.bundle !== undefined && sha256Hex(worker.bundle) !== worker.bundleSha256) {
    worker.earlyReason = "bundle_digest_mismatch";
    delete worker.bundle;
  }

  // Wait for the Router to recognise the session (only when there is a bundle to attest), bounded by its deadline.
  const readStatus = async (): Promise<unknown> => {
    try {
      const status = await deps.router.status(call.paymentId, ownerKey);
      return status.found ? status.projection : undefined;
    } catch {
      return undefined;
    }
  };
  let projection = await readStatus();
  if (worker.bundle !== undefined) {
    const until = call.deadlines.sessionBy + 60_000;
    while (isRecord(projection) && projection["status"] === "awaiting_session" && now() <= until) {
      await sleep(500);
      projection = await readStatus();
    }
  }

  // Attest with the worker's bundle (untrusted until the Router and the local decryption accept it).
  if (worker.bundle !== undefined && isRecord(projection) && projection["status"] === "attesting") {
    writePrivate(path.join(dir, "bundle.json"), worker.bundle);
    try {
      const result = await deps.router.privateAttest({ paymentId: call.paymentId, ownerKey, bundleB64: worker.bundle.toString("base64") });
      if (!result.ok) log(`requester: attest refused: ${result.error}`);
    } catch {
      log("requester: the attest response was lost; reading the recorded result from the Router");
    }
    projection = await readStatus();
  }

  // The Router's verification, as the Router itself reports it.
  const router = projection === undefined ? undefined : routerChecksOf(projection, expect);
  // The Router's authenticated projection as read for this decision: the read-only audit re-checks the attested digest.
  if (projection !== undefined) writePrivateJson(path.join(dir, "status.json"), projection);

  // Witness transport (6.3, both modes): the bytes R attested and now decrypts must equal the gateway's digest AND
  // the Router's attested `bundleSha256` from the authenticated projection, with status and attest result
  // `delivered_private`. Checked before ANY decryption in the witness flow, whatever the Router's status.
  let bindingFailure: string | undefined;
  if (transport.kind === "witness" && worker.bundle !== undefined) {
    const record = isRecord(projection) ? projection : {};
    const priv = isRecord(record["private"]) ? record["private"] : {};
    const onDisk = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    const bound = routerBundleBound({ paymentId: record["paymentId"], status: record["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: worker.bundle, gatewaySha256: worker.bundleSha256 ?? "" });
    if (!bound.ok || onDisk === undefined || !onDisk.equals(worker.bundle)) bindingFailure = "router_bundle_unbound";
  }
  // Requester-executor transport (design 5.6): the same rule with the LOCALLY recorded digest in the gateway's place.
  // The bytes R attested and now decrypts must be the bundle R itself published (its recorded sha256, the published
  // file, and the copy the decryption reads) AND the Router's attested `bundleSha256`, with status and attest result
  // `delivered_private`. Checked before any decryption, whatever the Router's status.
  if (transport.kind === "requester-executor" && worker.bundle !== undefined) {
    const record = isRecord(projection) ? projection : {};
    const priv = isRecord(record["private"]) ? record["private"] : {};
    const localSha256 = readExecution(dir)?.session?.bundleSha256;
    const published = readBounded(path.join(dir, LOCAL_BUNDLE_FILE), MAX_BUNDLE_BYTES);
    const onDisk = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
    const bound = localSha256 === undefined ? undefined : routerBundleBound({ paymentId: record["paymentId"], status: record["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: worker.bundle, gatewaySha256: localSha256 });
    if (bound?.ok !== true || published === undefined || !published.equals(worker.bundle) || onDisk === undefined || !onDisk.equals(worker.bundle)) bindingFailure = "router_bundle_unbound";
  }

  // The requester's own decryption: record from the Router, bundle from the worker, own keys, own final order,
  // always with --intent and --release.
  let decrypt: DecryptOutcome | undefined;
  if (bindingFailure === undefined && worker.bundle !== undefined && router !== undefined && TERMINAL.has(router.status) && existsSync(path.join(dir, "bundle.json"))) {
    let recordBytes: Buffer | undefined;
    try {
      const record = await deps.router.privateRecord({ paymentId: call.paymentId, ownerKey });
      if (record.ok) recordBytes = Buffer.from(record.recordB64, "base64");
    } catch {
      recordBytes = undefined;
    }
    if (recordBytes !== undefined) {
      writePrivate(path.join(dir, "record.json"), recordBytes);
      const name = `decrypt-${randomBytes(3).toString("hex")}`;
      const keys = path.join(dir, "keys");
      const run = await deps.lab.run(
        ["payer-decrypt", "--payer-dir", keys, "--order", path.join(dir, "order_final.json"), "--record", path.join(dir, "record.json"), "--bundle", path.join(dir, "bundle.json"), "--expect-host", call.api.host, "--expect-port", "443", "--expect-path", call.api.path, "--intent", path.join(dir, "intent.json"), "--release", path.join(dir, "release.json"), "--result-name", name],
        600_000,
        path.join(dir, `lab-${name}.log`),
      );
      const result = readJson(path.join(keys, `${name}_result.json`));
      const plaintext = readBounded(path.join(keys, `${name}.bin`), 64 * 1024);
      const ok = run.code === 0 && isRecord(result) && result["ok"] === true && plaintext !== undefined;
      decrypt = {
        ok,
        verifiedBundleBeforeDecrypt: isRecord(result) && result["verified_bundle_before_decrypt"] === true,
        // The digest is computed here from the decrypted bytes, not taken from anyone's claim.
        ...(ok && plaintext !== undefined ? { responseSha256: sha256Hex(plaintext), responseBytes: plaintext.length } : {}),
      };
      if (ok && plaintext !== undefined) writePrivate(path.join(dir, "response.bin"), plaintext);
    }
  }

  const verdict = decideVerdict({
    expect,
    ...(worker.earlyReason === undefined ? {} : { earlyReason: worker.earlyReason }),
    ...(router === undefined ? {} : { router }),
    ...(decrypt === undefined ? {} : { decrypt }),
    ...(worker.result === undefined ? {} : { result: worker.result }),
    ...(bindingFailure === undefined ? {} : { bindingFailure }),
    // D2-A: the binary on R verified the proof before decrypting (its own statement, read from its result file).
    ...(decrypt?.ok === true && decrypt.verifiedBundleBeforeDecrypt ? { proofCheck: { by: "requester" as const, verifiedBundleBeforeDecrypt: true as const } } : {}),
    ...(worker.bundleSha256 === undefined ? {} : { decryptedBundleSha256: worker.bundleSha256 }),
    alreadyVerified,
    transport: transport.kind,
  });
  writePrivateJson(verdictFile, verdict);
  appendLedger(ledgerFile, { type: "call_verdict", callNumber: call.callNumber, orderId: call.orderId, verified: verdict.verified, ...(verdict.unverifiedReason === null ? {} : { unverifiedReason: verdict.unverifiedReason }), ...(router === undefined ? {} : { routerStatus: router.status }) }, now);
  log(`requester: call ${call.callNumber} ${verdict.verified ? "VERIFIED" : `UNVERIFIED (${verdict.unverifiedReason ?? "unknown"})`}`);
  // The verdict is durable: from here nothing may be proved or attached for this call, so nothing of its session is
  // kept (design 5.5, requirements E-6). The transport's cleanup needs no prove lock; if another process holds the
  // call's session lock right now, the sweep of the next call or resume in this home does it.
  if (transport.kind === "requester-executor") await cleanUpDecidedCall(transport, options.home, call.callNumber);
  return { ok: true, verdict, verdictFile, recorded: "now" };
}

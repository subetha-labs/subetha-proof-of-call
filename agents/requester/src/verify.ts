import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";

import { routerBundleBound, type TransportCollectResult, type Verdict, type WorkResult } from "../../../packages/protocol/src/index.js";
import { readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { callDirOf, loadCall, transportOf, type CallRecord } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import type { RequesterTransport } from "./transport-local.js";
import { decideVerdict, routerChecksOf, type DecryptOutcome, type Expectation } from "./verdict.js";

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
    const verdict = decideVerdict({
      expect: { taskId: call.taskId, callNumber: call.callNumber, orderId: call.orderId, paymentId: call.paymentId, intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode, amounts: { upstream: call.amounts.upstream, routerFee: call.amounts.routerFee, workerReward: "0", asset: call.amounts.asset, network: call.amounts.network } },
      earlyReason: reason,
      alreadyVerified: false,
      transport: call.execution?.transport === "witness" ? "witness" : "local",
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
 * The transport a call must be verified through: the one its execution was requested with (witness design 6.1).
 * A call without execution metadata predates the transport and is local. A mismatch is refused before collecting,
 * so a witness call can never be verified under the local rules (or another witness origin).
 */
function transportMismatch(call: CallRecord, transport: RequesterTransport): boolean {
  const recorded = call.execution?.transport ?? "local";
  if (recorded !== transport.kind) return true;
  return recorded === "witness" && call.execution?.witnessOrigin !== transport.witnessOrigin;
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
  let collected: TransportCollectResult;
  try {
    collected = await transport.collect(call, { ownerKey });
  } catch {
    collected = { earlyReason: "execution_unreachable" };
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
  return { ok: true, verdict, verdictFile, recorded: "now" };
}

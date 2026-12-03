import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";

import { parseWorkResult, type Verdict, type WorkResult } from "../../../packages/protocol/src/index.js";
import { inside, readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { loadCall } from "./plan-call.js";
import type { RouterPort } from "./router.js";
import { decideVerdict, routerChecksOf, type DecryptOutcome, type Expectation } from "./verdict.js";

const MAX_BUNDLE_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const TERMINAL = new Set(["delivered_private", "unknown", "paid_data_unavailable", "rejected", "delivered"]);

export interface VerifyDeps {
  readonly router: RouterPort;
  readonly lab: Lab;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface VerifyOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly callNumber: number;
}

export type VerifyResult = { readonly ok: true; readonly verdict: Verdict; readonly verdictFile: string } | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads the worker's result as untrusted data. Returns the parsed result, the bundle bytes if usable, and an early reason. */
function readWorkerOutput(handoffCallDir: string, taskId: string, callNumber: number): { result?: WorkResult; bundle?: Buffer; earlyReason?: string } {
  const raw = readJson(path.join(handoffCallDir, "result.json"), MAX_RESULT_BYTES);
  if (raw === undefined) return { earlyReason: "no_result" };
  const parsed = parseWorkResult(raw);
  if (!parsed.ok || parsed.value.taskId !== taskId || parsed.value.callNumber !== callNumber) return { earlyReason: "invalid_result" };
  const result = parsed.value;
  if (result.bundleFile === undefined) return { result, earlyReason: "no_bundle" };
  const bundle = readBounded(inside(handoffCallDir, result.bundleFile), MAX_BUNDLE_BYTES);
  if (bundle === undefined || bundle.length === 0) return { result, earlyReason: "no_bundle" };
  return { result, bundle };
}

/**
 * Steps 8–10 of one call (design section 6): attest, read status and record from the Router, decrypt locally with
 * `--intent` and `--release`, and decide. The worker's statements are never an input; a call is verified only when
 * the Router's verification and the requester's own decryption both hold. Always ends with a recorded verdict.
 */
export async function verifyCall(deps: VerifyDeps, options: VerifyOptions): Promise<VerifyResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? (() => undefined);
  const loaded = loadCall(options.home, options.callNumber);
  if (loaded === undefined) return { ok: false, reason: "call_record_missing_or_modified" };
  const { call, ownerKey, dir } = loaded;
  if (call.deadlines === undefined) return { ok: false, reason: "call_was_not_handed_over" };
  const ledgerFile = path.join(options.home, "ledger.jsonl");
  const ledger = readLedger(ledgerFile);
  const alreadyVerified = summarize(ledger).verifiedOrderIds.has(call.orderId);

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

  const handoffCallDir = path.join(options.handoffDir, `call-${call.callNumber}`);
  const worker = readWorkerOutput(handoffCallDir, call.taskId, call.callNumber);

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

  // The requester's own decryption: record from the Router, bundle from the worker, own keys, own final order,
  // always with --intent and --release.
  let decrypt: DecryptOutcome | undefined;
  if (worker.bundle !== undefined && router !== undefined && TERMINAL.has(router.status) && existsSync(path.join(dir, "bundle.json"))) {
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
    alreadyVerified,
  });
  const verdictFile = path.join(dir, "verdict.json");
  writePrivateJson(verdictFile, verdict);
  appendLedger(ledgerFile, { type: "call_verdict", callNumber: call.callNumber, orderId: call.orderId, verified: verdict.verified, ...(verdict.unverifiedReason === null ? {} : { unverifiedReason: verdict.unverifiedReason }), ...(router === undefined ? {} : { routerStatus: router.status }) }, now);
  log(`requester: call ${call.callNumber} ${verdict.verified ? "VERIFIED" : `UNVERIFIED (${verdict.unverifiedReason ?? "unknown"})`}`);
  return { ok: true, verdict, verdictFile };
}

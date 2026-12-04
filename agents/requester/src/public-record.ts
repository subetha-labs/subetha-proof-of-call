/**
 * The public record of one call (specs/ens-identity.md section 3.5): the worker's signed claim plus the public part
 * of the requester's verdict. Built only from the saved verdict, the call record's public fields and the worker's
 * result. It never reads the owner key, the intent, the final order, the release or the decrypted response, and it
 * holds no local path.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parsePublicIndex, parseWorkResult, PUBLIC_INDEX_VERSION, PUBLIC_RECORD_VERSION, workerResultMessage, type PublicRecord, type WorkerResultClaim } from "../../../packages/protocol/src/index.js";
import { inside, readBounded, readJson, sha256Hex } from "../../../packages/runtime/src/fsutil.js";
import { loadCall, loadMandate } from "./plan-call.js";

export interface PublishOptions {
  readonly home: string;
  readonly handoffDir: string;
  readonly callNumber: number;
  readonly outDir: string;
}

export type PublishResult = { readonly ok: true; readonly recordPath: string; readonly records: readonly string[]; readonly record: PublicRecord } | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ROUTER_CHECKS = ["intentMatches", "targetMatches", "requestLineMatches", "status200", "receiptRecorded", "deliveryProof", "tlsModeMatches"] as const;
const LOCAL_CHECKS = ["decryptOk", "verifiedBundleBeforeDecrypt"] as const;

/** Builds the record. Refuses when the mandate names no ENS worker, there is no verdict, or the result is unsigned. */
export function buildPublicRecord(options: Omit<PublishOptions, "outDir">): { readonly ok: true; readonly record: PublicRecord } | { readonly ok: false; readonly reason: string } {
  const mandate = loadMandate(options.home);
  if (mandate === undefined) return { ok: false, reason: "no_valid_mandate" };
  const identity = mandate.workerIdentity;
  if (identity === undefined) return { ok: false, reason: "mandate_names_no_ens_worker" };
  const loaded = loadCall(options.home, options.callNumber);
  if (loaded === undefined) return { ok: false, reason: "call_record_missing_or_modified" };
  const { call, dir } = loaded;
  const verdict = readJson(path.join(dir, "verdict.json"));
  if (!isRecord(verdict) || typeof verdict["verified"] !== "boolean" || verdict["paymentId"] !== call.paymentId) return { ok: false, reason: "no_verdict_for_this_call" };
  const worker = isRecord(verdict["worker"]) ? verdict["worker"] : {};
  // Only a result the name's key really signed is published under the name.
  if (worker["signatureValid"] !== true || worker["ensName"] !== identity.ensName) return { ok: false, reason: "worker_signature_not_valid" };

  const handoffCallDir = path.join(options.handoffDir, `call-${call.callNumber}`);
  const parsed = parseWorkResult(readJson(path.join(handoffCallDir, "result.json"), 64 * 1024));
  if (!parsed.ok || parsed.value.identity === undefined || parsed.value.taskId !== call.taskId || parsed.value.callNumber !== call.callNumber) return { ok: false, reason: "worker_result_missing_or_unsigned" };
  const result = parsed.value;
  const bundle = result.bundleFile === undefined ? undefined : readBounded(inside(handoffCallDir, result.bundleFile), 256 * 1024);
  const claim: WorkerResultClaim = {
    taskId: call.taskId,
    callNumber: call.callNumber,
    ...(bundle === undefined || bundle.length === 0 ? {} : { bundleSha256: sha256Hex(bundle) }),
    deliverableSha256: sha256Hex(result.deliverable.text),
    ...(result.deliverable.responseSha256 === undefined ? {} : { responseSha256: result.deliverable.responseSha256 }),
  };
  if (workerResultMessage(claim) === undefined) return { ok: false, reason: "claim_not_in_form" };

  const router = isRecord(verdict["router"]) ? verdict["router"] : {};
  const local = isRecord(verdict["local"]) ? verdict["local"] : {};
  const checks: Record<string, boolean> = {};
  for (const key of ROUTER_CHECKS) if (typeof router[key] === "boolean") checks[key] = router[key];
  for (const key of LOCAL_CHECKS) if (typeof local[key] === "boolean") checks[key] = local[key];
  const tx = (value: unknown): string | undefined => (typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value) ? value : undefined);
  const inboundTxRef = tx(router["inboundTxRef"]);
  const outboundTxRef = tx(router["outboundTxRef"]);
  const reason = verdict["unverifiedReason"];
  return {
    ok: true,
    record: {
      version: PUBLIC_RECORD_VERSION,
      worker: { ensName: identity.ensName, chainId: identity.chainId },
      api: `${call.api.method} https://${call.api.host}${call.api.path}`,
      claim,
      deliverableText: result.deliverable.text,
      workerSignature: result.identity!,
      verdict: {
        verified: verdict["verified"],
        unverifiedReason: typeof reason === "string" ? reason : null,
        paymentId: call.paymentId,
        network: call.amounts.network,
        asset: call.amounts.asset,
        upstream: call.amounts.upstream,
        routerFee: call.amounts.routerFee,
        ...(inboundTxRef === undefined ? {} : { inboundTxRef }),
        ...(outboundTxRef === undefined ? {} : { outboundTxRef }),
        ...(typeof local["responseSha256"] === "string" ? { responseSha256: local["responseSha256"] } : {}),
        ...(typeof local["responseBytes"] === "number" ? { responseBytes: local["responseBytes"] } : {}),
        checks,
      },
    },
  };
}

/** Writes `<outDir>/<taskId>/call-<n>.json` and adds it to `<outDir>/index.json` (created when absent). */
export function publishRecord(options: PublishOptions): PublishResult {
  if (!Number.isSafeInteger(options.callNumber) || options.callNumber < 1) return { ok: false, reason: "call_number" };
  const built = buildPublicRecord(options);
  if (!built.ok) return built;
  const { record } = built;
  const recordPath = `${record.claim.taskId}/call-${record.claim.callNumber}.json`;
  const indexFile = path.join(options.outDir, "index.json");
  let records: string[] = [];
  if (existsSync(indexFile)) {
    const index = parsePublicIndex(readJson(indexFile));
    // One directory is one name's set of records.
    if (index === undefined || index.ensName !== record.worker.ensName) return { ok: false, reason: "out_dir_holds_another_index" };
    records = [...index.records];
  }
  if (!records.includes(recordPath)) records.push(recordPath);
  mkdirSync(path.join(options.outDir, record.claim.taskId), { recursive: true });
  writeFileSync(path.join(options.outDir, recordPath), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
  writeFileSync(indexFile, `${JSON.stringify({ version: PUBLIC_INDEX_VERSION, ensName: record.worker.ensName, records }, null, 2)}\n`, { mode: 0o644 });
  return { ok: true, recordPath, records, record };
}

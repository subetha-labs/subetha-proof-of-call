import { randomBytes } from "node:crypto";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

import { recoverMessageAddress } from "viem";

import { acceptanceText, answerSha256, answerTextFor, canonicalJson, claimsSha256, MAX_BUNDLE_BYTES, parseAgentAnswer, parseProofCheck, routerBundleBound, sha256Hex, type AgentAnswer, type HireRecord, type SuppliedEntry, type SupplyOutcome } from "../../../packages/protocol/src/index.js";
import { privateDir, readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { hireFile, readHire } from "./hire.js";
import { readLedger, type LedgerLine } from "./ledger.js";
import { callDirOf, loadMandate, type CallRecord } from "./plan-call.js";
import { decideTaskVerdict, recordedCalls } from "./task-verdict.js";
import { readExecution } from "./transport-local.js";
import { LOCAL_BUNDLE_FILE } from "./transport-requester-executor.js";
import { failedRouterCheck, proofCheckFailure, routerChecksOf } from "./verdict.js";

/**
 * Witness design 6.5: the read-only evidence audit. Validity is DERIVED from the saved evidence first — the Router
 * projection (full predicate), the bundle digests (saved bundle, gateway view, Router attest), the release, and a fresh
 * decryption into a temporary private directory (D2-A: the binary re-verifies the proof) — and only then compared with
 * the saved verdict and the ledger. Quotes are re-matched against the freshly decrypted bytes, and a hire's signatures
 * are re-verified over texts rebuilt from R's own inputs with supplied digests recomputed from the stored texts. It asks
 * no network service, appends nothing to the ledger and writes only `audit.json`. Every disagreement is reported;
 * damaged evidence is reported, not thrown.
 */
export interface CallAudit {
  readonly callNumber: number;
  /** What the evidence supports, independently of any saved verdict. */
  readonly derivedVerified: boolean;
  /** The saved verdict (`verdict.json`) and the ledger's verdict line, if any. */
  readonly savedVerified?: boolean;
  readonly ledgerVerified?: boolean;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly disagreements: readonly string[];
}

export interface AuditReport {
  readonly version: "subetha-audit-v1";
  readonly taskId: string;
  readonly calls: readonly CallAudit[];
  readonly hire?: { readonly acceptanceValid: boolean; readonly answerSignatureValid: boolean; readonly suppliedDigestsMatch: boolean; readonly disagreements: readonly string[] };
  /**
   * The task verdict recomputed from the evidence, compared with the saved `task-verdict.json`: its `claims` (each
   * claim's status, call number and where) and its whole `summary`. A missing saved verdict is `task_verdict_missing`.
   */
  readonly task?: { readonly quotesSaved?: string; readonly quotesRecomputed: string; readonly disagreements: readonly string[] };
  readonly disagreements: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function signedBy(text: string, signature: string, address: string): Promise<boolean> {
  try {
    return (await recoverMessageAddress({ message: text, signature: signature as `0x${string}` })) === address;
  } catch {
    return false;
  }
}

export interface Derived {
  readonly audit: CallAudit;
  readonly plaintext?: Buffer;
}

async function freshDecrypt(lab: Lab, home: string, dir: string, call: CallRecord): Promise<{ plaintext?: Buffer; binaryVerified: boolean }> {
  if (!existsSync(path.join(dir, "keys")) || !existsSync(path.join(dir, "record.json")) || !existsSync(path.join(dir, "bundle.json"))) return { binaryVerified: false };
  const temp = privateDir(path.join(home, `audit-${randomBytes(4).toString("hex")}`));
  try {
    cpSync(path.join(dir, "keys"), path.join(temp, "keys"), { recursive: true });
    const name = "audit";
    const run = await lab.run(["payer-decrypt", "--payer-dir", path.join(temp, "keys"), "--order", path.join(dir, "order_final.json"), "--record", path.join(dir, "record.json"), "--bundle", path.join(dir, "bundle.json"), "--expect-host", call.api.host, "--expect-port", "443", "--expect-path", call.api.path, "--intent", path.join(dir, "intent.json"), "--release", path.join(dir, "release.json"), "--result-name", name], 600_000, path.join(temp, "lab.log"));
    const result = readJson(path.join(temp, "keys", `${name}_result.json`));
    const plain = readBounded(path.join(temp, "keys", `${name}.bin`), 64 * 1024);
    if (run.code === 0 && isRecord(result) && result["ok"] === true && plain !== undefined) return { plaintext: plain, binaryVerified: result["verified_bundle_before_decrypt"] === true };
    return { binaryVerified: false };
  } catch {
    return { binaryVerified: false };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function auditCall(lab: Lab, home: string, reservation: Extract<LedgerLine, { type: "call_reserved" }>, ledger: readonly LedgerLine[]): Promise<Derived> {
  const callNumber = reservation.callNumber;
  const dir = callDirOf(home, callNumber);
  const out: string[] = [];
  const checks: Record<string, boolean> = {};
  const ledgerLine = ledger.filter((line): line is Extract<LedgerLine, { type: "call_verdict" }> => line.type === "call_verdict" && line.callNumber === callNumber).at(-1);
  const verdict = readJson(path.join(dir, "verdict.json"));
  const savedVerified = isRecord(verdict) ? verdict["verified"] === true && verdict["unverifiedReason"] === null : undefined;
  const ledgerVerified = ledgerLine?.verified;
  const callRaw = readJson(path.join(dir, "call.json"));
  const wellFormed = isRecord(callRaw) && callRaw["version"] === "subetha-call-v1" && isRecord(callRaw["api"]) && typeof callRaw["api"]["host"] === "string" && typeof callRaw["api"]["path"] === "string" && isRecord(callRaw["tls"]) && typeof callRaw["paymentId"] === "string" && typeof callRaw["orderId"] === "string" && typeof callRaw["intentSha256"] === "string" && typeof callRaw["taskId"] === "string";
  const call = wellFormed ? (callRaw as unknown as CallRecord) : undefined;
  const base = { callNumber, ...(savedVerified === undefined ? {} : { savedVerified }), ...(ledgerVerified === undefined ? {} : { ledgerVerified }) };
  if (call === undefined) {
    return { audit: { ...base, derivedVerified: false, checks: { callRecordPresent: false }, disagreements: savedVerified === true || ledgerVerified === true ? ["call_record_missing_or_malformed"] : [] } };
  }
  checks["callMatchesReservation"] = call.paymentId === reservation.paymentId && call.orderId === reservation.orderId && call.intentSha256 === reservation.intentSha256;
  const intent = readBounded(path.join(dir, "intent.json"), 1024 * 1024);
  checks["intentMatchesCall"] = intent !== undefined && sha256Hex(intent) === call.intentSha256;

  // The Router's full predicate on the saved projection of THIS purchase.
  const status = readJson(path.join(dir, "status.json"));
  const statusRecord = isRecord(status) ? status : {};
  checks["statusIsThisPurchase"] = statusRecord["paymentId"] === call.paymentId;
  const routerFailure = failedRouterCheck(routerChecksOf(statusRecord, { intentSha256: call.intentSha256, host: call.api.host, path: call.api.path, tlsMode: call.tls.mode }));
  checks["routerPredicateHolds"] = routerFailure === undefined;

  // Digests: saved bundle, Router attest (when present; required for the witness and the requester-executor
  // transports), and the gateway view (witness) or the requester's own session record (requester-executor).
  const bundle = readBounded(path.join(dir, "bundle.json"), MAX_BUNDLE_BYTES);
  const bundleSha = bundle === undefined ? undefined : sha256Hex(bundle);
  const priv = isRecord(statusRecord["private"]) ? statusRecord["private"] : {};
  const witness = call.execution?.transport === "witness";
  if (witness) {
    const view = readExecution(dir)?.lastView;
    const gatewaySha = isRecord(view) && isRecord(view["bundle"]) && typeof view["bundle"]["sha256"] === "string" ? view["bundle"]["sha256"] : undefined;
    checks["bundleMatchesGateway"] = bundleSha !== undefined && gatewaySha === bundleSha;
    checks["bundleBoundToRouterAttest"] = bundle !== undefined && gatewaySha !== undefined && routerBundleBound({ paymentId: statusRecord["paymentId"], status: statusRecord["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: bundle, gatewaySha256: gatewaySha }).ok;
  } else if (call.execution?.transport === "requester-executor") {
    // Requester-executor design 6: no gateway view is involved. The saved bundle is the one this requester published
    // (its recorded sha256, and the published file if it is still there), the Router attested exactly that digest
    // (required here, not optional), and the session record is this call's and says the bundle was published.
    const record = readExecution(dir);
    const session = record?.session;
    const localSha = typeof session?.bundleSha256 === "string" ? session.bundleSha256 : undefined;
    const published = readBounded(path.join(dir, LOCAL_BUNDLE_FILE), MAX_BUNDLE_BYTES);
    checks["bundleMatchesLocalSession"] = bundleSha !== undefined && localSha === bundleSha && (published === undefined ? !existsSync(path.join(dir, LOCAL_BUNDLE_FILE)) : sha256Hex(published) === bundleSha);
    checks["bundleBoundToRouterAttest"] = bundle !== undefined && localSha !== undefined && routerBundleBound({ paymentId: statusRecord["paymentId"], status: statusRecord["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: bundle, gatewaySha256: localSha }).ok;
    checks["sessionRecordIsThisCall"] =
      record !== undefined && record.transport === "requester-executor" && record.idempotencyKey === call.execution.idempotencyKey && record.witnessOrigin !== undefined && record.witnessOrigin === call.execution.witnessOrigin && session?.state === "bundle_ready";
  } else if (isRecord(priv["attest"])) {
    checks["bundleMatchesRouterAttest"] = bundleSha !== undefined && priv["attest"]["bundleSha256"] === bundleSha && priv["attest"]["result"] === "delivered_private";
  }
  const release = readJson(path.join(dir, "release.json"), 64 * 1024);
  checks["releaseIsThisPurchase"] = isRecord(release) && release["intent_sha256"] === call.intentSha256;

  // A fresh decryption (D2-A: the binary verifies the proof before decrypting).
  const fresh = await freshDecrypt(lab, home, dir, call);
  checks["freshDecryptOk"] = fresh.plaintext !== undefined;
  checks["proofVerifiedByBinary"] = fresh.binaryVerified;
  const derivedVerified = Object.values(checks).every((value) => value);

  // Only now compare with what was saved.
  if (savedVerified !== undefined && savedVerified !== derivedVerified) out.push(`saved_verdict_${savedVerified ? "verified" : "unverified"}_but_evidence_${derivedVerified ? "supports" : "does_not_support"}`);
  if (ledgerVerified !== undefined && ledgerVerified !== derivedVerified) out.push(`ledger_verdict_${ledgerVerified ? "verified" : "unverified"}_but_evidence_${derivedVerified ? "supports" : "does_not_support"}`);
  if (ledgerLine !== undefined && savedVerified === undefined) out.push("verdict_file_missing");
  if (derivedVerified && fresh.plaintext !== undefined) {
    const freshSha = sha256Hex(fresh.plaintext);
    const saved = readBounded(path.join(dir, "response.bin"), 64 * 1024);
    if (saved === undefined || sha256Hex(saved) !== freshSha) out.push("saved_response_differs");
    const local = isRecord(verdict) && isRecord(verdict["local"]) ? verdict["local"] : {};
    if (savedVerified === true && local["responseSha256"] !== freshSha) out.push("verdict_response_digest_differs");
  }
  // The saved verdict and the ledger line must be THIS call's (as `recordedCalls` requires).
  if (isRecord(verdict) && (verdict["callNumber"] !== callNumber || verdict["orderId"] !== reservation.orderId || verdict["paymentId"] !== call.paymentId || verdict["taskId"] !== call.taskId)) out.push("saved_verdict_identity_differs");
  if (ledgerLine !== undefined && ledgerLine.orderId !== reservation.orderId) out.push("ledger_verdict_identity_differs");
  if (savedVerified === true && isRecord(verdict)) {
    // The STORED proof check is what is checked; a missing one is not replaced by a successful assertion.
    const stored = verdict["proofCheck"];
    if (stored === undefined) out.push("stored_proof_check_missing");
    else if (!parseProofCheck(stored).ok) out.push("stored_proof_check_invalid");
    const failure = stored === undefined ? undefined : proofCheckFailure(stored, { paymentId: call.paymentId, decrypt: { ok: fresh.plaintext !== undefined, verifiedBundleBeforeDecrypt: fresh.binaryVerified }, ...(bundleSha === undefined ? {} : { decryptedBundleSha256: bundleSha }) });
    if (failure !== undefined) out.push(`stored_proof_check_fails:${failure}`);
  }
  if (derivedVerified !== true && (savedVerified === true || ledgerVerified === true)) {
    for (const [key, value] of Object.entries(checks)) if (!value) out.push(`failed:${key}`);
  }
  return { audit: { ...base, derivedVerified, checks, disagreements: out }, ...(derivedVerified && fresh.plaintext !== undefined ? { plaintext: fresh.plaintext } : {}) };
}

/** Supplied entries rebuilt from the stored TEXTS (digests recomputed), plus whether the stored digests agree. */
export function suppliedFromTexts(record: HireRecord): { entries: SuppliedEntry[]; consistent: boolean; complete: boolean } {
  let consistent = true;
  let complete = true;
  const entries = record.supplied.map((item) => {
    // A stored digest is never substituted for a missing text: the transcript is then not reconstructible.
    if (typeof item.text !== "string") {
      complete = false;
      consistent = false;
    }
    const digest = typeof item.text === "string" ? sha256Hex(item.text) : undefined;
    if (digest !== undefined && item.textSha256 !== digest) consistent = false;
    return { seq: item.seq, outcome: item.outcome as SupplyOutcome, ...(item.callNumber === undefined ? {} : { callNumber: item.callNumber }), ...(digest === undefined ? {} : { textSha256: digest }) };
  });
  return { entries, consistent, complete };
}

/**
 * Where a task's worker answer is: an ENS hire (a hire record in the requester home) keeps it in the home
 * (`worker-answer.json`, the auditor's default, so no option); a local task in its hand-off directory (`answer.json`).
 */
export function answerOptionFor(home: string, handoffDir: string): { readonly answerFile?: string } {
  return existsSync(hireFile(home)) ? {} : { answerFile: path.join(handoffDir, "answer.json") };
}

/** `answerFile`: where the worker's answer is (the hire's `worker-answer.json` by default; a local task's `answer.json`). */
export async function auditTask(deps: { readonly lab: Lab }, options: { readonly home: string; readonly answerFile?: string }): Promise<{ ok: true; report: AuditReport; file: string } | { ok: false; reason: string }> {
  const home = options.home;
  const mandate = loadMandate(home);
  if (mandate === undefined) return { ok: false, reason: "mandate_missing_or_invalid" };
  let ledger: LedgerLine[];
  try {
    ledger = readLedger(path.join(home, "ledger.jsonl"));
  } catch {
    return { ok: false, reason: "ledger_unreadable" };
  }
  const derived = new Map<number, Derived>();
  for (const line of ledger) {
    if (line.type !== "call_reserved") continue;
    try {
      derived.set(line.callNumber, await auditCall(deps.lab, home, line, ledger));
    } catch {
      // A damaged record is reported for this call; the other calls are still audited.
      derived.set(line.callNumber, { audit: { callNumber: line.callNumber, derivedVerified: false, checks: {}, disagreements: ["call_evidence_unreadable"] } });
    }
  }
  const calls = [...derived.values()].map((entry) => entry.audit);

  const answerRaw = readJson(options.answerFile ?? path.join(home, "worker-answer.json"), 64 * 1024);
  const parsedAnswer = answerRaw === undefined ? undefined : parseAgentAnswer(answerRaw);
  const answer: AgentAnswer | undefined = parsedAnswer?.ok === true ? parsedAnswer.value : undefined;

  let hire: AuditReport["hire"];
  const record: HireRecord | undefined = readHire(home);
  const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
  const hireWellFormed = record !== undefined && isRecord(record.worker) && Array.isArray(record.supplied) && Array.isArray(record.seqs);
  if (record !== undefined && !hireWellFormed) hire = { acceptanceValid: false, answerSignatureValid: false, suppliedDigestsMatch: false, disagreements: ["hire_record_malformed"] };
  else if (record !== undefined && record.worker.kind === "ens") {
    const out: string[] = [];
    let acceptance: string | undefined;
    try {
      acceptance = isRecord(input) ? acceptanceText(input["hire"] as never, input["task"] as never) : undefined;
    } catch {
      acceptance = undefined;
    }
    if (acceptance === undefined) out.push("hire_input_missing_or_invalid");
    else if (record.acceptance !== undefined && record.acceptance.text !== acceptance) out.push("acceptance_text_differs");
    const acceptanceValid = acceptance !== undefined && record.acceptance !== undefined && (await signedBy(acceptance, record.acceptance.signature, record.worker.address));
    if (acceptanceValid !== (record.acceptance?.valid === true)) out.push("acceptance_validity_differs");
    const supplied = suppliedFromTexts(record);
    if (!supplied.consistent) out.push("supplied_digest_mismatch");
    let answerSignatureValid = false;
    if (record.result !== undefined) {
      if (answer === undefined) out.push("worker_answer_missing_or_invalid");
      else if (!supplied.complete) out.push("supplied_transcript_not_reconstructible");
      else if (acceptance !== undefined) {
        try {
          answerSignatureValid =
            answerSha256(answer.answer) === record.result.answerSha256 &&
            claimsSha256(answer.claims) === record.result.claimsSha256 &&
            (await signedBy(answerTextFor(acceptance, { taskId: answer.taskId, answer: answer.answer, claims: answer.claims }, supplied.entries), record.result.signature, record.worker.address));
        } catch {
          answerSignatureValid = false;
        }
      }
      if (answerSignatureValid !== record.result.valid) out.push("answer_validity_differs");
    }
    hire = { acceptanceValid, answerSignatureValid, suppliedDigestsMatch: supplied.consistent, disagreements: out };
  }

  // Quotes re-matched against the FRESHLY decrypted bytes and the derived validity, not the saved ones.
  const freshCalls = recordedCalls(home, ledger).map((call) => {
    const entry = derived.get(call.callNumber);
    const verified = entry?.audit.derivedVerified === true && entry.plaintext !== undefined;
    const { response: _saved, responseSha256: _savedSha, ...rest } = call;
    return { ...rest, verified, unverifiedReason: verified ? null : call.unverifiedReason ?? "not_verified", ...(verified ? { response: entry!.plaintext!, responseSha256: sha256Hex(entry!.plaintext!) } : {}) };
  });
  const recomputed = decideTaskVerdict({ mandate, ledger, calls: freshCalls, ...(answer === undefined ? {} : { answer }) });
  const saved = readJson(path.join(home, "task-verdict.json"), 1024 * 1024);
  const savedQuotes = isRecord(saved) && isRecord(saved["summary"]) && typeof saved["summary"]["quotes"] === "string" ? saved["summary"]["quotes"] : undefined;
  const taskOut: string[] = [];
  if (!isRecord(saved)) taskOut.push("task_verdict_missing");
  else {
    if (savedQuotes !== recomputed.summary.quotes) taskOut.push("quotes_differ");
    // Everything else the saved verdict states about the claims and the totals, compared in full: canonical JSON of
    // both as they would be saved (a JSON round trip drops undefined fields, as writing the file does).
    const asSaved = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
    const same = (value: unknown, expected: unknown): boolean => {
      try {
        return canonicalJson(asSaved(value)) === canonicalJson(asSaved(expected));
      } catch {
        return false;
      }
    };
    if (!same(saved["claims"], recomputed.claims)) taskOut.push("claims_differ");
    if (!same(saved["summary"], recomputed.summary)) taskOut.push("summary_differs");
    if (!same(saved["taskId"], recomputed.taskId)) taskOut.push("task_id_differs");
  }
  if (answerRaw !== undefined && answer === undefined) taskOut.push("answer_malformed");
  const task = { ...(savedQuotes === undefined ? {} : { quotesSaved: savedQuotes }), quotesRecomputed: recomputed.summary.quotes, disagreements: taskOut };

  const disagreements = calls.reduce((sum, call) => sum + call.disagreements.length, 0) + (hire?.disagreements.length ?? 0) + task.disagreements.length;
  const report: AuditReport = { version: "subetha-audit-v1", taskId: mandate.taskId, calls, ...(hire === undefined ? {} : { hire }), task, disagreements };
  const file = path.join(home, "audit.json");
  writePrivateJson(file, report);
  return { ok: true, report, file };
}

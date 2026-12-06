import { randomBytes } from "node:crypto";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

import { recoverMessageAddress } from "viem";

import {
  acceptanceExecutorOf,
  acceptanceSha256V2,
  acceptanceText,
  acceptanceTextV2,
  answerSha256,
  answerTextFor,
  answerTextV2,
  suppliedRowsSha256V2,
  canonicalJson,
  claimsSha256,
  inboundAssetOf,
  MAX_BUNDLE_BYTES,
  parseAgentAnswer,
  parseProofCheck,
  parseTaskBodyV2,
  routerBundleBound,
  sha256Hex,
  TASK_BODY_V2_VERSION,
  type AgentAnswer,
  type HireRecord,
  type SuppliedEntry,
  type SupplyOutcome,
  type Verdict,
} from "../../../packages/protocol/src/index.js";
import { privateDir, readBounded, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { hireFile, readHire } from "./hire.js";
import { readLedger, type LedgerLine } from "./ledger.js";
import { callDirOf, callKindOf, callModeConsistent, callWitnessOriginOf, inboundPaymentOf, loadMandate, type CallRecord } from "./plan-call.js";
import { decideTaskVerdict, recordedCalls } from "./task-verdict.js";
import { readExecution } from "./transport-local.js";
import { LOCAL_BUNDLE_FILE } from "./transport-requester-executor.js";
import { attributionMember, failedRouterCheck, proofCheckFailure, routerChecksOf } from "./verdict.js";
import { workerAttributionOf, workerBundleRecord } from "./verify.js";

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
  /**
   * Worker-executor calls only (worker-executor design 8.4): "worker attributed" recomputed from the saved files —
   * each piece of evidence revalidated, not trusted — for the derived validity above. Absent in the other modes.
   */
  readonly attribution?: NonNullable<Verdict["attribution"]>;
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

/**
 * Worker-executor mode: the hire's v2 acceptance text REBUILT from R's own inputs (`hire-input.json`: the hire
 * binding, the task body and the hire's own API targets) and the call's witness origin. The one value R's inputs do
 * not hold — the worker's binary digest — is read from the saved text, so the comparison the caller makes covers
 * every line but that digest (whose check against the published pins is the hire's, at acceptance). `undefined` when
 * the inputs do not yield a v2 text: the acceptance is then not reconstructible.
 */
export function rebuiltAcceptanceV2(home: string, witnessOrigin: string): string | undefined {
  try {
    const input = readJson(path.join(home, "hire-input.json"), 256 * 1024);
    const saved = readHire(home)?.acceptance?.text;
    if (!isRecord(input) || typeof saved !== "string") return undefined;
    const commitment = acceptanceExecutorOf(saved);
    if (!commitment.ok) return undefined;
    const body = input["task"];
    if (!isRecord(body)) return undefined;
    let task: unknown = body;
    if (body["version"] !== TASK_BODY_V2_VERSION) {
      // A v1 body kept with the hire's own targets beside it: the v2 body the hire sent is those two together.
      const apis = Array.isArray(input["apis"]) ? (input["apis"] as readonly unknown[]) : [];
      const entries = Array.isArray(body["apis"]) ? (body["apis"] as readonly unknown[]) : [];
      task = {
        version: TASK_BODY_V2_VERSION,
        taskId: body["taskId"],
        instruction: body["instruction"],
        apis: entries.map((entry) => {
          const own = apis.find((api) => isRecord(api) && isRecord(entry) && api["id"] === entry["id"]);
          const target = isRecord(own) && isRecord(own["target"]) ? own["target"] : {};
          return { id: isRecord(entry) ? entry["id"] : undefined, description: isRecord(entry) ? entry["description"] : undefined, target: { scheme: "https", host: target["host"], port: 443, path: target["path"], method: target["method"] } };
        }),
        maxCalls: body["maxCalls"],
      };
    }
    const parsed = parseTaskBodyV2(task);
    if (!parsed.ok) return undefined;
    return acceptanceTextV2(input["hire"] as never, parsed.value, { deliverySha256: commitment.value.deliverySha256, witnessOrigin });
  } catch {
    return undefined;
  }
}

/**
 * Whether the three places that hold a call's payment record agree (requester-executor design 6, 14.3, 14.4), from
 * the saved files only. The rules, each with its finding:
 *  - the task's asset is the MANDATE's (`inboundAssetOf(mandate.inbound)`): a call of a zUSDC task has the record in
 *    `call.json`, with `asset: "zusdc"` (`inbound_payment_missing`, `inbound_payment_asset_differs`); a call of any
 *    other task has none (`inbound_payment_unexpected`); a member that is not a record is
 *    `inbound_payment_malformed`;
 *  - the recorded recipient is the one the saved quote named for this order — its `private.inbound.payTo` and the
 *    `payTo` of the offer that was signed (hex case ignored) — `inbound_payment_recipient_differs`;
 *  - every `call_purchase` line of the call that carries a record carries THIS record, a line of a call without one
 *    carries none, and every purchase line from the signature on (any outcome but `not_signed`) of a call with the
 *    record carries it — `inbound_payment_ledger_differs`;
 *  - the saved verdict, when there is one, carries exactly this record, or none for a call without one —
 *    `inbound_payment_verdict_differs`.
 */
function inboundPaymentFindings(home: string, dir: string, callRaw: Readonly<Record<string, unknown>>, verdict: unknown, ledger: readonly LedgerLine[], callNumber: number): string[] {
  const out: string[] = [];
  const recorded = inboundPaymentOf(callRaw);
  const payment = recorded.ok ? recorded.payment : undefined;
  if (!recorded.ok) out.push("inbound_payment_malformed");
  const mandate = loadMandate(home);
  const expected = mandate !== undefined && inboundAssetOf(mandate.inbound)?.asset === "zusdc";
  if (recorded.ok && expected && payment === undefined) out.push("inbound_payment_missing");
  if (payment !== undefined && !expected) out.push("inbound_payment_unexpected");
  if (payment !== undefined && expected && payment.asset !== "zusdc") out.push("inbound_payment_asset_differs");
  if (payment !== undefined) {
    const quote = readJson(path.join(dir, "quote.json"), 256 * 1024);
    const priv = isRecord(quote) && isRecord(quote["private"]) ? quote["private"] : {};
    const inbound = isRecord(priv["inbound"]) ? priv["inbound"] : {};
    const source = isRecord(quote) && isRecord(quote["source"]) ? quote["source"] : {};
    const offer = isRecord(source["offer"]) ? source["offer"] : {};
    const same = (value: unknown): boolean => typeof value === "string" && value.toLowerCase() === payment.recipient.toLowerCase();
    if (!same(inbound["payTo"]) || !same(offer["payTo"])) out.push("inbound_payment_recipient_differs");
  }
  const purchases = ledger.filter((line): line is Extract<LedgerLine, { type: "call_purchase" }> => line.type === "call_purchase" && line.callNumber === callNumber);
  const lineAgrees = purchases.every((line) => {
    const carried: unknown = line.inboundPayment;
    if (carried === undefined) return payment === undefined || line.outcome === "not_signed";
    return payment !== undefined && sameJson(carried, payment);
  });
  if (!lineAgrees) out.push("inbound_payment_ledger_differs");
  if (isRecord(verdict)) {
    const carried = verdict["inboundPayment"];
    if (carried === undefined ? payment !== undefined : payment === undefined || !sameJson(carried, payment)) out.push("inbound_payment_verdict_differs");
  }
  return out;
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
  // What the records say about the call's mode must agree (the call record's `planned`, the reservation line, the
  // execution request). A disagreement is a finding of its own, and such a call is not derived as verified: no mode's
  // rules are applied to it by choice.
  const modeConsistent = callModeConsistent(call, reservation);
  if (!modeConsistent) {
    checks["callModeConsistent"] = false;
    out.push("call_record_inconsistent");
  }
  // The payment record of a call paid in zUSDC (requester-executor design 6, 14.3): `call.json` is the authority, and
  // the ledger's purchase lines and the saved verdict must say the same. Findings of their own (they do not change
  // what the evidence derives about the proof); a USDC call has the record nowhere and adds nothing here.
  for (const finding of inboundPaymentFindings(home, dir, callRaw as Record<string, unknown>, verdict, ledger, callNumber)) out.push(finding);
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
  } else if (callKindOf(call) === "worker-executor") {
    // Worker-executor design 8.2, 8.4: the saved bundle is the one this requester received from the worker for THIS
    // call (the digest R computed of those bytes when they arrived, in its own record), and the Router attested
    // exactly that digest (required). Nothing the worker said is an input.
    const own = workerBundleRecord(dir, call);
    checks["bundleMatchesWorkerRecord"] = bundleSha !== undefined && own.bundleSha256 === bundleSha;
    checks["bundleBoundToRouterAttest"] = bundle !== undefined && own.bundleSha256 !== undefined && routerBundleBound({ paymentId: statusRecord["paymentId"], status: statusRecord["status"], attest: priv["attest"] }, { paymentId: call.paymentId, bundleBytes: bundle, gatewaySha256: own.bundleSha256 }).ok;
    checks["executionRecordIsThisCall"] = own.isThisCall;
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
  // Worker-executor (design 8.4): the second predicate, recomputed from the saved files for the DERIVED validity and
  // revalidated rather than trusted — the grant's text, digest and payer signature; the acceptance rebuilt from R's
  // own hire inputs, its digest and the worker's signature; the saved grant view; the worker's statement over the
  // exact saved bundle bytes. A missing or inconsistent file fails the piece of evidence it belongs to. Only then is
  // the result compared with the saved verdict and the ledger line.
  let attribution: NonNullable<Verdict["attribution"]> | undefined;
  // The call's own record says the mode: its execution request, or — a call that ended before one existed — the mode
  // it was planned in. Such a call is never derived as verified, so its attribution is the not-verified one; a saved
  // verdict that states anything else is reported like any other.
  if (callKindOf(call) === "worker-executor") {
    const origin = callWitnessOriginOf(call);
    // An acceptance that cannot be rebuilt is not replaced by the saved text: the empty text equals no acceptance.
    const rebuiltAcceptance = (origin === undefined ? undefined : rebuiltAcceptanceV2(home, origin)) ?? "";
    attribution = attributionMember(derivedVerified, workerAttributionOf({ home, dir, call, verified: derivedVerified, rebuiltAcceptance }));
    const saved = isRecord(verdict) ? verdict["attribution"] : undefined;
    if (isRecord(verdict) && !isRecord(saved)) out.push("saved_attribution_missing");
    else if (isRecord(saved)) {
      if (saved["attributed"] === true && !attribution.attributed) out.push("saved_verdict_attributed_but_evidence_does_not_support");
      else if (!sameJson(saved, attribution)) out.push("saved_attribution_differs");
    }
    const lineAttributed = ledgerLine?.attributed;
    if (ledgerLine !== undefined && lineAttributed !== attribution.attributed) out.push(lineAttributed === true ? "ledger_verdict_attributed_but_evidence_does_not_support" : "ledger_attribution_differs");
  }
  return { audit: { ...base, derivedVerified, checks, ...(attribution === undefined ? {} : { attribution }), disagreements: out }, ...(derivedVerified && fresh.plaintext !== undefined ? { plaintext: fresh.plaintext } : {}) };
}

/** Equal as saved JSON (absent members dropped, key order irrelevant). */
function sameJson(left: unknown, right: unknown): boolean {
  try {
    return canonicalJson(JSON.parse(JSON.stringify(left)) as unknown) === canonicalJson(JSON.parse(JSON.stringify(right)) as unknown);
  } catch {
    return false;
  }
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

/**
 * The hire section of a worker-executor hire (worker-executor design 3.5: acceptance, supply and answer v2), from R's
 * own records only:
 *  - the acceptance text is rebuilt from the hire inputs (`rebuiltAcceptanceV2`) and the worker's signature checked
 *    over the rebuilt text;
 *  - the supplied rows `[seq, outcome, callNumber|null, responseSha256|null]` are rebuilt from the hire record's
 *    outcomes and, for a `verified` row, the sha256 of the bytes THIS audit freshly decrypted for that call — never a
 *    saved digest; a `verified` row whose call the audit does not derive as verified makes the rows not reconstructible;
 *  - the answer's signature is checked over the v2 answer text built from those.
 */
async function auditHireV2(home: string, record: HireRecord, workerAddress: string, answer: AgentAnswer | undefined, derived: ReadonlyMap<number, Derived>): Promise<NonNullable<AuditReport["hire"]>> {
  const out: string[] = [];
  const saved = record.acceptance!;
  const commitment = acceptanceExecutorOf(saved.text);
  const acceptance = commitment.ok ? rebuiltAcceptanceV2(home, commitment.value.witnessOrigin) : undefined;
  if (acceptance === undefined) out.push("hire_input_missing_or_invalid");
  else if (saved.text !== acceptance) out.push("acceptance_text_differs");
  const acceptanceValid = acceptance !== undefined && (await signedBy(acceptance, saved.signature, workerAddress));
  if (acceptanceValid !== (saved.valid === true)) out.push("acceptance_validity_differs");

  // The rows of R's own record are evidence like any other file: read as data, never assumed to have their shape.
  // A row that is not `{ seq, outcome, callNumber? }` of the right types is reported, and the rows are then not
  // reconstructible; nothing of a malformed row is used.
  const suppliedRaw: readonly unknown[] = record.supplied;
  const wellFormedRow = (item: unknown): item is { readonly seq: number; readonly outcome: string; readonly callNumber?: number } =>
    isRecord(item) && Number.isSafeInteger(item["seq"]) && typeof item["outcome"] === "string" && (item["callNumber"] === undefined || Number.isSafeInteger(item["callNumber"]));
  const supplied = suppliedRaw.filter(wellFormedRow);
  const malformed = supplied.length !== suppliedRaw.length;
  if (malformed) out.push("supplied_rows_malformed");
  const built: (readonly [number, string, number | null, string | null])[] = [];
  let reconstructible = !malformed;
  for (const item of malformed ? [] : [...supplied].sort((left, right) => left.seq - right.seq)) {
    let digest: string | null = null;
    if (item.outcome === "verified") {
      const entry = item.callNumber === undefined ? undefined : derived.get(item.callNumber);
      if (entry?.audit.derivedVerified !== true || entry.plaintext === undefined) {
        reconstructible = false;
        break;
      }
      digest = sha256Hex(entry.plaintext);
    }
    built.push([item.seq, item.outcome, item.callNumber ?? null, digest]);
  }
  const rows = reconstructible ? built : undefined;
  if (rows === undefined) out.push("supplied_response_not_reconstructible");

  let answerSignatureValid = false;
  if (record.result !== undefined && !isRecord(record.result)) out.push("hire_result_malformed");
  else if (record.result !== undefined) {
    if (answer === undefined) out.push("worker_answer_missing_or_invalid");
    else if (rows !== undefined && acceptance !== undefined) {
      try {
        const text = answerTextV2({ acceptanceSha256: acceptanceSha256V2(acceptance), taskId: answer.taskId, answerSha256: answerSha256(answer.answer), claimsSha256: claimsSha256(answer.claims), suppliedSha256: suppliedRowsSha256V2(rows) });
        answerSignatureValid = answer.taskId === record.taskId && answerSha256(answer.answer) === record.result.answerSha256 && claimsSha256(answer.claims) === record.result.claimsSha256 && (await signedBy(text, record.result.signature, workerAddress));
      } catch {
        answerSignatureValid = false;
      }
    }
    if (answerSignatureValid !== record.result.valid) out.push("answer_validity_differs");
  }
  return { acceptanceValid, answerSignatureValid, suppliedDigestsMatch: rows !== undefined, disagreements: out };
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
  // A hire whose saved acceptance is a v2 text is a worker-executor hire: its acceptance, supply rows and answer are
  // the v2 forms. Every other hire takes the branch below, unchanged.
  else if (record !== undefined && record.worker.kind === "ens" && isRecord(record.acceptance) && acceptanceExecutorOf(record.acceptance.text).ok) {
    hire = await auditHireV2(home, record, record.worker.address, answer, derived);
  } else if (record !== undefined && record.worker.kind === "ens") {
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

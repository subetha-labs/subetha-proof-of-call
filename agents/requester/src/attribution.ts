import path from "node:path";

import {
  executionStatementText,
  grantSha256,
  grantText,
  grantViewIsOwn,
  isChecksumAddress,
  MAX_BUNDLE_BYTES,
  MAX_SESSION_RESPONSE_BYTES,
  parseGrantJson,
  parseGrantView,
  SESSION_CLOSED_REASONS,
  SHA256_HEX_PATTERN,
  type AttributionEvidence,
  type GrantView,
} from "../../../packages/protocol/src/index.js";
import { recoverTextSignerSync } from "../../../packages/identity/src/sign.js";
import { readBounded, readJson, sha256Hex } from "../../../packages/runtime/src/fsutil.js";
import { GRANT_VIEW_FILE, readWorkerEvidence, WORKER_BUNDLE_FILE } from "./worker-execution-port.js";

/**
 * "Worker attributed" (specs/worker-executor-design.md 8.3; requirement WM-6), the second of the two predicates of a
 * call in worker-executor mode. It never changes "call verified" and is never true without it.
 *
 * Computed from R's saved files only — no network, no clock — and each piece of evidence is REVALIDATED, not trusted
 * as saved:
 *  (a) grant: the grant in `execution.json` is the 7.5 text R builds again from `call.json`, the call's idempotency
 *      key and the given witness origin, for the worker address pinned for the hire;
 *  (b) session record: the saved grant view (`grant-view.json`) is read with the bounded reader and the strict
 *      parser, comes from the given witness origin for this payment, and satisfies the grantee attachment predicate —
 *      `claimed`, path `grantee`, the session's own grant digest equal to R's grant, attached by the pinned address,
 *      `attachedAtMs` present. That says: the witness authenticated a request signed by that key under this grant and
 *      connected it to the purchase's Verifier. It does not say a `101` reached anyone or that the connection was
 *      then used;
 *  (c) statement: the worker's 7.7 text is the one R builds from its own values and the sha256 of the bundle bytes R
 *      verified, with outcome `bundle`, and its signature recovers to the pinned address.
 *
 * What this function does NOT check (the audit's work, task WR2): the payer's signature over the grant, and that the
 * given acceptance digest is the digest of an acceptance the worker signed.
 */
export interface Attribution {
  readonly attributed: boolean;
  readonly grant: boolean;
  readonly sessionRecord: boolean;
  readonly statement: boolean;
  /** Why not: one fixed code per failed piece of evidence, in the order (a), (b), (c), joined by ","; `not_verified` alone for a call that is not verified. */
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** (b): why a view does not satisfy the grantee attachment predicate, or undefined when it does. */
function attachmentFailure(view: GrantView, expect: { readonly origin: string; readonly paymentId: string; readonly grantSha256: string | undefined; readonly workerAddress: string }): string | undefined {
  if (!grantViewIsOwn(view, { origin: expect.origin, paymentId: expect.paymentId })) return view.witness.origin !== expect.origin ? "grant_view_origin" : "grant_view_payment";
  if (view.status !== "claimed" || view.claim === undefined) return "not_claimed";
  if (view.claim.path === "payer") return "claim_path_payer";
  if (view.claim.path === "witness-executor") return "claim_path_witness_executor";
  // The session's own binding, compared by R: the parser does not tie it to the registration (protocol decision 5).
  if (expect.grantSha256 === undefined || view.claim.grantSha256 !== expect.grantSha256) return "claim_grant_digest";
  if (view.claim.attachedBy !== expect.workerAddress) return "attached_by_other";
  if (view.claim.attachedAtMs === undefined) return "not_attached";
  return undefined;
}

/**
 * Design 8.3. `callDir` is `calls/<n>` of R's home; `workerAddress` the address pinned in the hire record;
 * `acceptanceSha256` the digest of the v2 acceptance text R verified; `bundleSha256` the digest of the bundle bytes R
 * verified (when absent, the saved `bundle.json` is hashed). A call that is not verified is never attributed and none
 * of its evidence is evaluated.
 */
export function computeAttribution(input: { verified: boolean; callDir: string; workerAddress: string; witnessOrigin: string; acceptanceSha256: string; taskId: string; seq: number; bundleSha256?: string }): Attribution {
  if (input.verified !== true) return { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" };
  const reasons: string[] = [];
  const call = readJson(path.join(input.callDir, "call.json"));
  // Each evidence member of the record is validated on its own: a damaged statement does not hide an intact grant.
  const record = readWorkerEvidence(input.callDir);
  const paymentId = isRecord(call) && typeof call["paymentId"] === "string" ? call["paymentId"] : undefined;
  const pinned = isChecksumAddress(input.workerAddress);

  // (a) The grant, rebuilt from R's own records.
  let grantDigest: string | undefined;
  let grantReason: string | undefined;
  const saved = record.grant;
  const nonce = record.idempotencyKey;
  if (!pinned) grantReason = "worker_address_invalid";
  else if (saved === undefined || nonce === undefined || !isRecord(call) || paymentId === undefined) grantReason = "grant_missing";
  else if (saved.grantee !== input.workerAddress) grantReason = "grant_grantee";
  else {
    let rebuilt: string | undefined;
    try {
      rebuilt = grantText({ witnessOrigin: input.witnessOrigin, paymentId, orderId: call["orderId"] as string, intentSha256: call["intentSha256"] as string, finalOrderSha256: call["finalOrderSha256"] as string, grantee: input.workerAddress, nonce, expiresAtMs: saved.expiresAtMs });
    } catch {
      rebuilt = undefined;
    }
    if (rebuilt === undefined || rebuilt !== saved.text || grantSha256(rebuilt) !== saved.sha256) grantReason = "grant_mismatch";
    else grantDigest = saved.sha256;
  }
  if (grantReason !== undefined) reasons.push(grantReason);

  // (b) The witness's session record, as R saved the view. The digest it must name is the SAVED grant's own digest
  // (recomputed), so (b) is judged on its own even when (a) failed for another reason.
  let viewReason: string | undefined;
  let savedDigest: string | undefined;
  try {
    savedDigest = saved === undefined ? undefined : grantSha256(saved.text) === saved.sha256 ? saved.sha256 : undefined;
  } catch {
    savedDigest = undefined;
  }
  const viewBytes = readBounded(path.join(input.callDir, GRANT_VIEW_FILE), MAX_SESSION_RESPONSE_BYTES);
  const viewJson = viewBytes === undefined ? undefined : parseGrantJson(viewBytes);
  const view = viewJson !== undefined && viewJson.ok ? parseGrantView(viewJson.value) : undefined;
  if (!pinned) viewReason = "worker_address_invalid";
  else if (view === undefined || !view.ok || paymentId === undefined) viewReason = "grant_view_unavailable";
  else viewReason = attachmentFailure(view.value, { origin: input.witnessOrigin, paymentId, grantSha256: grantDigest ?? savedDigest, workerAddress: input.workerAddress });
  if (viewReason !== undefined) reasons.push(viewReason);

  // (c) The worker's statement over exactly the bundle R verified.
  let statementReason: string | undefined;
  const statement = record.statement;
  let bundleDigest = input.bundleSha256;
  if (bundleDigest === undefined) {
    const bundle = readBounded(path.join(input.callDir, WORKER_BUNDLE_FILE), MAX_BUNDLE_BYTES);
    bundleDigest = bundle === undefined || bundle.length === 0 ? undefined : sha256Hex(bundle);
  }
  const statementGrant = grantDigest ?? savedDigest;
  if (!pinned) statementReason = "worker_address_invalid";
  // The record holds no text of W's (W controls it and knows the credential): the transport kept the statement only
  // when it was the 7.7 text for the call's own task, seq, payment and grant, and kept what that text leaves to W.
  else if (statement === undefined) statementReason = record.statementRejected ?? "statement_missing";
  else if (bundleDigest === undefined || !SHA256_HEX_PATTERN.test(bundleDigest)) statementReason = "bundle_missing";
  else if (paymentId === undefined || statementGrant === undefined) statementReason = "statement_mismatch";
  // What the transport bound the statement to must be what the caller asks about.
  else if (!isRecord(call) || call["taskId"] !== input.taskId || record.reservation?.seq !== input.seq || statement.acceptanceSha256 !== input.acceptanceSha256) statementReason = "statement_mismatch";
  // `statement_digest`: the statement names another bundle than the one R verified.
  else if (statement.bundleSha256 !== bundleDigest) statementReason = "statement_digest";
  else {
    let expected: string | undefined;
    try {
      expected = executionStatementText({ acceptanceSha256: input.acceptanceSha256, taskId: input.taskId, seq: input.seq, paymentId, grantSha256: statementGrant, outcome: "bundle", bundleSha256: bundleDigest });
    } catch {
      expected = undefined;
    }
    if (expected === undefined) statementReason = "statement_mismatch";
    else if (statement.signer !== input.workerAddress || recoverTextSignerSync(expected, statement.signature) !== input.workerAddress) statementReason = "statement_signer";
  }
  if (statementReason !== undefined) reasons.push(statementReason);

  const grant = grantReason === undefined;
  const sessionRecord = viewReason === undefined;
  const statementOk = statementReason === undefined;
  return { attributed: grant && sessionRecord && statementOk, grant, sessionRecord, statement: statementOk, ...(reasons.length === 0 ? {} : { reason: reasons.join(",") }) };
}

/**
 * The evidence a verified call lacks, as the names `attributionLine` (protocol; the only producer of the WD-3 line)
 * takes, in its order. Empty for an attributed call.
 */
export function attributionMissing(attribution: Attribution): AttributionEvidence[] {
  const missing: AttributionEvidence[] = [];
  if (!attribution.grant) missing.push("grant");
  if (!attribution.sessionRecord) missing.push("session_record");
  if (!attribution.statement) missing.push("statement");
  return missing;
}

/**
 * Design 8.1: what R concludes about the purchase's one claim when a call ends without a bundle — from the witness's
 * authenticated view, never from what the worker said.
 *  - no view could be read (`undefined`)                       -> `attach_outcome_unknown`
 *  - `registered` or `lapsed` (no claim was consumed)          -> `no_session`
 *  - claimed on the grantee path, the session closed           -> `no_bundle` (a session ran; no bundle came back)
 *  - claimed on the grantee path, anything else                -> `session_interrupted` (the claim was consumed)
 *  - claimed by the payer's own attach or a witness execution  -> `claimed_by_other_path`
 * The caller passes only a view it has checked to be its own (`grantViewIsOwn`).
 */
export function noBundleReason(view: GrantView | undefined): "no_session" | "session_interrupted" | "no_bundle" | "claimed_by_other_path" | "attach_outcome_unknown" {
  if (view === undefined) return "attach_outcome_unknown";
  if (view.status !== "claimed" || view.claim === undefined) return "no_session";
  if (view.claim.path !== "grantee") return "claimed_by_other_path";
  const end = view.claim.end?.reason;
  return view.claim.state === "closed" && end !== undefined && SESSION_CLOSED_REASONS.includes(end) ? "no_bundle" : "session_interrupted";
}

import { callNonClaims, parseProofCheck, VERDICT_VERSION, type Amounts, type LocalChecks, type ProofCheck, type RouterChecks, type TlsMode, type Verdict, type WorkResult } from "../../../packages/protocol/src/index.js";

/** What the requester expects, from its own records only. */
export interface Expectation {
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly paymentId: string;
  readonly intentSha256: string;
  readonly host: string;
  readonly path: string;
  readonly tlsMode: TlsMode;
  readonly amounts: Amounts;
}

/** Result of the requester's own `payer-decrypt` run (with `--intent` and `--release`). */
export interface DecryptOutcome {
  readonly ok: boolean;
  readonly verifiedBundleBeforeDecrypt: boolean;
  readonly responseSha256?: string;
  readonly responseBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the Router's status projection (requirements FR-D6 a). Every check uses fields the Router itself derived;
 * a missing or unexpected field counts as a failed check.
 */
export function routerChecksOf(projection: unknown, expect: Pick<Expectation, "intentSha256" | "host" | "path" | "tlsMode">): RouterChecks {
  const record = isRecord(projection) ? projection : {};
  const priv = isRecord(record["private"]) ? record["private"] : {};
  const verifier = isRecord(priv["verifier"]) ? priv["verifier"] : {};
  const target = isRecord(verifier["target"]) ? verifier["target"] : {};
  const proof = isRecord(priv["proof"]) ? priv["proof"] : {};
  const outbound = isRecord(priv["outbound"]) ? priv["outbound"] : {};
  const receiptSha256 = outbound["receiptSha256"];
  const source = isRecord(record["source"]) ? record["source"] : {};
  const destination = isRecord(record["destination"]) ? record["destination"] : {};
  const tls = priv["tls"];
  const tlsMode: TlsMode | "unknown" = !Object.hasOwn(priv, "tls") ? "mpc" : isRecord(tls) && tls["mode"] === "proxy" ? "proxy" : "unknown";
  return {
    status: typeof record["status"] === "string" ? record["status"] : "unreadable",
    ...(typeof record["terminalReason"] === "string" ? { terminalReason: record["terminalReason"] } : {}),
    intentMatches: priv["intentSha256"] === expect.intentSha256,
    targetMatches: target["host"] === expect.host && target["port"] === 443 && target["path"] === expect.path && verifier["serverName"] === expect.host,
    requestLineMatches: verifier["requestLine"] === `GET ${expect.path} HTTP/1.1`,
    status200: verifier["statusLine"] === "HTTP/1.1 200 OK",
    // FR-D6 "a receipt header": the Router keeps only the digest of the receipt header it checked, and that is the
    // one receipt field its status exposes. Present and well-formed, or the check fails.
    receiptRecorded: typeof receiptSha256 === "string" && /^[0-9a-f]{64}$/.test(receiptSha256),
    deliveryProof: proof["delivery"] === true,
    tlsMode,
    tlsModeMatches: tlsMode === expect.tlsMode,
    ...(typeof source["txRef"] === "string" ? { inboundTxRef: source["txRef"] } : {}),
    ...(typeof destination["txRef"] === "string" ? { outboundTxRef: destination["txRef"] } : {}),
  };
}

/** The first failed Router check, or undefined. */
export function failedRouterCheck(checks: RouterChecks): string | undefined {
  if (checks.status !== "delivered_private") return `not_delivered:${checks.status}${checks.terminalReason === undefined ? "" : `:${checks.terminalReason}`}`;
  for (const key of ["intentMatches", "targetMatches", "requestLineMatches", "status200", "receiptRecorded", "deliveryProof", "tlsModeMatches"] as const) {
    if (!checks[key]) return `router_check_failed:${key}`;
  }
  return undefined;
}

/**
 * The requester's verdict (requirements FR-D6, AC-D5). "Verified" needs BOTH the Router's verification and the
 * requester's own decryption. Nothing the worker says is an input: of the work result, only the response digest
 * attached to the deliverable is read, and only for the separate `referencesResponse` field.
 */
/**
 * The proof-check predicate (witness design 3, 6.3). Accepts exactly the two forms of `ProofCheck`:
 * - `requester` (D2-A): the lab binary on R verified the proof before decrypting;
 * - `router` (D2-B): the Router's authenticated status for THIS purchase named the attested bundle digest, and that
 *   digest equals sha256 of the bytes R attested and decrypted.
 * Returns a fixed reason code, or undefined when the check holds.
 */
export function proofCheckFailure(check: unknown, context: { readonly paymentId: string; readonly decrypt: DecryptOutcome; readonly decryptedBundleSha256?: string }): string | undefined {
  const parsed = parseProofCheck(check);
  if (!parsed.ok) return "proof_check_invalid";
  const value = parsed.value;
  if (value.by === "requester") return context.decrypt.verifiedBundleBeforeDecrypt ? undefined : "decrypt_failed";
  if (value.paymentId !== context.paymentId) return "router_bundle_unbound";
  if (context.decryptedBundleSha256 === undefined || value.attestedBundleSha256 !== context.decryptedBundleSha256) return "router_bundle_unbound";
  return undefined;
}

export function decideVerdict(input: {
  readonly expect: Expectation;
  readonly earlyReason?: string;
  readonly router?: RouterChecks;
  readonly decrypt?: DecryptOutcome;
  readonly result?: WorkResult;
  readonly alreadyVerified: boolean;
  /**
   * Which party checked the proof. Absent: the D2-A form is derived from the binary's own statement (today's local
   * flow). A router form needs `decryptedBundleSha256`.
   */
  readonly proofCheck?: ProofCheck;
  /** sha256 of the exact bundle bytes R attested and decrypted. */
  readonly decryptedBundleSha256?: string;
  /** A failed bundle-digest binding (witness 6.3, `router_bundle_unbound`), checked before decryption. */
  readonly bindingFailure?: string;
  /**
   * The transport the call was executed through: `witness` adds the witness lines to `nonClaims`, `requester-executor`
   * the lines of that mode (requester-executor design 8.2). Default `local`.
   */
  readonly transport?: "local" | "witness" | "requester-executor";
}): Verdict {
  const { expect, router, decrypt, result } = input;
  const proofCheck: ProofCheck | undefined = input.proofCheck ?? (decrypt?.verifiedBundleBeforeDecrypt === true ? { by: "requester", verifiedBundleBeforeDecrypt: true } : undefined);
  const local: LocalChecks | undefined =
    decrypt === undefined
      ? undefined
      : {
          decryptOk: decrypt.ok,
          verifiedBundleBeforeDecrypt: decrypt.verifiedBundleBeforeDecrypt,
          ...(decrypt.responseSha256 === undefined ? {} : { responseSha256: decrypt.responseSha256 }),
          ...(decrypt.responseBytes === undefined ? {} : { responseBytes: decrypt.responseBytes }),
        };

  let reason: string | null = null;
  if (input.alreadyVerified) reason = "order_already_verified";
  else if (input.earlyReason !== undefined) reason = input.earlyReason;
  else if (router === undefined) reason = "router_unreachable";
  else {
    const failed = failedRouterCheck(router);
    if (failed !== undefined) reason = failed;
    else if (input.bindingFailure !== undefined) reason = input.bindingFailure;
    else if (decrypt === undefined || !decrypt.ok || decrypt.responseSha256 === undefined) reason = "decrypt_failed";
    else if (proofCheck === undefined) reason = "decrypt_failed";
    else {
      const failure = proofCheckFailure(proofCheck, { paymentId: expect.paymentId, decrypt, ...(input.decryptedBundleSha256 === undefined ? {} : { decryptedBundleSha256: input.decryptedBundleSha256 }) });
      if (failure !== undefined) reason = failure;
    }
  }

  const verified = reason === null;
  const claimedDigest = result?.deliverable.responseSha256;
  return {
    version: VERDICT_VERSION,
    taskId: expect.taskId,
    callNumber: expect.callNumber,
    orderId: expect.orderId,
    paymentId: expect.paymentId,
    verified,
    ...(router === undefined ? {} : { router }),
    ...(local === undefined ? {} : { local }),
    ...(verified && proofCheck !== undefined ? { proofCheck } : {}),
    deliverable: {
      present: result !== undefined && result.deliverable.text.length > 0,
      referencesResponse: verified && claimedDigest !== undefined && claimedDigest === decrypt?.responseSha256,
    },
    amounts: expect.amounts,
    unverifiedReason: reason,
    nonClaims: callNonClaims(input.transport ?? "local"),
  };
}

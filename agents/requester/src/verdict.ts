import {
  BODY_PRIVACY_STATE,
  callNonClaims,
  parseProofCheck,
  REQUESTER_EXECUTOR_NON_CLAIMS,
  VERDICT_VERSION,
  workerExecutorNonClaims,
  type Amounts,
  type BodyPrivacyState,
  type ExecutionTransportKind,
  type InboundRecord,
  type LocalChecks,
  type ProofCheck,
  type RouterChecks,
  type TlsMode,
  type Verdict,
  type WorkResult,
} from "../../../packages/protocol/src/index.js";

// ---------------------------------------------------------------------------------------------------------------
// The non-claims of a verdict, by transport kind and by the release's body-privacy state (WM-7, WD-7)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The part of the request-visibility non-claim that does not depend on the body-privacy state: everything up to the
 * clause about the response body. Requester-executor design 8.2 and worker-executor design 11.2 share it.
 */
const REQUEST_VISIBILITY_NON_CLAIM_PREFIX =
  "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; ";

/** One frozen list per mode and state, so the same question gets the same array every time. */
const modeLists = new Map<string, readonly string[]>();

/**
 * The lines a transport kind's MODE adds to a verdict's non-claims, for a body-privacy state (default: the release's
 * `BODY_PRIVACY_STATE`) — what `callNonClaims` and `taskNonClaims` take as `modeLines`. `undefined` for `local` and
 * `witness`, whose lists are fixed in the protocol module.
 *  - `worker-executor`: the seven lines of worker-executor design 11.2 (`workerExecutorNonClaims`).
 *  - `requester-executor`: the five lines of requester-executor design 8.2. Demonstrated: that design's own list
 *    (`REQUESTER_EXECUTOR_NON_CLAIMS`, the very array). Inconclusive and contrary: the same lines with the clause
 *    about the response body in the first replaced by the state's sentence. That line is not typed here a second
 *    time: it is the line design 11.2 defines as exactly "the request-visibility non-claim of RE design 8.2 with the
 *    state's sentence", taken from `workerExecutorNonClaims(state)` by its fixed beginning.
 * Throws for an unknown state.
 */
export function modeNonClaims(kind: ExecutionTransportKind, state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] | undefined {
  if (kind !== "worker-executor" && kind !== "requester-executor") return undefined;
  const key = `${kind}|${state}`;
  const known = modeLists.get(key);
  if (known !== undefined) return known;
  // Throws for a state that is not one of the three.
  const worker = workerExecutorNonClaims(state);
  let lines: readonly string[];
  if (kind === "worker-executor") lines = worker;
  else if (state === "demonstrated") lines = REQUESTER_EXECUTOR_NON_CLAIMS;
  else {
    const line = worker.find((candidate) => candidate.startsWith(REQUEST_VISIBILITY_NON_CLAIM_PREFIX));
    if (line === undefined || !REQUESTER_EXECUTOR_NON_CLAIMS[0]!.startsWith(REQUEST_VISIBILITY_NON_CLAIM_PREFIX)) throw new Error("request-visibility non-claim");
    lines = Object.freeze([line, ...REQUESTER_EXECUTOR_NON_CLAIMS.slice(1)]);
  }
  modeLists.set(key, lines);
  return lines;
}

/**
 * A call verdict's `nonClaims` as this requester writes and checks them: `callNonClaims` with the lines of the kind's
 * mode for the body-privacy state (default: the release's). For `local` and `witness` it is `callNonClaims` itself.
 */
export function verdictNonClaims(kind: ExecutionTransportKind, payment?: Pick<InboundRecord, "asset" | "recipientCheck">, state: BodyPrivacyState = BODY_PRIVACY_STATE): readonly string[] {
  const lines = modeNonClaims(kind, state);
  if (lines === undefined) return callNonClaims(kind, payment);
  if (payment !== undefined && payment.asset === "zusdc") return callNonClaims(kind, payment, lines);
  const key = `call|${kind}|${state}`;
  const known = modeLists.get(key);
  if (known !== undefined) return known;
  const list = callNonClaims(kind, undefined, lines);
  modeLists.set(key, list);
  return list;
}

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
   * the lines of that mode (requester-executor design 8.2), `worker-executor` the lines of that mode (worker-executor
   * design 11.2) — the last two worded for the release's body-privacy state (`verdictNonClaims`). Default `local`.
   */
  readonly transport?: ExecutionTransportKind;
  /**
   * The payment record of a call paid in zUSDC, exactly as the call's own record (`call.json`) holds it; absent for a
   * USDC call. The verdict carries it under the same name, and `nonClaims` then end with the zUSDC lines for it
   * (`verdictNonClaims(transport, inboundPayment)`): the unverified-recipient pair, or the verified form when the
   * record says `coordinator_verified`. Without it the verdict is the one before this member existed, byte for byte.
   */
  readonly inboundPayment?: InboundRecord;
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
    nonClaims: verdictNonClaims(input.transport ?? "local", input.inboundPayment),
    ...(input.inboundPayment === undefined ? {} : { inboundPayment: input.inboundPayment }),
  };
}

type AttributionResult = NonNullable<Verdict["attribution"]>;

/** The `attribution` member of a call that is not verified: never attributed, and none of its evidence is evaluated. */
export const NOT_VERIFIED_ATTRIBUTION: AttributionResult = Object.freeze({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" });

/**
 * Worker-executor design 8.3, 8.4: the verdict of a call of that mode with its second predicate, "worker attributed".
 * `evidence` is what the caller computed from the saved files. The rules of the predicate are enforced HERE, whatever
 * was computed:
 *  - a call that is not verified is never attributed, and its attribution says only that (`NOT_VERIFIED_ATTRIBUTION`);
 *  - `attributed` is true only when the call is verified and each of the three pieces of evidence is exactly `true`;
 *  - a verified call that is not attributed carries a reason;
 *  - `verified` and every other member of the verdict are returned as they are: attribution never changes them.
 */
export function withAttribution(verdict: Verdict, evidence: AttributionResult): Verdict {
  return { ...verdict, attribution: attributionMember(verdict.verified, evidence) };
}

/** The `attribution` member `withAttribution` writes for a call with this `verified` and this computed evidence. */
export function attributionMember(verified: boolean, evidence: AttributionResult): AttributionResult {
  if (verified !== true) return NOT_VERIFIED_ATTRIBUTION;
  const grant = evidence.grant === true;
  const sessionRecord = evidence.sessionRecord === true;
  const statement = evidence.statement === true;
  // The definition, not the caller's own `attributed`: all three, and nothing else.
  const attributed = grant && sessionRecord && statement;
  const reason = typeof evidence.reason === "string" && evidence.reason.length > 0 ? evidence.reason : "evidence_missing";
  return { attributed, grant, sessionRecord, statement, ...(attributed ? {} : { reason }) };
}

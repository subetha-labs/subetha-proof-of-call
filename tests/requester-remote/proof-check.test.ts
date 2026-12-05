/**
 * T4c: the discriminated proof check (witness design 3, 6.3) and both predicate branches, with cross-mode cases.
 * D2-A (`requester`) is the built path; the `router` branch of the predicate is in place for D2-B.
 */
import { describe, expect, it } from "vitest";

import { decideVerdict, proofCheckFailure, type DecryptOutcome, type Expectation } from "../../agents/requester/src/verdict.js";
import type { ProofCheck, RouterChecks } from "../../packages/protocol/src/index.js";

const expect_: Expectation = { taskId: "task-1", callNumber: 1, orderId: "a".repeat(64), paymentId: "pay-1", intentSha256: "b".repeat(64), host: "api.example.com", path: "/v1/price", tlsMode: "proxy", amounts: { upstream: "10000", routerFee: "1000", workerReward: "0", asset: "USDC", network: "eip155:84532" } };
const router: RouterChecks = { status: "delivered_private", intentMatches: true, targetMatches: true, requestLineMatches: true, status200: true, receiptRecorded: true, deliveryProof: true, tlsMode: "proxy", tlsModeMatches: true };
const decrypted = (verifiedByBinary: boolean): DecryptOutcome => ({ ok: true, verifiedBundleBeforeDecrypt: verifiedByBinary, responseSha256: "c".repeat(64), responseBytes: 10 });
const BUNDLE = "d".repeat(64);
const decide = (proofCheck: ProofCheck | undefined, decrypt: DecryptOutcome, extra: { decryptedBundleSha256?: string; bindingFailure?: string } = {}) =>
  decideVerdict({ expect: expect_, router, decrypt, alreadyVerified: false, ...(proofCheck === undefined ? {} : { proofCheck }), ...extra });

describe("requester mode (D2-A)", () => {
  it("verified only when the binary verified the bundle before decrypting; the verdict stores proofCheck", () => {
    const verdict = decide({ by: "requester", verifiedBundleBeforeDecrypt: true }, decrypted(true));
    expect(verdict).toMatchObject({ verified: true, unverifiedReason: null, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true } });
  });

  it("a requester claim the binary did not back is decrypt_failed", () => {
    expect(decide({ by: "requester", verifiedBundleBeforeDecrypt: true }, decrypted(false))).toMatchObject({ verified: false, unverifiedReason: "decrypt_failed" });
  });

  it("without any proof check (old callers) the binary's own statement is used, and nothing else", () => {
    expect(decide(undefined, decrypted(true))).toMatchObject({ verified: true, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true } });
    const unverified = decide(undefined, decrypted(false));
    expect(unverified).toMatchObject({ verified: false, unverifiedReason: "decrypt_failed" });
    expect(unverified).not.toHaveProperty("proofCheck");
  });
});

describe("router mode (D2-B predicate)", () => {
  it("holds only for this purchase and the exact attested digest of the decrypted bytes", () => {
    expect(decide({ by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE }, decrypted(false), { decryptedBundleSha256: BUNDLE })).toMatchObject({ verified: true, proofCheck: { by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE } });
  });

  it("another purchase's status is router_bundle_unbound", () => {
    expect(decide({ by: "router", paymentId: "pay-2", attestedBundleSha256: BUNDLE }, decrypted(false), { decryptedBundleSha256: BUNDLE })).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
  });

  it("another digest, or no digest of the decrypted bytes, is router_bundle_unbound", () => {
    expect(decide({ by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE }, decrypted(false), { decryptedBundleSha256: "e".repeat(64) })).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
    expect(decide({ by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE }, decrypted(false))).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
  });
});

describe("cross-mode and malformed checks", () => {
  it("a router check never passes as requester and vice versa", () => {
    // A requester check with router-shaped fields is not a valid form.
    expect(proofCheckFailure({ by: "requester", verifiedBundleBeforeDecrypt: true, paymentId: "pay-1" }, { paymentId: "pay-1", decrypt: decrypted(true) })).toBe("proof_check_invalid");
    // A router check with the requester flag is not a valid form.
    expect(proofCheckFailure({ by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE, verifiedBundleBeforeDecrypt: true }, { paymentId: "pay-1", decrypt: decrypted(true), decryptedBundleSha256: BUNDLE })).toBe("proof_check_invalid");
    // The binary's statement does not rescue a router check bound to another purchase.
    expect(decide({ by: "router", paymentId: "pay-2", attestedBundleSha256: BUNDLE }, decrypted(true), { decryptedBundleSha256: BUNDLE })).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
  });

  it("unknown forms are refused", () => {
    for (const value of [undefined, null, {}, { by: "worker" }, { by: "requester", verifiedBundleBeforeDecrypt: false }, { by: "router", paymentId: "pay-1" }]) {
      expect(proofCheckFailure(value, { paymentId: "pay-1", decrypt: decrypted(true) })).toBe("proof_check_invalid");
    }
  });

  it("a failed digest binding wins over any proof check, and the Router's own checks come first", () => {
    expect(decide({ by: "requester", verifiedBundleBeforeDecrypt: true }, decrypted(true), { bindingFailure: "router_bundle_unbound" })).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
    expect(decideVerdict({ expect: expect_, router: { ...router, status: "unknown" }, decrypt: decrypted(true), alreadyVerified: false, bindingFailure: "router_bundle_unbound" })).toMatchObject({ verified: false, unverifiedReason: "not_delivered:unknown" });
  });

  it("a decrypt failure is decrypt_failed whatever the proof check says", () => {
    expect(decide({ by: "router", paymentId: "pay-1", attestedBundleSha256: BUNDLE }, { ok: false, verifiedBundleBeforeDecrypt: false }, { decryptedBundleSha256: BUNDLE })).toMatchObject({ verified: false, unverifiedReason: "decrypt_failed" });
  });
});

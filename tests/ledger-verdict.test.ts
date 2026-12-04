import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { appendLedger, LedgerCorruptError, readLedger, reservationOf, summarize } from "../agents/requester/src/ledger.js";
import { decideVerdict, failedRouterCheck, routerChecksOf, type Expectation } from "../agents/requester/src/verdict.js";
import { callNonClaims, COMMON_OPERATOR_NON_CLAIM, ENS_SIGNATURE_NON_CLAIM, NON_CLAIMS, TASK_NON_CLAIMS, taskNonClaims, WITNESS_CALL_NON_CLAIMS, WITNESS_NON_CLAIMS, type WorkResult } from "../packages/protocol/src/index.js";

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-ledger-"));
  dirs.push(dir);
  return path.join(dir, "ledger.jsonl");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const reserved = (callNumber: number, total: string, orderId: string) =>
  ({ type: "call_reserved", callNumber, orderId, intentSha256: "ab".repeat(32), quoteId: "q", paymentId: `p${callNumber}`, total, upstream: "10000", routerFee: "1000" }) as const;

describe("ledger", () => {
  it("is created 0600, appends lines and reads them back in order", () => {
    const file = tempFile();
    appendLedger(file, { type: "mandate_created", taskId: "task-1" }, () => 1_000);
    appendLedger(file, reserved(1, "11000", "a".repeat(64)), () => 2_000);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const lines = readLedger(file);
    expect(lines.map((line) => line.type)).toEqual(["mandate_created", "call_reserved"]);
    expect(lines[0]?.at).toBe("1970-01-01T00:00:01.000Z");
  });

  it("counts every reservation as spent, whatever happened afterwards", () => {
    const file = tempFile();
    appendLedger(file, reserved(1, "11000", "a".repeat(64)));
    appendLedger(file, { type: "call_purchase", callNumber: 1, outcome: "unknown", reason: "private_session_timeout" });
    appendLedger(file, { type: "call_verdict", callNumber: 1, orderId: "a".repeat(64), verified: false, unverifiedReason: "not_delivered:unknown" });
    appendLedger(file, reserved(2, "11000", "b".repeat(64)));
    appendLedger(file, { type: "call_verdict", callNumber: 2, orderId: "b".repeat(64), verified: true });
    const summary = summarize(readLedger(file));
    expect(summary.consumed).toBe(22_000n);
    expect(summary.calls).toBe(2);
    expect([...summary.usedOrderIds].sort()).toEqual(["a".repeat(64), "b".repeat(64)]);
    expect([...summary.verifiedOrderIds]).toEqual(["b".repeat(64)]);
  });

  it("does not count refusals", () => {
    const file = tempFile();
    appendLedger(file, { type: "call_refused", reason: "api_not_allowed", host: "evil.example.com", path: "/" });
    const summary = summarize(readLedger(file));
    expect(summary.consumed).toBe(0n);
    expect(summary.calls).toBe(0);
  });

  it("finds the reservation of a call", () => {
    const file = tempFile();
    appendLedger(file, reserved(1, "11000", "a".repeat(64)));
    expect(reservationOf(readLedger(file), 1)?.paymentId).toBe("p1");
    expect(reservationOf(readLedger(file), 2)).toBeUndefined();
  });

  it("refuses to read a damaged ledger (the budget cannot be trusted)", () => {
    const file = tempFile();
    appendLedger(file, reserved(1, "11000", "a".repeat(64)));
    writeFileSync(file, `${JSON.stringify({ type: "call_reserved", at: "x", callNumber: 2, orderId: "b".repeat(64), total: "not-a-number" })}\n`, { flag: "a" });
    expect(() => readLedger(file)).toThrow(LedgerCorruptError);
    writeFileSync(file, "{broken\n");
    expect(() => readLedger(file)).toThrow(LedgerCorruptError);
  });

  it("returns an empty ledger when the file does not exist", () => {
    expect(readLedger(path.join(os.tmpdir(), "proof-of-call-no-such-ledger.jsonl"))).toEqual([]);
  });
});

const expectation: Expectation = {
  taskId: "task-1",
  callNumber: 1,
  orderId: "a".repeat(64),
  paymentId: "pay-1",
  intentSha256: "ab".repeat(32),
  host: "api.example.com",
  path: "/v1/price",
  tlsMode: "proxy",
  amounts: { upstream: "10000", routerFee: "1000", workerReward: "0", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", network: "eip155:84532" },
};

/** A status projection as the Router returns it for a delivered proxy-mode purchase. */
function projection(edit: (p: Record<string, any>) => void = () => undefined): Record<string, any> {
  const p: Record<string, any> = {
    paymentId: "pay-1",
    status: "delivered_private",
    private: {
      intentSha256: "ab".repeat(32),
      verifier: { trust: "mozilla-webpki-roots", externalGate: true, serverName: "api.example.com", target: { host: "api.example.com", port: 443, path: "/v1/price" }, requestLine: "GET /v1/price HTTP/1.1", statusLine: "HTTP/1.1 200 OK" },
      outbound: { issued: true, receiptSha256: "9c".repeat(32) },
      proof: { delivery: true, requestBinding: false, onChainFinality: "not_checked" },
      tls: { mode: "proxy", disclosures: {} },
    },
  };
  edit(p);
  return p;
}
const goodDecrypt = { ok: true, verifiedBundleBeforeDecrypt: true, responseSha256: "cd".repeat(32), responseBytes: 326 };
const result = (sha?: string): WorkResult => ({ version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, bundleFile: "bundle.json", deliverable: { text: "ETH is 1", ...(sha === undefined ? {} : { responseSha256: sha }) } });

describe("verdict", () => {
  it("is verified when the Router verification and the local decryption both hold", () => {
    const verdict = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: false });
    expect(verdict.verified).toBe(true);
    expect(verdict.unverifiedReason).toBeNull();
    expect(verdict.deliverable).toEqual({ present: true, referencesResponse: true });
    expect(verdict.amounts).toEqual(expectation.amounts);
    expect(verdict.nonClaims.length).toBeGreaterThan(5);
    // The local flow's list is unchanged by the witness work (saved records and showcase pages carry it).
    expect(verdict.nonClaims).toEqual(NON_CLAIMS);
    expect(verdict.nonClaims.some((line) => WITNESS_NON_CLAIMS.includes(line))).toBe(false);
  });

  it("appends the witness non-claims, and only them, for a call executed through the witness", () => {
    const local = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: false, transport: "local" });
    const witness = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: false, transport: "witness" });
    expect(local.nonClaims).toEqual(NON_CLAIMS);
    expect(witness.nonClaims).toEqual([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect({ ...witness, nonClaims: [] }).toEqual({ ...local, nonClaims: [] });
    // An unverified witness verdict carries them too.
    const failed = decideVerdict({ expect: expectation, earlyReason: "session_deadline_passed", alreadyVerified: false, transport: "witness" });
    expect(failed.verified).toBe(false);
    expect(failed.nonClaims).toEqual(WITNESS_CALL_NON_CLAIMS);
  });

  it("task verdict lists: the local list unchanged; witness, ENS and common-operator lines appended in that order", () => {
    expect(taskNonClaims()).toBe(TASK_NON_CLAIMS);
    expect(taskNonClaims({ ensWorker: false })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect(taskNonClaims({ ensWorker: true })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM]);
    expect(taskNonClaims({ ensWorker: true, commonOperator: true })).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM, COMMON_OPERATOR_NON_CLAIM]);
    for (const line of [...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM, COMMON_OPERATOR_NON_CLAIM]) {
      expect(NON_CLAIMS).not.toContain(line);
      expect(TASK_NON_CLAIMS).not.toContain(line);
    }
    expect(callNonClaims("local")).toBe(NON_CLAIMS);
    expect(callNonClaims("witness")).toBe(WITNESS_CALL_NON_CLAIMS);
  });

  it("reports the receipt check among the Router checks", () => {
    expect(routerChecksOf(projection(), expectation).receiptRecorded).toBe(true);
    expect(routerChecksOf(projection((p) => { p.private.outbound = { issued: true }; }), expectation).receiptRecorded).toBe(false);
  });

  it("is not verified on the Router's word alone (no local decryption)", () => {
    const verdict = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), alreadyVerified: false });
    expect(verdict.verified).toBe(false);
    expect(verdict.unverifiedReason).toBe("decrypt_failed");
  });

  it("is not verified on the local decryption alone (Router did not deliver)", () => {
    const router = routerChecksOf(projection((p) => { p.status = "unknown"; p.terminalReason = "private_attest_invalid"; }), expectation);
    const verdict = decideVerdict({ expect: expectation, router, decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: false });
    expect(verdict.verified).toBe(false);
    expect(verdict.unverifiedReason).toBe("not_delivered:unknown:private_attest_invalid");
  });

  const failing: Array<[string, (p: Record<string, any>) => void, string]> = [
    ["another intent", (p) => { p.private.intentSha256 = "ee".repeat(32); }, "router_check_failed:intentMatches"],
    ["another host", (p) => { p.private.verifier.target.host = "evil.example.com"; }, "router_check_failed:targetMatches"],
    ["server name mismatch", (p) => { p.private.verifier.serverName = "mismatch"; }, "router_check_failed:targetMatches"],
    ["another path in the request line", (p) => { p.private.verifier.requestLine = "GET /v1/other HTTP/1.1"; }, "router_check_failed:requestLineMatches"],
    ["non-200", (p) => { p.private.verifier.statusLine = "non_200"; }, "router_check_failed:status200"],
    ["no receipt digest recorded by the Router", (p) => { delete p.private.outbound.receiptSha256; }, "router_check_failed:receiptRecorded"],
    ["no outbound section", (p) => { delete p.private.outbound; }, "router_check_failed:receiptRecorded"],
    ["a receipt digest that is not a sha256", (p) => { p.private.outbound.receiptSha256 = "yes"; }, "router_check_failed:receiptRecorded"],
    ["an empty receipt digest", (p) => { p.private.outbound.receiptSha256 = ""; }, "router_check_failed:receiptRecorded"],
    ["a receipt flag instead of a digest", (p) => { p.private.outbound.receiptSha256 = true; }, "router_check_failed:receiptRecorded"],
    ["no delivery proof", (p) => { delete p.private.proof; }, "router_check_failed:deliveryProof"],
    ["MPC purchase when proxy was approved", (p) => { delete p.private.tls; }, "router_check_failed:tlsModeMatches"],
    ["still attesting", (p) => { p.status = "attesting"; }, "not_delivered:attesting"],
  ];
  for (const [name, edit, reason] of failing) {
    it(`is not verified: ${name}`, () => {
      const verdict = decideVerdict({ expect: expectation, router: routerChecksOf(projection(edit), expectation), decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: false });
      expect(verdict.verified).toBe(false);
      expect(verdict.unverifiedReason).toBe(reason);
      expect(verdict.deliverable.referencesResponse).toBe(false);
    });
  }

  it("is not verified when the bundle was not checked before decryption or decryption failed", () => {
    const router = routerChecksOf(projection(), expectation);
    expect(decideVerdict({ expect: expectation, router, decrypt: { ...goodDecrypt, verifiedBundleBeforeDecrypt: false }, alreadyVerified: false }).unverifiedReason).toBe("decrypt_failed");
    expect(decideVerdict({ expect: expectation, router, decrypt: { ok: false, verifiedBundleBeforeDecrypt: true }, alreadyVerified: false }).unverifiedReason).toBe("decrypt_failed");
  });

  it("records an early reason (no result, no bundle) and never verifies", () => {
    for (const reason of ["no_result", "no_bundle", "invalid_result"]) {
      const verdict = decideVerdict({ expect: expectation, earlyReason: reason, router: routerChecksOf(projection((p) => { p.status = "unknown"; }), expectation), alreadyVerified: false });
      expect(verdict.verified).toBe(false);
      expect(verdict.unverifiedReason).toBe(reason);
    }
  });

  it("does not verify the same order twice", () => {
    const verdict = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), decrypt: goodDecrypt, result: result("cd".repeat(32)), alreadyVerified: true });
    expect(verdict.verified).toBe(false);
    expect(verdict.unverifiedReason).toBe("order_already_verified");
  });

  it("reports a deliverable that points at another response without changing 'verified'", () => {
    const verdict = decideVerdict({ expect: expectation, router: routerChecksOf(projection(), expectation), decrypt: goodDecrypt, result: result("ff".repeat(32)), alreadyVerified: false });
    expect(verdict.verified).toBe(true);
    expect(verdict.deliverable.referencesResponse).toBe(false);
  });

  it("treats an unreadable projection as every check failed", () => {
    const checks = routerChecksOf(undefined, expectation);
    expect(checks.status).toBe("unreadable");
    expect(failedRouterCheck(checks)).toBe("not_delivered:unreadable");
  });

  it("reads the TLS mode: no tls field is MPC, an odd value is unknown", () => {
    expect(routerChecksOf(projection((p) => { delete p.private.tls; }), { ...expectation, tlsMode: "mpc" }).tlsModeMatches).toBe(true);
    expect(routerChecksOf(projection((p) => { p.private.tls = { mode: "direct" }; }), expectation).tlsMode).toBe("unknown");
  });
});

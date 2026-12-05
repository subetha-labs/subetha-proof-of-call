/**
 * T4b: the witness transport against an HTTP double of the gateway. Spending safety first: no second purchase on any
 * ambiguity, the ledger records the execution request before it is sent, the funding key signs only the 7.3 text R
 * builds from its own call record, and the bundle bytes are bound to the gateway's and the Router's digests.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf, DISCLOSURES, planCall, WITNESS_DISCLOSURES, type CallRecord } from "../../agents/requester/src/plan-call.js";
import { readExecution } from "../../agents/requester/src/transport-local.js";
import { verifyCall } from "../../agents/requester/src/verify.js";
import { verifyTask } from "../../agents/requester/src/task-verdict.js";
import { executionRequestText, isWitnessRequestId, NON_CLAIMS, sha256Hex, TASK_NON_CLAIMS, WITNESS_NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { CANARY } from "../fakes.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

let world: World;
beforeEach(() => {
  world = newWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const logged: string[] = [];
const plan = () => planCall({ router: world.router, lab: world.lab, now: world.now, log: (line) => void logged.push(line), ...(world.transport === undefined ? {} : { transport: world.transport }) }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const verify = (call = 1) => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, ...(world.transport === undefined ? {} : { transport: world.transport }) }, { home: world.home, handoffDir: world.handoff, callNumber: call });
const ledgerTypes = () => readLedger(path.join(world.home, "ledger.jsonl")).map((line) => (line.type === "call_execution" ? `call_execution:${line.outcome}` : line.type));
const callRecord = (n = 1) => JSON.parse(readFileSync(path.join(callDirOf(world.home, n), "call.json"), "utf8")) as CallRecord;

describe("the disclosure lines the requester logs for a call", () => {
  const disclosed = (): string[] => logged.filter((line) => line.startsWith("requester: disclosure: ")).map((line) => line.slice("requester: disclosure: ".length));

  it("a witness call names the witness, not the worker, as the party that reads the plaintext and holds the payment header", async () => {
    logged.length = 0;
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(disclosed()).toEqual([...WITNESS_DISCLOSURES]);
    const text = disclosed().join("\n");
    expect(text).toContain("The witness's executor reads the API request and its plaintext response");
    expect(text).toContain("the witness's Verifier connects to the Provider");
    expect(text).toContain("The worker receives nothing during the session");
    expect(text).toContain("the worker never receives it");
    expect(text).not.toContain("The worker reads the API's plaintext response");
    expect(text).not.toContain("The worker holds the released payment header");
  });

  it("a local hand-off call keeps the local lines (there the worker runs the session)", async () => {
    logged.length = 0;
    expect(await plan()).toMatchObject({ ok: true });
    expect(disclosed()).toEqual([...DISCLOSURES]);
  });
});

describe("witness transport: the happy path", () => {
  it("buys once, asks the witness to execute with a payer signature, collects, attests and verifies with proofCheck=requester", async () => {
    await withGateway(world);
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "started" });
    expect(world.router.counts.purchase).toBe(1);
    expect(world.gateway!.counts).toMatchObject({ posts: 1, slots: 1, admitted: 1 });

    const call = callRecord();
    // 128-bit request id for the shared witness principal (C6).
    expect(isWitnessRequestId(call.requestId)).toBe(true);
    expect(call.execution).toMatchObject({ transport: "witness", witnessOrigin: world.gateway!.origin });
    // The text the funding key signed is exactly the 7.3 text of R's own call record.
    const record = readExecution(callDirOf(world.home, 1))!;
    expect(world.signedTexts).toEqual([
      executionRequestText({ witnessOrigin: world.gateway!.origin, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256!, idempotencyKey: record.idempotencyKey, expiresAtMs: record.expiresAtMs! }),
    ]);
    // The request carries no Verifier address, target or deadline, and never the final order bytes or the bearer.
    const posted = world.gateway!.posted[0] as Record<string, unknown>;
    expect(Object.keys(posted).sort()).toEqual(["expiresAtMs", "finalOrderSha256", "idempotencyKey", "intentSha256", "orderId", "payerSignature", "paymentId", "slotId", "version"]);
    expect(JSON.stringify(world.gateway!.posted)).not.toContain(CANARY.bearer);

    const verified = await verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.verdict.verified).toBe(true);
    expect((verified.verdict as { proofCheck?: unknown }).proofCheck).toEqual({ by: "requester", verifiedBundleBeforeDecrypt: true });
    // A witness verdict states the witness non-claims after the local list, which it keeps unchanged and first.
    expect(verified.verdict.nonClaims).toEqual([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect(world.router.counts.purchase).toBe(1);
    expect(ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase", "call_execution:requested", "call_execution:started", "call_verdict"]);
    // R attested exactly the bytes the gateway returned.
    expect(world.router.attested.get(call.paymentId)).toBe(sha256Hex(world.gateway!.bundleBytes));
    // The task verdict of a local worker whose calls ran through the witness (serve-task, `requester verify-task`):
    // the witness lines, read from R's own call record, without the ENS line.
    const task = verifyTask({ home: world.home, handoffDir: world.handoff });
    expect(task.ok).toBe(true);
    if (!task.ok) return;
    expect(task.verdict.nonClaims).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
  });

  it("writes the execution request (key, text, signature) durably before anything is sent", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_before_admit");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "unknown" });
    const record = readExecution(callDirOf(world.home, 1))!;
    expect(record).toMatchObject({ transport: "witness", sent: true, lastState: "unknown" });
    expect(record.text).toContain("SubEtha witness - execute v1");
    expect(record.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(world.gateway!.posted).toHaveLength(1);
    expect((world.gateway!.posted[0] as Record<string, unknown>)["idempotencyKey"]).toBe(record.idempotencyKey);
  });
});

describe("witness transport: ambiguity never repurchases", () => {
  it("a lost answer after admission: GET finds the one execution; no second POST, no second purchase", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_after_admit");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "unknown" });
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.gateway!.counts.posts).toBe(1);
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.sign).toBe(1);
  });

  it("a request that never arrived: authoritative 404 execution_not_found, then the SAME request again (same idempotency key)", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_before_admit");
    await plan();
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.gateway!.counts.posts).toBe(2);
    const [first, second] = world.gateway!.posted as Record<string, unknown>[];
    expect(second!["idempotencyKey"]).toBe(first!["idempotencyKey"]);
    expect(second!["payerSignature"]).toBe(first!["payerSignature"]);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("an unreachable or erroring GET is retried by reading only, until the bundle is there", async () => {
    await withGateway(world);
    await plan();
    world.gateway!.getScript.push("drop", "http_500");
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.gateway!.counts.posts).toBe(1);
  });

  it("a signature that expired on the way is re-signed once, same idempotency key", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("expired_once");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "started" });
    expect(world.signedTexts).toHaveLength(2);
    const [first, second] = world.gateway!.posted as Record<string, unknown>[];
    expect(second!["idempotencyKey"]).toBe(first!["idempotencyKey"]);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("an expired stored signature is re-signed on a later re-send; a fresh one is re-used", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_before_admit");
    await plan();
    world.clock += 10 * 60_000;
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.signedTexts).toHaveLength(2);
    expect(world.gateway!.counts.posts).toBe(2);
  });

  it("a refusal (payer_mismatch) is recorded, ends the call not verified, and nothing is retried or bought again", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("refuse:payer_mismatch");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:payer_mismatch", signed: true });
    expect(ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase", "call_execution:requested", "call_execution:refused"]);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("a known code with the wrong HTTP status (500 signature_expired) is ambiguous: no re-sign, recovered by GET", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("http500_signature_expired");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "unknown" });
    expect(world.signedTexts).toHaveLength(1);
    expect(world.gateway!.counts.posts).toBe(1);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.gateway!.sequence.slice(0, 3)).toEqual(["POST", "GET", "POST"]);
    expect(world.signedTexts).toHaveLength(1);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("a definite refusal stays one through verification and resume: no second POST, no second signature", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("refuse:payer_mismatch");
    await plan();
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "execution_failed:payer_mismatch" });
    expect(world.gateway!.counts.posts).toBe(1);
    expect(world.signedTexts).toHaveLength(1);
    expect(world.router.counts.attest).toBe(0);
  });

  it("a transient refusal (no_capacity at execution) may be re-sent later: same request, verified, still one purchase", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("refuse:no_capacity");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:no_capacity" });
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.gateway!.counts.posts).toBe(2);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("a payer signature from another key is refused by the gateway (it rebuilds the text itself)", async () => {
    const { generatePrivateKey } = await import("viem/accounts");
    const { signPersonalWithKey } = await import("../../agents/requester/src/router.js");
    const other = generatePrivateKey();
    await withGateway(world, { signText: (text) => signPersonalWithKey(other, text) });
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:payer_mismatch" });
  });

  it("no executor capacity: refused before the quote, nothing signed or bought", async () => {
    await withGateway(world);
    world.gateway!.slotMode = "full";
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:no_capacity", signed: false });
    expect(world.router.counts.quote).toBe(0);
    expect(world.router.counts.sign).toBe(0);
  });

  it("a cut slots endpoint: admission at execution, no slot id sent", async () => {
    await withGateway(world);
    world.gateway!.slotMode = "cut";
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "started" });
    expect(Object.keys(world.gateway!.posted[0] as object)).not.toContain("slotId");
  });
});

describe("witness transport: what is collected is bound", () => {
  it("a failed execution ends not verified (execution_failed:session:…), paid and not refunded", async () => {
    await withGateway(world);
    world.gateway!.behaviour = "fail_session";
    await plan();
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "execution_failed:session:session_exit_1" });
    expect(world.router.counts.attest).toBe(0);
  });

  it("a view whose bundle bytes do not hash to its stated digest is refused before attest", async () => {
    await withGateway(world);
    world.gateway!.behaviour = "tamper_digest";
    await plan();
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(false);
    expect(world.router.counts.attest).toBe(0);
  });

  it("a view of another purchase is refused", async () => {
    await withGateway(world);
    world.gateway!.behaviour = "foreign_view";
    const planned = await plan();
    expect(planned).toMatchObject({ ok: true, execution: "unknown" });
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(false);
    expect(world.router.counts.attest).toBe(0);
  });

  for (const behaviour of ["wrong_key", "wrong_digest", "wrong_origin"] as const) {
    it(`a view bound to another request (${behaviour}) is refused before attest`, async () => {
      await withGateway(world);
      world.gateway!.behaviour = behaviour;
      await plan();
      const verified = await verify();
      expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "execution_failed:execution_view_unbound" });
      expect(world.router.counts.attest).toBe(0);
      expect(world.router.counts.purchase).toBe(1);
    });
  }

  it("a failed attest (Router status unknown) never reaches decryption", async () => {
    await withGateway(world);
    world.router.attestResult = "unknown";
    await plan();
    const decrypts = () => world.lab.calls.filter((args) => args[0] === "payer-decrypt").length;
    const before = decrypts();
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "not_delivered:unknown:private_attest_invalid" });
    expect(decrypts()).toBe(before);
  });

  it("a projection without the attest record never reaches decryption (router_bundle_unbound)", async () => {
    await withGateway(world);
    world.router.attestHidden = true;
    await plan();
    const decrypts = () => world.lab.calls.filter((args) => args[0] === "payer-decrypt").length;
    const before = decrypts();
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
    expect(decrypts()).toBe(before);
  });

  it("a witness call is never verified through another transport (local, or another witness origin)", async () => {
    await withGateway(world);
    await plan();
    const local = await verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(local).toEqual({ ok: false, reason: "execution_transport_mismatch" });
    const { WitnessTransport } = await import("../../agents/requester/src/transport-witness.js");
    const other = new WitnessTransport({ home: world.home, witnessOrigin: "https://other-witness.example", access: { principalId: "x", token: "y" }, signText: async () => "0x" });
    const foreign = await verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport: other }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(foreign).toEqual({ ok: false, reason: "execution_transport_mismatch" });
    expect(readLedger(path.join(world.home, "ledger.jsonl")).some((line) => line.type === "call_verdict")).toBe(false);
  });

  it("the Router's attested digest must equal the bytes R decrypts: otherwise router_bundle_unbound, no decrypt", async () => {
    await withGateway(world);
    world.router.attestBundleOverride = "f".repeat(64);
    await plan();
    const before = world.lab.calls.filter((args) => args[0] === "payer-decrypt").length;
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "router_bundle_unbound" });
    expect(world.lab.calls.filter((args) => args[0] === "payer-decrypt").length).toBe(before);
  });

  it("an execution that never finishes ends at returnBundleBy, not verified", async () => {
    await withGateway(world);
    world.gateway!.behaviour = "stay_admitted";
    await plan();
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle:deadline:admitted" });
    expect(world.clock).toBeGreaterThanOrEqual(callRecord().deadlines!.returnBundleBy);
  });

  it("D2-B is a seam only: proofMode router is refused without deciding anything", async () => {
    await withGateway(world);
    await plan();
    const verified = await verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport: world.transport!, proofMode: "router" }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(verified).toEqual({ ok: false, reason: "proof_mode_router_not_available" });
  });
});

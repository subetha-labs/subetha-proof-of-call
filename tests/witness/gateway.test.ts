/**
 * Witness gateway (design 4.2, 4.4, 4.6, 5): admission order, the one-execution-per-purchase latch, idempotent POST,
 * `execution_not_found`, execution outcomes, plaintext containment and cleanup. Router facts are a double; the lab is
 * the fake executor script behind the real runner and process-group supervisor.
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { bundleFromView, parseExecutionView, type ExecutionView } from "../../packages/protocol/src/witness.js";
import { Harness, MARKER, ORIGIN, OTHER, PAYER, type Purchase } from "./harness.js";

const harnesses: Harness[] = [];
async function setup(capacity = 2): Promise<Harness> {
  const h = new Harness();
  harnesses.push(h);
  await h.started(capacity);
  return h;
}
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.scheduler.drain();
});

function viewOf(body: unknown): ExecutionView {
  const parsed = parseExecutionView(body);
  if (!parsed.ok) throw new Error(`view does not parse: ${parsed.reason}`);
  return parsed.value;
}
function errorOf(body: unknown): string {
  return (body as { error: string }).error;
}

describe("happy path", () => {
  it("admits, runs session then prove, and returns the bundle; no plaintext outside the execution directory", async () => {
    const h = await setup();
    const p = h.purchase();
    const posted = await h.post(p, await h.request(p));
    expect(posted.status).toBe(202);
    expect(viewOf(posted.body).state).toBe("admitted");
    await h.scheduler.drain();

    const got = await h.get(p);
    expect(got.status).toBe(200);
    const view = viewOf(got.body);
    expect(view.state).toBe("bundle_ready");
    expect(view.witness).toEqual({ origin: ORIGIN, routerRecipient: expect.any(String), executorVersion: "fake-1" });
    expect(view.startedAtMs).toBeGreaterThanOrEqual(view.createdAtMs);
    const bundle = bundleFromView(view, { paymentId: p.paymentId, idempotencyKey: "a".repeat(32), finalOrderSha256: p.finalOrderSha256, witnessOrigin: ORIGIN });
    expect(bundle.ok).toBe(true);

    expect(h.runs("executor-session")).toHaveLength(1);
    expect(h.runs("executor-prove")).toHaveLength(1);
    // Cleanup on success: the execution directory (final order, session secret) is gone.
    expect(readdirSync(h.runDir)).toEqual([]);
    // X-8: the marker (in the payment header and the plaintext payload) is in no stored file and no log.
    expect(h.leaks()).toEqual([]);
    expect(h.logs.join("\n")).not.toContain(MARKER);
    expect(JSON.stringify(got.body)).not.toContain(MARKER);
    // The record never holds the final order.
    expect(JSON.stringify(h.store.read(p.paymentId))).not.toContain("PAYMENT-SIGNATURE");
  });
});

describe("admission order (4.2): each failure has its fixed code and starts nothing", () => {
  async function refused(h: Harness, p: Purchase, body: Buffer, expected: [number, string], override = {}): Promise<void> {
    const answer = await h.post(p, body, override);
    expect([answer.status, errorOf(answer.body)]).toEqual(expected);
    expect(h.store.read(p.paymentId)).toBeUndefined();
  }
  it("step 1: strict body and headers", async () => {
    const h = await setup();
    const p = h.purchase();
    await refused(h, p, Buffer.from("{"), [400, "bad_request"]);
    for (const extra of [{ verifierAddress: "127.0.0.1:1" }, { port: 443 }, { host: "evil.example" }, { sessionBy: 1 }]) {
      await refused(h, p, await h.request(p, { extra }), [400, "bad_request"]);
    }
    const missing = await h.gateway.postExecution(await h.request(p), { principal: "judge", authorization: "Bearer judge-token-public" }, "1.2.3.4");
    expect([missing.status, errorOf(missing.body)]).toEqual([401, "unauthorized"]);
    expect(h.facts.reads).toBe(0);
  });
  it("step 2: rate limit per principal and IP", async () => {
    const h = new Harness();
    harnesses.push(h);
    h.config = { rate: { postsPerMinute: 2, getsPerMinute: 100 } };
    await h.started();
    const p = h.purchase();
    const body = await h.request(p, { expiresAtMs: Date.now() - 1 });
    await h.post(p, body);
    await h.post(p, body);
    const third = await h.post(p, body);
    expect([third.status, errorOf(third.body)]).toEqual([429, "rate_limited"]);
  });
  it("step 3: wrong owner key and unknown purchase give the same answer", async () => {
    const h = await setup();
    const p = h.purchase();
    const body = await h.request(p);
    await refused(h, p, body, [404, "purchase_not_found"], { ownerKey: "owner-wrong" });
    await refused(h, p, body, [404, "purchase_not_found"], { token: "other-token" });
    const unknown = { ...p, paymentId: "pay-unknown" };
    await refused(h, unknown, await h.request(unknown), [404, "purchase_not_found"]);
    h.facts.unreachable = true;
    await refused(h, p, body, [503, "final_order_unavailable"]);
  });
  it("step 5: expired or too far ahead signature", async () => {
    const h = await setup();
    const p = h.purchase();
    await refused(h, p, await h.request(p, { expiresAtMs: Date.now() - 1000 }), [400, "signature_expired"]);
    await refused(h, p, await h.request(p, { expiresAtMs: Date.now() + 6 * 60_000 }), [400, "signature_expired"]);
  });
  it("step 6: admission switch off", async () => {
    const h = await setup();
    const p = h.purchase();
    h.gateway.setAdmission(false);
    await refused(h, p, await h.request(p), [503, "admission_off"]);
  });
  it("step 7: purchase not awaiting its session, or the session deadline too close", async () => {
    const h = await setup();
    const a = h.purchase({ status: "attesting" });
    await refused(h, a, await h.request(a), [409, "purchase_not_executable"]);
    const b = h.purchase({ deadlines: { credentialExpiresAt: Date.now() + 600_000, sessionBy: Date.now() + 10_000 } });
    await refused(h, b, await h.request(b), [409, "deadline_too_close"]);
  });
  it("step 7: only proxy TLS mode is executed", async () => {
    const h = await setup();
    const p = h.purchase({ tlsMode: "mpc" });
    await refused(h, p, await h.request(p), [409, "purchase_not_executable"]);
  });
  it("T3b 409 payer_unrecorded / facts_not_available: a new execution is refused; an existing record is still returned", async () => {
    const h = await setup();
    const p = h.purchase();
    h.facts.refusals.set(p.paymentId, "payer_unrecorded");
    await refused(h, p, await h.request(p), [503, "final_order_unavailable"]);
    const q = h.purchase();
    h.facts.refusals.set(q.paymentId, "facts_not_available");
    await refused(h, q, await h.request(q), [503, "final_order_unavailable"]);
    h.facts.refusals.delete(q.paymentId);
    expect((await h.post(q, await h.request(q))).status).toBe(202);
    await h.scheduler.drain();
    h.facts.refusals.set(q.paymentId, "facts_not_available");
    expect((await h.post(q, await h.request(q))).status).toBe(200);
    expect(h.runs()).toHaveLength(2);
  });
  it("step 8: another purchase's order", async () => {
    const h = await setup();
    const p = h.purchase();
    const q = h.purchase();
    await refused(h, p, await h.request(p, { orderId: q.orderId }), [409, "order_mismatch"]);
  });
  it("step 9: a signature by anyone but the recorded payer; a purchase without a recorded payer", async () => {
    const h = await setup();
    const p = h.purchase();
    await refused(h, p, await h.request(p, { signer: OTHER }), [403, "payer_mismatch"]);
    // Signed for another witness origin: the gateway rebuilds the text with its own origin.
    await refused(h, p, await h.request(p, { origin: "https://other-witness.example.com" }), [403, "payer_mismatch"]);
    const q = h.purchase();
    h.facts.without(q.paymentId, "payer");
    await refused(h, q, await h.request(q), [503, "final_order_unavailable"]);
  });
  it("step 10: final-order digest differs from S's own, or S has no final order", async () => {
    const h = await setup();
    const p = h.purchase();
    await refused(h, p, await h.request(p, { finalOrderSha256: "f".repeat(64) }), [409, "final_order_mismatch"]);
    const q = h.purchase();
    h.facts.without(q.paymentId, "finalOrderB64");
    await refused(h, q, await h.request(q), [503, "final_order_unavailable"]);
    // Not canonical bytes (pretty-printed): fail closed, no field-comparison fallback.
    const r = h.purchase();
    h.facts.update(r.paymentId, { finalOrderB64: Buffer.from(JSON.stringify(JSON.parse(r.finalOrder.toString()), null, 2)).toString("base64") });
    await refused(h, r, await h.request(r), [503, "final_order_unavailable"]);
    // Bytes of another order id than the purchase's.
    const s = h.purchase();
    h.facts.update(s.paymentId, { finalOrderB64: p.finalOrder.toString("base64") });
    await refused(h, s, await h.request(s, { finalOrderSha256: p.finalOrderSha256 }), [503, "final_order_unavailable"]);
    expect(h.runs()).toEqual([]);
  });
  it("step 11: no capacity", async () => {
    const h = await setup(1);
    const blocker = h.scheduler.reserve("live");
    expect(blocker).not.toBe("full");
    const p = h.purchase();
    await refused(h, p, await h.request(p), [429, "no_capacity"]);
    h.scheduler.release((blocker as { ticket: string }).ticket);
    expect((await h.post(p, await h.request(p))).status).toBe(202);
  });
});

describe("one execution per purchase (X-4, 5.2)", () => {
  it("returns the existing record before any new-admission check: admission off, signature expired, queue full", async () => {
    const h = await setup(1);
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    await h.scheduler.drain();
    h.gateway.setAdmission(false);
    h.facts.update(p.paymentId, { status: "delivered_private" });
    h.facts.without(p.paymentId, "finalOrderB64");
    const blocker = h.scheduler.reserve("live");
    const replay = await h.post(p, await h.request(p, { expiresAtMs: Date.now() - 60_000 }));
    expect(replay.status).toBe(200);
    expect(viewOf(replay.body).state).toBe("bundle_ready");
    expect(blocker).not.toBe("full");
    expect(h.scheduler.reserve("witness")).toBe("full");
    expect(h.runs("executor-session")).toHaveLength(1);
  });
  it("a different idempotency key or final-order digest gets 409 execution_exists with the same view", async () => {
    const h = await setup();
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const other = await h.post(p, await h.request(p, { idempotencyKey: "b".repeat(32) }));
    expect(other.status).toBe(409);
    expect(errorOf(other.body)).toBe("execution_exists");
    expect(viewOf((other.body as { view: unknown }).view).idempotencyKey).toBe("a".repeat(32));
    const digest = await h.post(p, await h.request(p, { finalOrderSha256: "e".repeat(64) }));
    expect(errorOf(digest.body)).toBe("execution_exists");
    expect(h.runs("executor-session")).toHaveLength(1);
  });
  it("concurrent POSTs of the same purchase: one admission, one session", async () => {
    const h = await setup();
    const p = h.purchase();
    const body = await h.request(p);
    const answers = await Promise.all(Array.from({ length: 6 }, () => h.post(p, body)));
    expect(answers.filter((answer) => answer.status === 202)).toHaveLength(1);
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(5);
    await h.scheduler.drain();
    expect(h.runs("executor-session")).toHaveLength(1);
    expect(h.scheduler.outstanding).toBe(0);
  });
  it("concurrent POSTs with different keys: one wins, the others see execution_exists", async () => {
    const h = await setup();
    const p = h.purchase();
    const bodies = await Promise.all(["1", "2", "3"].map((c) => h.request(p, { idempotencyKey: c.repeat(32) })));
    const answers = await Promise.all(bodies.map((body) => h.post(p, body)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409, 409]);
    await h.scheduler.drain();
    expect(h.runs("executor-session")).toHaveLength(1);
  });
});

describe("GET /v1/executions/{id}", () => {
  it("execution_not_found is authoritative for an owned purchase; purchase_not_found otherwise", async () => {
    const h = await setup();
    const p = h.purchase();
    const none = await h.get(p);
    expect([none.status, errorOf(none.body)]).toEqual([404, "execution_not_found"]);
    const foreign = await h.get(p, { ownerKey: "owner-wrong" });
    expect([foreign.status, errorOf(foreign.body)]).toEqual([404, "purchase_not_found"]);
    // R re-POSTs the same request after execution_not_found (5.2), re-signed with a new expiry.
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    await h.scheduler.drain();
    expect(viewOf((await h.get(p)).body).state).toBe("bundle_ready");
  });
});

describe("execution outcomes and cleanup (4.6)", () => {
  it("a failed session ends failed{session}, never proves, removes the directory", async () => {
    const h = await setup();
    h.control({ sessionExit: 7 });
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const view = viewOf((await h.get(p)).body);
    expect(view.state).toBe("failed");
    expect(view.failure).toEqual({ stage: "session", reason: "executor_session_failed" });
    expect(h.runs("executor-prove")).toEqual([]);
    expect(readdirSync(h.runDir)).toEqual([]);
    expect(h.scheduler.outstanding).toBe(0);
    expect(h.leaks()).toEqual([]);
  });
  it("a failed prove ends failed{prove}, no bundle, directory removed", async () => {
    const h = await setup();
    h.control({ proveExit: 9 });
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const view = viewOf((await h.get(p)).body);
    expect(view.failure).toEqual({ stage: "prove", reason: "executor_prove_failed" });
    expect(view.bundle).toBeUndefined();
    expect(readdirSync(h.runDir)).toEqual([]);
    expect(h.files(h.store.bundlesDir)).toEqual([]);
  });
  it("session start re-acquires the final order: a purchase that moved on fails closed with no session", async () => {
    const h = await setup(3);
    // Hold the single runner with a job of our own so the admitted execution waits in the queue.
    const hold = h.scheduler.reserve("live") as { ticket: string };
    let unblock!: () => void;
    h.scheduler.enqueue(hold.ticket, () => new Promise<void>((resolve) => (unblock = resolve)));
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    h.facts.without(p.paymentId, "finalOrderB64");
    h.facts.update(p.paymentId, { status: "attesting" });
    await new Promise((resolve) => setImmediate(resolve));
    unblock();
    h.scheduler.release(hold.ticket);
    await h.scheduler.drain();
    const view = viewOf((await h.get(p)).body);
    expect(view.failure).toEqual({ stage: "admission", reason: "final_order_unavailable" });
    expect(h.runs()).toEqual([]);
    expect(h.scheduler.outstanding).toBe(0);
  });
  it("an exited lab leader with a surviving descendant: the group is stopped when the step returns", async () => {
    const h = await setup();
    const unique = 987_651 + Math.floor(Math.random() * 1000);
    h.control({ sessionChildSleepMs: unique });
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    expect(viewOf((await h.get(p)).body).state).toBe("bundle_ready");
    const processes = execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" });
    expect(processes).not.toContain(String(unique));
  });
});

describe("GET /v1/witness", () => {
  it("states origin, recipient, executor version, catalogue, limits, retention and the disclosures", async () => {
    const h = await setup();
    const answer = h.gateway.describe();
    const body = answer.body as Record<string, unknown>;
    expect(body["origin"]).toBe(ORIGIN);
    expect(body["executorVersion"]).toBe("fake-1");
    expect(body["admission"]).toBe("on");
    expect(Object.keys(body["disclosures"] as object).sort()).toEqual(["commonOperator", "permanentFailure", "plaintext", "requesterExecutor", "sessionOnce", "workerExecutor"]);
    expect((body["retention"] as Record<string, unknown>)["bundleDays"]).toBe(7);
    // Witness design 4.7 (amended 2026-12-06): a minimum, no maximum; records are not evicted.
    expect(body["retention"]).toEqual({ bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false });
  });
  it("retention: a configured minimum is published as both `recordDays` and `recordMinDays`; `recordsEvicted` stays false", async () => {
    const h = new Harness();
    harnesses.push(h);
    h.config = { retention: { bundleDays: 3, bundleMaxBytes: 1024, tombstoneDays: 120 } };
    await h.started();
    const body = h.gateway.describe().body as Record<string, unknown>;
    expect(body["retention"]).toEqual({ bundleDays: 3, bundleMaxBytes: 1024, recordDays: 120, recordMinDays: 120, recordsEvicted: false, nonTerminalRecordsEvicted: false });
  });
});

describe("payer signature", () => {
  it("the payer of the purchase signs; the signer field is never trusted (there is none)", async () => {
    const h = await setup();
    const p = h.purchase({ payer: OTHER.address });
    const answer = await h.post(p, await h.request(p, { signer: PAYER }));
    expect(errorOf(answer.body)).toBe("payer_mismatch");
    expect((await h.post(p, await h.request(p, { signer: OTHER }))).status).toBe(202);
  });
});

/**
 * C2 / RT-23 (requirements E-11): the existing witness-executor transport treats `409 session_exists` — "this purchase
 * already has a requester session" — as final. It is recorded as a terminal refusal; on resume and in `collect`
 * nothing is posted again, also where an execution view read would answer `404 execution_not_found` (the answer that,
 * for a transient refusal, leads to sending the same request again). Requests are counted on the gateway double.
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf, loadCall, planCall, resumeCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution } from "../../agents/requester/src/transport-local.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { verifyCall } from "../../agents/requester/src/verify.js";
import { GATEWAY_ERRORS, NON_CLAIMS, WITNESS_NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

let world: World;
beforeEach(async () => {
  world = newWorld();
  await withGateway(world);
});
afterEach(async () => {
  await world.cleanup();
});

const plan = (transport = world.transport!) => planCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const resume = (transport = world.transport!) => resumeCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
const verify = (transport = world.transport!) => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
const record = () => readExecution(callDirOf(world.home, 1))!;
const ledger = () => readLedger(path.join(world.home, "ledger.jsonl"));
/** A restarted requester: another transport object for the same witness, with nothing in memory. */
const restarted = (fetchImpl?: typeof fetch): WitnessTransport =>
  new WitnessTransport({ home: world.home, witnessOrigin: world.gateway!.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: (text) => signPersonalWithKey(world.fundingKey, text), now: world.now, sleep: world.sleep, pollMs: 1_000, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });

describe("witness-executor transport: 409 session_exists is final (RT-23)", () => {
  it("is in the protocol's code table with status 409", () => {
    expect(GATEWAY_ERRORS).toMatchObject({ session_exists: 409 });
  });

  it("is recorded as a terminal refusal, and nothing is asked of the witness again — on resume, in collect, in verify", async () => {
    world.gateway!.postScript.push("refuse:session_exists");
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:session_exists", signed: true });
    expect(record().lastState).toBe("refused:session_exists");
    expect(ledger().at(-1)).toMatchObject({ type: "call_execution", outcome: "refused", reason: "session_exists" });
    expect(world.gateway!.sequence).toEqual(["POST"]);
    expect(world.gateway!.counts).toMatchObject({ posts: 1, gets: 0, admitted: 0 });

    // Resume, by the same and by a restarted requester. The execution view would answer 404 execution_not_found
    // (nothing was admitted) — the answer that makes a transient refusal post again. It is not even read.
    for (const transport of [world.transport!, restarted()]) {
      expect(await resume(transport)).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_exists" });
      expect(world.gateway!.sequence).toEqual(["POST"]);
    }
    const loaded = loadCall(world.home, 1)!;
    expect(await restarted().collect(loaded.call, { ownerKey: loaded.ownerKey })).toEqual({ earlyReason: "execution_failed", detail: "session_exists" });
    expect(await restarted().start(loaded.call, { ownerKey: loaded.ownerKey, finalOrder: Buffer.alloc(0), idempotencyKey: record().idempotencyKey })).toMatchObject({ outcome: "refused" });
    expect(world.gateway!.sequence).toEqual(["POST"]);

    const verified = await verify(restarted());
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_exists" } });
    if (verified.ok) expect(verified.verdict.nonClaims).toEqual([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect(world.gateway!.counts).toMatchObject({ posts: 1, gets: 0, admitted: 0 });
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.attest).toBe(0);
    // And once more after the verdict.
    expect(await resume(restarted())).toEqual({ action: "decided" });
    expect(world.gateway!.sequence).toEqual(["POST"]);
  });

  it("the gateway's real answer carries the session's view beside the code: the same, and the view is not acted on", async () => {
    let posts = 0;
    let others = 0;
    const answering: typeof fetch = async (_input, init) => {
      if (init?.method === "POST" && String(_input).endsWith("/v1/executions")) {
        posts += 1;
        return new Response(JSON.stringify({ error: "session_exists", view: { version: "subetha-verifier-session-view-v1", state: "closed" } }), { status: 409, headers: { "content-type": "application/json; charset=utf-8" } });
      }
      if (String(_input).endsWith("/v1/execution-slots")) return fetch(_input, init);
      others += 1;
      return new Response(JSON.stringify({ error: "execution_not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    };
    expect(await plan(restarted(answering))).toMatchObject({ ok: false, reason: "execution_refused:session_exists" });
    expect(record().lastState).toBe("refused:session_exists");
    expect(await resume(restarted(answering))).toMatchObject({ action: "verify", execution: "refused" });
    expect(await verify(restarted(answering))).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_exists" } });
    expect({ posts, others }).toEqual({ posts: 1, others: 0 });
  });

  it("the code with another status is not that answer: it stays ambiguous, and only a read follows", async () => {
    let posts = 0;
    const answering: typeof fetch = async (_input, init) => {
      if (init?.method === "POST" && String(_input).endsWith("/v1/executions")) {
        posts += 1;
        return new Response(JSON.stringify({ error: "session_exists" }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return fetch(_input, init);
    };
    expect(await plan(restarted(answering))).toMatchObject({ ok: true, execution: "unknown" });
    expect(record().lastState).toBe("unknown:http_500");
    expect(posts).toBe(1);
  });

  it("control: a transient refusal (no_capacity) is still asked again after the view's 404, exactly as before", async () => {
    world.gateway!.postScript.push("refuse:no_capacity");
    expect(await plan()).toMatchObject({ ok: false, reason: "execution_refused:no_capacity" });
    expect(await resume(restarted())).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.sequence).toEqual(["POST", "GET", "POST"]);
    expect(world.gateway!.counts.admitted).toBe(1);
  });

  it("control: execution_exists was terminal already and still is", async () => {
    world.gateway!.postScript.push("refuse:execution_exists");
    expect(await plan()).toMatchObject({ ok: false, reason: "execution_refused:execution_exists" });
    expect(await resume(restarted())).toMatchObject({ action: "verify", execution: "refused" });
    expect(world.gateway!.sequence).toEqual(["POST"]);
  });
});

/**
 * T4a: the local transport keeps today's flow; plan-call's write order, the staging finalize with atomic publication,
 * `finalOrderSha256`, and the resume table of design 6.1 — one test per row and per crash point. A crash is simulated
 * by making the durable write of a chosen line or file throw (the process "dies" there: nothing after it runs).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readLedger, summarize } from "../../agents/requester/src/ledger.js";
import { callDirOf, planCall, resumeCall, type CallRecord } from "../../agents/requester/src/plan-call.js";
import { LocalHandoffTransport, readExecution, readLocalHandoff } from "../../agents/requester/src/transport-local.js";
import { recordUnverified, verifyCall } from "../../agents/requester/src/verify.js";
import { work } from "../../agents/worker/src/work.js";
import { sha256Hex, TASK_VERSION } from "../../packages/protocol/src/index.js";
import { fsHooks, privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { sessionRecorded } from "../fakes.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

let world: World;
const realWrite = fsHooks.write.bind(fsHooks);
beforeEach(() => {
  world = newWorld();
  writePrivateJson(path.join(world.handoff, "task.json"), { version: TASK_VERSION, taskId: "task-1", instruction: "Report the ETH reference price", api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

class Crash extends Error {}
/** The next durable write whose bytes contain `marker` throws: the process stops right there. */
function crashOnWrite(marker: string): void {
  let fired = false;
  vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
    if (!fired && Buffer.from(bytes).includes(marker)) {
      fired = true;
      throw new Crash(marker);
    }
    return realWrite(fd, bytes, offset, length);
  });
}
/** The `nth` durable write containing `marker` completes, and the process dies right after it (or, with `before`, instead of it). */
function crashAt(marker: string, options: { nth?: number; after?: boolean } = {}): void {
  let seen = 0;
  let fired = false;
  vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
    if (!fired && Buffer.from(bytes).includes(marker)) {
      seen += 1;
      if (seen === (options.nth ?? 1)) {
        fired = true;
        if (options.after === true) realWrite(fd, bytes, offset, length);
        throw new Crash(marker);
      }
    }
    return realWrite(fd, bytes, offset, length);
  });
}
function noMoreCrashes(): void {
  vi.restoreAllMocks();
}

const deps = () => ({ router: world.router, lab: world.lab, now: world.now, ...(world.transport === undefined ? {} : { transport: world.transport }) });
const plan = () => planCall(deps(), { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const resume = (callNumber = 1) => resumeCall(deps(), { home: world.home, handoffDir: world.handoff, callNumber });
const verify = (callNumber = 1) => verifyCall({ ...deps(), sleep: world.sleep }, { home: world.home, handoffDir: world.handoff, callNumber });
const ledger = () => readLedger(path.join(world.home, "ledger.jsonl"));
const types = () => ledger().map((line) => (line.type === "call_purchase" ? `call_purchase:${line.outcome}` : line.type === "call_execution" ? `call_execution:${line.outcome}` : line.type));
const callDir = (n = 1) => callDirOf(world.home, n);
const callRecord = (n = 1) => JSON.parse(readFileSync(path.join(callDir(n), "call.json"), "utf8")) as CallRecord;
const doWork = (n = 1) => work({ lab: world.lab, now: world.now }, { taskFile: path.join(world.handoff, "task.json"), handoffCallDir: path.join(world.handoff, `call-${n}`), workDir: privateDir(path.join(world.root, "worker")) });

describe("T4a: local transport and plan-call", () => {
  it("writes the hand-over artifacts (fsynced) BEFORE the call_purchase awaiting_session line", async () => {
    const seen: boolean[] = [];
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"outcome":"awaiting_session"')) {
        const dir = callDir();
        seen.push(["payment_header.json", "release.json", "local-handoff.json"].every((name) => existsSync(path.join(dir, name))) && callRecord().deadlines !== undefined);
      }
      return realWrite(fd, bytes, offset, length);
    });
    const planned = await plan();
    expect(planned.ok).toBe(true);
    expect(seen).toEqual([true]);
    expect(readLocalHandoff(callDir())).toEqual({ verifierAddress: "127.0.0.1:41234", deadlines: callRecord().deadlines });
  });

  it("publishes the final order atomically and records finalOrderSha256 over the canonical compact bytes", async () => {
    const planned = await plan();
    expect(planned.ok).toBe(true);
    const labOutput = readFileSync(path.join(callDir(), "order_final.json"));
    // The lab's output is kept as written (pretty) for payer-decrypt; the digest is over the compact form (4.4).
    expect(labOutput.toString("utf8")).toContain("\n");
    expect(callRecord().finalOrderSha256).toBe(sha256Hex(JSON.stringify(JSON.parse(labOutput.toString("utf8")))));
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    const finalizeArgs = world.lab.calls.find((args) => args[0] === "payer-finalize-order")!;
    expect(finalizeArgs[finalizeArgs.indexOf("--out") + 1]).toBe(path.join(callDir(), "order_final.staging.json"));
    expect(readExecution(callDir())).toMatchObject({ transport: "local", lastState: "started" });
    expect(types()).toEqual(["call_reserved", "call_signed", "call_purchase:awaiting_session", "call_handed_over"]);
  });

  it("a final order that does not match the call (another target) is not published; the call is spent", async () => {
    const run = world.lab.run.bind(world.lab);
    world.lab.run = async (args, timeout, log) => {
      const result = await run(args, timeout, log);
      if (args[0] === "payer-finalize-order") {
        const out = args[args.indexOf("--out") + 1]!;
        const order = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
        writeFileSync(out, JSON.stringify({ ...order, target: { host: "api.example.com", port: 443, path: "/v1/other" } }, null, 2));
      }
      return result;
    };
    const planned = await plan();
    expect(planned).toMatchObject({ ok: false, stage: "finalize", reason: "final_order_mismatch", signed: true });
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(false);
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    expect(summarize(ledger()).consumed).toBe(11_000n);
  });

  it("the local transport collects the worker's result and the verdict carries proofCheck=requester", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error(planned.reason);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, planned.paymentId);
    const verified = await verify();
    expect(verified.ok && verified.verdict).toMatchObject({ verified: true, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true }, deliverable: { present: true, referencesResponse: true } });
  });

  it("the local transport refuses to start without local-handoff.json", async () => {
    const transport = new LocalHandoffTransport({ home: world.home, handoffDir: world.handoff });
    const started = await transport.start(({ taskId: "t", callNumber: 9, orderId: "o", intentSha256: "i", paymentId: "p", api: { method: "GET", host: "h", port: 443, path: "/" }, tls: { mode: "proxy", trust: "mozilla" } } as unknown as CallRecord), { ownerKey: "k", finalOrder: Buffer.alloc(0), idempotencyKey: "0".repeat(32) });
    expect(started).toEqual({ outcome: "refused", reason: "local_handoff_missing" });
  });
});

describe("T4a: resume table (design 6.1), one test per row and crash point", () => {
  it("row 1 — reserved, not signed (crash before call_signed): not_signed (interrupted), reservation stays counted, never signed again", async () => {
    crashOnWrite('"type":"call_signed"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    // The process died; its plan lock is the dead owner's and is removed by the operator (design 6.1 Locks).
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(world.router.counts.purchase).toBe(0);
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(types()).toEqual(["call_reserved", "call_purchase:not_signed"]);
    expect(ledger().at(-1)).toMatchObject({ reason: "interrupted" });
    expect(summarize(ledger()).consumed).toBe(11_000n);
    expect(world.router.counts.purchase).toBe(0);
  });

  // A process crash right after the reservation line was written (the line reached the kernel; appendLedger fsyncs it
  // before returning in a normal run). There is no other durable write between the reservation and the signer.
  it("row 1 boundary — the process dies right after writing the reservation, before signing: never signed, ends not_signed", async () => {
    crashAt('"type":"call_reserved"', { after: true });
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(world.router.counts.sign).toBe(0);
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
    expect(types()).toEqual(["call_reserved", "call_purchase:not_signed"]);
    expect(world.router.counts.sign).toBe(0);
    expect(world.router.counts.purchase).toBe(0);
  });

  // Each hand-over artifact is written before the purchase line: a crash at any of them is "signed, outcome unknown".
  for (const [name, marker, nth] of [
    ["payment_header.json", "CANARY-BEARER-PAYMENT-HEADER", 1],
    ["release.json", "phase5-release-v1", 1],
    ["local-handoff.json", '"verifierAddress"', 1],
    ["call.json with deadlines", '"returnBundleBy"', 2],
  ] as const) {
    it(`row 2 crash point — dies writing ${name}: uncertain, never bought again (resume is idempotent)`, async () => {
      crashAt(marker, { nth });
      await expect(plan()).rejects.toBeInstanceOf(Crash);
      noMoreCrashes();
      rmSync(path.join(world.home, "plan.lock"), { force: true });
      expect(await resume()).toEqual({ action: "ended", reason: "payment_uncertain", recordVerdict: false });
      expect(await resume()).toEqual({ action: "ended", reason: "purchase_uncertain", recordVerdict: false });
      expect(types()).toEqual(["call_reserved", "call_signed", "call_purchase:uncertain"]);
      expect(world.router.counts.purchase).toBe(1);
      expect(world.router.counts.sign).toBe(1);
    });
  }

  it("row 2 — signed, outcome unknown (crash before the purchase line): reads the status, records uncertain, never buys again", async () => {
    crashOnWrite('"outcome":"awaiting_session"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    const statusBefore = world.router.counts.status;
    expect(await resume()).toEqual({ action: "ended", reason: "payment_uncertain", recordVerdict: false });
    expect(world.router.counts.status).toBe(statusBefore + 1);
    expect(ledger().at(-1)).toMatchObject({ type: "call_purchase", outcome: "uncertain", reason: "interrupted:awaiting_session" });
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.sign).toBe(1);
  });

  it("row 3 — confirmed, not finalized (crash in finalize, staging file left): staging removed, finalize re-run locally, published, then executed", async () => {
    const run = world.lab.run.bind(world.lab);
    let crashed = false;
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-finalize-order" && !crashed) {
        crashed = true;
        writeFileSync(args[args.indexOf("--out") + 1]!, "{ partial");
        throw new Crash("finalize");
      }
      return run(args, timeout, log);
    };
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(true);
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(false);
    const outcome = await resume();
    expect(outcome).toEqual({ action: "verify", execution: "started" });
    expect(existsSync(path.join(callDir(), "order_final.staging.json"))).toBe(false);
    expect(callRecord().finalOrderSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(world.router.counts.purchase).toBe(1);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, callRecord().paymentId);
    expect((await verify()).ok).toBe(true);
    expect(ledger().at(-1)).toMatchObject({ type: "call_verdict", verified: true });
  });

  it("crash between publishing order_final.json and recording its digest: the digest is recomputed from the published file", async () => {
    crashOnWrite('"finalOrderSha256"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(existsSync(path.join(callDir(), "order_final.json"))).toBe(true);
    expect(callRecord().finalOrderSha256).toBeUndefined();
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(callRecord().finalOrderSha256).toBe(sha256Hex(JSON.stringify(JSON.parse(readFileSync(path.join(callDir(), "order_final.json"), "utf8")))));
    expect(world.lab.calls.filter((args) => args[0] === "payer-finalize-order")).toHaveLength(1);
    expect((await doWork()).ok).toBe(true);
    sessionRecorded(world.router, callRecord().paymentId);
    expect((await verify()).ok).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect(ledger().at(-1)).toMatchObject({ type: "call_verdict", verified: true });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign }).toEqual({ purchase: 1, sign: 1 });
  });

  it("row 4 — finalized, no execution.json (crash writing it), deadline ahead: builds, persists and starts the execution", async () => {
    await withGateway(world);
    crashOnWrite('"version": "subetha-exec-record-v1"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(readExecution(callDir())).toBeUndefined();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.posts).toBe(1);
    expect(callRecord().execution?.idempotencyKey).toBe(readExecution(callDir())!.idempotencyKey);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 4 — finalized, no execution.json, session deadline passed: ends not verified (session_deadline_passed), nothing sent", async () => {
    await withGateway(world);
    crashOnWrite('"version": "subetha-exec-record-v1"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    world.clock = callRecord().deadlines!.sessionBy;
    const outcome = await resume();
    expect(outcome).toEqual({ action: "ended", reason: "session_deadline_passed", recordVerdict: true });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "session_deadline_passed" } });
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "decided" });
  });

  it("row 5 — execution.json present, request sent but the answer lost (crash after sending): GET re-finds it; no second POST", async () => {
    await withGateway(world);
    crashOnWrite('"outcome":"started"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    expect(world.gateway!.counts.posts).toBe(1);
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(world.gateway!.counts.posts).toBe(1);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 5 — execution.json present, request never arrived: GET says execution_not_found, the same request is POSTed again", async () => {
    await withGateway(world);
    world.gateway!.postScript.push("drop_before_admit");
    crashOnWrite('"outcome":"unknown"');
    await expect(plan()).rejects.toBeInstanceOf(Crash);
    noMoreCrashes();
    rmSync(path.join(world.home, "plan.lock"), { force: true });
    const key = readExecution(callDir())!.idempotencyKey;
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.posts).toBe(2);
    expect((world.gateway!.posted[1] as Record<string, unknown>)["idempotencyKey"]).toBe(key);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign, admitted: world.gateway!.counts.admitted, posts: world.gateway!.counts.posts }).toEqual({ purchase: 1, sign: 1, admitted: 1, posts: 2 });
  });

  it("row 5 — request built and signed, process dies before marking it sent: resume GETs first, then POSTs the same request once", async () => {
    await withGateway(world);
    crashAt('"sent": true');
    // A throw inside the transport is treated as ambiguous by plan-call (never as "not sent"); the record shows the
    // request built and signed but not marked sent, which is the state a real crash at this point leaves.
    expect(await plan()).toMatchObject({ ok: true, execution: "unknown" });
    noMoreCrashes();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(readExecution(callDir())!.sent).toBeUndefined();
    const signed = readExecution(callDir())!;
    expect(signed.signature).toMatch(/^0x/);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.counts.gets).toBe(1);
    expect(world.gateway!.counts.posts).toBe(1);
    expect((world.gateway!.posted[0] as Record<string, unknown>)["payerSignature"]).toBe(signed.signature);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("row 5 — the initial execution record is published, the process dies persisting the signature: resume reads first, then sends once", async () => {
    await withGateway(world);
    crashAt('"signature"');
    expect(await plan()).toMatchObject({ ok: true, execution: "unknown" });
    noMoreCrashes();
    const record = readExecution(callDir())!;
    expect(record.signature).toBeUndefined();
    expect(world.gateway!.counts.posts).toBe(0);
    expect(await resume()).toEqual({ action: "verify", execution: "started" });
    expect(world.gateway!.sequence).toEqual(["GET", "POST"]);
    const verified = await verify();
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(await resume()).toEqual({ action: "decided" });
    expect({ purchase: world.router.counts.purchase, sign: world.router.counts.sign, admitted: world.gateway!.counts.admitted }).toEqual({ purchase: 1, sign: 1, admitted: 1 });
  });

  it("recordUnverified never decides a call another verification holds", async () => {
    await plan();
    writeFileSync(path.join(callDir(), "verify.lock"), "");
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
  });

  it("row 6 — verdict present: nothing", async () => {
    await withGateway(world);
    await plan();
    await verify();
    const before = { posts: world.gateway!.counts.posts, gets: world.gateway!.counts.gets, status: world.router.counts.status };
    expect(await resume()).toEqual({ action: "decided" });
    expect({ posts: world.gateway!.counts.posts, gets: world.gateway!.counts.gets, status: world.router.counts.status }).toEqual(before);
  });

  it("a damaged directory (awaiting_session without the hand-over artifacts) ends not verified and is reported", async () => {
    await plan();
    rmSync(path.join(callDir(), "local-handoff.json"));
    rmSync(path.join(callDir(), "execution.json"));
    expect(await resume()).toEqual({ action: "ended", reason: "handover_artifacts_missing", recordVerdict: true });
  });

  it("resume never takes over a plan lock held by someone else", async () => {
    await plan();
    writeFileSync(path.join(world.home, "plan.lock"), "");
    expect(await resume()).toEqual({ action: "error", reason: "another_call_is_being_planned" });
  });
});

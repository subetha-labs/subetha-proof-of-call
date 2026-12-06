/**
 * C2: planning, verification, verdict, audit and resume for the requester-executor transport, in process: the real
 * `planCall`, `resumeCall`, `verifyCall` and `auditCall` with the real transport, forwarder and gated supervisor, a
 * scripted front double and the fake of the lab binary. RT-8 (the in-process cases: every row of the resume table of
 * design 5.5), RT-11 (verification and audit against changed, re-serialized and foreign bundles), and the answers of
 * `collect` that are not an ending. Purchases, attach requests, Verifier accepts and binary starts are counted outside
 * the code under test. A crash is simulated by making a durable write throw, or by the state such a crash leaves.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditCall } from "../../agents/requester/src/audit.js";
import { hireWorker, type EnsWorker, type HireApi, type WorkerClient } from "../../agents/requester/src/hire.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { callDirOf, DISCLOSURES, loadCall, planCall, QUARANTINE_MESSAGE, REQUESTER_EXECUTOR_DISCLOSURES, resumeCall, WITNESS_DISCLOSURES, type CallRecord } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution, updateExecution, type RequesterTransport, type SessionProgress } from "../../agents/requester/src/transport-local.js";
import { verifyTask } from "../../agents/requester/src/task-verdict.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, SESSION_LOCK_FILE, RequesterExecutorTransport, SESSION_REFUSAL_MESSAGES, type RequesterExecutorOptions } from "../../agents/requester/src/transport-requester-executor.js";
import { modeNonClaims, verdictNonClaims } from "../../agents/requester/src/verdict.js";
import { recordUnverified, recordUnverifiedThenCleanUp, verifyCall } from "../../agents/requester/src/verify.js";
import {
  acceptanceText,
  answerTextFor,
  ENS_SIGNATURE_NON_CLAIM,
  isWitnessRequestId,
  NON_CLAIMS,
  REQUESTER_EXECUTOR_NON_CLAIMS,
  SESSION_VIEW_VERSION,
  sha256Hex,
  suppliedEntryOf,
  TASK_NON_CLAIMS,
  WITNESS_NON_CLAIMS,
  type AcceptTaskInput,
  type SupplyResultInput,
  type TransportCollectResult,
} from "../../packages/protocol/src/index.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { newSupervisorToken, readBootId, startGated, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";
import { sessionRecorded } from "../fakes.js";
import { USDC } from "../helpers.js";
import { startFrontDouble, type FrontDouble } from "./front-double.js";
import { newWorld, TARGET, type World } from "./world.js";

const FAKE = fileURLToPath(new URL("./fake-executor.mjs", import.meta.url));

let world: World;
let front: FrontDouble;
let controlFile: string;
let counterFile: string;
let logged: { line: string; signed: number }[];
let groups: number[];
const realWrite = fsHooks.write;

beforeEach(async () => {
  world = newWorld();
  front = await startFrontDouble();
  front.now = world.now;
  controlFile = path.join(world.root, "fake-control.json");
  counterFile = path.join(world.root, "fake-counter.txt");
  logged = [];
  groups = [];
  control({});
  // What the real Router does when the session completes: the purchase moves on from `awaiting_session`. Here: as
  // soon as the Verifier double has accepted a stream (or a test says the session was recorded).
  const status = world.router.status.bind(world.router);
  world.router.status = async (paymentId, ownerKey) => {
    if (front.counts.accepts > 0 || sessionSeenByRouter) sessionRecorded(world.router, paymentId);
    return status(paymentId, ownerKey);
  };
  sessionSeenByRouter = false;
});
afterEach(async () => {
  fsHooks.write = realWrite;
  for (const pgid of groups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await front.close();
  await world.cleanup();
});
let sessionSeenByRouter = false;

function control(options: { session?: Record<string, unknown>; prove?: Record<string, unknown> }): void {
  writeFileSync(controlFile, JSON.stringify({ counterFile, marker: "PLAINTEXT-MARKER", ...options }));
}
const starts = (command?: string): string[] => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter((line) => line.length > 0 && (command === undefined || line.startsWith(`${command} `))) : []);
const dirOf = (n = 1): string => callDirOf(world.home, n);
const session = (n = 1): SessionProgress | undefined => readExecution(dirOf(n))?.session;
const runDirs = (n = 1): string[] => readdirSync(dirOf(n)).filter((entry) => entry.startsWith("executor-run-"));
const ledger = (): LedgerLine[] => readLedger(path.join(world.home, "ledger.jsonl"));
const ledgerTypes = (): string[] => ledger().map((line) => (line.type === "call_execution" ? `call_execution:${line.outcome}` : line.type));
const verdicts = (): Extract<LedgerLine, { type: "call_verdict" }>[] => ledger().filter((line): line is Extract<LedgerLine, { type: "call_verdict" }> => line.type === "call_verdict");
const log = (line: string): void => void logged.push({ line, signed: world.router.counts.sign });
const lines = (): string[] => logged.map((entry) => entry.line);

function transportFor(overrides: Partial<RequesterExecutorOptions> = {}): RequesterExecutorTransport {
  return new RequesterExecutorTransport({
    home: world.home,
    witnessOrigin: front.origin,
    access: { principalId: "witness-judge", token: "witness-token" },
    signText: (text) => signPersonalWithKey(world.fundingKey, text),
    delivery: { file: process.execPath, prefixArgs: [FAKE], srsFile: controlFile },
    preflight: async () => ({ ok: true }),
    now: world.now,
    sleep: async () => undefined,
    supervisor: async (file, args, gated) => {
      const run = await startGated(file, args, gated);
      groups.push(run.identity.pgid);
      return run;
    },
    killGraceMs: 300,
    answerTimeoutMs: 5_000,
    lockWaitMs: 300,
    proveLockWaitMs: 300,
    ...overrides,
  });
}
const plan = (transport: RequesterTransport, now: () => number = world.now) => planCall({ router: world.router, lab: world.lab, now, log, transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const resume = (transport: RequesterTransport = transportFor(), n = 1) => resumeCall({ router: world.router, lab: world.lab, now: world.now, log, transport }, { home: world.home, handoffDir: world.handoff, callNumber: n });
const verify = (transport: RequesterTransport = transportFor(), sleep: (ms: number) => Promise<void> = world.sleep, n = 1) => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep, log, transport }, { home: world.home, handoffDir: world.handoff, callNumber: n });

/** A transport of this kind that only records the kind and the origin: what is on disk afterwards is a paid, finalized call whose session was never touched. */
const holding = (): RequesterTransport => ({ kind: "requester-executor", witnessOrigin: front.origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) });
async function paid(): Promise<CallRecord> {
  expect(await plan(holding())).toMatchObject({ ok: true, execution: "unknown" });
  expect(session()).toBeUndefined();
  return loadCall(world.home, 1)!.call;
}
const setSession = (patch: Partial<SessionProgress>, n = 1): void => {
  const current = readExecution(dirOf(n))!.session ?? { state: "prepared" as const, attachAttempts: 0 };
  updateExecution(dirOf(n), { session: { ...current, ...patch } }, world.now);
};
const goneIdentity = async (): Promise<SupervisorIdentity> => ({ pgid: 2_000_000_000, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: 1 });
/** A run directory as a dead requester would have left it, with plaintext in it. */
function leftover(n = 1): string {
  const dir = path.join(dirOf(n), `executor-run-${newSupervisorToken()}`);
  mkdirSync(path.join(dir, "executor", "private"), { recursive: true });
  writeFileSync(path.join(dir, "executor", "private", "secret.json"), "{\"payload_hex\":\"00\"}");
  return dir;
}
/** The process "dies" at the first durable write whose bytes contain `marker`: that write does not happen. */
function dieAtWrite(marker: string): { died: () => boolean } {
  let died = false;
  fsHooks.write = (fd, bytes, offset, length) => {
    if (!died && Buffer.from(bytes).includes(marker)) {
      died = true;
      throw new Error(`died at ${marker}`);
    }
    return realWrite(fd, bytes, offset, length);
  };
  return { died: () => died };
}
/** What must hold after every case: one purchase, one signature, one reservation, and the binary's session started at most once. */
function spendingPreserved(): void {
  expect(world.router.counts.purchase).toBe(1);
  expect(world.router.counts.sign).toBe(1);
  expect(ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
  expect(starts("executor-session").length).toBeLessThanOrEqual(1);
  expect(verdicts().length).toBeLessThanOrEqual(1);
}

// ---------------------------------------------------------------------------------------------------------------
// One call, end to end
// ---------------------------------------------------------------------------------------------------------------

describe("a call in requester-executor mode", () => {
  it("is disclosed before signing, bought once, executed here, bound to the Router's attested digest, and audits clean", async () => {
    const planned = await plan(transportFor());
    expect(planned).toMatchObject({ ok: true, execution: "started" });

    // D-1: the seven lines of this mode, all of them before anything was signed.
    const disclosed = logged.filter((entry) => entry.line.startsWith("requester: disclosure: "));
    expect(disclosed.map((entry) => entry.line.slice("requester: disclosure: ".length))).toEqual([...REQUESTER_EXECUTOR_DISCLOSURES]);
    expect(disclosed.every((entry) => entry.signed === 0)).toBe(true);
    expect(REQUESTER_EXECUTOR_DISCLOSURES).toHaveLength(7);
    expect(REQUESTER_EXECUTOR_DISCLOSURES.slice(0, 2)).toEqual(DISCLOSURES.slice(0, 2));
    expect(REQUESTER_EXECUTOR_DISCLOSURES[2]).toBe("Proxy TLS mode: SubEtha's Verifier connects to the Provider and relays the encrypted traffic between this requester's own TLS client and the Provider; the claim trusts SubEtha and its network path to the Provider. The Provider sees SubEtha's address, not yours.");
    expect(REQUESTER_EXECUTOR_DISCLOSURES[6]).toBe("The session cannot be repeated: if the connection to SubEtha's Verifier drops, or this machine stops, after the attach was sent, the call ends not verified although the Provider may have been paid. On a slow connection (around 1 Mbit/s or below) the session can take longer than the payment credential lasts, with the same result. Nothing is refunded.");
    expect(REQUESTER_EXECUTOR_DISCLOSURES.join("\n")).not.toContain("witness's executor reads");

    // The call record and the ledger: the third transport kind, the shared principal's 128-bit request id, the
    // execution request recorded before it was sent and its outcome after.
    const call = loadCall(world.home, 1)!.call;
    expect(call.execution).toMatchObject({ transport: "requester-executor", witnessOrigin: front.origin });
    expect(isWitnessRequestId(call.requestId)).toBe(true);
    expect(ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase", "call_execution:requested", "call_execution:started"]);
    // The transport's own state is what the record says; planning does not overwrite it.
    expect(readExecution(dirOf())).toMatchObject({ lastState: "session_done", session: { state: "session_done", attachAttempts: 1 } });
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });

    const verified = await verify();
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.verdict).toMatchObject({ verified: true, unverifiedReason: null, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true } });
    // The non-claims of this mode, after the local list.
    expect(verified.verdict.nonClaims).toEqual([...verdictNonClaims("requester-executor")]);
    expect(verified.verdict.nonClaims.slice(0, NON_CLAIMS.length)).toEqual([...NON_CLAIMS]);
    expect(verified.verdict.nonClaims).not.toEqual([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    // R attested exactly the bytes it published, and the Router's digest is that digest.
    const published = readFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE));
    expect(world.router.attested.get(call.paymentId)).toBe(sha256Hex(published));
    expect(session()).toMatchObject({ state: "bundle_ready", bundleSha256: sha256Hex(published) });
    expect(readFileSync(path.join(dirOf(), "bundle.json")).equals(published)).toBe(true);
    expect(ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase", "call_execution:requested", "call_execution:started", "call_verdict"]);
    expect(runDirs()).toEqual([]);
    spendingPreserved();
    // No slot was asked for and no execution was posted anywhere: the only requests were the attach.
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach"]);

    // E-8: the read-only audit, from R's records alone.
    const reservation = ledger().find((line): line is Extract<LedgerLine, { type: "call_reserved" }> => line.type === "call_reserved")!;
    const audited = await auditCall(world.lab, world.home, reservation, ledger());
    expect(audited.audit).toMatchObject({ derivedVerified: true, savedVerified: true, ledgerVerified: true, disagreements: [] });
    expect(audited.audit.checks).toMatchObject({ bundleMatchesLocalSession: true, bundleBoundToRouterAttest: true, sessionRecordIsThisCall: true });
    expect(audited.audit.checks).not.toHaveProperty("bundleMatchesGateway");

    // The task verdict of a LOCAL worker (serve-task) whose calls ran in this mode: this mode's lines, read from R's
    // own call records, without the ENS line — and not the witness-executor lines.
    const task = verifyTask({ home: world.home, handoffDir: world.handoff });
    if (!task.ok) throw new Error(task.reason);
    expect(task.verdict.nonClaims).toEqual([...TASK_NON_CLAIMS, ...modeNonClaims("requester-executor")!]);
    expect(task.verdict.nonClaims).not.toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS]);

    // Verifying or resuming again decides nothing again.
    expect(await verify()).toMatchObject({ ok: true, recorded: "earlier" });
    expect(await resume()).toEqual({ action: "decided" });
    expect(front.counts.attaches).toBe(1);
    expect(starts()).toHaveLength(2);
  });

  it("the other two kinds keep their own disclosure lines", async () => {
    const local: RequesterTransport = { ...holding(), kind: "local" };
    await plan(local);
    expect(lines().filter((line) => line.startsWith("requester: disclosure: ")).map((line) => line.slice("requester: disclosure: ".length))).toEqual([...DISCLOSURES]);
    expect(WITNESS_DISCLOSURES).toHaveLength(5);
  });

  it("the 30-second refusal carries its fixed text in the result and the log; the ledger keeps the code", async () => {
    // The transport's clock is 15 s ahead of the planner's: 25 s of credential are left when the session could start.
    const planned = await plan(transportFor({ now: () => world.clock + 15_000 }));
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:credential_lifetime_too_short", signed: true, message: SESSION_REFUSAL_MESSAGES.credential_lifetime_too_short });
    expect(lines()).toContain(`requester: ${SESSION_REFUSAL_MESSAGES.credential_lifetime_too_short}`);
    expect(ledger().at(-1)).toMatchObject({ type: "call_execution", outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(front.requests).toEqual([]);
    const verified = await verify();
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:credential_lifetime_too_short" } });
    spendingPreserved();
  });

  it("a record of this kind is not driven by another kind's transport, nor through another witness origin", async () => {
    await paid();
    expect(await resume({ ...holding(), kind: "witness" })).toMatchObject({ action: "verify", execution: "refused", reason: "execution_transport_mismatch" });
    expect(await resume({ ...holding(), witnessOrigin: "http://127.0.0.1:1" })).toMatchObject({ action: "verify", execution: "refused", reason: "execution_transport_mismatch" });
    expect(await verify({ ...holding(), witnessOrigin: "http://127.0.0.1:1" })).toEqual({ ok: false, reason: "execution_transport_mismatch" });
    expect(await verify({ ...holding(), kind: "local" })).toEqual({ ok: false, reason: "execution_transport_mismatch" });
    expect(verdicts()).toEqual([]);
    expect(front.requests).toEqual([]);
  });

  it("recordUnverified states the non-claims of the call's own kind", async () => {
    await paid();
    const recorded = recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now);
    expect(recorded).toMatchObject({ ok: true, verdict: { verified: false } });
    if (recorded.ok) expect(recorded.verdict.nonClaims).toEqual([...verdictNonClaims("requester-executor")]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-8, in process: the resume table of design 5.5, row by row
// ---------------------------------------------------------------------------------------------------------------

describe("resume (RT-8, in process)", () => {
  it.each(["none", "prepared", "supervised"] as const)("never sent (%s): the leftover directory is removed and the session is run now", async (state) => {
    const call = await paid();
    const stale = leftover();
    if (state !== "none") setSession({ state, ...(state === "supervised" ? { supervisor: await goneIdentity() } : {}) });
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(existsSync(stale)).toBe(false);
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach"]);
    expect(front.requests[0]!.request?.nonce).toBe(call.execution!.idempotencyKey);
    expect(session()).toMatchObject({ state: "session_done", attachAttempts: 1 });
    // The output of the finished session is the one thing retained, for the proof.
    expect(runDirs()).toHaveLength(1);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(runDirs()).toEqual([]);
    expect(ledgerTypes().slice(-3)).toEqual(["call_execution:requested", "call_execution:exists", "call_verdict"]);
    spendingPreserved();
  });

  it("never sent, but the margins no longer hold: not verified, nothing is sent", async () => {
    await paid();
    setSession({ state: "prepared" });
    world.clock += 15_000;
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:credential_lifetime_too_short" });
    expect(lines()).toContain(`requester: ${SESSION_REFUSAL_MESSAGES.credential_lifetime_too_short}`);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:credential_lifetime_too_short" } });
    expect(front.requests).toEqual([]);
    spendingPreserved();
  });

  it.each(["attach_sent", "unknown", "refused:rate_limited", "refused:mode_off"] as const)("%s, and the witness says no claim exists: attached again with the same nonce, then verified", async (state) => {
    const call = await paid();
    const stale = leftover();
    setSession({ state, attachAttempts: 1, supervisor: await goneIdentity() });
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["view", "attach"]);
    expect(front.requests[1]!.request?.nonce).toBe(call.execution!.idempotencyKey);
    expect(existsSync(stale)).toBe(false);
    expect(session()).toMatchObject({ state: "session_done", attachAttempts: 2 });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    spendingPreserved();
  });

  it.each(["attach_sent", "unknown", "refused:final_order_unavailable"] as const)("%s, and the witness holds a session record: never attached again, not verified", async (state) => {
    const call = await paid();
    const stale = leftover();
    setSession({ state, attachAttempts: 1 });
    front.claim = { version: SESSION_VIEW_VERSION, paymentId: call.paymentId, nonce: call.execution!.idempotencyKey, finalOrderSha256: call.finalOrderSha256!, state: "attaching", createdAtMs: world.now(), witness: { origin: front.origin, routerRecipient: USDC } };
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
    expect(existsSync(stale)).toBe(false);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(front.counts).toMatchObject({ attaches: 0, accepts: 0 });
    expect(starts()).toEqual([]);
    expect(world.router.counts.attest).toBe(0);
    // Resumed once more: decided, nothing asked.
    const asked = front.requests.length;
    expect(await resume()).toEqual({ action: "decided" });
    expect(front.requests).toHaveLength(asked);
    spendingPreserved();
  });

  it("attach_sent, and the witness gives no usable answer: never attached again, not verified", async () => {
    await paid();
    setSession({ state: "attach_sent", attachAttempts: 1 });
    front.viewScript.push({ kind: "error", code: "internal" });
    expect(await resume()).toMatchObject({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(front.counts).toMatchObject({ attaches: 0, views: 1 });
    spendingPreserved();
  });

  it.each(["refused:unauthorized", "refused:session_exists", "failed:claim_lapsed", "failed:executor_session_failed", "failed:deadline_before_gate"] as const)("terminal %s: nothing is sent, the reason is the verdict's", async (state) => {
    await paid();
    const stale = leftover();
    setSession({ state, attachAttempts: 1 });
    const reason = state.slice(state.indexOf(":") + 1);
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: `execution_refused:${reason}` });
    expect(ledger().at(-1)).toMatchObject({ type: "call_execution", outcome: "refused", reason });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: `execution_failed:${reason}` } });
    expect(existsSync(stale)).toBe(false);
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
    spendingPreserved();
  });

  it.each(["attached", "gate_opened"] as const)("%s: the session may have started — not verified, never run again, the plaintext removed", async (state) => {
    await paid();
    const stale = leftover();
    setSession({ state, attachAttempts: 1, supervisor: await goneIdentity() });
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
    expect(existsSync(stale)).toBe(false);
    expect(session()?.state).toBe("failed:session_interrupted");
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
    spendingPreserved();
  });

  it("session_done with its committed output: retained, proved (within the bound), verified", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true, execution: "started" });
    const kept = runDirs();
    expect(kept).toHaveLength(1);
    writeFileSync(path.join(dirOf(), `${LOCAL_BUNDLE_FILE}.tmp`), "{\"partial\":");
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(runDirs()).toEqual(kept);
    expect(starts("executor-prove")).toEqual([]);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(existsSync(path.join(dirOf(), `${LOCAL_BUNDLE_FILE}.tmp`))).toBe(false);
    expect(runDirs()).toEqual([]);
    expect(front.counts.attaches).toBe(1);
    spendingPreserved();
  });

  it("session_done, and both prove attempts fail: not verified, the output removed", async () => {
    control({ prove: { exit: 1 } });
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:prove_failed" } });
    expect(starts("executor-prove")).toHaveLength(2);
    expect(runDirs()).toEqual([]);
    expect(world.router.counts.attest).toBe(0);
    expect(await resume()).toEqual({ action: "decided" });
    spendingPreserved();
  });

  it("session_done whose output is missing or differs from the recorded digest: removed, not verified", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    writeFileSync(path.join(dirOf(), runDirs()[0]!, "executor", "private", "secret.json"), "{\"payload_hex\":\"ff\"}");
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_output_missing" });
    expect(runDirs()).toEqual([]);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_output_missing" } });
    expect(starts("executor-prove")).toEqual([]);
    spendingPreserved();
  });

  it("the bundle is published but its digest is not recorded: the digest is recorded, then verified", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const bytes = Buffer.from(JSON.stringify({ version: "fake-bundle-v1", ciphertext: "c1-published", proof: "p" }));
    writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), bytes, { mode: 0o600 });
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(session()).toMatchObject({ state: "bundle_ready", bundleSha256: sha256Hex(bytes) });
    expect(runDirs()).toEqual([]);
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(starts("executor-prove")).toEqual([]);
    expect(world.router.attested.get(loadCall(world.home, 1)!.call.paymentId)).toBe(sha256Hex(bytes));
    spendingPreserved();
  });

  it("bundle_ready: verified without proving again; a verdict present: nothing at all", async () => {
    const transport = transportFor();
    expect(await plan(transport)).toMatchObject({ ok: true });
    const loaded = loadCall(world.home, 1)!;
    expect("bundle" in (await transport.collect(loaded.call, { ownerKey: loaded.ownerKey }))).toBe(true);
    expect(session()?.state).toBe("bundle_ready");
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(starts("executor-prove")).toHaveLength(1);
    const before = { requests: front.requests.length, lab: world.lab.calls.length, ledger: ledger().length, status: world.router.counts.status };
    expect(await resume()).toEqual({ action: "decided" });
    expect({ requests: front.requests.length, lab: world.lab.calls.length, ledger: ledger().length, status: world.router.counts.status }).toEqual(before);
    spendingPreserved();
  });

  it("the requester dies writing `attach_sent`: nothing had left; the restarted one attaches (once in total)", async () => {
    const crash = dieAtWrite("\"state\": \"attach_sent\"");
    expect(await plan(transportFor())).toMatchObject({ ok: true, execution: "unknown" });
    expect(crash.died()).toBe(true);
    fsHooks.write = realWrite;
    expect(session()).toMatchObject({ state: "supervised", attachAttempts: 0 });
    expect(front.requests).toEqual([]);
    expect(ledgerTypes().slice(-2)).toEqual(["call_execution:requested", "call_execution:unknown"]);
    expect(await resume()).toEqual({ action: "verify", execution: "exists" });
    expect(front.counts).toMatchObject({ attaches: 1, views: 0, accepts: 1 });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    spendingPreserved();
  });

  it("the requester dies writing `attached` (the witness has claimed): never attached again, the binary never ran", async () => {
    const crash = dieAtWrite("\"state\": \"attached\"");
    expect(await plan(transportFor())).toMatchObject({ ok: true, execution: "unknown" });
    expect(crash.died()).toBe(true);
    fsHooks.write = realWrite;
    expect(session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(front.counts).toMatchObject({ attaches: 1, views: 1 });
    expect(starts()).toEqual([]);
    expect(runDirs()).toEqual([]);
    spendingPreserved();
  });

  it("the requester dies writing `session_done` (the binary ran): not verified, never run again", async () => {
    const crash = dieAtWrite("\"state\": \"session_done\"");
    expect(await plan(transportFor())).toMatchObject({ ok: true, execution: "unknown" });
    expect(crash.died()).toBe(true);
    fsHooks.write = realWrite;
    expect(session()?.state).toBe("gate_opened");
    expect(starts("executor-session")).toHaveLength(1);
    expect(await resume()).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(starts("executor-session")).toHaveLength(1);
    expect(front.counts.attaches).toBe(1);
    expect(runDirs()).toEqual([]);
    spendingPreserved();
  });

  it("no execution record yet and the session deadline too close: ended without an execution, as for the other kinds", async () => {
    await paid();
    rmSync(path.join(dirOf(), "execution.json"));
    world.clock += 151_000;
    expect(await resume()).toEqual({ action: "ended", reason: "session_deadline_passed", recordVerdict: true });
    expect(front.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Answers that are not an ending
// ---------------------------------------------------------------------------------------------------------------

/** The real transport, with `collect` answered from a script first. */
function scripted(answers: (TransportCollectResult | (() => TransportCollectResult))[], real: RequesterExecutorTransport = transportFor()): RequesterTransport & { asked: number } {
  const wrapper = {
    kind: real.kind,
    witnessOrigin: real.witnessOrigin,
    asked: 0,
    reserve: () => real.reserve(),
    start: real.start.bind(real),
    collect: async (call: Parameters<RequesterExecutorTransport["collect"]>[0], ctx: { ownerKey: string }) => {
      wrapper.asked += 1;
      const next = answers.shift();
      return next === undefined ? real.collect(call, ctx) : typeof next === "function" ? next() : next;
    },
  };
  return wrapper;
}

describe("a collect answer that is not an ending is not recorded as a verdict", () => {
  const pending: TransportCollectResult[] = [
    { earlyReason: "execution_unreachable", detail: "session_busy" },
    { earlyReason: "execution_unreachable", detail: "prove_busy" },
    { earlyReason: "execution_unreachable", detail: "session_unknown" },
    { earlyReason: "execution_unreachable", detail: "prove_blocked:cleanup_unconfirmed" },
    { earlyReason: "execution_unreachable" },
  ];

  it("it is asked again, with pauses and no verdict in between, until the call is decided", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const transport = scripted([...pending]);
    const pauses: number[] = [];
    const verified = await verify(transport, async (ms) => {
      pauses.push(ms);
      // While it is pending, nothing has been recorded and the Router has not been asked to attest.
      expect(verdicts()).toEqual([]);
      expect(existsSync(path.join(dirOf(), "verdict.json"))).toBe(false);
      expect(world.router.counts.attest).toBe(0);
    });
    expect(verified).toMatchObject({ ok: true, verdict: { verified: true }, recorded: "now" });
    expect(transport.asked).toBe(pending.length + 1);
    expect(pauses).toEqual([2_000, 4_000, 8_000, 15_000, 15_000]);
    expect(verdicts()).toHaveLength(1);
    expect(lines().filter((line) => line === `requester: ${QUARANTINE_MESSAGE}`)).toHaveLength(1);
    spendingPreserved();
  });

  it("only when no later attempt can change it any more (the attest deadline) is it recorded, as not verified", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const call = loadCall(world.home, 1)!.call;
    const answers: TransportCollectResult[] = Array.from({ length: 200 }, () => ({ earlyReason: "execution_unreachable", detail: "prove_busy" }) as const);
    const transport = scripted(answers);
    const seen: number[] = [];
    const verified = await verify(transport, async (ms) => {
      expect(verdicts()).toEqual([]);
      seen.push(world.clock);
      world.clock += ms;
    });
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:prove_busy" } });
    // Every pause began before the deadline, and the verdict was written at or after it.
    expect(seen.every((at) => at < call.deadlines!.returnBundleBy)).toBe(true);
    expect(world.clock).toBeGreaterThanOrEqual(call.deadlines!.returnBundleBy);
    expect(verdicts()).toHaveLength(1);
    expect(world.router.counts.attest).toBe(0);
  });

  it("before a session has run, the time that counts is the last moment an attach may be sent", async () => {
    const call = await paid();
    const transport = scripted(Array.from({ length: 200 }, () => ({ earlyReason: "execution_unreachable", detail: "session_busy" }) as const));
    const verified = await verify(transport, async (ms) => void (world.clock += ms));
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:session_busy" } });
    expect(world.clock).toBeGreaterThanOrEqual(call.deadlines!.credentialExpiresAt);
    expect(world.clock).toBeLessThan(call.deadlines!.credentialExpiresAt + 16_000);
  });

  it("an ending is recorded at once, as before", async () => {
    await paid();
    setSession({ state: "refused:unauthorized", attachAttempts: 1 });
    const pauses: number[] = [];
    expect(await verify(transportFor(), async (ms) => void pauses.push(ms))).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:unauthorized" } });
    expect(pauses).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review round 1: the deadline follows the authoritative state; a verdict is recorded once; nothing is stranded
// ---------------------------------------------------------------------------------------------------------------

/** Another live process, as the owner of a lock file (the format of C1's lock files). */
const holders: ChildProcess[] = [];
afterEach(() => {
  for (const child of holders.splice(0)) child.kill("SIGKILL");
});
async function heldByLiveProcess(file: string): Promise<{ release: () => Promise<void> }> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  holders.push(child);
  writeFileSync(file, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: child.pid, bootId: await readBootId(), processStartedAtMs: 1, token: newSupervisorToken() })}\n`);
  return {
    // The owner goes away: its lock is abandoned (no such process) and may be taken over.
    release: async () => {
      const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await gone;
    },
  };
}
const sessionLock = (n = 1): string => path.join(dirOf(n), SESSION_LOCK_FILE);
const proveLock = (): string => path.join(world.home, PROVE_LOCK_FILE);
/** The real transport with short waits for a lock another process holds (each `collect` returns promptly). */
const impatient = (): RequesterExecutorTransport => transportFor({ lockWaitMs: 0, proveLockWaitMs: 0 });

describe("a pending answer stays pending for as long as the call's own state says it can still change", () => {
  it("published bundle, session lock held by another process, credential long expired: waited for, then verified", async () => {
    const transport = transportFor();
    expect(await plan(transport)).toMatchObject({ ok: true });
    const loaded = loadCall(world.home, 1)!;
    expect("bundle" in (await transport.collect(loaded.call, { ownerKey: loaded.ownerKey }))).toBe(true);
    expect(session()?.state).toBe("bundle_ready");
    const holder = await heldByLiveProcess(sessionLock());
    // The credential and the session deadline are both in the past; the attest deadline is not.
    world.clock = loaded.call.deadlines!.sessionBy + 1_000;
    let pauses = 0;
    const verified = await verify(impatient(), async (ms) => {
      pauses += 1;
      if (pauses > 100) throw new Error("the wait did not end");
      expect(verdicts()).toEqual([]);
      world.clock += ms;
      if (pauses === 3) await holder.release();
    });
    expect(pauses).toBe(3);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: true }, recorded: "now" });
    expect(world.clock).toBeLessThan(loaded.call.deadlines!.returnBundleBy);
    expect(verdicts()).toHaveLength(1);
  });

  it("published bundle that can never be collected: final only after the attest deadline and its margin", async () => {
    const transport = transportFor();
    expect(await plan(transport)).toMatchObject({ ok: true });
    const loaded = loadCall(world.home, 1)!;
    expect("bundle" in (await transport.collect(loaded.call, { ownerKey: loaded.ownerKey }))).toBe(true);
    await heldByLiveProcess(sessionLock());
    let pauses = 0;
    const verified = await verify(impatient(), async (ms) => {
      pauses += 1;
      if (pauses > 200) throw new Error("the wait did not end");
      expect(verdicts()).toEqual([]);
      world.clock += ms;
    });
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:session_busy" } });
    expect(world.clock).toBeGreaterThanOrEqual(loaded.call.deadlines!.returnBundleBy + 60_000);
  });

  it("a session running under another process is not an attach waiting for permission: the credential's expiry does not end it", async () => {
    const call = await paid();
    setSession({ state: "gate_opened", attachAttempts: 1, supervisor: await goneIdentity() });
    const holder = await heldByLiveProcess(sessionLock());
    world.clock = call.deadlines!.credentialExpiresAt + 1_000;
    const clockAtPause: number[] = [];
    const verified = await verify(impatient(), async (ms) => {
      clockAtPause.push(world.clock);
      if (clockAtPause.length > 100) throw new Error("the wait did not end");
      expect(verdicts()).toEqual([]);
      world.clock += ms;
      // The other process dies; whatever it ran is found gone, and the call is ended by its own state.
      if (clockAtPause.length === 4) await holder.release();
    });
    // Waited although the credential had expired before the first pause.
    expect(clockAtPause).toHaveLength(4);
    expect(clockAtPause[0]).toBeGreaterThan(call.deadlines!.credentialExpiresAt);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
    expect(front.requests).toEqual([]);
  });

  it("a running session that never reports: final only after the session deadline and the supervisor's grace", async () => {
    const call = await paid();
    setSession({ state: "attached", attachAttempts: 1 });
    await heldByLiveProcess(sessionLock());
    let pauses = 0;
    const verified = await verify(impatient(), async (ms) => {
      pauses += 1;
      if (pauses > 200) throw new Error("the wait did not end");
      world.clock += ms;
    });
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:session_busy" } });
    expect(world.clock).toBeGreaterThanOrEqual(call.deadlines!.sessionBy + 90_000);
    expect(world.clock).toBeLessThan(call.deadlines!.returnBundleBy);
  });

  it("the last look itself moves the call on (a session found finished): its new phase and deadline decide", async () => {
    const call = await paid();
    setSession({ state: "attach_sent", attachAttempts: 1 });
    // Past the last moment an attach could be sent: a not-started call would be final at the next look.
    world.clock = call.deadlines!.credentialExpiresAt + 1;
    const pausesAt: number[] = [];
    const transport = scripted([
      { earlyReason: "execution_unreachable", detail: "session_busy" },
      // The last look: the session turns out to be finished (another process ran it), and the prove is busy.
      () => (setSession({ state: "session_done" }), { earlyReason: "execution_unreachable", detail: "prove_busy" }),
      { earlyReason: "execution_unreachable", detail: "prove_busy" },
      { earlyReason: "execution_failed", detail: "prove_failed" },
    ]);
    const verified = await verify(transport, async (ms) => {
      pausesAt.push(world.clock);
      expect(verdicts()).toEqual([]);
      world.clock += ms;
    });
    // Not recorded as `session_busy` or `prove_busy` at the credential's expiry: waited as a finished session.
    expect(pausesAt.length).toBeGreaterThanOrEqual(2);
    expect(transport.asked).toBe(4);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:prove_failed" } });
    expect(world.clock).toBeLessThan(call.deadlines!.returnBundleBy);
  });

  it("an ended call whose record cannot be collected right now is recorded with its own ending, at once", async () => {
    await paid();
    setSession({ state: "refused:unauthorized", attachAttempts: 1 });
    await heldByLiveProcess(sessionLock());
    const pauses: number[] = [];
    expect(await verify(impatient(), async (ms) => void pauses.push(ms))).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:unauthorized" } });
    expect(pauses).toEqual([]);
  });
});

describe("a call of this mode is decided once", () => {
  const verdictBytes = (): string => readFileSync(path.join(dirOf(), "verdict.json"), "utf8");
  /** A transport that must not be asked for anything. */
  const untouchable = (): RequesterTransport & { asked: number } => {
    const wrapper = { ...holding(), asked: 0, collect: async (): Promise<TransportCollectResult> => ((wrapper.asked += 1), { earlyReason: "execution_failed", detail: "should_not_be_asked" }) };
    return wrapper;
  };

  it("after a refusal: verifying again (a fresh transport, and two at once) returns the saved verdict and writes nothing", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    expect(await plan(transportFor())).toMatchObject({ ok: false, reason: "execution_refused:unauthorized" });
    // Two verifications at the same time: one decides, the other returns what the first recorded.
    const both = await Promise.all([verify(transportFor()), verify(transportFor())]);
    expect(both.map((result) => (result.ok ? result.recorded : result.reason)).sort()).toEqual(["earlier", "now"]);
    for (const result of both) expect(result).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:unauthorized" } });
    expect(verdicts()).toHaveLength(1);
    const saved = verdictBytes();
    const lines = ledger().length;
    const requests = front.requests.length;
    const statusReads = world.router.counts.status;
    const fresh = untouchable();
    expect(await verify(fresh)).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "execution_failed:unauthorized" } });
    expect(fresh.asked).toBe(0);
    expect(verdictBytes()).toBe(saved);
    expect(ledger()).toHaveLength(lines);
    expect(front.requests).toHaveLength(requests);
    // The Router was not asked again either.
    expect(world.router.counts.status).toBe(statusReads);
  });

  it("after a verdict recorded when time ran out: a later verification that could now succeed does not replace it", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const timedOut = await verify(scripted(Array.from({ length: 200 }, () => ({ earlyReason: "execution_unreachable", detail: "prove_busy" }) as const)), async (ms) => void (world.clock += ms));
    expect(timedOut).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:prove_busy" } });
    const saved = verdictBytes();
    // The clock is set back and everything a verification would need is available again: still the saved verdict.
    world.clock = 100_000;
    expect(await verify(transportFor())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "execution_unreachable:prove_busy" } });
    expect(verdictBytes()).toBe(saved);
    expect(verdicts()).toHaveLength(1);
    expect(world.router.counts.attest).toBe(0);
    expect(starts("executor-prove")).toEqual([]);
  });

  it("after recordUnverified: verification returns that verdict, and recordUnverified again decides nothing", async () => {
    await paid();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toMatchObject({ ok: true });
    const saved = verdictBytes();
    const fresh = untouchable();
    expect(await verify(fresh)).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "session_deadline_passed" } });
    expect(await verify(transportFor())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false } });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "another_reason", world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(fresh.asked).toBe(0);
    expect(front.requests).toEqual([]);
    expect(verdictBytes()).toBe(saved);
    expect(verdicts()).toHaveLength(1);
  });

  it("the process died between the verdict file and its ledger line: the line is completed, the call is not decided anew", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    expect(await plan(transportFor())).toMatchObject({ ok: false });
    const crash = dieAtWrite("\"type\":\"call_verdict\"");
    await expect(verify(transportFor())).rejects.toThrow("died at");
    expect(crash.died()).toBe(true);
    fsHooks.write = realWrite;
    expect(verdicts()).toEqual([]);
    const saved = verdictBytes();
    const fresh = untouchable();
    expect(await verify(fresh)).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "execution_failed:unauthorized" } });
    expect(fresh.asked).toBe(0);
    expect(verdicts()).toEqual([expect.objectContaining({ verified: false, unverifiedReason: "execution_failed:unauthorized" })]);
    expect(verdictBytes()).toBe(saved);
    // And recordUnverified in the same situation.
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "another_reason", world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(verdicts()).toHaveLength(1);
  });

  it("an unverified verdict edited to `verified: true` (its reason left in place) is not returned as verified", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    expect(await plan(transportFor())).toMatchObject({ ok: false });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: false } });
    const file = path.join(dirOf(), "verdict.json");
    const genuine = JSON.parse(verdictBytes()) as Record<string, unknown>;
    expect(typeof genuine["unverifiedReason"]).toBe("string");
    const lines = ledger().length;
    for (const edited of [
      { ...genuine, verified: true },
      { ...genuine, unverifiedReason: null },
      { ...genuine, unverifiedReason: "" },
      { ...genuine, verified: "false" },
      { ...genuine, extra: 1 },
      Object.fromEntries(Object.entries(genuine).filter(([key]) => key !== "nonClaims")),
      { ...genuine, version: "subetha-verdict-v0" },
    ]) {
      writeFileSync(file, JSON.stringify(edited));
      expect(await verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(recordUnverified({ home: world.home, callNumber: 1 }, "another_reason", world.now)).toEqual({ ok: false, reason: "already_decided" });
    }
    expect(ledger()).toHaveLength(lines);
    // The genuine file is accepted again as it was.
    writeFileSync(file, JSON.stringify(genuine));
    expect(await verify()).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false } });
  });

  it("a verdict file claiming `verified` without a ledger line and without the evidence appends nothing", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    expect(await plan(transportFor())).toMatchObject({ ok: false });
    const call = loadCall(world.home, 1)!.call;
    const file = path.join(dirOf(), "verdict.json");
    const ids = { taskId: call.taskId, callNumber: 1, orderId: call.orderId, paymentId: call.paymentId };
    // The four identifiers and the two fields: not a verdict at all.
    const minimal = { ...ids, verified: true, unverifiedReason: null };
    // A complete, well-formed verified verdict that nothing on disk supports (no Router projection, no bundle, no session).
    const complete = {
      version: "subetha-verdict-v1",
      ...ids,
      verified: true,
      router: { status: "delivered_private" },
      local: { decryptOk: true, verifiedBundleBeforeDecrypt: true, responseSha256: "ab".repeat(32), responseBytes: 10 },
      proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true },
      deliverable: { present: false, referencesResponse: false },
      amounts: { upstream: "10000", routerFee: "1000", workerReward: "0", asset: call.amounts.asset, network: call.amounts.network },
      unverifiedReason: null,
      nonClaims: [...verdictNonClaims("requester-executor")],
    };
    const lines = ledger().length;
    for (const forged of [minimal, complete]) {
      writeFileSync(file, JSON.stringify(forged));
      const fresh = untouchable();
      expect(await verify(fresh)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(fresh.asked).toBe(0);
      expect(ledger()).toHaveLength(lines);
      expect(verdicts()).toEqual([]);
    }
    // `recordUnverified` reports the state of the record; it neither completes nor replaces it.
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    writeFileSync(file, JSON.stringify(minimal));
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(minimal));
    expect(ledger()).toHaveLength(lines);
    expect(world.router.counts.attest).toBe(0);
  });

  it("a genuine verified verdict whose ledger line was never written is completed from the saved evidence, not decided again", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const crash = dieAtWrite("\"type\":\"call_verdict\"");
    await expect(verify()).rejects.toThrow("died at");
    expect(crash.died()).toBe(true);
    fsHooks.write = realWrite;
    expect(verdicts()).toEqual([]);
    const saved = verdictBytes();
    expect(JSON.parse(saved)).toMatchObject({ verified: true, unverifiedReason: null });
    const counts = { attest: world.router.counts.attest, status: world.router.counts.status, record: world.router.counts.record };
    // `recordUnverified` neither completes nor replaces a verified verdict that only lacks its line.
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toEqual({ ok: false, reason: "verdict_ledger_line_missing" });
    expect(verdictBytes()).toBe(saved);
    const fresh = untouchable();
    expect(await verify(fresh)).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    expect(fresh.asked).toBe(0);
    // The Router was not asked again; the evidence was re-derived locally (a fresh decryption by the audit's check).
    expect({ attest: world.router.counts.attest, status: world.router.counts.status, record: world.router.counts.record }).toEqual(counts);
    expect(verdicts()).toEqual([expect.objectContaining({ verified: true, routerStatus: "delivered_private" })]);
    expect(verdictBytes()).toBe(saved);
    // The same file with its evidence damaged afterwards would not have been completed.
    expect(await verify()).toMatchObject({ ok: true, recorded: "earlier" });
    expect(verdicts()).toHaveLength(1);
  });

  it("a verified verdict file without its line and with damaged evidence is not completed", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    dieAtWrite("\"type\":\"call_verdict\"");
    await expect(verify()).rejects.toThrow("died at");
    fsHooks.write = realWrite;
    const bundle = path.join(dirOf(), "bundle.json");
    const bytes = readFileSync(bundle);
    bytes[bytes.length - 3] = bytes[bytes.length - 3]! ^ 0x01;
    writeFileSync(bundle, bytes);
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect(verdicts()).toEqual([]);
  });

  it("a genuine verified verdict with any of its stated facts edited is not returned as verified", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    const file = path.join(dirOf(), "verdict.json");
    const genuine = JSON.parse(verdictBytes()) as Record<string, unknown> & { router: Record<string, unknown>; local: Record<string, unknown>; amounts: Record<string, unknown>; deliverable: Record<string, unknown>; proofCheck: Record<string, unknown> };
    const lines = ledger().length;
    const edits: Record<string, unknown>[] = [
      { ...genuine, amounts: {} },
      { ...genuine, amounts: { ...genuine.amounts, upstream: "1" } },
      { ...genuine, amounts: { ...genuine.amounts, extra: "1" } },
      { ...genuine, router: { status: "rejected" } },
      { ...genuine, router: { ...genuine.router, status: "rejected" } },
      { ...genuine, router: { ...genuine.router, deliveryProof: false } },
      { ...genuine, router: { ...genuine.router, tlsMode: "mpc" } },
      { ...genuine, router: { ...genuine.router, inboundTxRef: "0xother" } },
      { ...genuine, local: { ...genuine.local, responseSha256: "wrong" } },
      { ...genuine, local: { ...genuine.local, responseSha256: "ab".repeat(32) } },
      { ...genuine, local: { ...genuine.local, responseBytes: (genuine.local["responseBytes"] as number) + 1 } },
      { ...genuine, local: { ...genuine.local, decryptOk: false } },
      { ...genuine, local: { ...genuine.local, verifiedBundleBeforeDecrypt: false } },
      { ...genuine, proofCheck: { ...genuine.proofCheck, verifiedBundleBeforeDecrypt: false } },
      { ...genuine, deliverable: { present: "yes", referencesResponse: false } },
      { ...genuine, nonClaims: [] },
      { ...genuine, nonClaims: [...(genuine["nonClaims"] as string[]), "one more line"] },
    ];
    for (const edited of edits) {
      writeFileSync(file, JSON.stringify(edited));
      expect(await verify(untouchable()), JSON.stringify(edited).slice(0, 120)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    }
    expect(ledger()).toHaveLength(lines);
    // The saved evidence the verdict is reconciled with: a changed response file, or a Router projection that no
    // longer yields the verdict's Router checks.
    writeFileSync(file, JSON.stringify(genuine));
    expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    const response = path.join(dirOf(), "response.bin");
    const responseBytes = readFileSync(response);
    writeFileSync(response, Buffer.concat([responseBytes, Buffer.from("x")]));
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    writeFileSync(response, responseBytes);
    const status = path.join(dirOf(), "status.json");
    const projection = readFileSync(status, "utf8");
    writeFileSync(status, JSON.stringify({ ...(JSON.parse(projection) as Record<string, unknown>), status: "unknown" }));
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    writeFileSync(status, projection);
    // The ledger's stored Router status must be the verdict's.
    const ledgerFile = path.join(world.home, "ledger.jsonl");
    const original = readFileSync(ledgerFile, "utf8");
    expect(original).toContain("\"routerStatus\":\"delivered_private\"");
    writeFileSync(ledgerFile, original.replace("\"routerStatus\":\"delivered_private\"", "\"routerStatus\":\"rejected\""));
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    writeFileSync(ledgerFile, original);
    expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    expect(verdicts()).toHaveLength(1);
  });

  it("a RECORDED verified verdict is returned only while its bundle binding still holds (ledger line present)", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(verdicts()).toHaveLength(1);
    const lines = ledger().length;
    const saved = verdictBytes();
    const refused = async (what: string): Promise<void> => {
      const fresh = untouchable();
      expect(await verify(fresh), what).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(fresh.asked).toBe(0);
      expect(ledger()).toHaveLength(lines);
      expect(verdictBytes()).toBe(saved);
    };
    const accepted = async (): Promise<void> => void expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    const restoring = async (file: string, change: (bytes: Buffer) => Buffer | undefined, what: string): Promise<void> => {
      const original = readFileSync(file);
      const changed = change(original);
      if (changed === undefined) rmSync(file);
      else writeFileSync(file, changed);
      await refused(what);
      writeFileSync(file, original);
      await accepted();
    };
    const flip = (bytes: Buffer): Buffer => {
      const copy = Buffer.from(bytes);
      copy[copy.length - 3] = copy[copy.length - 3]! ^ 0x01;
      return copy;
    };
    const editStatus = (edit: (status: { private: Record<string, unknown> } & Record<string, unknown>) => void) => (bytes: Buffer): Buffer => {
      const status = JSON.parse(bytes.toString("utf8")) as { private: Record<string, unknown> } & Record<string, unknown>;
      edit(status);
      return Buffer.from(JSON.stringify(status));
    };
    const bundle = path.join(dirOf(), "bundle.json");
    const status = path.join(dirOf(), "status.json");
    const execution = path.join(dirOf(), "execution.json");
    const published = path.join(dirOf(), LOCAL_BUNDLE_FILE);

    await restoring(bundle, flip, "one byte of the saved bundle changed");
    await restoring(bundle, (bytes) => Buffer.from(JSON.stringify(JSON.parse(bytes.toString("utf8")), null, 1)), "the saved bundle serialized again");
    await restoring(bundle, () => undefined, "the saved bundle removed");
    await restoring(status, editStatus((value) => void delete value.private["attest"]), "the Router's attest missing");
    await restoring(status, editStatus((value) => void (value.private["attest"] = { ...(value.private["attest"] as Record<string, unknown>), bundleSha256: "ab".repeat(32) })), "the Router's attest names another digest");
    await restoring(status, editStatus((value) => void (value.private["attest"] = { ...(value.private["attest"] as Record<string, unknown>), result: "unknown" })), "the Router's attest result is not delivered_private");
    await restoring(execution, (bytes) => Buffer.from(bytes.toString("utf8").replace(/"bundleSha256": "[0-9a-f]{64}"/, `"bundleSha256": "${"cd".repeat(32)}"`)), "the session record names another digest");
    await restoring(execution, (bytes) => Buffer.from(bytes.toString("utf8").replace("\"state\": \"bundle_ready\"", "\"state\": \"session_done\"")), "the session record does not say the bundle was published");
    await restoring(execution, () => undefined, "the session record removed");
    await restoring(published, flip, "the published file differs from the saved bundle");
    // The audit's rule for the published file: gone is fine, different is not.
    rmSync(published);
    await accepted();
    // All three copies replaced consistently: the Router's saved attest still names the original.
    const foreign = Buffer.from(JSON.stringify({ version: "fake-bundle-v1", ciphertext: "c1-of-another-purchase", proof: "p" }));
    writeFileSync(bundle, foreign);
    writeFileSync(published, foreign);
    setSession({ bundleSha256: sha256Hex(foreign) });
    await refused("bundle, published file and recorded digest replaced together");
    expect(verdicts()).toHaveLength(1);
  });

  it("a verdict cannot add a payment record, a recipient check or a non-claim of its own", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    const file = path.join(dirOf(), "verdict.json");
    const genuine = JSON.parse(verdictBytes()) as Record<string, unknown> & { nonClaims: string[] };
    const payment = { asset: "zusdc", recipient: USDC, recipientCheck: "coordinator_verified" };
    const edits: Record<string, unknown>[] = [
      // A syntactically valid payment record the call's own record does not have, with and without the lines it would bring.
      { ...genuine, inboundPayment: payment },
      { ...genuine, inboundPayment: payment, nonClaims: [...verdictNonClaims("requester-executor", { asset: "zusdc", recipientCheck: "coordinator_verified" })] },
      { ...genuine, inboundPayment: payment, nonClaims: [...genuine.nonClaims, "anything at all"] },
      { ...genuine, inboundPayment: { asset: "usdc", recipient: USDC, recipientCheck: "not_configured" } },
      // No payment record: the list is exactly this mode's.
      { ...genuine, nonClaims: genuine.nonClaims.slice(0, -1) },
      { ...genuine, nonClaims: [...genuine.nonClaims].reverse() },
    ];
    for (const edited of edits) {
      writeFileSync(file, JSON.stringify(edited));
      expect(await verify(untouchable()), JSON.stringify(edited).slice(-160)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    }
    writeFileSync(file, JSON.stringify(genuine));
    expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier" });

    // With the call's own record carrying a payment record, the verdict must carry exactly it and its complete list.
    const callFile = path.join(dirOf(), "call.json");
    const callRecord = JSON.parse(readFileSync(callFile, "utf8")) as Record<string, unknown>;
    writeFileSync(callFile, JSON.stringify({ ...callRecord, inboundPayment: payment }));
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    const full = [...verdictNonClaims("requester-executor", { asset: "zusdc", recipientCheck: "coordinator_verified" })];
    writeFileSync(file, JSON.stringify({ ...genuine, inboundPayment: payment, nonClaims: full }));
    expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    for (const edited of [
      { ...genuine, inboundPayment: { ...payment, recipientCheck: "not_configured" }, nonClaims: full },
      { ...genuine, inboundPayment: payment, nonClaims: [...full, "anything at all"] },
      { ...genuine, inboundPayment: payment, nonClaims: genuine.nonClaims },
    ]) {
      writeFileSync(file, JSON.stringify(edited));
      expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    }
    expect(verdicts()).toHaveLength(1);
  });

  it("a verified verdict file without its line, intact evidence, and an edited Router check: nothing is appended", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    dieAtWrite("\"type\":\"call_verdict\"");
    await expect(verify()).rejects.toThrow("died at");
    fsHooks.write = realWrite;
    const file = path.join(dirOf(), "verdict.json");
    const genuine = JSON.parse(verdictBytes()) as Record<string, unknown> & { router: Record<string, unknown> };
    for (const router of [{ ...genuine.router, status: "rejected" }, { ...genuine.router, inboundTxRef: "0xother" }, { ...genuine.router, terminalReason: "made_up" }]) {
      writeFileSync(file, JSON.stringify({ ...genuine, router }));
      expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(verdicts()).toEqual([]);
    }
    // An unverified orphan whose Router status was edited is not completed either (its line would carry that status).
    const unverified = { ...genuine, verified: false, unverifiedReason: "decrypt_failed", router: { ...genuine.router, status: "rejected" } } as Record<string, unknown>;
    delete unverified["proofCheck"];
    writeFileSync(file, JSON.stringify(unverified));
    expect(await verify(untouchable())).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect(verdicts()).toEqual([]);
    // The genuine file is completed, with the Router status the evidence yields.
    writeFileSync(file, JSON.stringify(genuine));
    expect(await verify(untouchable())).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true } });
    expect(verdicts()).toEqual([expect.objectContaining({ verified: true, routerStatus: "delivered_private" })]);
  });

  it("a saved verdict that is not this call's, or disagrees with the ledger: reported, never replaced", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    expect(await plan(transportFor())).toMatchObject({ ok: false });
    expect(await verify()).toMatchObject({ ok: true, recorded: "now" });
    const file = path.join(dirOf(), "verdict.json");
    const original = verdictBytes();
    for (const change of [{ paymentId: "pay-other" }, { verified: true, unverifiedReason: null }, { unverifiedReason: "something_else" }]) {
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(original) as Record<string, unknown>), ...change }));
      const changed = verdictBytes();
      expect(await verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(verdictBytes()).toBe(changed);
    }
    rmSync(file);
    expect(await verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect(verdicts()).toHaveLength(1);
  });
});

describe("nothing of a session is stranded when time runs out under a contended lock (requirements E-6)", () => {
  it("prove lock held by another process past the attest deadline: the verdict is final, and the output is removed as soon as the lock is free", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const call = loadCall(world.home, 1)!.call;
    const kept = runDirs();
    expect(kept).toHaveLength(1);
    const holder = await heldByLiveProcess(proveLock());
    let pauses = 0;
    const verified = await verify(impatient(), async (ms) => {
      pauses += 1;
      if (pauses > 200) throw new Error("the wait did not end");
      expect(verdicts()).toEqual([]);
      world.clock += ms;
    });
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_unreachable:prove_busy" } });
    expect(world.clock).toBeGreaterThanOrEqual(call.deadlines!.returnBundleBy);
    expect(starts("executor-prove")).toEqual([]);
    // Scenario A: the other process STILL holds the prove lock, and the output is gone already — the cleanup of a
    // decided call needs this call's session lock only, not the home's prove lock.
    expect(JSON.parse(readFileSync(proveLock(), "utf8"))).toMatchObject({ version: "subetha-requester-lock-v1" });
    expect(runDirs()).toEqual([]);
    expect(session()?.state).toBe("failed:attest_deadline_passed");
    expect(existsSync(path.join(dirOf(), LOCAL_BUNDLE_FILE))).toBe(false);
    // The verdict is the one recorded; nothing was proved, attested or decided again, then or later.
    await holder.release();
    expect(await resume(impatient())).toEqual({ action: "decided" });
    expect(verdicts()).toHaveLength(1);
    expect(starts("executor-prove")).toEqual([]);
    expect(world.router.counts.attest).toBe(0);
    expect(await verify()).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "execution_unreachable:prove_busy" } });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach"]);
    void kept;
  });

  it("scenario B: a call decided before its attest deadline keeps nothing — the decision itself removes the output (no resume, no later call), no proof is run", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const call = loadCall(world.home, 1)!.call;
    expect(runDirs()).toHaveLength(1);
    expect(world.clock).toBeLessThan(call.deadlines!.returnBundleBy);
    const requests = front.requests.length;
    // What every caller that can await uses (the hire orchestrator's three call sites): record, then clean.
    expect(await recordUnverifiedThenCleanUp(transportFor(), { home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "worker_gone" } });
    expect(runDirs()).toEqual([]);
    // Deciding again decides nothing and cleans nothing more.
    expect(await recordUnverifiedThenCleanUp(transportFor(), { home: world.home, callNumber: 1 }, "another_reason", world.now)).toEqual({ ok: false, reason: "already_decided" });
    // Terminal, so nothing can prove or attach for it later either.
    expect(session()?.state).toBe("failed:call_decided");
    expect(starts("executor-prove")).toEqual([]);
    expect(front.requests).toHaveLength(requests);
    expect(verdicts()).toHaveLength(1);
    const loaded = loadCall(world.home, 1)!;
    expect(await transportFor().collect(loaded.call, { ownerKey: loaded.ownerKey })).toEqual({ earlyReason: "execution_failed", detail: "call_decided" });
    expect(starts("executor-prove")).toEqual([]);
  });

  it("a verified call keeps its published bundle (evidence) and nothing else", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(runDirs()).toEqual([]);
    expect(session()?.state).toBe("bundle_ready");
    expect(existsSync(path.join(dirOf(), LOCAL_BUNDLE_FILE))).toBe(true);
    expect(await transportFor().cleanupDecided(loadCall(world.home, 1)!.call)).toBe("nothing");
    expect(existsSync(path.join(dirOf(), LOCAL_BUNDLE_FILE))).toBe(true);
  });

  it("the session lock is busy when the verdict is recorded: the sweep before the next call's capacity check cleans it, and never refuses that call", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const kept = runDirs();
    const holder = await heldByLiveProcess(sessionLock());
    // Decided while another process owns the session: nothing can be cleaned now.
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    expect(await transportFor().cleanupDecided(loadCall(world.home, 1)!.call)).toBe("busy");
    expect(await resume(impatient())).toEqual({ action: "decided" });
    expect(runDirs()).toEqual(kept);
    // A new call in this home while the lock is still held: the sweep skips, and the call is planned as usual.
    front.claim = undefined;
    const quotes = world.router.counts.quote;
    expect(await plan(transportFor())).toMatchObject({ ok: true, callNumber: 2, execution: "started" });
    expect(world.router.counts.quote).toBe(quotes + 1);
    expect(runDirs()).toEqual(kept);
    // The owner is gone. The next call's sweep runs before its quote and removes call 1's output.
    await holder.release();
    front.claim = undefined;
    let leftAtQuote: string[] | undefined;
    const quote = world.router.privateQuote.bind(world.router);
    world.router.privateQuote = async (input) => {
      leftAtQuote = runDirs(1);
      return quote(input);
    };
    // (Whether the mandate's budget still admits a third call is not the point here: the quote is asked either way.)
    await plan(transportFor());
    expect(world.router.counts.quote).toBe(quotes + 2);
    expect(leftAtQuote).toEqual([]);
    expect(session(1)?.state).toBe("failed:call_decided");
    // Call 2 is not decided: its own retained output is untouched by the sweep.
    expect(runDirs(2)).toHaveLength(1);
    expect(verdicts()).toHaveLength(1);
  });

  it("the sweep at a resume: another call's resume cleans a decided call that could not be cleaned before", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    const holder = await heldByLiveProcess(sessionLock());
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    front.claim = undefined;
    expect(await plan(transportFor())).toMatchObject({ ok: true, callNumber: 2 });
    expect(runDirs(1)).toHaveLength(1);
    await holder.release();
    expect(await resume(transportFor(), 2)).toEqual({ action: "verify", execution: "exists" });
    expect(runDirs(1)).toEqual([]);
    expect(runDirs(2)).toHaveLength(1);
  });

  it("a decided call that ended with a leftover directory (died before the removal): removed on resume, nothing is sent", async () => {
    await paid();
    setSession({ state: "failed:session_interrupted", attachAttempts: 1, supervisor: await goneIdentity() });
    const stale = leftover();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "execution_failed:session_interrupted", world.now)).toMatchObject({ ok: true });
    expect(await resume()).toEqual({ action: "decided" });
    expect(existsSync(stale)).toBe(false);
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
  });

  it.each(["prepared", "attach_sent", "unknown", "refused:rate_limited", "attached", "gate_opened"] as const)("a decided call found in state %s: cleaned and made terminal without any request, attach or binary start", async (state) => {
    await paid();
    setSession({ state, attachAttempts: 1 });
    const stale = leftover();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    // Well before any deadline: a decided call is never attached, whatever its session state allowed.
    expect(await resume()).toEqual({ action: "decided" });
    expect(existsSync(stale)).toBe(false);
    expect(session()?.state).toBe(state === "attached" || state === "gate_opened" ? "failed:session_interrupted" : "failed:call_decided");
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
    expect(verdicts()).toHaveLength(1);
    // A later resume or collect sends nothing either.
    expect(await resume()).toEqual({ action: "decided" });
    const loaded = loadCall(world.home, 1)!;
    expect(await transportFor().collect(loaded.call, { ownerKey: loaded.ownerKey })).toMatchObject({ earlyReason: "execution_failed" });
    expect(front.requests).toEqual([]);
  });

  it("the quarantine exception: a decided call whose run could not be confirmed gone keeps everything", async () => {
    await paid();
    setSession({ state: "failed:cleanup_unconfirmed", attachAttempts: 1 });
    const stale = leftover();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "execution_failed:cleanup_unconfirmed", world.now)).toMatchObject({ ok: true });
    expect(await resume()).toEqual({ action: "decided" });
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(path.join(stale, "executor", "private", "secret.json"))).toBe(true);
    expect(await transportFor().cleanupDecided(loadCall(world.home, 1)!.call)).toBe("cleanup_unconfirmed");
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(true);
    // And a decided call with a recorded group that cannot be confirmed gone now.
    rmSync(path.join(world.home, CLEANUP_MARKER_FILE));
    setSession({ state: "session_done", supervisor: await goneIdentity() });
    expect(await resume(transportFor({ confirmGone: async () => "ambiguous" }))).toEqual({ action: "decided" });
    expect(existsSync(stale)).toBe(true);
    expect(session()?.state).toBe("failed:cleanup_unconfirmed");
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(true);
  });

  it("the cleanup is never queued behind this process's own work on the call: busy at once, and a new call is planned meanwhile", async () => {
    control({ prove: { sleepMs: 5_000 } });
    const transport = transportFor();
    expect(await plan(transport)).toMatchObject({ ok: true });
    const loaded = loadCall(world.home, 1)!;
    // This process is collecting call 1: its prover runs for five seconds, under the call's queue and lock.
    let collected = false;
    const collecting = transport.collect(loaded.call, { ownerKey: loaded.ownerKey }).then((answer) => ((collected = true), answer));
    for (let waited = 0; starts("executor-prove").length === 0; waited += 1) {
      if (waited > 400) throw new Error("the prover did not start");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // The call is decided meanwhile (the worker is gone, say).
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    const asked = Date.now();
    expect(await transport.cleanupDecided(loaded.call)).toBe("busy");
    expect(await transportFor().cleanupDecided(loaded.call)).toBe("busy");
    expect(await recordUnverifiedThenCleanUp(transportFor(), { home: world.home, callNumber: 1 }, "again", world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(Date.now() - asked).toBeLessThan(1_500);
    expect(collected).toBe(false);
    // A new call in this home sweeps call 1 first — and is not held up by it.
    front.claim = undefined;
    expect(await plan(transportFor())).toMatchObject({ ok: true, callNumber: 2, execution: "started" });
    expect(collected).toBe(false);
    expect("bundle" in (await collecting)).toBe(true);
    // Free again: the next cleanup goes through (nothing is left but the published bundle of the finished collection).
    expect(await transportFor().cleanupDecided(loaded.call)).toBe("nothing");
    expect(runDirs(1)).toEqual([]);
  }, 60_000);

  it("the sweep does not get around the quarantine: a decided call whose group cannot be confirmed gone blocks the new call before any quote", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    const kept = runDirs();
    const quotes = world.router.counts.quote;
    front.claim = undefined;
    const planned = await plan(transportFor({ confirmGone: async () => "ambiguous" }));
    expect(planned).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false, message: QUARANTINE_MESSAGE });
    expect(world.router.counts.quote).toBe(quotes);
    expect(world.router.counts.purchase).toBe(1);
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(true);
    expect(session()?.state).toBe("failed:cleanup_unconfirmed");
    expect(runDirs()).toEqual(kept);
    // Still refused by a transport whose own check would say "empty".
    expect(await plan(transportFor())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed" });
    expect(world.router.counts.quote).toBe(quotes);
  });

  it("the cleanup takes no prove lock and asks nobody: a transport of another origin or kind is not used for it", async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "worker_gone", world.now)).toMatchObject({ ok: true });
    const kept = runDirs();
    expect(await resume({ ...holding(), kind: "witness" })).toEqual({ action: "decided" });
    expect(runDirs()).toEqual(kept);
    // With the home's prove lock held by another live process, the cleanup still goes through.
    await heldByLiveProcess(proveLock());
    const before = readFileSync(proveLock(), "utf8");
    expect(await transportFor().cleanupDecided(loadCall(world.home, 1)!.call)).toBe("cleaned");
    expect(runDirs()).toEqual([]);
    expect(readFileSync(proveLock(), "utf8")).toBe(before);
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach"]);
  });
});

describe("a quarantined data directory (requirements E-5)", () => {
  const marker = (): string => path.join(world.home, CLEANUP_MARKER_FILE);

  it("no new paid call starts: refused before any quote, with the text that says why", async () => {
    writeFileSync(marker(), "{}");
    const planned = await plan(transportFor());
    expect(planned).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false, message: QUARANTINE_MESSAGE });
    expect(lines()).toContain(`requester: ${QUARANTINE_MESSAGE}`);
    expect(world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(QUARANTINE_MESSAGE).toContain("no session or proof of a call already paid for is run");
    expect(QUARANTINE_MESSAGE).toContain("paid, not verified and not refunded");
  });

  it("a call already paid for is held back, not ended: no verdict while the quarantine could still be lifted in time", async () => {
    await paid();
    writeFileSync(marker(), "{}");
    // Resume: not a refusal of this call. The ledger says the outcome is not known.
    expect(await resume()).toEqual({ action: "verify", execution: "unknown" });
    expect(ledger().at(-1)).toMatchObject({ type: "call_execution", outcome: "unknown" });
    expect(lines()).toContain(`requester: ${QUARANTINE_MESSAGE}`);
    expect(session()).toBeUndefined();
    // A person lifts the quarantine while verification is waiting: the session runs and the call is verified.
    let pauses = 0;
    const verified = await verify(transportFor(), async (ms) => {
      pauses += 1;
      expect(verdicts()).toEqual([]);
      world.clock += ms;
      if (pauses === 2) rmSync(marker());
    });
    expect(pauses).toBe(2);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    spendingPreserved();
  });

  it("never lifted: once no attach can be sent any more the call ends paid and not verified, without any attach", async () => {
    const call = await paid();
    writeFileSync(marker(), "{}");
    let pauses = 0;
    const verified = await verify(transportFor(), async (ms) => {
      // A bound of its own: if the wait had no end, this test fails here instead of never returning.
      pauses += 1;
      if (pauses > 100) throw new Error("the wait for a pending answer did not end at its deadline");
      expect(verdicts()).toEqual([]);
      world.clock += ms;
    });
    // 40 s of credential with pauses of 2, 4, 8 and then 15 s at most: a handful of pauses, not an open-ended wait.
    expect(pauses).toBeLessThan(10);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_unconfirmed" } });
    expect(world.clock).toBeGreaterThanOrEqual(call.deadlines!.credentialExpiresAt);
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
    spendingPreserved();
  });

  it("the call whose own run could not be confirmed gone is ended at once, and says so", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    const planned = await plan(transportFor({ confirmGone: async () => "ambiguous" }));
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:cleanup_unconfirmed", signed: true });
    expect(ledger().at(-1)).toMatchObject({ type: "call_execution", outcome: "refused", reason: "cleanup_unconfirmed" });
    expect(lines()).toContain(`requester: ${QUARANTINE_MESSAGE}`);
    const pauses: number[] = [];
    expect(await verify(transportFor(), async (ms) => void pauses.push(ms))).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:cleanup_unconfirmed" } });
    expect(pauses).toEqual([]);
    // Nothing of that run was deleted.
    expect(runDirs()).toHaveLength(1);
    spendingPreserved();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-11: verification and audit against bundles that are not the one R produced and the Router attested
// ---------------------------------------------------------------------------------------------------------------

describe("bundle binding (RT-11)", () => {
  /** The real transport whose collected answer, or whose files, a test changes before verification goes on. */
  function tampering(change: (collected: Extract<TransportCollectResult, { bundle: Buffer }>) => TransportCollectResult): RequesterTransport {
    const real = transportFor();
    return {
      kind: real.kind,
      witnessOrigin: real.witnessOrigin,
      reserve: () => real.reserve(),
      start: real.start.bind(real),
      collect: async (call, ctx) => {
        const collected = await real.collect(call, ctx);
        if (!("bundle" in collected)) throw new Error(`no bundle: ${JSON.stringify(collected)}`);
        return change(collected);
      },
    };
  }
  const decrypts = (): number => world.lab.calls.filter((args) => args[0] === "payer-decrypt").length;
  const notVerified = async (transport: RequesterTransport, reason: string): Promise<void> => {
    const verified = await verify(transport);
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: reason } });
    if (verified.ok) expect(verified.verdict).not.toHaveProperty("proofCheck");
    // Nothing was decrypted with a bundle that is not bound.
    expect(decrypts()).toBe(0);
    expect(existsSync(path.join(dirOf(), "response.bin"))).toBe(false);
    spendingPreserved();
  };
  const flipped = (bytes: Buffer): Buffer => {
    const copy = Buffer.from(bytes);
    copy[copy.length - 3] = copy[copy.length - 3]! ^ 0x01;
    return copy;
  };

  beforeEach(async () => {
    expect(await plan(transportFor())).toMatchObject({ ok: true, execution: "started" });
  });

  it("one changed byte in the bytes handed on: the digest no longer matches, nothing is attested", async () => {
    await notVerified(
      tampering((collected) => ({ bundle: flipped(collected.bundle), bundleSha256: collected.bundleSha256 })),
      "bundle_digest_mismatch",
    );
    expect(world.router.counts.attest).toBe(0);
  });

  it("one changed byte, with a digest that matches it: not the bundle R published", async () => {
    await notVerified(
      tampering((collected) => ({ bundle: flipped(collected.bundle), bundleSha256: sha256Hex(flipped(collected.bundle)) })),
      "router_bundle_unbound",
    );
  });

  it("a whitespace-only change (the same JSON, serialized again): not the bytes R published", async () => {
    await notVerified(
      tampering((collected) => {
        const again = Buffer.from(JSON.stringify(JSON.parse(collected.bundle.toString("utf8")), null, 1));
        expect(JSON.parse(again.toString("utf8"))).toEqual(JSON.parse(collected.bundle.toString("utf8")));
        expect(again.equals(collected.bundle)).toBe(false);
        return { bundle: again, bundleSha256: sha256Hex(again) };
      }),
      "router_bundle_unbound",
    );
  });

  it("another purchase's bundle, with R's own record and file changed to agree: the Router did not attest it for this purchase", async () => {
    const foreign = Buffer.from(JSON.stringify({ version: "fake-bundle-v1", ciphertext: "c1-of-another-purchase", proof: "p" }));
    await notVerified(
      tampering((collected) => {
        // What the Router attested is R's own bundle; everything on R's side now names the foreign one.
        world.router.attestBundleOverride = collected.bundleSha256;
        writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), foreign);
        setSession({ bundleSha256: sha256Hex(foreign) });
        return { bundle: foreign, bundleSha256: sha256Hex(foreign) };
      }),
      "router_bundle_unbound",
    );
  });

  it("the published file changed after it was collected: not the bytes R attested", async () => {
    await notVerified(
      tampering((collected) => {
        writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), flipped(collected.bundle));
        return collected;
      }),
      "router_bundle_unbound",
    );
  });

  it("the published file and the bytes handed on both replaced, and the Router attests the replacement: R's recorded digest still says no", async () => {
    await notVerified(
      tampering((collected) => {
        const other = flipped(collected.bundle);
        writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), other);
        return { bundle: other, bundleSha256: sha256Hex(other) };
      }),
      "router_bundle_unbound",
    );
    // The Router did attest the replaced bytes; only the digest R recorded when it published stands against them.
    expect(world.router.attested.get(loadCall(world.home, 1)!.call.paymentId)).not.toBe(session()!.bundleSha256);
  });

  it("the published file changed before it was collected: it is not handed on at all", async () => {
    const real = transportFor();
    const loaded = loadCall(world.home, 1)!;
    const first = await real.collect(loaded.call, { ownerKey: loaded.ownerKey });
    if (!("bundle" in first)) throw new Error("no bundle");
    writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), flipped(first.bundle));
    await notVerified(transportFor(), "no_bundle:local_bundle_missing_or_modified");
    expect(world.router.counts.attest).toBe(0);
  });

  it("the Router attested another digest, or did not deliver: not verified", async () => {
    world.router.attestBundleOverride = "ab".repeat(32);
    await notVerified(transportFor(), "router_bundle_unbound");
  });

  it("the Router's status is not delivered_private: not verified", async () => {
    world.router.attestResult = "unknown";
    const verified = await verify();
    expect(verified).toMatchObject({ ok: true, verdict: { verified: false } });
    expect(decrypts()).toBe(0);
  });

  describe("audit of a verified call whose evidence was changed afterwards", () => {
    const audit = async () => {
      const reservation = ledger().find((line): line is Extract<LedgerLine, { type: "call_reserved" }> => line.type === "call_reserved")!;
      return (await auditCall(world.lab, world.home, reservation, ledger())).audit;
    };
    beforeEach(async () => {
      expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(await audit()).toMatchObject({ derivedVerified: true, disagreements: [] });
    });

    it("one byte of the saved bundle", async () => {
      const file = path.join(dirOf(), "bundle.json");
      writeFileSync(file, flipped(readFileSync(file)));
      const audited = await audit();
      expect(audited.derivedVerified).toBe(false);
      expect(audited.checks).toMatchObject({ bundleMatchesLocalSession: false, bundleBoundToRouterAttest: false });
      expect(audited.disagreements).toEqual(expect.arrayContaining(["saved_verdict_verified_but_evidence_does_not_support", "failed:bundleMatchesLocalSession", "failed:bundleBoundToRouterAttest"]));
    });

    it("the saved bundle serialized again (whitespace only)", async () => {
      const file = path.join(dirOf(), "bundle.json");
      writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8")), null, 1));
      expect(await audit()).toMatchObject({ derivedVerified: false, checks: { bundleMatchesLocalSession: false } });
    });

    it("the saved bundle, the published file and the recorded digest all replaced by another bundle: the Router's attest still names the original", async () => {
      const foreign = Buffer.from(JSON.stringify({ version: "fake-bundle-v1", ciphertext: "c1-of-another-purchase", proof: "p" }));
      writeFileSync(path.join(dirOf(), "bundle.json"), foreign);
      writeFileSync(path.join(dirOf(), LOCAL_BUNDLE_FILE), foreign);
      setSession({ bundleSha256: sha256Hex(foreign) });
      const audited = await audit();
      expect(audited.checks).toMatchObject({ bundleMatchesLocalSession: true, bundleBoundToRouterAttest: false });
      expect(audited.derivedVerified).toBe(false);
    });

    it("the Router's saved attest missing: required in this mode, not optional", async () => {
      const file = path.join(dirOf(), "status.json");
      const status = JSON.parse(readFileSync(file, "utf8")) as { private: Record<string, unknown> };
      delete status.private["attest"];
      writeFileSync(file, JSON.stringify(status));
      expect(await audit()).toMatchObject({ derivedVerified: false, checks: { bundleBoundToRouterAttest: false } });
    });

    it("the session record is not this call's (another nonce, another origin, another state, or gone)", async () => {
      const file = path.join(dirOf(), "execution.json");
      const original = readFileSync(file, "utf8");
      const record = JSON.parse(original) as Record<string, unknown> & { session: Record<string, unknown> };
      const variants: Record<string, unknown>[] = [{ ...record, idempotencyKey: "0".repeat(32) }, { ...record, witnessOrigin: "https://other.example" }, { ...record, session: { ...record.session, state: "session_done" } }, { ...record, transport: "witness" }];
      for (const variant of variants) {
        writeFileSync(file, JSON.stringify(variant));
        expect(await audit()).toMatchObject({ derivedVerified: false, checks: { sessionRecordIsThisCall: false } });
      }
      rmSync(file);
      expect(await audit()).toMatchObject({ derivedVerified: false, checks: { sessionRecordIsThisCall: false, bundleMatchesLocalSession: false } });
      writeFileSync(file, original);
      expect(await audit()).toMatchObject({ derivedVerified: true, disagreements: [] });
    });

    it("the published file is no longer needed once the saved bundle and the record agree; a changed one is a disagreement", async () => {
      const file = path.join(dirOf(), LOCAL_BUNDLE_FILE);
      const bytes = readFileSync(file);
      rmSync(file);
      expect(await audit()).toMatchObject({ derivedVerified: true, disagreements: [] });
      writeFileSync(file, flipped(bytes));
      expect(await audit()).toMatchObject({ derivedVerified: false, checks: { bundleMatchesLocalSession: false } });
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The task verdict of a hire in this mode
// ---------------------------------------------------------------------------------------------------------------

describe("a hire whose calls run in requester-executor mode", () => {
  const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
  /** A worker that accepts, asks for one call, and signs its answer (as lane W's service does). */
  class WorkerDouble implements WorkerClient {
    readonly key = generatePrivateKey();
    readonly address = privateKeyToAccount(this.key).address;
    accepted?: AcceptTaskInput;
    readonly supplied: SupplyResultInput[] = [];
    async acceptTask(input: AcceptTaskInput): Promise<unknown> {
      this.accepted = input;
      return { accepted: true, signer: this.address, signature: await privateKeyToAccount(this.key).signMessage({ message: acceptanceText(input.hire, input.task) }) };
    }
    async nextAction(): Promise<unknown> {
      return this.supplied.length === 0 ? { kind: "call", seq: 1, apiId: API.id } : { kind: "done" };
    }
    async supplyResult(input: SupplyResultInput): Promise<unknown> {
      this.supplied.push(input);
      return { ok: true };
    }
    async getResult(): Promise<unknown> {
      const result = { taskId: this.accepted!.task.taskId, answer: "ETH is 3120.55 USDC.", claims: [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }] };
      const text = answerTextFor(acceptanceText(this.accepted!.hire, this.accepted!.task), result, this.supplied.map(suppliedEntryOf));
      return { ...result, signer: this.address, signature: await privateKeyToAccount(this.key).signMessage({ message: text }) };
    }
  }

  it("the call is verified and supplied, and the task verdict states the non-claims of this mode, not the witness-executor ones", async () => {
    const worker = new WorkerDouble();
    const snapshot: EnsWorker = { kind: "ens", ensName: "research.subetha-agents.eth", chainId: 11155111, address: worker.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: "https://worker.example/mcp" }, pinnedAddress: "203.0.113.5" };
    const result = await hireWorker(
      { router: world.router, lab: world.lab, transport: transportFor(), worker, now: world.now, sleep: world.sleep },
      { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: snapshot, requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
    );
    if (!result.ok || result.verdict === undefined) throw new Error(`the hire did not end with a verdict: ${JSON.stringify(result)}`);
    expect(worker.supplied).toHaveLength(1);
    expect(worker.supplied[0]).toMatchObject({ seq: 1, outcome: "verified", callNumber: 1 });
    expect(result.verdict.nonClaims).toEqual([...TASK_NON_CLAIMS, ...modeNonClaims("requester-executor")!, ENS_SIGNATURE_NON_CLAIM]);
    for (const line of WITNESS_NON_CLAIMS.filter((entry) => !modeNonClaims("requester-executor")!.includes(entry))) expect(result.verdict.nonClaims).not.toContain(line);
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    expect(world.router.counts.purchase).toBe(1);
    expect(ledgerTypes()).toEqual(expect.arrayContaining(["call_execution:requested", "call_execution:started", "call_verdict"]));
  });
});

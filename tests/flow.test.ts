/**
 * The requester -> worker -> requester flow with test doubles for the Router and the lab binary.
 * These tests fix the new behaviour of this repository: what is checked before paying, what is handed to the worker,
 * how the budget is counted and how the verdict is decided. They do not prove anything about the real Router or the
 * real zkTLS proofs; that is the job of the integration run (see demo/).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readLedger, summarize } from "../agents/requester/src/ledger.js";
import { callDirOf, planCall } from "../agents/requester/src/plan-call.js";
import { verifyCall } from "../agents/requester/src/verify.js";
import { finalOrderMismatch, work } from "../agents/worker/src/work.js";
import { parseMandate, TASK_VERSION } from "../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../packages/runtime/src/fsutil.js";
import { createOwnerLocks, ownerEntryName, realOwnerLockFs } from "../packages/runtime/src/owner-lock.js";
import { CANARY, fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "./fakes.js";
import { mandateDoc } from "./helpers.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "./runtime/owner-lock-daemon.js";

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "dead owner" below is such a process killed with SIGKILL while it holds the lock; a "live owner" is one that
 * still runs. Every one is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  const answer = await owner.acquire(lock);
  if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  return owner;
}
async function killedOwner(lock: string): Promise<{ pid: number; entry: string }> {
  const owner = await liveOwner(lock);
  const entry = readdirSync(lock)[0]!;
  await owner.kill();
  return { pid: owner.pid, entry };
}
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
});

let root: string;
let home: string;
let handoff: string;
let workerHome: string;
let clock: number;
let lab: FakeLab;
let router: FakeRouter;
const now = (): number => clock;
const target = { method: "GET", host: "api.example.com", path: "/v1/price" };

function allFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFilesUnder(full));
    else out.push(full);
  }
  return out;
}
function containsAnywhere(dir: string, needle: string): string[] {
  return allFilesUnder(dir).filter((file) => readFileSync(file).includes(needle));
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-flow-"));
  home = privateDir(path.join(root, "requester"));
  handoff = privateDir(path.join(root, "handoff"));
  workerHome = privateDir(path.join(root, "worker"));
  clock = 100_000;
  lab = fakeLab();
  router = fakeRouter(now);
  const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000 }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJson(path.join(home, "mandate.json"), mandate.value);
  writePrivateJson(path.join(handoff, "task.json"), { version: TASK_VERSION, taskId: "task-1", instruction: "Report the ETH reference price", api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const plan = (overrides: Partial<{ target: typeof target }> = {}) => planCall({ router, lab, now }, { home, handoffDir: handoff, target: overrides.target ?? target, trust: "lab-fixture-ca" });
const doWork = (call: number, skipApi = false) => work({ lab, now }, { taskFile: path.join(handoff, "task.json"), handoffCallDir: path.join(handoff, `call-${call}`), workDir: workerHome, skipApi });
const verify = (call: number) => verifyCall({ router, lab, now, sleep: async () => { clock += 500; } }, { home, handoffDir: handoff, callNumber: call });
const ledger = () => summarize(readLedger(path.join(home, "ledger.jsonl")));

describe("hired call:requester -> worker -> requester", () => {
  it("verifies a call the worker really executed, and records the three amounts", async () => {
    const planned = await plan();
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    const worked = await doWork(1);
    expect(worked.ok).toBe(true);
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.verdict.verified).toBe(true);
    expect(verified.verdict.unverifiedReason).toBeNull();
    expect(verified.verdict.deliverable).toEqual({ present: true, referencesResponse: true });
    expect(verified.verdict.amounts).toMatchObject({ upstream: "10000", routerFee: "1000", workerReward: "0" });
    expect(verified.verdict.router?.tlsMode).toBe("proxy");
    expect(ledger().consumed).toBe(11_000n);
    expect(readLedger(path.join(home, "ledger.jsonl")).map((line) => line.type)).toEqual(["call_reserved", "call_signed", "call_purchase", "call_handed_over", "call_verdict"]);
  });

  it("hands the worker only the final order, the Verifier address and deadlines: none of the requester's secrets", async () => {
    const planned = await plan();
    expect(planned.ok).toBe(true);
    const callDir = path.join(handoff, "call-1");
    expect(readdirSync(callDir).sort()).toEqual(["handoff.json", "order_final.json"]);
    expect(statSync(path.join(callDir, "order_final.json")).mode & 0o777).toBe(0o600);
    for (const secret of [CANARY.grumpkinSecret, CANARY.ownerKey, CANARY.fundingKey, CANARY.principalToken]) {
      expect(containsAnywhere(handoff, secret)).toEqual([]);
    }
    // The one secret that is handed over is the bearer payment header, and only inside the final order.
    expect(containsAnywhere(handoff, CANARY.bearer).map((file) => path.basename(file))).toEqual(["order_final.json"]);
    // The requester's own records keep the ownerKey in its own 0600 file, not in the quote copy.
    const requesterCall = callDirOf(home, 1);
    expect(containsAnywhere(requesterCall, CANARY.ownerKey).map((file) => path.basename(file))).toEqual(["owner.json"]);
    expect(statSync(path.join(requesterCall, "owner.json")).mode & 0o777).toBe(0o600);
  });

  it("after the work the bearer is nowhere the worker can reach: not in its home, not in the shared hand-off", async () => {
    await plan();
    expect(containsAnywhere(handoff, CANARY.bearer).map((file) => path.basename(file))).toEqual(["order_final.json"]);
    const worked = await doWork(1);
    expect(worked.ok).toBe(true);
    expect(containsAnywhere(workerHome, CANARY.bearer)).toEqual([]);
    expect(existsSync(path.join(workerHome, "call-1", "order_final.json"))).toBe(false);
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
    expect(readdirSync(path.join(handoff, "call-1")).sort()).toEqual(["bundle.json", "handoff.json", "result.json"]);
    // The requester's own final order is untouched: it is what the requester decrypts with.
    expect(existsSync(path.join(callDirOf(home, 1), "order_final.json"))).toBe(true);
  });

  it("always decrypts with --intent and --release", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    await verify(1);
    const decrypt = lab.calls.find((args) => args[0] === "payer-decrypt");
    expect(decrypt).toBeDefined();
    expect(decrypt).toContain("--intent");
    expect(decrypt).toContain("--release");
    expect(decrypt?.[decrypt.indexOf("--expect-host") + 1]).toBe("api.example.com");
    expect(decrypt?.[decrypt.indexOf("--expect-path") + 1]).toBe("/v1/price");
  });

  it("runs the executor in proxy mode against the handed-over loopback Verifier", async () => {
    await plan();
    await doWork(1);
    const session = lab.calls.find((args) => args[0] === "executor-session");
    expect(session?.[session.indexOf("--verifier-addr") + 1]).toBe("127.0.0.1:41234");
    expect(session).toContain("--tls-mode");
    expect(session?.[session.indexOf("--trust") + 1]).toBe("lab-fixture-ca");
  });
});

describe("the mandate stops spending before any payment", () => {
  it("refuses an API outside the mandate without quoting, signing or purchasing", async () => {
    const result = await plan({ target: { method: "GET", host: "other.example.com", path: "/v1/price" } });
    expect(result).toMatchObject({ ok: false, stage: "policy", reason: "api_not_allowed", signed: false });
    expect(router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(ledger().consumed).toBe(0n);
    expect(existsSync(path.join(handoff, "call-1"))).toBe(false);
  });

  it("refuses another path on the allowed host", async () => {
    const result = await plan({ target: { method: "GET", host: "api.example.com", path: "/v1/admin" } });
    expect(result).toMatchObject({ ok: false, reason: "api_not_allowed" });
    expect(router.counts.sign).toBe(0);
  });

  it("refuses a quote above the per-call cap after quoting, without signing; the key directory is discarded", async () => {
    router.total = "12001";
    const result = await plan();
    expect(result).toMatchObject({ ok: false, stage: "policy", reason: "per_call_cap_exceeded", signed: false });
    expect(router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(ledger().consumed).toBe(0n);
    expect(existsSync(callDirOf(home, 1))).toBe(false);
  });

  it("refuses when the total cap would be exceeded by this call", async () => {
    for (const call of [1, 2]) {
      const planned = await plan();
      expect(planned.ok).toBe(true);
      expect(call).toBeGreaterThan(0);
    }
    expect(ledger().consumed).toBe(22_000n);
    const third = await plan();
    expect(third).toMatchObject({ ok: false, reason: "total_cap_exceeded", signed: false });
    expect(router.counts.sign).toBe(2);
    expect(ledger().consumed).toBe(22_000n);
  });

  it("refuses after the mandate expired", async () => {
    clock = 10_000_001;
    const result = await plan();
    expect(result).toMatchObject({ ok: false, reason: "mandate_expired", signed: false });
    expect(router.counts.quote).toBe(0);
  });

  for (const [name, reason, tamper] of [
    ["an offer paying another recipient than the quote declares", "inbound_recipient_mismatch", (q: Record<string, any>) => { q.source.offer.payTo = "0x00000000000000000000000000000000000a77ac"; }],
    ["an offer bound to another purchase", "route_binding_mismatch", (q: Record<string, any>) => { q.source.offer.extra.routeBinding = q.source.offer.extra.routeBinding.replace(/[0-9a-f]{64}$/, "cd".repeat(32)); }],
    ["an offer bound to another URL", "route_binding_mismatch", (q: Record<string, any>) => { q.source.offer.extra.routeBinding = q.source.offer.extra.routeBinding.replace("api.example.com", "evil.example.com"); }],
  ] as const) {
    it(`refuses ${name} before signing: nothing reserved, nothing signed, nothing handed over`, async () => {
      router.tamperQuote = tamper;
      const result = await plan();
      expect(result).toMatchObject({ ok: false, stage: "policy", reason, signed: false });
      expect(router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
      expect(router.signedOffers).toEqual([]);
      expect(ledger().consumed).toBe(0n);
      expect(ledger().calls).toBe(0);
      expect(existsSync(path.join(handoff, "call-1"))).toBe(false);
    });
  }

  it("signs exactly the offer that passed the policy check", async () => {
    const planned = await plan();
    expect(planned.ok).toBe(true);
    expect(router.signedOffers).toHaveLength(1);
    expect(router.signedOffers[0]).toMatchObject({ payTo: "0x5cb0000000000000000000000000000000dc3d00", amount: "11000", extra: { routeBinding: expect.stringMatching(/^private\|priv-a-x402-get\|GET\|https%3A%2F%2Fapi\.example\.com%2Fv1%2Fprice\|[0-9a-f]{64}$/) } });
  });

  it("refuses a TLS mode the mandate does not accept", async () => {
    router.tls = "mpc";
    const result = await plan();
    expect(result).toMatchObject({ ok: false, reason: "tls_mode_not_accepted", signed: false });
    expect(router.counts.sign).toBe(0);
  });
});

describe("budget: once reserved, always spent; never retried", () => {
  for (const outcome of ["unknown", "rejected", "throw"] as const) {
    it(`purchase outcome '${outcome}': spent, signed once, purchased once`, async () => {
      router.purchaseOutcome = outcome;
      const result = await plan();
      expect(result).toMatchObject({ ok: false, stage: "purchase", signed: true });
      expect(router.counts).toMatchObject({ sign: 1, purchase: 1 });
      expect(ledger().consumed).toBe(11_000n);
      expect(ledger().calls).toBe(1);
    });
  }

  for (const [name, start, jump, reason] of [
    ["the quote", 100_000, 60_000, "quote_expired_before_signing"],
    ["the mandate", 9_999_990, 20, "mandate_expired_before_signing"],
  ] as const) {
    it(`${name} expiring between the policy check and the signature: not signed, not purchased, the reservation stays spent`, async () => {
      clock = start;
      let jumped = false;
      // The disclosures are printed after the policy check passed and before the reservation and the signature.
      const log = (line: string): void => {
        if (!jumped && line.includes("disclosure")) {
          jumped = true;
          clock += jump;
        }
      };
      const result = await planCall({ router, lab, now, log }, { home, handoffDir: handoff, target, trust: "lab-fixture-ca" });
      expect(jumped).toBe(true);
      expect(result).toMatchObject({ ok: false, stage: "sign", reason, signed: false, callNumber: 1 });
      expect(router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
      expect(router.signedOffers).toEqual([]);
      expect(ledger().consumed).toBe(11_000n);
      expect(ledger().calls).toBe(1);
      const lines = readLedger(path.join(home, "ledger.jsonl"));
      expect(lines.map((line) => line.type)).toEqual(["call_reserved", "call_purchase"]);
      expect(lines[1]).toMatchObject({ type: "call_purchase", outcome: "not_signed", reason });
      expect(existsSync(path.join(handoff, "call-1"))).toBe(false);
    });
  }

  it("signs when the deadlines still hold one millisecond before they pass", async () => {
    let jumped = false;
    const log = (line: string): void => {
      if (!jumped && line.includes("disclosure")) {
        jumped = true;
        clock += 59_999;
      }
    };
    const result = await planCall({ router, lab, now, log }, { home, handoffDir: handoff, target, trust: "lab-fixture-ca" });
    expect(result.ok).toBe(true);
    expect(router.counts.sign).toBe(1);
  });

  it("a failed final-order step after handover is spent and not retried", async () => {
    lab.failOn = "payer-finalize-order";
    const result = await plan();
    expect(result).toMatchObject({ ok: false, stage: "finalize", signed: true });
    expect(ledger().consumed).toBe(11_000n);
    expect(router.counts.purchase).toBe(1);
  });

  it("a second planner cannot run while a live planner holds the lock; it plans once that one has released", async () => {
    const lock = path.join(home, "plan.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    const result = await plan();
    expect(result).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    expect(router.counts.quote).toBe(0);
    // The live owner's entry is exactly as it was.
    expect(readdirSync(lock)).toEqual(entry);
    expect((await owner.release(lock)).result).toBe("released");
    expect((await plan()).ok).toBe(true);
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("a plan lock FILE of an older build blocks as before and is left byte for byte; removed by hand, planning proceeds", async () => {
    const lock = path.join(home, "plan.lock");
    writeFileSync(lock, "");
    const before = statSync(lock);
    const result = await plan();
    expect(result).toEqual({ ok: false, stage: "lock", reason: "another_call_is_being_planned", signed: false });
    expect(router.counts.quote).toBe(0);
    const after = statSync(lock);
    expect(after.isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    expect({ ino: after.ino, mtimeMs: after.mtimeMs, size: after.size }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs, size: before.size });
    rmSync(lock);
    expect((await plan()).ok).toBe(true);
  });

  it("a plan lock left by a planner that was killed is taken over: the next plan runs, and says so once", async () => {
    const lock = path.join(home, "plan.lock");
    const dead = await killedOwner(lock);
    expect(readdirSync(lock)).toEqual([dead.entry]);
    const lines: string[] = [];
    const result = await planCall({ router, lab, now, log: (line) => void lines.push(line) }, { home, handoffDir: handoff, target, trust: "lab-fixture-ca" });
    expect(result.ok).toBe(true);
    expect(lines.filter((line) => line.includes("took over"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("took over"))[0]).toContain(`took over ${lock} from process ${dead.pid}, which is gone (no such process; lock age `);
    expect(readdirSync(lock)).toEqual(["free"]);
  });
});

describe("the verdict does not depend on what the worker says", () => {
  it("a report without a bundle is unverified, and the Router is not asked to attest", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    const worked = await doWork(1, true);
    expect(worked.ok).toBe(true);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.verified).toBe(false);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("no_bundle");
    expect(router.counts.attest).toBe(0);
    expect(ledger().verifiedOrderIds.size).toBe(0);
    expect(ledger().consumed).toBe(11_000n);
  });

  it("no result at all is unverified", async () => {
    await plan();
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("no_result");
  });

  it("a result claiming success with an extra status field is rejected as invalid", async () => {
    await plan();
    writePrivateJson(path.join(handoff, "call-1", "result.json"), { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, deliverable: { text: "done" }, status: "verified" });
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("invalid_result");
  });

  it("a result for another call number is rejected as invalid", async () => {
    await plan();
    writePrivateJson(path.join(handoff, "call-1", "result.json"), { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 2, deliverable: { text: "done" } });
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("invalid_result");
  });

  it("a bundle the Router's attest does not accept is unverified", async () => {
    router.attestResult = "unknown";
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.verified).toBe(false);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("not_delivered:unknown:private_attest_invalid");
  });

  it("a bundle of another purchase (attest refuses without changing state) is unverified", async () => {
    router.attestResult = "refuse";
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("not_delivered:attesting");
  });

  it("a delivered status without the Router's receipt digest is unverified", async () => {
    router.receiptRecorded = false;
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.verified).toBe(false);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("router_check_failed:receiptRecorded");
    expect(verified.ok && verified.verdict.router?.receiptRecorded).toBe(false);
  });

  it("a session that never completed is unverified without blaming the worker", async () => {
    await plan();
    await doWork(1);
    // The Router never recorded the session: status stays awaiting_session until the deadline passes.
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.unverifiedReason).toBe("not_delivered:awaiting_session");
    expect(router.counts.attest).toBe(0);
  });

  it("verifying an already verified call again returns the same verdict: nothing is decided or recorded twice", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const first = await verify(1);
    expect(first.ok && first.verdict.verified).toBe(true);
    if (!first.ok) return;
    const saved = readFileSync(first.verdictFile, "utf8");
    const counts = { ...router.counts };
    const second = await verify(1);
    expect(second).toMatchObject({ ok: true, recorded: "earlier", verdictFile: first.verdictFile });
    if (!second.ok) return;
    expect(second.verdict).toEqual(first.verdict);
    expect(second.verdict.verified).toBe(true);
    // The saved verdict is not replaced, the Router is not asked again, and there is still one verified line.
    expect(readFileSync(first.verdictFile, "utf8")).toBe(saved);
    expect(router.counts).toEqual(counts);
    expect(lab.calls.filter((args) => args[0] === "payer-decrypt")).toHaveLength(1);
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(ledger().verifiedOrderIds.size).toBe(1);
  });

  it("concurrent verifications of one call are serialised: one decides, the others return that verdict", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const results = await Promise.all([verify(1), verify(1), verify(1)]);
    expect(results.every((result) => result.ok && result.verdict.verified)).toBe(true);
    expect(results.map((result) => (result.ok ? result.recorded : "failed")).sort()).toEqual(["earlier", "earlier", "now"]);
    const [a, b, c] = results;
    if (!a!.ok || !b!.ok || !c!.ok) return;
    expect(b!.verdict).toEqual(a!.verdict);
    expect(c!.verdict).toEqual(a!.verdict);
    expect(router.counts.attest).toBe(1);
    expect(lab.calls.filter((args) => args[0] === "payer-decrypt")).toHaveLength(1);
    const verdicts = readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict");
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ verified: true });
    // The decision lock was given back: its directory stays and holds the free baton, nobody's entry.
    expect(readdirSync(path.join(callDirOf(home, 1), "verify.lock"))).toEqual(["free"]);
  });

  it("concurrent verifications of two different calls do not block each other's verdicts", async () => {
    const one = await plan();
    const two = await plan();
    if (!one.ok || !two.ok) throw new Error("plan failed");
    await doWork(1);
    await doWork(2);
    sessionRecorded(router, one.paymentId);
    sessionRecorded(router, two.paymentId);
    const [first, second] = await Promise.all([verify(1), verify(2)]);
    expect(first).toMatchObject({ ok: true, recorded: "now" });
    expect(second).toMatchObject({ ok: true, recorded: "now" });
    expect(ledger().verifiedOrderIds.size).toBe(2);
  });

  it("a verification lock held by another LIVE process: waits a bounded time, then stops without a verdict", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const lock = path.join(callDirOf(home, 1), "verify.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    // A real process and real lookups: what is asserted is the exclusion, not how many times it was asked (the
    // exact counts and times of the wait are the next tests, over controlled answers).
    const blocked = await verify(1);
    expect(blocked).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(router.counts).toMatchObject({ attest: 0, status: 0, record: 0 });
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toHaveLength(0);
    // The live owner's lock is not touched by the run that could not take it.
    expect(readdirSync(lock)).toEqual(entry);
    expect((await owner.release(lock)).result).toBe("released");
    const verified = await verify(1);
    expect(verified).toMatchObject({ ok: true, recorded: "now" });
    expect(verified.ok && verified.verdict.verified).toBe(true);
  });

  it("the wait for a busy decision lock, exactly (controlled answers, injected monotonic clock): polled every 500 ms at most 20 times, and the whole wait — acquisitions included — ends within 10 s", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    /** A wait in which every acquisition answers `busy` and takes `costMs` of the injected clock; pauses take what they were asked for. */
    const wait = async (costMs: number): Promise<{ result: unknown; budgets: number[]; pauses: number[]; end: number }> => {
      let mono = 7_000;
      const begin = mono;
      const budgets: number[] = [];
      const pauses: number[] = [];
      const result = await verifyCall(
        {
          router,
          lab,
          now,
          monotonicMs: () => mono,
          sleep: async (ms) => {
            pauses.push(ms);
            mono += ms;
          },
          decisionLock: (_dir, _log, budgetMs) => {
            // The budget each acquisition is given is exactly what is left of the 10 s at that moment.
            expect(budgetMs).toBe(10_000 - (mono - begin));
            budgets.push(budgetMs!);
            mono += costMs;
            return { status: "busy" };
          },
        },
        { home, handoffDir: handoff, callNumber: 1 },
      );
      return { result, budgets, pauses, end: mono - begin };
    };
    // Acquisitions that take no time: 20 pauses of 500 ms, as before the lock named its owner — and no 21st
    // acquisition at 10 s, where nothing is left.
    const instant = await wait(0);
    expect(instant.result).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(instant.pauses).toEqual(Array.from({ length: 20 }, () => 500));
    expect(instant.budgets).toEqual(Array.from({ length: 20 }, (_unused, index) => 10_000 - 500 * index));
    expect(instant.end).toBe(10_000);
    // Acquisitions that take 30 ms each: the last pause is cut to what is left (430 ms), and the wait ends at 10 s.
    const quick = await wait(30);
    expect(quick.result).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(quick.pauses).toEqual([...Array.from({ length: 18 }, () => 500), 430]);
    expect(quick.budgets).toHaveLength(19);
    expect(quick.end).toBe(10_000);
    // Acquisitions that take 300 ms each: the 13th is given the 400 ms that are left and nothing is started after it.
    const slow = await wait(300);
    expect(slow.result).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(slow.pauses).toEqual(Array.from({ length: 12 }, () => 500));
    expect(slow.budgets).toHaveLength(13);
    expect(slow.budgets.at(-1)).toBe(400);
    expect(slow.end).toBe(9_900);
    for (const run of [instant, quick, slow]) expect(run.end).toBeLessThanOrEqual(10_000);
    expect(router.counts).toMatchObject({ attest: 0, status: 0, record: 0 });
    // Twin: an answer of `blocked` ends the wait at once, and `held` proceeds.
    let asked = 0;
    const blockedAtOnce = await verifyCall({ router, lab, now, sleep: async () => { throw new Error("no pause expected"); }, decisionLock: () => { asked += 1; return { status: "blocked" }; } }, { home, handoffDir: handoff, callNumber: 1 });
    expect(blockedAtOnce).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(asked).toBe(1);
    expect((await verify(1)).ok).toBe(true);
  });

  it("an owner that is EXITING when the wait is nearly over does not carry it past 10 s: the acquisition is given only what is left (the lock module over an injected clock and process table)", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const dir = callDirOf(home, 1);
    const lock = path.join(dir, "verify.lock");
    const BOOT = "11111111-1111-4111-8111-111111111111";
    const MACHINE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const OWNER = 4242;
    const entry = ownerEntryName({ pid: OWNER, start: "m500", pidns: "0", bootId: BOOT, machineId: MACHINE, atMs: 1, token: "0123456789abcdef0123456789abcdef" });
    /**
     * One wait. The owner is alive until `exitingFrom` (ms into the wait) and a zombie after it; it is reaped
     * (`kill(pid, 0)` says ESRCH) from `reapedFrom` on, if given. Every state lookup takes 20 ms of the injected clock.
     */
    const wait = async (exitingFrom: number, reapedFrom: number | undefined, capped: boolean): Promise<{ result: Awaited<ReturnType<typeof verifyCall>>; end: number; lines: string[] }> => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(path.join(lock, entry), { recursive: true });
      let mono = 0;
      const lines: string[] = [];
      const locks = createOwnerLocks({
        system: {
          pid: 7001,
          identity: () => ({ start: "m1000", pidns: "0", bootId: BOOT, machineId: MACHINE }),
          exists: () => reapedFrom === undefined || mono < reapedFrom,
          read: () => {
            mono += 20;
            return { zombie: mono >= exitingFrom, start: "m500" };
          },
        },
        fs: realOwnerLockFs(),
        monotonicMs: () => mono,
        sleep: (ms) => void (mono += ms),
        startEvidence: false,
        log: (line) => void lines.push(line),
      });
      const result = await verifyCall(
        {
          router,
          lab,
          now,
          monotonicMs: () => mono,
          sleep: async (ms) => void (mono += ms),
          log: (line) => void lines.push(line),
          // `tryDecisionLock`, over the injected module. `capped: false` drops the budget, as the code did before.
          decisionLock: (callDir, log, budgetMs) => {
            const answer = locks.acquire(path.join(callDir, "verify.lock"), { ...(log === undefined ? {} : { log }), ...(capped && budgetMs !== undefined ? { budgetMs } : {}) });
            return answer.status === "held" ? { status: "held", release: () => void answer.lock.release() } : { status: answer.status };
          },
        },
        { home, handoffDir: handoff, callNumber: 1 },
      );
      return { result, end: mono, lines };
    };
    // The owner starts exiting 9.3 s into the wait and is never reaped: the acquisition that meets it waits for it
    // only to the end of the 10 s, then the wait is over. Nothing is taken over, nothing decided.
    const exiting = await wait(9_300, undefined, true);
    expect(exiting.result).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(exiting.end).toBeGreaterThan(9_300);
    expect(exiting.end).toBeLessThanOrEqual(10_000);
    expect(readdirSync(lock)).toEqual([entry]);
    expect(exiting.lines.filter((line) => line.includes("took over"))).toEqual([]);
    expect(exiting.lines.filter((line) => line.includes("cannot be confirmed gone"))).toEqual([expect.stringContaining(`(owner_exiting; process ${OWNER}; `)]);
    expect(router.counts).toMatchObject({ attest: 0, status: 0, record: 0 });
    // What the cap is for: the same wait without it runs the module's whole budget and ends after 10 s.
    const uncapped = await wait(9_300, undefined, false);
    expect(uncapped.result).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(uncapped.end).toBeGreaterThan(10_000);
    // Twin: the exiting owner is reaped inside the time that is left: its lock is taken over and the call verified.
    const reaped = await wait(9_300, 9_600, true);
    expect(reaped.result).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true } });
    expect(reaped.end).toBeLessThanOrEqual(10_000);
    expect(reaped.lines.filter((line) => line.includes("took over"))).toEqual([expect.stringContaining(`requester: took over ${lock} from process ${OWNER}, which is gone (no such process; lock age `)]);
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("a verification lock FILE of an older build: stops at once without a verdict, the file is left byte for byte; removed by hand, verification proceeds", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const lock = path.join(callDirOf(home, 1), "verify.lock");
    writeFileSync(lock, "");
    const before = statSync(lock);
    const started = clock;
    const blocked = await verify(1);
    expect(blocked).toEqual({ ok: false, reason: "verification_in_progress" });
    // Nothing to wait for: an old-format lock is not polled.
    expect(clock - started).toBe(0);
    expect(router.counts).toMatchObject({ attest: 0, status: 0, record: 0 });
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toHaveLength(0);
    // The foreign lock is not removed, replaced or rewritten by the run that could not take it.
    const after = statSync(lock);
    expect(after.isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs });
    rmSync(lock);
    const verified = await verify(1);
    expect(verified).toMatchObject({ ok: true, recorded: "now" });
    expect(verified.ok && verified.verdict.verified).toBe(true);
  });

  it("a verification lock left by a verifier that was killed is taken over at once: the call is verified, once", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const lock = path.join(callDirOf(home, 1), "verify.lock");
    const dead = await killedOwner(lock);
    const lines: string[] = [];
    let pauses = 0;
    const verified = await verifyCall({ router, lab, now, log: (line) => void lines.push(line), sleep: async () => { pauses += 1; } }, { home, handoffDir: handoff, callNumber: 1 });
    expect(verified).toMatchObject({ ok: true, recorded: "now" });
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(pauses).toBe(0);
    expect(lines.filter((line) => line.includes("took over"))).toEqual([expect.stringContaining(`took over ${lock} from process ${dead.pid}, which is gone (no such process; lock age `)]);
    expect(router.counts.attest).toBe(1);
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("a lock released while waiting lets the verification proceed", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const lock = path.join(callDirOf(home, 1), "verify.lock");
    const owner = await liveOwner(lock);
    let polls = 0;
    const result = await verifyCall({ router, lab, now, sleep: async () => { polls += 1; if (polls === 3) await owner.release(lock); } }, { home, handoffDir: handoff, callNumber: 1 });
    expect(result).toMatchObject({ ok: true, recorded: "now" });
    expect(polls).toBe(3);
  });

  it("a verified ledger line whose saved verdict was removed or altered is reported, not decided again", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const first = await verify(1);
    if (!first.ok) throw new Error("verify failed");
    const counts = { ...router.counts };
    writePrivateJson(first.verdictFile, { ...first.verdict, orderId: "f".repeat(64) });
    expect(await verify(1)).toEqual({ ok: false, reason: "verified_verdict_record_missing_or_modified" });
    rmSync(first.verdictFile);
    expect(await verify(1)).toEqual({ ok: false, reason: "verified_verdict_record_missing_or_modified" });
    expect(router.counts).toEqual(counts);
    expect(ledger().verifiedOrderIds.size).toBe(1);
  });

  it("an unverified verdict does not block a later verification once the worker's result arrives", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    const early = await verify(1);
    expect(early.ok && early.verdict.unverifiedReason).toBe("no_result");
    await doWork(1);
    sessionRecorded(router, planned.paymentId);
    const later = await verify(1);
    expect(later).toMatchObject({ ok: true, recorded: "now" });
    expect(later.ok && later.verdict.verified).toBe(true);
    expect(readLedger(path.join(home, "ledger.jsonl")).filter((line) => line.type === "call_verdict").map((line) => line.type === "call_verdict" && line.verified)).toEqual([false, true]);
  });

  it("a deliverable pointing at another response does not count as referencing the proven one", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error("plan failed");
    await doWork(1);
    const resultFile = path.join(handoff, "call-1", "result.json");
    const result = JSON.parse(readFileSync(resultFile, "utf8")) as { deliverable: { responseSha256: string } };
    result.deliverable.responseSha256 = "f".repeat(64);
    writePrivateJson(resultFile, result);
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(verified.ok && verified.verdict.deliverable.referencesResponse).toBe(false);
  });

  it("refuses to verify when the requester's own intent file was modified", async () => {
    await plan();
    writeFileSync(path.join(callDirOf(home, 1), "intent.json"), "{}");
    const verified = await verify(1);
    expect(verified).toEqual({ ok: false, reason: "call_record_missing_or_modified" });
  });
});

describe("worker", () => {
  it("refuses a hand-off package whose API differs from the task it accepted", async () => {
    await plan();
    const file = path.join(handoff, "call-1", "handoff.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { api: { path: string } };
    pkg.api.path = "/v1/other";
    writePrivateJson(file, pkg);
    const worked = await doWork(1);
    expect(worked).toMatchObject({ ok: false, stage: "input", reason: "handoff_target_differs_from_task" });
    expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
  });

  it("refuses a Verifier address that is not loopback", async () => {
    await plan();
    const file = path.join(handoff, "call-1", "handoff.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { verifier: { address: string } };
    pkg.verifier.address = "203.0.113.9:443";
    writePrivateJson(file, pkg);
    const worked = await doWork(1);
    expect(worked).toMatchObject({ ok: false, stage: "input", reason: "handoff_invalid:verifier_not_loopback" });
  });

  it("refuses to start after the session deadline", async () => {
    await plan();
    clock += 181_000;
    const worked = await doWork(1);
    expect(worked).toMatchObject({ ok: false, reason: "session_deadline_passed" });
  });

  it("reports a failed session without a result file, and removes both copies of the final order", async () => {
    await plan();
    lab.failOn = "executor-session";
    const worked = await doWork(1);
    expect(worked).toMatchObject({ ok: false, stage: "session" });
    expect(existsSync(path.join(handoff, "call-1", "result.json"))).toBe(false);
    expect(existsSync(path.join(workerHome, "call-1", "order_final.json"))).toBe(false);
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
    expect(containsAnywhere(workerHome, CANARY.bearer)).toEqual([]);
  });

  it("removes both copies of the final order after a failed proof", async () => {
    await plan();
    lab.failOn = "executor-prove";
    const worked = await doWork(1);
    expect(worked).toMatchObject({ ok: false, stage: "prove" });
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
    expect(containsAnywhere(workerHome, CANARY.bearer)).toEqual([]);
  });

  it("removes the shared final order when it returns a report without calling the API", async () => {
    await plan();
    const worked = await doWork(1, true);
    expect(worked.ok).toBe(true);
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
    expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
  });

  it("removes the shared final order when it refuses the package", async () => {
    await plan();
    const file = path.join(handoff, "call-1", "handoff.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { api: { path: string } };
    pkg.api.path = "/v1/other";
    writePrivateJson(file, pkg);
    expect(await doWork(1)).toMatchObject({ ok: false, reason: "handoff_target_differs_from_task" });
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
  });

  const editOrder = (edit: (order: Record<string, any>) => void): void => {
    const file = path.join(handoff, "call-1", "order_final.json");
    const order = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    edit(order);
    writeFileSync(file, JSON.stringify(order));
  };
  for (const [name, reason, edit] of [
    ["another host", "final_order_differs_from_task:target_host", (o: Record<string, any>) => { o.target.host = "evil.example.com"; }],
    ["another port", "final_order_differs_from_task:target_port", (o: Record<string, any>) => { o.target.port = 8443; }],
    ["another path", "final_order_differs_from_task:target_path", (o: Record<string, any>) => { o.target.path = "/v1/admin"; }],
    ["another method", "final_order_differs_from_task:method", (o: Record<string, any>) => { o.request.method = "POST"; }],
    ["no method", "final_order_differs_from_task:method", (o: Record<string, any>) => { delete o.request.method; }],
    ["an order id that is not task-bound in form", "final_order_differs_from_task:order_id", (o: Record<string, any>) => { o.order_id = "f".repeat(64); }],
    ["no order id", "final_order_differs_from_task:order_id", (o: Record<string, any>) => { delete o.order_id; }],
    ["no payment header", "final_order_differs_from_task:payment_header", (o: Record<string, any>) => { delete o.request.payment_header; }],
    ["no target", "final_order_unreadable", (o: Record<string, any>) => { delete o.target; }],
  ] as const) {
    it(`refuses a final order with ${name} although the envelope matches the task; the executor never runs`, async () => {
      await plan();
      editOrder(edit);
      const worked = await doWork(1);
      expect(worked).toEqual({ ok: false, stage: "input", reason });
      expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
      expect(existsSync(path.join(workerHome, "call-1", "order_final.json"))).toBe(false);
      expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
      expect(containsAnywhere(workerHome, CANARY.bearer)).toEqual([]);
      expect(existsSync(path.join(handoff, "call-1", "result.json"))).toBe(false);
    });
  }

  it("refuses a final order that is not JSON, is too large, or is missing", async () => {
    await plan();
    const file = path.join(handoff, "call-1", "order_final.json");
    writeFileSync(file, "{not json");
    expect(await doWork(1)).toEqual({ ok: false, stage: "input", reason: "final_order_unreadable" });
    writeFileSync(file, JSON.stringify({ pad: "x".repeat(70_000) }));
    expect(await doWork(1)).toEqual({ ok: false, stage: "input", reason: "final_order_unreadable" });
    expect(await doWork(1)).toEqual({ ok: false, stage: "input", reason: "final_order_missing" });
    expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
  });

  it("hands the executor exactly the bytes it checked", async () => {
    await plan();
    const expected = readFileSync(path.join(handoff, "call-1", "order_final.json"), "utf8");
    let seen: string | undefined;
    const run = lab.run.bind(lab);
    lab.run = async (args, timeoutMs, logFile) => {
      if (args[0] === "executor-session") seen = readFileSync(args[args.indexOf("--order") + 1]!, "utf8");
      return run(args, timeoutMs, logFile);
    };
    expect((await doWork(1)).ok).toBe(true);
    expect(seen).toBe(expected);
  });

  it("refuses to start once the payment credential has expired, even inside the session window", async () => {
    await plan();
    clock += 40_000;
    const worked = await doWork(1);
    expect(worked).toEqual({ ok: false, stage: "input", reason: "credential_expired" });
    expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
    expect(containsAnywhere(handoff, CANARY.bearer)).toEqual([]);
  });

  it("starts one millisecond before the credential expires", async () => {
    await plan();
    clock += 39_999;
    expect((await doWork(1)).ok).toBe(true);
  });

  it("refuses to start after the deadline for returning the bundle", async () => {
    await plan();
    const file = path.join(handoff, "call-1", "handoff.json");
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { deadlines: { returnBundleBy: number } };
    pkg.deadlines.returnBundleBy = clock;
    writePrivateJson(file, pkg);
    const worked = await doWork(1);
    expect(worked).toEqual({ ok: false, stage: "input", reason: "return_deadline_passed" });
    expect(lab.calls.some((args) => args[0] === "executor-session")).toBe(false);
  });

  it("finalOrderMismatch: accepts the order of the task and names the first differing field", () => {
    const api = { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } as const;
    const order = { order_id: `${"0".repeat(32)}${"ab".repeat(16)}`, target: { host: "api.example.com", port: 443, path: "/v1/price" }, request: { method: "GET", payment_header: { name: "PAYMENT-SIGNATURE", value: "v" } } };
    expect(finalOrderMismatch(order, api)).toBeUndefined();
    expect(finalOrderMismatch(null, api)).toBe("unreadable");
    expect(finalOrderMismatch([], api)).toBe("unreadable");
    expect(finalOrderMismatch({ ...order, request: "GET" }, api)).toBe("unreadable");
    expect(finalOrderMismatch({ ...order, target: { ...order.target, host: "API.example.com" } }, api)).toBe("target_host");
    expect(finalOrderMismatch({ ...order, target: { ...order.target, port: "443" } }, api)).toBe("target_port");
    expect(finalOrderMismatch({ ...order, target: { ...order.target, path: "/v1/price?x=1" } }, api)).toBe("target_path");
    expect(finalOrderMismatch({ ...order, request: { ...order.request, method: "get" } }, api)).toBe("method");
    expect(finalOrderMismatch({ ...order, order_id: `${"0".repeat(32)}${"AB".repeat(16)}` }, api)).toBe("order_id");
    expect(finalOrderMismatch({ ...order, request: { method: "GET", payment_header: { name: "x" } } }, api)).toBe("payment_header");
  });

  it("builds the report from the response it saw and attaches that response's digest", async () => {
    await plan();
    const worked = await doWork(1);
    expect(worked.ok).toBe(true);
    if (!worked.ok) return;
    expect(worked.result.deliverable.text).toContain("priceUsdcPerWeth = 3120.55");
    expect(worked.result.deliverable.responseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(worked.result.bundleFile).toBe("bundle.json");
  });
});

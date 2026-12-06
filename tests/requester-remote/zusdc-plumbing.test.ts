/**
 * The `inboundPayment` record of a call paid in zUSDC, from the call through the ledger, verification, the verdict,
 * the task verdict and the audit (requester-executor design 6, 14.3, 14.6; requirements Z-7, Z-11, D-6) — and, beside
 * it, that a USDC call's records are byte for byte what they were before the asset could be chosen.
 *
 * The Router and the lab are doubles; the witness gateway is its HTTP double. No network beyond loopback, no funds.
 * Every count asserted is kept by a double, outside the code under test.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditTask } from "../../agents/requester/src/audit.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { callDirOf, inboundPaymentOf, planCall, resumeCall } from "../../agents/requester/src/plan-call.js";
import { verifyTask } from "../../agents/requester/src/task-verdict.js";
import { decideVerdict, verdictNonClaims } from "../../agents/requester/src/verdict.js";
import { recordUnverified, verifyCall } from "../../agents/requester/src/verify.js";
import {
  callNonClaims,
  childTaskIdOf,
  hireActionSha256,
  NON_CLAIMS,
  parseMandate,
  TASK_NON_CLAIMS,
  taskNonClaims,
  WITNESS_CALL_NON_CLAIMS,
  ZUSDC_NON_CLAIMS,
  ZUSDC_PIN,
  ZUSDC_VERIFIED_NON_CLAIMS,
  type ExecutionTransportKind,
  type InboundRecord,
  type Verdict,
} from "../../packages/protocol/src/index.js";
import { writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { mandateDoc } from "../helpers.js";
import { childHomeOf, type BudgetTree } from "../../agents/requester/src/budget-tree.js";
import { CHILD_NAME, Crash, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot } from "../integration/delegated-helpers.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

type Json = Record<string, any>;
const FIXTURE = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "zusdc-quote.json"), "utf8")) as Json;
/** The Router double's fixed USDC recipient (`tests/fakes.ts`): a zUSDC payment never goes there in these tests. */
const USDC_ROUTER_RECIPIENT = "0x5cb0000000000000000000000000000000dc3d00";

let world: World;
/** The offers the Router double was asked to sign (its own list), and the purchases it was asked for (its counter). */
beforeEach(() => {
  world = newWorld();
});
afterEach(async () => {
  await world.cleanup();
});

/** The per-order receiving address the Router double issues for its n-th quote. */
const orderAddress = (n: number): string => `0x${(0xff00 + n).toString(16).padStart(40, "0")}`;
function asZusdc(): void {
  world.router.tamperQuote = (q) => {
    const n = world.router.counts.quote;
    const id = `0x${"ab".repeat(24)}${n.toString(16).padStart(16, "0")}`;
    const expiresAt = Math.floor(world.now() / 1000) + 120;
    const total = q.pricing.total as string;
    const fee = q.pricing.fee as string;
    q.quoteId = id;
    q.approval = { required: true, boundTo: id, deadlineMs: expiresAt * 1000 };
    q.source = { ...FIXTURE.source, amount: total, payTo: orderAddress(n), expiresAt, offer: { ...FIXTURE.source.offer, amount: total, payTo: orderAddress(n), extra: { ...FIXTURE.source.offer.extra, challengeNonce: id, expiresAt, routeBinding: q.source.offer.extra.routeBinding } } };
    q.pricing = { ...FIXTURE.pricing, total, fee };
    q.private.inbound = { ...FIXTURE.private.inbound, payTo: orderAddress(n), total, fee };
    q.disclosures = { ...FIXTURE.disclosures };
  };
}
function payInZusdc(overrides: Record<string, unknown> = {}): void {
  const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000, inbound: { network: ZUSDC_PIN.network, asset: ZUSDC_PIN.assetAddress }, ...overrides }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJson(path.join(world.home, "mandate.json"), mandate.value);
  asZusdc();
}
const transportDeps = () => (world.transport === undefined ? {} : { transport: world.transport });
const plan = () => planCall({ router: world.router, lab: world.lab, now: world.now, randomBytes: (size) => new Uint8Array(size).fill(7), ...transportDeps() }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
const verify = (callNumber = 1) => verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, ...transportDeps() }, { home: world.home, handoffDir: world.handoff, callNumber });
const callFile = (n = 1, name = "call.json"): string => path.join(callDirOf(world.home, n), name);
const readJsonFile = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;
const ledgerFile = (): string => path.join(world.home, "ledger.jsonl");
const ledger = (): LedgerLine[] => readLedger(ledgerFile());
const purchases = (n = 1) => ledger().filter((line): line is Extract<LedgerLine, { type: "call_purchase" }> => line.type === "call_purchase" && line.callNumber === n);
const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const audited = async (n = 1): Promise<readonly string[]> => {
  const audit = await auditTask({ lab: world.lab }, { home: world.home, answerFile: path.join(world.handoff, "answer.json") });
  if (!audit.ok) throw new Error(audit.reason);
  return audit.report.calls.find((call) => call.callNumber === n)!.disagreements;
};
const record = (n: number): InboundRecord => ({ asset: "zusdc", recipient: orderAddress(n), recipientCheck: "not_configured" });
/** Removes the ledger's verdict lines: the state after a process died between the verdict file and its line. */
function dropVerdictLines(): void {
  const kept = readFileSync(ledgerFile(), "utf8").split("\n").filter((text) => text !== "" && (JSON.parse(text) as Json).type !== "call_verdict");
  writeFileSync(ledgerFile(), `${kept.join("\n")}\n`);
}

describe("a call paid in zUSDC: one payment record, the same in call.json, the ledger and the verdict", () => {
  it("records the quote's recipient with the call before anything is signed, repeats it on the purchase line and in the verified verdict", async () => {
    payInZusdc();
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true, execution: "started" });
    expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });

    const call = readJsonFile(callFile());
    expect(call.inboundPayment).toEqual(record(1));
    // The recipient is the one the quote named and the offer that was signed pays — and not the USDC Router recipient.
    const quote = readJsonFile(callFile(1, "quote.json"));
    expect(call.inboundPayment.recipient).toBe(quote.private.inbound.payTo);
    expect((world.router.signedOffers[0] as Json).payTo).toBe(call.inboundPayment.recipient);
    expect(call.inboundPayment.recipient.toLowerCase()).not.toBe(USDC_ROUTER_RECIPIENT);
    // The amounts are in the mandate's asset: the zUSDC token.
    expect(call.amounts).toMatchObject({ total: "11000", asset: ZUSDC_PIN.assetAddress, network: ZUSDC_PIN.network });

    const lines = purchases();
    expect(lines.map((line) => line.outcome)).toEqual(["awaiting_session"]);
    expect(lines[0]!.inboundPayment).toEqual(record(1));

    const verified = await verify();
    expect(verified).toMatchObject({ ok: true, verdict: { verified: true, unverifiedReason: null } });
    const verdict = readJsonFile(callFile(1, "verdict.json"));
    expect(verdict.inboundPayment).toEqual(record(1));
    // Identical as saved JSON in all three places.
    expect(JSON.stringify(lines[0]!.inboundPayment)).toBe(JSON.stringify(call.inboundPayment));
    expect(JSON.stringify(verdict.inboundPayment)).toBe(JSON.stringify(call.inboundPayment));
    // The verdict's non-claims are exactly the transport's list followed by the two zUSDC lines (recipient not checked).
    expect(verdict.nonClaims).toEqual([...WITNESS_CALL_NON_CLAIMS, ...ZUSDC_NON_CLAIMS]);
    expect(verdict.nonClaims).toEqual([...callNonClaims("witness", record(1))]);
    expect(verdict.amounts).toMatchObject({ asset: ZUSDC_PIN.assetAddress });
    // The read-only audit finds the three places in agreement.
    expect(await audited()).toEqual([]);
    // Still one signature and one purchase.
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
  });

  it("each order has its own recipient: two calls of one task record two different addresses", async () => {
    payInZusdc();
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true, callNumber: 1 });
    expect(await plan()).toMatchObject({ ok: true, callNumber: 2 });
    expect(readJsonFile(callFile(1)).inboundPayment).toEqual(record(1));
    expect(readJsonFile(callFile(2)).inboundPayment).toEqual(record(2));
    expect(purchases(1)[0]!.inboundPayment).toEqual(record(1));
    expect(purchases(2)[0]!.inboundPayment).toEqual(record(2));
    expect(world.router.signedOffers.map((offer) => (offer as Json).payTo)).toEqual([orderAddress(1), orderAddress(2)]);
  });

  it("every purchase outcome from the signature on carries the record: a refused purchase, a lost answer, a failed finalize", async () => {
    payInZusdc({ totalMax: "60000", maxCalls: 5 });
    world.router.purchaseOutcome = "rejected";
    expect(await plan()).toMatchObject({ ok: false, stage: "purchase", signed: true });
    expect(purchases(1).map((line) => [line.outcome, line.inboundPayment])).toEqual([["rejected", record(1)]]);

    world.router.purchaseOutcome = "throw";
    expect(await plan()).toMatchObject({ ok: false, reason: "purchase_response_lost", signed: true });
    expect(purchases(2).map((line) => [line.outcome, line.inboundPayment])).toEqual([["response_lost", record(2)]]);

    world.router.purchaseOutcome = "awaiting_session";
    world.lab.failOn = "payer-finalize-order";
    expect(await plan()).toMatchObject({ ok: false, stage: "finalize", signed: true });
    expect(purchases(3).map((line) => [line.outcome, line.inboundPayment])).toEqual([
      ["awaiting_session", record(3)],
      ["finalize_failed", record(3)],
    ]);
    expect(world.router.counts).toMatchObject({ sign: 3, purchase: 3 });
  });

  it("a call that ends without a proof still gets the record and the zUSDC non-claims in its verdict", async () => {
    payInZusdc();
    world.router.purchaseOutcome = "rejected";
    await plan();
    const recorded = recordUnverified({ home: world.home, callNumber: 1 }, "purchase_rejected", world.now);
    expect(recorded).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "purchase_rejected", inboundPayment: record(1) } });
    const verdict = readJsonFile(callFile(1, "verdict.json"));
    expect(verdict.nonClaims).toEqual([...NON_CLAIMS, ...ZUSDC_NON_CLAIMS]);
    expect(await audited()).toEqual([]);
  });

  it("a resume of a call that was signed and has no outcome records it uncertain, with the record, and never buys again", async () => {
    payInZusdc();
    await plan();
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    // The process died right after the signature was recorded: the ledger ends with `call_signed`.
    const kept = readFileSync(ledgerFile(), "utf8").split("\n").filter((text) => text !== "");
    const signedAt = kept.findIndex((text) => (JSON.parse(text) as Json).type === "call_signed");
    writeFileSync(ledgerFile(), `${kept.slice(0, signedAt + 1).join("\n")}\n`);
    const resumed = await resumeCall({ router: world.router, lab: world.lab, now: world.now }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(resumed).toMatchObject({ action: "ended", reason: "payment_uncertain" });
    expect(purchases(1).map((line) => [line.outcome, line.inboundPayment])).toEqual([["uncertain", record(1)]]);
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
  });

  it("recovery never reads a malformed payment member as 'no payment': the resume refuses, asks the Router nothing and leaves the ledger byte for byte", async () => {
    payInZusdc({ totalMax: "60000", maxCalls: 5 });
    await withGateway(world);
    const resume = (callNumber: number) => resumeCall({ router: world.router, lab: world.lab, now: world.now, ...transportDeps() }, { home: world.home, handoffDir: world.handoff, callNumber });
    const malformed = [{ asset: "zusdc", recipient: "not-an-address", recipientCheck: "not_configured" }, { asset: "zusdc", recipient: orderAddress(1) }, "zusdc", null, []];

    // 1. Signed, no purchase outcome (the process died right after `call_signed`).
    await plan();
    const all = readFileSync(ledgerFile(), "utf8").split("\n").filter((text) => text !== "");
    const signedAt = all.findIndex((text) => (JSON.parse(text) as Json).type === "call_signed");
    writeFileSync(ledgerFile(), `${all.slice(0, signedAt + 1).join("\n")}\n`);
    const good = readJsonFile(callFile());
    const statusReads = world.router.counts.status;
    for (const broken of malformed) {
      writePrivateJson(callFile(), { ...good, inboundPayment: broken });
      const before = readFileSync(ledgerFile());
      expect(await resume(1), JSON.stringify(broken)).toEqual({ action: "error", reason: "call_record_inconsistent" });
      expect(readFileSync(ledgerFile()).equals(before), JSON.stringify(broken)).toBe(true);
    }
    expect(world.router.counts.status).toBe(statusReads);
    expect(world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    // The record repaired: the resume goes on and its line carries the record.
    writePrivateJson(callFile(), good);
    expect(await resume(1)).toMatchObject({ action: "ended", reason: "payment_uncertain" });
    expect(purchases(1).map((line) => [line.outcome, line.inboundPayment])).toEqual([["uncertain", record(1)]]);

    // 2. Paid, awaiting its session, final order not yet published (the process died before finalize): the resume
    // would finalize and, on failure, write a `finalize_failed` line. With a malformed member it writes nothing.
    world.lab.failOn = "payer-finalize-order";
    expect(await plan()).toMatchObject({ ok: false, stage: "finalize", callNumber: 2 });
    const kept = readFileSync(ledgerFile(), "utf8").split("\n").filter((text) => text !== "" && !((JSON.parse(text) as Json).callNumber === 2 && (JSON.parse(text) as Json).outcome === "finalize_failed"));
    writeFileSync(ledgerFile(), `${kept.join("\n")}\n`);
    const second = readJsonFile(callFile(2));
    for (const broken of malformed) {
      writePrivateJson(callFile(2), { ...second, inboundPayment: broken });
      const before = readFileSync(ledgerFile());
      const labRuns = world.lab.calls.length;
      expect(await resume(2), JSON.stringify(broken)).toEqual({ action: "error", reason: "call_record_inconsistent" });
      expect(readFileSync(ledgerFile()).equals(before)).toBe(true);
      expect(world.lab.calls.length).toBe(labRuns);
    }
    writePrivateJson(callFile(2), second);
    expect(await resume(2)).toMatchObject({ action: "ended", recordVerdict: true });
    expect(purchases(2).map((line) => [line.outcome, line.inboundPayment])).toEqual([
      ["awaiting_session", record(2)],
      ["finalize_failed", record(2)],
    ]);
    // Nothing was signed or bought again anywhere.
    expect(world.router.counts).toMatchObject({ sign: 2, purchase: 2 });
  });

  it("delegated reservation recovery (tree line written, home line not) validates the payment member before it writes anything: no marker, ledger and call record byte for byte", async () => {
    // One fresh world per case: `undefined` leaves the record as the planner wrote it (the repair then runs).
    for (const broken of [{ asset: "zusdc", recipient: "not-an-address", recipientCheck: "not_configured" }, { asset: "zusdc" }, "zusdc", null, undefined]) await interruptedCase(broken);
  });
  async function interruptedCase(broken: unknown): Promise<void> {
    const d = await newDelegatedWorld();
    try {
      const action = hireActionOf({ seq: 1 });
      const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));
      const root = new DelegatingWorker(ROOT_NAME);
      const child = new DelegatingWorker(CHILD_NAME);
      const ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
      root.script = [{ hire: action }, "done"];
      child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      // The process dies right after the tree's reservation line: the child's home has its call record and no
      // reservation line.
      const crash = (tree: BudgetTree): void => {
        const reserve = tree.reserve.bind(tree);
        (tree as unknown as Record<string, unknown>)["reserve"] = (...args: Parameters<BudgetTree["reserve"]>) => {
          const out = reserve(...args);
          if (!out.ok) return out;
          throw new Crash("reserve");
        };
      };
      await expect(runRoot(d, root, ports, { patchTree: crash })).rejects.toBeInstanceOf(Crash);
      const home = childHomeOf(d.world.home, childTaskId);
      const callJson = path.join(callDirOf(home, 1), "call.json");
      const marker = path.join(callDirOf(home, 1), "reservation-interrupted.json");
      const ledgerOf = (): Buffer => (existsSync(path.join(home, "ledger.jsonl")) ? readFileSync(path.join(home, "ledger.jsonl")) : Buffer.alloc(0));
      const good = readJsonFile(callJson);
      const counts = { ...d.world.router.counts };

      if (broken !== undefined) {
        writePrivateJson(callJson, { ...good, inboundPayment: broken });
        const callBefore = readFileSync(callJson);
        const ledgerBefore = ledgerOf();
        child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
        await runRoot(d, root, ports);
        // Nothing of the repair was written: no marker, no reservation or purchase line, no verdict.
        expect(existsSync(marker), JSON.stringify(broken)).toBe(false);
        expect(ledgerOf().equals(ledgerBefore), JSON.stringify(broken)).toBe(true);
        expect(readFileSync(callJson).equals(callBefore), JSON.stringify(broken)).toBe(true);
        expect(existsSync(path.join(callDirOf(home, 1), "verdict.json"))).toBe(false);
        expect(ledgerOf().toString("utf8")).not.toContain("reservation_interrupted");
        expect(d.world.router.counts).toEqual(counts);
        return;
      }
      // The record as the planner wrote it: the repair runs as it always did.
      child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      await runRoot(d, root, ports);
      expect(existsSync(marker)).toBe(true);
      const lines = readLedger(path.join(home, "ledger.jsonl"));
      expect(lines.filter((line) => line.type === "call_purchase")).toMatchObject([{ outcome: "not_signed", reason: "reservation_interrupted" }]);
      expect(lines.some((line) => line.type === "call_signed")).toBe(false);
      expect(d.world.router.counts.sign).toBe(counts.sign);
    } finally {
      await d.world.cleanup();
    }
  }

  it("the verdict's non-claims follow the payment in every transport kind, and only the record itself decides the form", () => {
    const expectation = { taskId: "task-1", callNumber: 1, orderId: "aa".repeat(32), paymentId: "pay-1", intentSha256: "bb".repeat(32), host: "api.example.com", path: "/v1/price", tlsMode: "proxy" as const, amounts: { upstream: "10000", routerFee: "1000", workerReward: "0" as const, asset: ZUSDC_PIN.assetAddress, network: ZUSDC_PIN.network } };
    for (const kind of ["local", "witness", "requester-executor", "worker-executor"] as const satisfies readonly ExecutionTransportKind[]) {
      const plain = decideVerdict({ expect: expectation, earlyReason: "no_bundle", alreadyVerified: false, transport: kind });
      const paid = decideVerdict({ expect: expectation, earlyReason: "no_bundle", alreadyVerified: false, transport: kind, inboundPayment: record(1) });
      expect(Object.hasOwn(plain, "inboundPayment"), kind).toBe(false);
      expect(paid.inboundPayment, kind).toEqual(record(1));
      // The mode's own list first, unchanged, then exactly the two zUSDC lines.
      expect(paid.nonClaims, kind).toEqual([...plain.nonClaims, ...ZUSDC_NON_CLAIMS]);
      expect(paid.nonClaims, kind).toEqual([...verdictNonClaims(kind, record(1))]);
      // A checked recipient (set by the recipient check, when it exists) gives the verified form of the second line.
      const checked = decideVerdict({ expect: expectation, earlyReason: "no_bundle", alreadyVerified: false, transport: kind, inboundPayment: { ...record(1), recipientCheck: "coordinator_verified" } });
      expect(checked.nonClaims, kind).toEqual([...plain.nonClaims, ...ZUSDC_VERIFIED_NON_CLAIMS]);
      for (const result of ["refused", "unavailable"] as const) {
        expect(decideVerdict({ expect: expectation, earlyReason: "no_bundle", alreadyVerified: false, transport: kind, inboundPayment: { ...record(1), recipientCheck: result } }).nonClaims, kind).toEqual([...plain.nonClaims, ...ZUSDC_NON_CLAIMS]);
      }
    }
  });
});

describe("the call's own record is the authority (verification and saved verdicts)", () => {
  it("a payment member that is not a record is not read as a USDC call: nothing is recorded or verified", async () => {
    payInZusdc();
    await withGateway(world);
    await plan();
    const call = readJsonFile(callFile());
    for (const broken of [{ asset: "zusdc", recipient: "not-an-address", recipientCheck: "not_configured" }, { asset: "zusdc", recipient: orderAddress(1) }, "zusdc", null]) {
      writePrivateJson(callFile(), { ...call, inboundPayment: broken });
      expect(inboundPaymentOf(readJsonFile(callFile()))).toEqual({ ok: false });
      expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toEqual({ ok: false, reason: "call_record_inconsistent" });
      expect(await verify()).toEqual({ ok: false, reason: "call_record_inconsistent" });
    }
    expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
  });

  it("requester-executor kind: a saved verdict must carry exactly the call's record and exactly that payment's non-claims", async () => {
    payInZusdc();
    world.router.purchaseOutcome = "rejected";
    await plan();
    // The call as a requester-executor call (the saved-verdict validation of that kind is the strict one).
    const call = readJsonFile(callFile());
    writePrivateJson(callFile(), { ...call, execution: { transport: "requester-executor", idempotencyKey: "0f".repeat(16), witnessOrigin: "https://witness.example" } });
    const first = recordUnverified({ home: world.home, callNumber: 1 }, "purchase_rejected", world.now);
    expect(first).toMatchObject({ ok: true });
    const saved = readJsonFile(callFile(1, "verdict.json")) as Verdict & Json;
    expect(saved.inboundPayment).toEqual(record(1));
    expect(saved.nonClaims).toEqual([...verdictNonClaims("requester-executor", record(1))]);
    expect(saved.nonClaims.slice(-2)).toEqual([...ZUSDC_NON_CLAIMS]);
    // The saved file is validated whenever it stands without its ledger line (the process died between the two
    // writes): a valid one is completed with its line, anything else is reported and gets no line.
    const again = (): { ok: boolean; reason: string | undefined; lines: number } => {
      dropVerdictLines();
      const answer = recordUnverified({ home: world.home, callNumber: 1 }, "anything", world.now);
      return { ok: answer.ok, reason: answer.ok ? undefined : answer.reason, lines: ledger().filter((line) => line.type === "call_verdict").length };
    };
    expect(again()).toEqual({ ok: false, reason: "already_decided", lines: 1 });

    const { inboundPayment: _dropped, ...withoutPayment } = saved;
    const tampered: readonly Json[] = [
      // another recipient
      { ...saved, inboundPayment: { ...record(1), recipient: orderAddress(9) } },
      // a recipient check the call's record does not have
      { ...saved, inboundPayment: { ...record(1), recipientCheck: "coordinator_verified" } },
      // the same, with the list that would belong to it
      { ...saved, inboundPayment: { ...record(1), recipientCheck: "coordinator_verified" }, nonClaims: [...verdictNonClaims("requester-executor", { asset: "zusdc", recipientCheck: "coordinator_verified" })] },
      // no payment record at all (a USDC verdict for a zUSDC call), with and without the zUSDC lines
      withoutPayment,
      { ...withoutPayment, nonClaims: [...verdictNonClaims("requester-executor")] },
      // the record kept, the zUSDC lines dropped
      { ...saved, nonClaims: [...verdictNonClaims("requester-executor")] },
      // the USDC asset under the same name
      { ...saved, inboundPayment: { ...record(1), asset: "usdc" } },
    ];
    for (const verdict of tampered) {
      writePrivateJson(callFile(1, "verdict.json"), verdict);
      expect(again(), JSON.stringify(verdict.inboundPayment)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified", lines: 0 });
    }
    writePrivateJson(callFile(1, "verdict.json"), saved);
    expect(again()).toEqual({ ok: false, reason: "already_decided", lines: 1 });
  });

  it("requester-executor kind: a USDC call's saved verdict may not gain a payment record or a zUSDC line", async () => {
    world.router.purchaseOutcome = "rejected";
    await plan();
    const call = readJsonFile(callFile());
    writePrivateJson(callFile(), { ...call, execution: { transport: "requester-executor", idempotencyKey: "0f".repeat(16), witnessOrigin: "https://witness.example" } });
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "purchase_rejected", world.now)).toMatchObject({ ok: true });
    const saved = readJsonFile(callFile(1, "verdict.json"));
    expect(Object.hasOwn(saved, "inboundPayment")).toBe(false);
    expect(saved.nonClaims).toEqual([...verdictNonClaims("requester-executor")]);
    for (const verdict of [{ ...saved, inboundPayment: record(1) }, { ...saved, inboundPayment: record(1), nonClaims: [...verdictNonClaims("requester-executor", record(1))] }, { ...saved, nonClaims: [...saved.nonClaims, ...ZUSDC_NON_CLAIMS] }]) {
      writePrivateJson(callFile(1, "verdict.json"), verdict);
      dropVerdictLines();
      expect(recordUnverified({ home: world.home, callNumber: 1 }, "anything", world.now)).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
      expect(ledger().some((line) => line.type === "call_verdict")).toBe(false);
    }
    // The untouched file is still the call's verdict.
    writePrivateJson(callFile(1, "verdict.json"), saved);
    dropVerdictLines();
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "anything", world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
  });
});

describe("the audit: the three places must agree, and with the mandate's asset and the saved quote", () => {
  const rewriteLedger = (edit: (line: Json) => void): void => {
    const lines = readFileSync(ledgerFile(), "utf8").split("\n").filter((text) => text !== "").map((text) => JSON.parse(text) as Json);
    for (const line of lines) edit(line);
    writeFileSync(ledgerFile(), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  };
  const decided = async (): Promise<void> => {
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(await audited()).toEqual([]);
  };

  it("reports a purchase line whose record differs, lacks it, or belongs to a USDC call", async () => {
    payInZusdc();
    await decided();
    rewriteLedger((line) => {
      if (line.type === "call_purchase") line.inboundPayment = { ...line.inboundPayment, recipient: orderAddress(9) };
    });
    expect(await audited()).toContain("inbound_payment_ledger_differs");
    rewriteLedger((line) => {
      if (line.type === "call_purchase") delete line.inboundPayment;
    });
    expect(await audited()).toContain("inbound_payment_ledger_differs");
  });

  it("reports a verdict whose record differs or is missing", async () => {
    payInZusdc();
    await decided();
    const verdict = readJsonFile(callFile(1, "verdict.json"));
    writePrivateJson(callFile(1, "verdict.json"), { ...verdict, inboundPayment: { ...record(1), recipientCheck: "coordinator_verified" } });
    expect(await audited()).toContain("inbound_payment_verdict_differs");
    const { inboundPayment: _dropped, ...without } = verdict;
    writePrivateJson(callFile(1, "verdict.json"), without);
    expect(await audited()).toContain("inbound_payment_verdict_differs");
  });

  it("reports a zUSDC task's call without the record, a record naming another recipient than the saved quote, and a malformed one", async () => {
    payInZusdc();
    await decided();
    const call = readJsonFile(callFile());
    const { inboundPayment: _dropped, ...without } = call;
    writePrivateJson(callFile(), without);
    expect(await audited()).toEqual(expect.arrayContaining(["inbound_payment_missing", "inbound_payment_ledger_differs", "inbound_payment_verdict_differs"]));
    writePrivateJson(callFile(), { ...call, inboundPayment: { ...record(1), recipient: USDC_ROUTER_RECIPIENT } });
    expect(await audited()).toEqual(expect.arrayContaining(["inbound_payment_recipient_differs", "inbound_payment_ledger_differs", "inbound_payment_verdict_differs"]));
    writePrivateJson(callFile(), { ...call, inboundPayment: { ...record(1), recipientCheck: "maybe" } });
    expect(await audited()).toContain("inbound_payment_malformed");
    writePrivateJson(callFile(), { ...call, inboundPayment: { ...record(1), asset: "usdc" } });
    expect(await audited()).toContain("inbound_payment_asset_differs");
  });

  it("reports a USDC task's call that carries a record anywhere", async () => {
    await decided();
    const call = readJsonFile(callFile());
    writePrivateJson(callFile(), { ...call, inboundPayment: record(1) });
    expect(await audited()).toEqual(expect.arrayContaining(["inbound_payment_unexpected"]));
    writePrivateJson(callFile(), call);
    expect(await audited()).toEqual([]);
    rewriteLedger((line) => {
      if (line.type === "call_purchase") line.inboundPayment = record(1);
    });
    expect(await audited()).toContain("inbound_payment_ledger_differs");
  });
});

describe("the task verdict of a task paid in zUSDC", () => {
  it("ends with the two zUSDC lines after the mode's lines; a USDC task's list is the one it always was", async () => {
    payInZusdc();
    await withGateway(world);
    await plan();
    await verify();
    const zusdc = verifyTask({ home: world.home, handoffDir: world.handoff });
    expect(zusdc).toMatchObject({ ok: true });
    if (!zusdc.ok) return;
    expect(zusdc.verdict.nonClaims).toEqual([...taskNonClaims({ ensWorker: false, inboundAsset: "zusdc" })]);
    expect(zusdc.verdict.nonClaims.slice(-2)).toEqual([...ZUSDC_NON_CLAIMS]);
    expect(zusdc.verdict.nonClaims.slice(0, -2)).toEqual([...taskNonClaims({ ensWorker: false })]);
  });

  it("a USDC task through the witness, and a local zUSDC task", async () => {
    await withGateway(world);
    await plan();
    await verify();
    const usdc = verifyTask({ home: world.home, handoffDir: world.handoff });
    expect(usdc.ok && usdc.verdict.nonClaims).toEqual([...taskNonClaims({ ensWorker: false })]);
    expect(usdc.ok && usdc.verdict.nonClaims.some((line) => ZUSDC_NON_CLAIMS.includes(line))).toBe(false);
    await world.cleanup();

    world = newWorld();
    payInZusdc();
    await plan();
    const local = verifyTask({ home: world.home, handoffDir: world.handoff });
    expect(local.ok && local.verdict.nonClaims).toEqual([...TASK_NON_CLAIMS, ...ZUSDC_NON_CLAIMS]);
  });
});

describe("a USDC call: every record byte for byte as before the asset could be chosen", () => {
  /**
   * sha256 of the files the code at the commit this task was cut from (82b476b) writes for the same scenario — the
   * same doubles, the same fixed clock (100,000 ms) and the same fixed random bytes — produced by running that
   * commit's tree. A change of any byte of a USDC call's record, ledger line, verdict or task verdict fails here.
   *
   * HOW THE HASHES WERE PRODUCED, so that anyone can produce them again (nothing below touches this worktree):
   *   1. In an empty directory OUTSIDE the repository:   git -C <repository> archive 82b476b -o base.tar
   *      then unpack it there (tar -xf base.tar) and give it the dependencies of the lock file (npm ci, or a
   *      symbolic link `node_modules` to an installed copy of the same lock file).
   *   2. In that unpacked tree add ONE file, tests/requester-remote/zz-golden.test.ts, importing only what that commit
   *      has (`callDirOf`, `planCall`, `verifyTask`, `recordUnverified`, `newWorld`, `TARGET`), with one test that
   *      for each scenario starts from `newWorld()` and plans with
   *        planCall({ router: world.router, lab: world.lab, now: world.now,
   *                   randomBytes: (size) => new Uint8Array(size).fill(7) },
   *                 { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })
   *      (no transport: the local hand-off) and writes sha256 of these bytes to a file:
   *        - "handedOver": plan; hash calls/1/call.json -> `.call`; then
   *          recordUnverified({ home, callNumber: 1 }, "session_deadline_passed", world.now); hash calls/1/verdict.json
   *          -> `.verdict` and <home>/ledger.jsonl -> `.ledger`; then verifyTask({ home, handoffDir }) and hash the
   *          file it names -> `.taskVerdict`;
   *        - "rejected": `world.router.purchaseOutcome = "rejected"` before the plan; hash call.json and ledger.jsonl;
   *        - "throw":    `world.router.purchaseOutcome = "throw"` before the plan; hash call.json and ledger.jsonl.
   *      (The test runner hides console output here, hence the file.)
   *   3. Run it there:   npx vitest run tests/requester-remote/zz-golden.test.ts
   * The three tests below run exactly those scenarios on the current tree. What they do NOT cover: a USDC call
   * through the witness, requester-executor or worker-executor transport as files (their records hold a loopback
   * port or depend on the release's body-privacy state); those are compared member by member further down, which is
   * a check of shape and order, not independent evidence that every string stayed the same.
   */
  const BEFORE = {
    "handedOver.call": "b3093410044e286b8da056d1a83f84ae846edadd1d790057ce6fe8576db69022",
    "handedOver.verdict": "e6a2a9c1e2b30e6d2c76db5b6125a74e6c46e925b539ace0fa718666e65d1780",
    "handedOver.ledger": "58ba446589f70c2939bbd876e46a82d3bfd141818529643133362a6e954d2446",
    "handedOver.taskVerdict": "05f2df87aedcf283bda787956fdd102ebb130d99d4e6ac829629edf8c4448885",
    "rejected.call": "9455cfbbae7cf4dc02d2fec26902aa4b7ad21b71578a1fc2767b85a9293a626f",
    "rejected.ledger": "e9e81e2e9830b59b8e326a0c83ce5d97184979b55f25d87a586dfc0dfac66763",
    "throw.call": "9455cfbbae7cf4dc02d2fec26902aa4b7ad21b71578a1fc2767b85a9293a626f",
    "throw.ledger": "d3d4ac79a42704b19867a269320f438a05baba443bbb1642603e1820e972ec96",
  } as const;

  it("a handed-over call, its not-verified verdict, its ledger and its task verdict (local hand-off)", async () => {
    expect(await plan()).toMatchObject({ ok: true });
    expect(sha(readFileSync(callFile()))).toBe(BEFORE["handedOver.call"]);
    expect(recordUnverified({ home: world.home, callNumber: 1 }, "session_deadline_passed", world.now)).toMatchObject({ ok: true });
    expect(sha(readFileSync(callFile(1, "verdict.json")))).toBe(BEFORE["handedOver.verdict"]);
    expect(sha(readFileSync(ledgerFile()))).toBe(BEFORE["handedOver.ledger"]);
    const task = verifyTask({ home: world.home, handoffDir: world.handoff });
    expect(task.ok && sha(readFileSync(task.file))).toBe(BEFORE["handedOver.taskVerdict"]);
  });

  it.each(["rejected", "throw"] as const)("a purchase that ends %s", async (outcome) => {
    world.router.purchaseOutcome = outcome;
    expect(await plan()).toMatchObject({ ok: false, signed: true });
    expect(sha(readFileSync(callFile()))).toBe(BEFORE[`${outcome}.call`]);
    expect(sha(readFileSync(ledgerFile()))).toBe(BEFORE[`${outcome}.ledger`]);
  });

  it("a verdict of each transport kind is, as JSON text, the members it always had in the order it always had them", () => {
    const expectation = { taskId: "task-1", callNumber: 1, orderId: "aa".repeat(32), paymentId: "pay-1", intentSha256: "bb".repeat(32), host: "api.example.com", path: "/v1/price", tlsMode: "proxy" as const, amounts: { upstream: "10000", routerFee: "1000", workerReward: "0" as const, asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", network: "eip155:84532" } };
    for (const kind of ["local", "witness", "requester-executor", "worker-executor"] as const) {
      const verdict = decideVerdict({ expect: expectation, earlyReason: "no_bundle", alreadyVerified: false, transport: kind });
      const before = { version: "subetha-verdict-v1", taskId: "task-1", callNumber: 1, orderId: expectation.orderId, paymentId: "pay-1", verified: false, deliverable: { present: false, referencesResponse: false }, amounts: expectation.amounts, unverifiedReason: "no_bundle", nonClaims: verdictNonClaims(kind) };
      expect(JSON.stringify(verdict), kind).toBe(JSON.stringify(before));
      // The very list object as before for a call without a payment record (nothing is rebuilt for USDC).
      expect(verdict.nonClaims, kind).toBe(verdictNonClaims(kind));
    }
    expect(verdictNonClaims("local")).toBe(NON_CLAIMS);
    expect(verdictNonClaims("witness")).toBe(WITNESS_CALL_NON_CLAIMS);
  });

  it("a witness call end to end: no payment record in call.json, on any ledger line or in the verdict; the audit is silent", async () => {
    await withGateway(world);
    expect(await plan()).toMatchObject({ ok: true });
    expect(await verify()).toMatchObject({ ok: true, verdict: { verified: true } });
    const call = readJsonFile(callFile());
    expect(Object.keys(call)).toEqual(["version", "taskId", "callNumber", "orderId", "random16Hex", "requestId", "api", "intentSha256", "quoteId", "paymentId", "tls", "amounts", "deadlines", "finalOrderSha256", "execution"]);
    expect(inboundPaymentOf(call)).toEqual({ ok: true });
    for (const text of readFileSync(ledgerFile(), "utf8").split("\n")) expect(text).not.toContain("inboundPayment");
    const verdict = readJsonFile(callFile(1, "verdict.json"));
    expect(Object.keys(verdict)).toEqual(["version", "taskId", "callNumber", "orderId", "paymentId", "verified", "router", "local", "proofCheck", "deliverable", "amounts", "unverifiedReason", "nonClaims"]);
    expect(verdict.nonClaims).toEqual([...WITNESS_CALL_NON_CLAIMS]);
    expect(purchases().map((line) => JSON.stringify(line).replace(/,"at":"[^"]*"/, ""))).toEqual(['{"type":"call_purchase","callNumber":1,"outcome":"awaiting_session"}']);
    expect(await audited()).toEqual([]);
    // The USDC payment went to the Router's one recipient, as the offer that was signed says.
    expect(String((world.router.signedOffers[0] as Json).payTo).toLowerCase()).toBe(USDC_ROUTER_RECIPIENT);
  });
});

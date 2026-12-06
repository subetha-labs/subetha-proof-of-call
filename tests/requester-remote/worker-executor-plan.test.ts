/**
 * Task WR2 of specs/worker-executor-tasks.md, planning: the fourth transport kind in `plan-call.ts` and `router.ts`,
 * through the real `WorkerExecutorTransport` (WR1) against its scripted worker and witness doubles, the lab and Router
 * doubles of this repository, and an injected clock. Nothing here opens a socket or waits on a real timer.
 *
 * Covers: the `worker` argument and the reservation's expiry (design 9; WET-8, requester side); the credential floor,
 * this kind's purchase and finalize timeouts and the early lifetime check (design 2; WET-12, timeouts); money with the
 * mode on (WET-12); the pre-signing lines of both body-privacy-dependent modes in the three states (WET-14).
 *
 * Every counter is outside the code under test: the doubles' own (`counts`, `received`, `registered`, `signedOffers`),
 * the inputs the Router double was given, the timeouts the lab double was given, and the ledger file.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readLedger, summarize } from "../../agents/requester/src/ledger.js";
import {
  callDirOf,
  DISCLOSURES,
  disclosuresFor,
  planCall,
  REQUESTER_EXECUTOR_DISCLOSURES,
  requesterExecutorDisclosures,
  resumeCall,
  WITNESS_DISCLOSURES,
  WORKER_EXECUTOR_DISCLOSURES,
  workerExecutorDisclosureLines,
  type PlanCallResult,
} from "../../agents/requester/src/plan-call.js";
import { routerFromAccess, routerFromEnv, signPersonalWithKey, type PurchaseResult, type RouterPort } from "../../agents/requester/src/router.js";
import { readExecution, type RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import { verdictNonClaims } from "../../agents/requester/src/verdict.js";
import { recordUnverifiedThenCleanUp } from "../../agents/requester/src/verify.js";
import { BODY_PRIVACY_STATE, NON_CLAIMS, WORKER_EXECUTOR_FORBIDDEN_PHRASES, WORKER_EXECUTOR_THRESHOLDS, workerExecutorDisclosures, workerExecutorNonClaims, type BodyPrivacyState } from "../../packages/protocol/src/index.js";
import { fsHooks, readJson } from "../../packages/runtime/src/fsutil.js";
import { ORIGIN, witnessDouble, workerDouble, type Clock, type WitnessDouble, type WorkerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const STATES: readonly BodyPrivacyState[] = ["demonstrated", "inconclusive", "contrary"];
const BODY: Readonly<Record<BodyPrivacyState, string>> = {
  demonstrated: "The execution protocol does not disclose the response body to SubEtha's Verifier or front.",
  inconclusive: "Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.",
  contrary: "SubEtha's Verifier or front can obtain the response body.",
};

interface Bench {
  readonly world: World;
  readonly clock: Clock;
  readonly worker: WorkerDouble;
  readonly witness: WitnessDouble;
  readonly transport: WorkerExecutorTransport;
  /** Every input the Router double's `privatePurchase` was given, in order. */
  readonly purchases: Parameters<RouterPort["privatePurchase"]>[0][];
  /** Every lab command with the timeout it was given, in order. */
  readonly labRuns: { readonly command: string; readonly timeoutMs: number }[];
  /** Log lines and signing moments, in the order they happened. */
  readonly events: string[];
  /** How long the next `payer-finalize-order` takes (ms of the injected clock); the double fails it past its timeout. */
  finalizeTakesMs: number;
  /** The Router's floor in the quote (`private.policy.minCredentialLifetimeMs`); `undefined` leaves the member out. */
  floor: unknown;
  plan(options?: { readonly workerSeq?: number; readonly target?: typeof TARGET }): Promise<PlanCallResult>;
  ledgerTypes(): string[];
}

let benches: World[] = [];

/** A requester home with a mandate, the doubles, and the real transport of this mode over them. */
function newBench(options: { readonly reservationMs?: number } = {}): Bench {
  const world = newWorld();
  benches.push(world);
  const clock: Clock = {
    get ms() {
      return world.clock;
    },
    set ms(value: number) {
      world.clock = value;
    },
    now: world.now,
  };
  const worker = workerDouble(clock, { taskId: "task-1", ...(options.reservationMs === undefined ? {} : { reservationMs: options.reservationMs }) });
  const witness = witnessDouble(clock, world.payer);
  const transport = new WorkerExecutorTransport({
    port: worker.port,
    witness: witness.access,
    workerAddress: worker.address,
    payerAddress: world.payer,
    signText: async (text) => {
      world.signedTexts.push(text);
      return signPersonalWithKey(world.fundingKey, text);
    },
    home: world.home,
    now: world.now,
    sleep: world.sleep,
    lockWaitMs: 0,
  });
  const bench: Bench = {
    world,
    clock,
    worker,
    witness,
    transport,
    purchases: [],
    labRuns: [],
    events: [],
    finalizeTakesMs: 0,
    floor: 40_000,
    plan: (planOptions = {}) =>
      planCall(
        { router: world.router, lab: world.lab, transport, now: world.now, log: (line) => bench.events.push(line) },
        { home: world.home, handoffDir: world.handoff, target: planOptions.target ?? TARGET, trust: "lab-fixture-ca", workerSeq: planOptions.workerSeq ?? 1 },
      ),
    ledgerTypes: () => ledgerTypes(world),
  };
  instrument(bench);
  return bench;
}

/** Wraps the Router and lab doubles of a world so that what they were GIVEN is recorded outside the code under test. */
function instrument(bench: Pick<Bench, "world" | "purchases" | "labRuns" | "events" | "finalizeTakesMs" | "floor">): void {
  const world = bench.world;
  world.router.tamperQuote = (quote) => {
    if (bench.floor !== undefined) quote["private"]["policy"]["minCredentialLifetimeMs"] = bench.floor;
  };
  const purchase = world.router.privatePurchase.bind(world.router);
  world.router.privatePurchase = async (input) => {
    bench.purchases.push(input);
    return purchase(input);
  };
  const sign = world.router.signInbound.bind(world.router);
  world.router.signInbound = async (offer) => {
    bench.events.push(`SIGN ledger=${ledgerTypes(world).join(",")}`);
    return sign(offer);
  };
  const run = world.lab.run.bind(world.lab);
  world.lab.run = async (args, timeoutMs, logFile) => {
    bench.labRuns.push({ command: args[0]!, timeoutMs });
    if (args[0] === "payer-finalize-order") {
      world.clock += bench.finalizeTakesMs;
      // As the real runner: a command that outlives its timeout is stopped and reports no exit code.
      if (bench.finalizeTakesMs > timeoutMs) return { code: null };
    }
    return run(args, timeoutMs, logFile);
  };
}

function ledgerTypes(world: World): string[] {
  return readLedger(path.join(world.home, "ledger.jsonl")).map((line) => (line.type === "call_purchase" ? `call_purchase:${line.outcome}` : line.type === "call_execution" ? `call_execution:${line.outcome}` : line.type === "call_refused" ? `call_refused:${line.reason}` : line.type));
}

/** A transport of another kind that only counts what `plan-call` asks of it. */
function stubTransport(kind: "witness" | "requester-executor"): { readonly transport: RequesterTransport; readonly reserveInputs: unknown[]; readonly starts: unknown[] } {
  const reserveInputs: unknown[] = [];
  const starts: unknown[] = [];
  const transport: RequesterTransport = {
    kind,
    witnessOrigin: ORIGIN,
    reserve: async (input) => {
      reserveInputs.push(input);
      return { ok: true };
    },
    start: async (call) => {
      starts.push(call.callNumber);
      return { outcome: "started" };
    },
    collect: async () => ({ earlyReason: "no_bundle" }),
  };
  return { transport, reserveInputs, starts };
}

class Crash extends Error {}
const realWrite = fsHooks.write.bind(fsHooks);
/** The durable write that contains `marker` completes, and the process stops right after it. */
function crashAfterWrite(marker: string): void {
  let fired = false;
  vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
    const written = realWrite(fd, bytes, offset, length);
    if (!fired && Buffer.from(bytes).includes(marker)) {
      fired = true;
      throw new Crash(marker);
    }
    return written;
  });
}

beforeEach(() => {
  benches = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const world of benches) await world.cleanup();
});

describe("a call planned in worker-executor mode (design 9)", () => {
  it("reserves with the seq, keeps the reservation's expiry, discloses 11.1 before signing, and hands over once", async () => {
    const bench = newBench();
    const t0 = bench.clock.now();
    const planned = await bench.plan({ workerSeq: 1 });
    expect(planned).toMatchObject({ ok: true, callNumber: 1, execution: "started" });

    // The worker was asked for exactly one reservation, for the seq the hire gave, and consumed it once.
    expect(bench.worker.counts).toMatchObject({ reserve: 1, execute: 1 });
    expect(bench.worker.admitted).toBe(1);
    expect(bench.worker.received[0]).toMatchObject({ seq: 1 });
    // One registration, no attach and no witness execution by this requester.
    expect(bench.witness.counts).toMatchObject({ describes: 1, registers: 1, attaches: 0, executions: 0 });
    // One quote, one signature, one purchase.
    expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });

    // slot.json: the reservation id as before, and its expiry beside it.
    const slot = readJson(path.join(callDirOf(bench.world.home, 1), "slot.json")) as { slotId: string; expiresAtMs: number };
    expect(slot).toEqual({ slotId: bench.worker.received[0]!.reservationId, expiresAtMs: t0 + 120_000 });

    // This kind's own timeouts were what the Router port and the lab were given.
    expect(bench.purchases).toHaveLength(1);
    expect(bench.purchases[0]!.executeTimeoutMs).toBe(30_000);
    expect(bench.labRuns).toEqual([
      { command: "payer-keygen", timeoutMs: 60_000 },
      { command: "payer-finalize-order", timeoutMs: 10_000 },
    ]);

    // The seven lines of 11.1, each logged before the funding key signed; the ledger had reserved by then.
    const signAt = bench.events.findIndex((line) => line.startsWith("SIGN "));
    const disclosed = bench.events.map((line, index) => ({ line, index })).filter((entry) => entry.line.startsWith("requester: disclosure: "));
    expect(disclosed.map((entry) => entry.line.slice("requester: disclosure: ".length))).toEqual([DISCLOSURES[0], DISCLOSURES[1], ...workerExecutorDisclosures()]);
    expect(disclosed).toHaveLength(7);
    expect(disclosed.every((entry) => entry.index < signAt)).toBe(true);
    expect(bench.events[signAt]).toBe("SIGN ledger=call_reserved");
    expect(bench.ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase:awaiting_session", "call_execution:requested", "call_execution:started"]);

    // The record is the transport's own; plan-call wrote its request and nothing over it.
    expect(readExecution(callDirOf(bench.world.home, 1))).toMatchObject({ transport: "worker-executor", witnessOrigin: ORIGIN, handover: { lastState: "admitted" }, grantRegistration: { lastState: "registered" } });
    // The call record names the mode it was planned in, and the witness of its transport.
    expect((readJson(path.join(callDirOf(bench.world.home, 1), "call.json")) as { planned?: unknown }).planned).toEqual({ transport: "worker-executor", witnessOrigin: ORIGIN });
    // The funding key signed exactly one text beside the payment: the grant.
    expect(bench.world.signedTexts).toHaveLength(1);
    expect(bench.world.signedTexts[0]!.startsWith("SubEtha witness - execution grant v1\n")).toBe(true);
  });

  it("without a seq the transport refuses before any quote, and nothing is asked of the witness or the worker", async () => {
    const bench = newBench();
    const planned = await planCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    expect(planned).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:worker_seq_missing", signed: false });
    expect(bench.world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(bench.witness.counts.asked).toBe(0);
    expect(bench.worker.counts.asked).toBe(0);
  });
});

describe("the three existing kinds are not given this mode's checks, timeouts or arguments", () => {
  for (const kind of ["local", "witness", "requester-executor"] as const) {
    for (const floor of [34_999, undefined] as const) {
      it(`${kind}: a quote with floor ${String(floor)} is bought with the shared timeouts and no worker argument`, async () => {
        const world = newWorld();
        benches.push(world);
        const seen = { world, purchases: [] as Parameters<RouterPort["privatePurchase"]>[0][], labRuns: [] as { command: string; timeoutMs: number }[], events: [] as string[], finalizeTakesMs: 10_001, floor: floor as unknown };
        instrument(seen);
        const stub = kind === "local" ? undefined : stubTransport(kind);
        const planned = await planCall({ router: world.router, lab: world.lab, now: world.now, log: (line) => seen.events.push(line), ...(stub === undefined ? {} : { transport: stub.transport }) }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
        // No credential-floor check: the same quote that this mode refuses is bought here.
        expect(planned).toMatchObject({ ok: true, callNumber: 1 });
        expect(world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
        // The purchase input has no timeout member at all: the port's default (180,000) applies.
        expect(seen.purchases).toHaveLength(1);
        expect(Object.keys(seen.purchases[0]!).sort()).toEqual(["credential", "quote", "requestId"]);
        // A finalize of 10,001 ms — over this mode's limit — succeeds under the shared 60,000.
        expect(seen.labRuns).toEqual([
          { command: "payer-keygen", timeoutMs: 60_000 },
          { command: "payer-finalize-order", timeoutMs: 60_000 },
        ]);
        if (stub !== undefined) {
          expect(stub.reserveInputs).toHaveLength(1);
          expect(Object.keys(stub.reserveInputs[0] as object).sort()).toEqual(["profileId", "requestId"]);
          expect(stub.starts).toEqual([1]);
        }
        // The disclosure lines of the kind, unchanged in number.
        const disclosed = seen.events.filter((line) => line.startsWith("requester: disclosure: ")).map((line) => line.slice("requester: disclosure: ".length));
        expect(disclosed).toEqual([...(kind === "local" ? DISCLOSURES : kind === "witness" ? WITNESS_DISCLOSURES : REQUESTER_EXECUTOR_DISCLOSURES)]);
        // slot.json is written only for a slot id, as before.
        expect(existsSync(path.join(callDirOf(world.home, 1), "slot.json"))).toBe(false);
        // The call record has exactly the members it had before this mode existed: no planned-mode member.
        expect(Object.keys(readJson(path.join(callDirOf(world.home, 1), "call.json")) as object).sort()).toEqual(["amounts", "api", "callNumber", "deadlines", "execution", "finalOrderSha256", "intentSha256", "orderId", "paymentId", "quoteId", "random16Hex", "requestId", "taskId", "tls", "version"]);

        // A verdict of this kind has no attribution member, its ledger line no `attributed`, its list no new line.
        const recorded = await recordUnverifiedThenCleanUp(stub?.transport, { home: world.home, callNumber: 1 }, "ended_for_the_test", world.now);
        if (!recorded.ok) throw new Error(recorded.reason);
        expect(Object.keys(recorded.verdict).sort()).toEqual(["amounts", "callNumber", "deliverable", "nonClaims", "orderId", "paymentId", "taskId", "unverifiedReason", "verified", "version"]);
        expect(recorded.verdict.nonClaims).toBe(verdictNonClaims(kind));
        expect(recorded.verdict.nonClaims).toHaveLength(kind === "local" ? NON_CLAIMS.length : kind === "witness" ? NON_CLAIMS.length + 4 : NON_CLAIMS.length + 5);
        const line = readLedger(path.join(world.home, "ledger.jsonl")).find((entry) => entry.type === "call_verdict")!;
        expect(Object.keys(line).sort()).toEqual(["at", "callNumber", "orderId", "type", "unverifiedReason", "verified"]);
      });
    }
  }

  it("a reservation without an end is never checked for one: a transport that returns only a slot id is bought as before", async () => {
    const world = newWorld();
    benches.push(world);
    const stub = stubTransport("witness");
    stub.transport.reserve = async () => ({ ok: true, slotId: "slot-0000000000000001" });
    const planned = await planCall({ router: world.router, lab: world.lab, now: world.now, transport: stub.transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    expect(planned.ok).toBe(true);
    expect(readJson(path.join(callDirOf(world.home, 1), "slot.json"))).toEqual({ slotId: "slot-0000000000000001" });
  });
});

describe("the credential floor (design 2 and 9, revision 6): this kind only, after the quote check, before signing", () => {
  const refused = async (floor: unknown): Promise<void> => {
    const bench = newBench();
    bench.floor = floor;
    const planned = await bench.plan();
    expect(planned).toEqual({ ok: false, stage: "policy", reason: "credential_floor_too_low", signed: false });
    // Nothing signed, nothing bought, nothing reserved in the ledger, nothing left on disk, nothing handed over.
    expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(bench.world.router.signedOffers).toEqual([]);
    expect(bench.ledgerTypes()).toEqual(["call_refused:credential_floor_too_low"]);
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl")))).toMatchObject({ consumed: 0n, calls: 0 });
    expect(existsSync(callDirOf(bench.world.home, 1))).toBe(false);
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.counts.execute).toBe(0);
    expect(bench.world.signedTexts).toEqual([]);
    // No disclosure was logged for a call that is not going to be signed.
    expect(bench.events.filter((line) => line.startsWith("requester: disclosure: "))).toEqual([]);
  };
  it("34,999 is refused", () => refused(34_999));
  it("a quote without the member is refused", () => refused(undefined));
  it("a floor that is not a number is refused", () => refused("40000"));
  it("a floor that is not finite is refused", () => refused(null));

  it("35,000 passes (the published minimum itself)", async () => {
    expect(WORKER_EXECUTOR_THRESHOLDS.minIssuedCredentialLifetimeMs).toBe(35_000);
    const bench = newBench();
    bench.floor = 35_000;
    expect(await bench.plan()).toMatchObject({ ok: true });
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
  });
});

describe("the reservation must still be usable when R signs (design 9; WET-8, requester side)", () => {
  it("a reservation with 59,999 ms left is refused before signing; nothing is reserved in the ledger", async () => {
    const bench = newBench({ reservationMs: 59_999 });
    const planned = await bench.plan();
    expect(planned).toEqual({ ok: false, stage: "capacity", reason: "execution_capacity:reservation_expiring", signed: false });
    expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(bench.ledgerTypes()).toEqual(["call_refused:execution_capacity:reservation_expiring"]);
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl"))).consumed).toBe(0n);
    expect(existsSync(callDirOf(bench.world.home, 1))).toBe(false);
    // The worker granted a reservation and received nothing else: it is left to expire.
    expect(bench.worker.counts).toMatchObject({ reserve: 1, execute: 0 });
    expect(bench.witness.counts.registers).toBe(0);
  });

  it("exactly 60,000 ms left passes", async () => {
    expect(WORKER_EXECUTOR_THRESHOLDS.minReservationRemainingMs).toBe(60_000);
    const bench = newBench({ reservationMs: 60_000 });
    expect(await bench.plan()).toMatchObject({ ok: true });
    expect(bench.worker.admitted).toBe(1);
  });

  it("a delayed quote that leaves less than the minimum is refused before signing", async () => {
    const bench = newBench();
    const quote = bench.world.router.privateQuote.bind(bench.world.router);
    bench.world.router.privateQuote = async (input) => {
      // The request was 60,001 ms on its way: of the 120,000 ms reservation 59,999 remain.
      bench.world.clock += 60_001;
      return quote(input);
    };
    const planned = await bench.plan();
    expect(planned).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:reservation_expiring", signed: false });
    expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(bench.worker.counts.execute).toBe(0);
  });
});

describe("this kind's timeouts and the early lifetime check (design 2, the boundary case; WET-12)", () => {
  /** The purchase answers `afterMs` later, with the deadlines `deadlines(now at delivery)` gives. */
  function slowPurchase(bench: Bench, afterMs: number, deadlines: (now: number) => { credentialExpiresAt: number; sessionBy: number }): void {
    const purchase = bench.world.router.privatePurchase.bind(bench.world.router);
    bench.world.router.privatePurchase = async (input) => {
      const result = await purchase(input);
      bench.world.clock += afterMs;
      if (result.outcome !== "awaiting_session" || !("handover" in result)) return result;
      return { outcome: "awaiting_session", handover: { ...result.handover, deadlines: deadlines(bench.world.clock) } } satisfies PurchaseResult;
    };
  }

  it("(i) a purchase answering after 29.9 s, then a finalize of 9.9 s, with a long-lived credential: the hand-over reaches the worker while its reservation is live", async () => {
    const bench = newBench();
    const t0 = bench.clock.now();
    slowPurchase(bench, 29_900, (now) => ({ credentialExpiresAt: now + 600_000, sessionBy: now + 180_000 }));
    bench.finalizeTakesMs = 9_900;
    let leftAtAdmission: number | undefined;
    bench.worker.hooks.execute = () => {
      // What is left of the reservation (granted at t0 for 120,000 ms) when the hand-over arrives at the worker.
      leftAtAdmission = t0 + 120_000 - bench.clock.now();
    };
    const planned = await bench.plan();
    expect(planned).toMatchObject({ ok: true, execution: "started" });
    expect(bench.worker.admitted).toBe(1);
    // 120,000 - 29,900 - 9,900: the path used 39,800 ms of the reservation and more than 16 s of it remained.
    expect(leftAtAdmission).toBe(80_200);
    expect(bench.world.router.counts.purchase).toBe(1);
  });

  it("(ii) an answer that arrives with 10 s of credential left: R stops before finalize; paid, not verified, nothing registered or handed over", async () => {
    const bench = newBench();
    slowPurchase(bench, 29_900, (now) => ({ credentialExpiresAt: now + 10_000, sessionBy: now + 180_000 }));
    const planned = await bench.plan();
    expect(planned).toEqual({ ok: false, stage: "finalize", reason: "credential_lifetime_too_short", signed: true, callNumber: 1, paymentId: "pay-1" });
    // Nothing was finalized: the lab was never asked, and no order exists.
    expect(bench.labRuns.map((run) => run.command)).toEqual(["payer-keygen"]);
    expect(existsSync(path.join(callDirOf(bench.world.home, 1), "order_final.json"))).toBe(false);
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.counts.execute).toBe(0);
    expect(bench.world.signedTexts).toEqual([]);
    // Paid once: the reservation stays consumed, the stop is on the ledger.
    expect(bench.ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase:awaiting_session", "call_purchase:not_finalized"]);
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl"))).consumed).toBe(11_000n);

    // A resume never finalizes it either, whatever the clock says, and never buys again.
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "ended", reason: "credential_lifetime_too_short", recordVerdict: true });
    expect(bench.labRuns.map((run) => run.command)).toEqual(["payer-keygen"]);
    expect(bench.world.router.counts.purchase).toBe(1);

    // The verdict such a call gets is this mode's: not verified, never attributed, the mode's non-claims.
    const recorded = await recordUnverifiedThenCleanUp(bench.transport, { home: bench.world.home, callNumber: 1 }, "credential_lifetime_too_short", bench.world.now);
    expect(recorded.ok && recorded.verdict).toMatchObject({ verified: false, unverifiedReason: "credential_lifetime_too_short", attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" } });
    if (recorded.ok) expect(recorded.verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
  });

  it("the boundary of the early check is T_register: 32,000 ms left goes on, 31,999 stops", async () => {
    expect(WORKER_EXECUTOR_THRESHOLDS.tRegisterMs).toBe(32_000);
    const on = newBench();
    slowPurchase(on, 0, (now) => ({ credentialExpiresAt: now + 32_000, sessionBy: now + 180_000 }));
    expect(await on.plan()).toMatchObject({ ok: true });
    expect(on.labRuns.map((run) => run.command)).toContain("payer-finalize-order");

    const off = newBench();
    slowPurchase(off, 0, (now) => ({ credentialExpiresAt: now + 31_999, sessionBy: now + 180_000 }));
    expect(await off.plan()).toMatchObject({ ok: false, stage: "finalize", reason: "credential_lifetime_too_short", signed: true });
    expect(off.labRuns.map((run) => run.command)).not.toContain("payer-finalize-order");

    // The session window counts as the credential does.
    const session = newBench();
    slowPurchase(session, 0, (now) => ({ credentialExpiresAt: now + 600_000, sessionBy: now + 31_999 }));
    expect(await session.plan()).toMatchObject({ ok: false, stage: "finalize", reason: "credential_lifetime_too_short" });
  });

  it("(iii) a purchase the port gives up on is `unknown`: possibly paid, nothing finalized, never repeated", async () => {
    const bench = newBench();
    // What the Router client answers when its own timer (the 30,000 ms it was given) ends the request.
    bench.world.router.privatePurchase = async (input) => {
      bench.purchases.push(input);
      bench.world.router.counts.purchase += 1;
      bench.world.clock += 30_100;
      return { outcome: "unknown", reason: "transport_uncertain" };
    };
    const planned = await bench.plan();
    expect(planned).toMatchObject({ ok: false, stage: "purchase", reason: "unknown:transport_uncertain", signed: true, callNumber: 1 });
    expect(bench.purchases[0]!.executeTimeoutMs).toBe(30_000);
    expect(bench.labRuns.map((run) => run.command)).toEqual(["payer-keygen"]);
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "ended", reason: "purchase_unknown", recordVerdict: false });
    expect(bench.world.router.counts.purchase).toBe(1);
    expect(bench.world.router.counts.sign).toBe(1);
    expect(bench.witness.counts.registers).toBe(0);
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl"))).consumed).toBe(11_000n);
  });

  it("a finalize over 10 s is paid and not verified; nothing is registered or handed over, and a resume does not finalize again", async () => {
    const bench = newBench();
    bench.finalizeTakesMs = 10_001;
    const planned = await bench.plan();
    expect(planned).toMatchObject({ ok: false, stage: "finalize", reason: "payer_finalize_order_failed", signed: true });
    expect(bench.labRuns.at(-1)).toEqual({ command: "payer-finalize-order", timeoutMs: 10_000 });
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.counts.execute).toBe(0);
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "ended", reason: "payer_finalize_order_failed", recordVerdict: true });
    expect(bench.labRuns.filter((run) => run.command === "payer-finalize-order")).toHaveLength(1);
    expect(bench.world.router.counts.purchase).toBe(1);
  });

  it("R stops between the purchase answer and finalize: a resume in time finalizes with this kind's timeout and hands over once", async () => {
    const bench = newBench();
    crashAfterWrite('"outcome":"awaiting_session"');
    await expect(bench.plan()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    expect(bench.labRuns.map((run) => run.command)).toEqual(["payer-keygen"]);
    bench.world.clock += 5_000;
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "verify", execution: "started" });
    expect(bench.labRuns.at(-1)).toEqual({ command: "payer-finalize-order", timeoutMs: 10_000 });
    // One purchase, one grant, one registration, one hand-over: nothing was repeated.
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    expect(bench.world.signedTexts).toHaveLength(1);
    expect(bench.witness.counts.registers).toBe(1);
    expect(bench.worker.admitted).toBe(1);
  });

  it("R stops between the purchase answer and finalize: a resume that is too late finalizes nothing and records the stop", async () => {
    const bench = newBench();
    crashAfterWrite('"outcome":"awaiting_session"');
    await expect(bench.plan()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    // The credential lasted 40,000 ms; 8,001 ms later less than 32,000 remain.
    bench.world.clock += 8_001;
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toEqual({ action: "ended", reason: "credential_lifetime_too_short", recordVerdict: true });
    expect(bench.labRuns.map((run) => run.command)).toEqual(["payer-keygen"]);
    expect(bench.ledgerTypes()).toEqual(["call_reserved", "call_signed", "call_purchase:awaiting_session", "call_purchase:not_finalized"]);
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.counts.execute).toBe(0);
    expect(bench.world.router.counts.purchase).toBe(1);
  });
});

describe("the purchase timeout in the Router port (router.ts): a second client with the same access, this call only", () => {
  /** The body the Router double answers a quote request with: a quote the vendored client reads and can purchase. */
  const issuedQuote = (n: number): Record<string, unknown> => ({
    quoteId: `quote-${n}`,
    paymentId: `pay-${n}`,
    routeId: "priv-a-x402-get",
    resource: { url: "http://127.0.0.1:9/v1/private/purchases", method: "POST" },
    source: { offer: { amount: "11000" } },
    destination: {},
    pricing: { total: "11000" },
    disclosures: {},
    private: { intentSha256: "aa".repeat(32), orderId: `order-${n}`, payerPk: {}, target: {}, method: "GET", framing: "phase5-get-public-v1", body: {}, outbound: { amount: "10000" }, inbound: {}, policy: {}, limits: {}, disclosures: {} },
    approval: { required: true, boundTo: `quote-${n}`, deadlineMs: 1 },
    ownerKey: "owner-key",
  });
  /** A stand-in Router checkout: its client records the options it is made with, issues `quote-<n>` and counts the purchases that reach it. */
  function standInCheckout(): string {
    const checkout = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-wr2-checkout-"));
    mkdirSync(path.join(checkout, "src/client"), { recursive: true });
    mkdirSync(path.join(checkout, "tools"), { recursive: true });
    writeFileSync(
      path.join(checkout, "src/client/index.ts"),
      "export function createRouterClient(options) {\n  const seen = globalThis.__wr2Checkout;\n  const index = seen.clients.length;\n  seen.clients.push({ options, purchases: 0 });\n  return {\n    privateQuote: async () => { seen.quotes += 1; const id = 'quote-' + seen.quotes; return { ok: true, quote: { quoteId: id, paymentId: 'pay-' + seen.quotes, routeId: 'r', resource: { url: 'u', method: 'POST' }, source: { offer: {} }, destination: {}, pricing: { total: '11000' }, disclosures: {}, private: {}, approval: { required: true, boundTo: id, deadlineMs: 1 }, ownerKey: 'k' } }; },\n    privatePurchase: async () => { seen.clients[index].purchases += 1; return { outcome: 'rejected', error: 'stand_in' }; },\n  };\n}\n",
    );
    writeFileSync(path.join(checkout, "tools/x402-payer.ts"), "export function createX402Payer() { return {}; }\n");
    writeFileSync(path.join(checkout, "tools/private-payer.ts"), "export function envelopeBytesOf() { return Buffer.alloc(0); }\n");
    return checkout;
  }
  interface CheckoutSeen {
    quotes: number;
    readonly clients: { options: Record<string, unknown>; purchases: number }[];
  }
  const checkoutSeen = (): CheckoutSeen => {
    const seen: CheckoutSeen = { quotes: 0, clients: [] };
    (globalThis as { __wr2Checkout?: unknown }).__wr2Checkout = seen;
    return seen;
  };
  const CHECKOUT_ENV = { SUBETHA_ROUTER_URL: "http://127.0.0.1:9", SUBETHA_ROUTER_PRINCIPAL: "principal-1", SUBETHA_ROUTER_TOKEN: "token-1" };

  interface Seen {
    readonly armedMs: number[];
    readonly abort: (() => void)[];
    readonly requests: { readonly url: string; readonly principal: string | undefined; readonly authorization: string | undefined }[];
  }
  /** Replaces the timer source and the network of the vendored client: nothing is sent and nothing waits. */
  function observe(): Seen {
    const seen: Seen = { armedMs: [], abort: [], requests: [] };
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const controller = new AbortController();
      seen.armedMs.push(ms);
      seen.abort.push(() => controller.abort());
      return controller.signal;
    });
    let quotes = 0;
    vi.stubGlobal("fetch", (url: URL | string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
      // A quote request is answered at once; a purchase is recorded and never answered.
      if (String(url).endsWith("/v1/private/quotes")) return Promise.resolve(new Response(JSON.stringify(issuedQuote((quotes += 1))), { status: 200, headers: { "content-type": "application/json" } }));
      seen.requests.push({ url: String(url), principal: init.headers["x-router-principal"], authorization: init.headers["authorization"] });
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    return seen;
  }

  it("with the member: the request is armed with 30,000 ms and ends `unknown`; without it: the shared 180,000 ms", async () => {
    const seen = observe();
    const router = routerFromAccess({ baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1" }, () => undefined);
    const quoted = await router.privateQuote({ profileId: "priv-a-x402-get", requestId: "request-1", intentB64: "e30=" });
    if (!quoted.ok) throw new Error(quoted.error);
    const quote = quoted.quote;
    // Only the purchases' timers are looked at below.
    seen.armedMs.length = 0;
    seen.abort.length = 0;

    const timed = router.privatePurchase({ quote, requestId: "request-1", credential: "credential-1", executeTimeoutMs: 30_000 });
    await Promise.resolve();
    expect(seen.armedMs).toEqual([30_000]);
    seen.abort[0]!();
    expect(await timed).toMatchObject({ outcome: "unknown", reason: "transport_uncertain" });

    const shared = router.privatePurchase({ quote, requestId: "request-1", credential: "credential-1" });
    await Promise.resolve();
    expect(seen.armedMs).toEqual([30_000, 180_000]);
    seen.abort[1]!();
    expect(await shared).toMatchObject({ outcome: "unknown", reason: "transport_uncertain" });

    // Each purchase was sent once, to the same place, with the same access.
    expect(seen.requests).toEqual([
      { url: "http://127.0.0.1:9/v1/private/purchases", principal: "principal-1", authorization: "Bearer token-1" },
      { url: "http://127.0.0.1:9/v1/private/purchases", principal: "principal-1", authorization: "Bearer token-1" },
    ]);
  });

  it("the quote's binding is kept on the timed path: a quote changed since it was issued, or another request id, is refused before any purchase request", async () => {
    // The Router answers the quote request with this quote; every other request is recorded and never answered.
    const issued = {
      quoteId: "quote-7",
      paymentId: "pay-7",
      routeId: "priv-a-x402-get",
      resource: { url: "http://127.0.0.1:9/v1/private/purchases", method: "POST" },
      source: { offer: { amount: "11000" } },
      destination: {},
      pricing: { total: "11000" },
      disclosures: {},
      private: { intentSha256: "aa".repeat(32), orderId: "order-7", payerPk: {}, target: {}, method: "GET", framing: "phase5-get-public-v1", body: {}, outbound: { amount: "10000" }, inbound: {}, policy: {}, limits: {}, disclosures: {} },
      approval: { required: true, boundTo: "quote-7", deadlineMs: 1 },
      ownerKey: "owner-key",
    };
    const purchaseRequests: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      if (String(url).endsWith("/v1/private/quotes")) return new Response(JSON.stringify(issued), { status: 200, headers: { "content-type": "application/json" } });
      purchaseRequests.push(String(url));
      throw new Error("no answer");
    });
    const router = routerFromAccess({ baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1" }, () => undefined);
    const quoted = await router.privateQuote({ profileId: "priv-a-x402-get", requestId: "request-7", intentB64: "e30=" });
    if (!quoted.ok) throw new Error(quoted.error);

    // The price raised after the quote was issued.
    const changed = { ...quoted.quote, pricing: { total: "99000" } };
    expect(await router.privatePurchase({ quote: changed, requestId: "request-7", credential: "credential-7", executeTimeoutMs: 30_000 })).toEqual({ outcome: "resource_mismatch", reason: "quote_binding_changed" });
    // The offer R is asked to sign replaced.
    const otherOffer = { ...quoted.quote, source: { offer: { amount: "99000" } } };
    expect(await router.privatePurchase({ quote: otherOffer, requestId: "request-7", credential: "credential-7", executeTimeoutMs: 30_000 })).toEqual({ outcome: "resource_mismatch", reason: "quote_binding_changed" });
    // The unchanged quote under another request id.
    expect(await router.privatePurchase({ quote: quoted.quote, requestId: "request-8", credential: "credential-7", executeTimeoutMs: 30_000 })).toEqual({ outcome: "resource_mismatch", reason: "request_id_changed" });
    // None of the three reached the Router.
    expect(purchaseRequests).toEqual([]);

    // The ordinary path refuses the same two cases, by the issuing client's own check — also without a request.
    expect(await router.privatePurchase({ quote: changed, requestId: "request-7", credential: "credential-7" })).toMatchObject({ outcome: "resource_mismatch", reason: "quote_binding_changed" });
    expect(await router.privatePurchase({ quote: quoted.quote, requestId: "request-8", credential: "credential-7" })).toMatchObject({ outcome: "resource_mismatch", reason: "request_id_changed" });
    expect(purchaseRequests).toEqual([]);

    // The quote as issued, with its own request id, is sent — once — on the timed path.
    expect(await router.privatePurchase({ quote: quoted.quote, requestId: "request-7", credential: "credential-7", executeTimeoutMs: 30_000 })).toMatchObject({ outcome: "unknown", reason: "transport_uncertain" });
    expect(purchaseRequests).toEqual(["http://127.0.0.1:9/v1/private/purchases"]);
  });

  it("a quote the port has no snapshot of — never issued by it, or issued more than 1,024 quotes ago — is refused on the timed path before anything is sent", async () => {
    const seen = observe();
    const router = routerFromAccess({ baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1" }, () => undefined);
    const timedPurchase = (quote: Parameters<RouterPort["privatePurchase"]>[0]["quote"], requestId: string) => router.privatePurchase({ quote, requestId, credential: "credential-1", executeTimeoutMs: 30_000 });
    const NOT_ISSUED = { outcome: "resource_mismatch", reason: "quote_not_issued_by_client" };

    // Never issued by this port.
    expect(await timedPurchase(issuedQuote(5_000) as unknown as Parameters<RouterPort["privatePurchase"]>[0]["quote"], "request-x")).toEqual(NOT_ISSUED);

    // 1,025 quotes issued: the first one's snapshot is the one that was dropped.
    const quotes: Parameters<RouterPort["privatePurchase"]>[0]["quote"][] = [];
    for (let n = 1; n <= 1_025; n += 1) {
      const quoted = await router.privateQuote({ profileId: "priv-a-x402-get", requestId: `request-${n}`, intentB64: "e30=" });
      if (!quoted.ok) throw new Error(quoted.error);
      quotes.push(quoted.quote);
    }
    expect(quotes[0]!.quoteId).toBe("quote-1");
    // The dropped quote, unchanged and changed: neither is sent.
    expect(await timedPurchase(quotes[0]!, "request-1")).toEqual(NOT_ISSUED);
    expect(await timedPurchase({ ...quotes[0]!, pricing: { total: "99000" } }, "request-1")).toEqual(NOT_ISSUED);
    // The second quote's snapshot is still there and still checked.
    expect(await timedPurchase({ ...quotes[1]!, pricing: { total: "99000" } }, "request-2")).toEqual({ outcome: "resource_mismatch", reason: "quote_binding_changed" });
    expect(seen.requests).toEqual([]);
    // ... and the second quote as issued is sent, once.
    const sent = timedPurchase(quotes[1]!, "request-2");
    await Promise.resolve();
    expect(seen.requests).toHaveLength(1);
    seen.abort.at(-1)!();
    expect(await sent).toMatchObject({ outcome: "unknown", reason: "transport_uncertain" });
  });

  it("the Router-checkout factory keeps the same binding on its timed path, also for a quote it has no snapshot of", async () => {
    const checkout = standInCheckout();
    const seen = checkoutSeen();
    try {
      const built = await routerFromEnv({ SUBETHA_ROUTER_DIR: checkout, ...CHECKOUT_ENV });
      if (!built.ok) throw new Error(built.reason);
      const timedPurchase = (quote: Parameters<RouterPort["privatePurchase"]>[0]["quote"], requestId: string) => built.router.privatePurchase({ quote, requestId, credential: "c", executeTimeoutMs: 30_000 });
      const purchases = (): number => seen.clients.reduce((sum, client) => sum + client.purchases, 0);
      const quotes: Parameters<RouterPort["privatePurchase"]>[0]["quote"][] = [];
      for (let n = 1; n <= 1_025; n += 1) {
        const quoted = await built.router.privateQuote({ profileId: "r", requestId: `request-${n}`, intentB64: "e30=" });
        if (!quoted.ok) throw new Error(quoted.error);
        quotes.push(quoted.quote);
      }
      // Changed since it was issued; another request id; dropped (the first of 1,025); never issued.
      expect(await timedPurchase({ ...quotes[1]!, pricing: { total: "99000" } }, "request-2")).toEqual({ outcome: "resource_mismatch", reason: "quote_binding_changed" });
      expect(await timedPurchase(quotes[1]!, "request-3")).toEqual({ outcome: "resource_mismatch", reason: "request_id_changed" });
      expect(await timedPurchase(quotes[0]!, "request-1")).toEqual({ outcome: "resource_mismatch", reason: "quote_not_issued_by_client" });
      expect(await timedPurchase({ ...quotes[1]!, quoteId: "quote-5000" }, "request-2")).toEqual({ outcome: "resource_mismatch", reason: "quote_not_issued_by_client" });
      expect(purchases()).toBe(0);
      // As issued, with its own request id: sent once.
      await timedPurchase(quotes[1]!, "request-2");
      expect(purchases()).toBe(1);
    } finally {
      delete (globalThis as { __wr2Checkout?: unknown }).__wr2Checkout;
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("the Router-checkout factory builds its second client with the same options and the timeout, on first use only", async () => {
    const checkout = standInCheckout();
    const seen = checkoutSeen();
    try {
      const built = await routerFromEnv({ SUBETHA_ROUTER_DIR: checkout, ...CHECKOUT_ENV });
      if (!built.ok) throw new Error(built.reason);
      expect(seen.clients.map((entry) => entry.options)).toEqual([{ baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1", allowUnissuedQuotes: true }]);
      const quoted = await built.router.privateQuote({ profileId: "r", requestId: "request-1", intentB64: "e30=" });
      if (!quoted.ok) throw new Error(quoted.error);
      const quote = quoted.quote;

      await built.router.privatePurchase({ quote, requestId: "request-1", credential: "credential-1" });
      expect(seen.clients.map((entry) => entry.purchases)).toEqual([1]);

      await built.router.privatePurchase({ quote, requestId: "request-1", credential: "credential-1", executeTimeoutMs: 30_000 });
      await built.router.privatePurchase({ quote, requestId: "request-1", credential: "credential-1", executeTimeoutMs: 30_000 });
      expect(seen.clients.map((entry) => entry.options)).toEqual([
        { baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1", allowUnissuedQuotes: true },
        { baseUrl: "http://127.0.0.1:9", principalId: "principal-1", token: "token-1", allowUnissuedQuotes: true, executeTimeoutMs: 30_000 },
      ]);
      expect(seen.clients.map((entry) => entry.purchases)).toEqual([1, 2]);
    } finally {
      delete (globalThis as { __wr2Checkout?: unknown }).__wr2Checkout;
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});

describe("money with the mode on (WET-12): the existing checks decide, before the transport is entered", () => {
  /** The same tampered quote through the local transport: the reason the existing code gives. */
  async function localReason(tamper: (quote: Record<string, any>) => void, total?: string): Promise<string> {
    const world = newWorld();
    benches.push(world);
    world.router.tamperQuote = tamper;
    if (total !== undefined) world.router.total = total;
    const planned = await planCall({ router: world.router, lab: world.lab, now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    if (planned.ok) throw new Error("the local transport bought a quote the policy must refuse");
    expect(world.router.counts.sign).toBe(0);
    return planned.reason;
  }
  const OTHER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const cases: readonly { readonly name: string; readonly total?: string; readonly tamper: (quote: Record<string, any>) => void }[] = [
    { name: "a quote over the per-call maximum", total: "12001", tamper: () => undefined },
    { name: "another upstream recipient", tamper: (quote) => (quote["private"]["outbound"]["payTo"] = OTHER) },
    { name: "another inbound asset", tamper: (quote) => (quote["private"]["inbound"]["asset"] = OTHER) },
    { name: "another target in the quote", tamper: (quote) => (quote["private"]["target"]["path"] = "/v1/other") },
  ];
  for (const entry of cases) {
    it(`${entry.name}: refused before signing, with the reason the other modes give`, async () => {
      const bench = newBench();
      const floor = bench.world.router.tamperQuote!;
      bench.world.router.tamperQuote = (quote) => {
        floor(quote);
        entry.tamper(quote);
      };
      if (entry.total !== undefined) bench.world.router.total = entry.total;
      const planned = await bench.plan();
      expect(planned).toMatchObject({ ok: false, stage: "policy", signed: false });
      if (!planned.ok) expect(planned.reason).toBe(await localReason(entry.tamper, entry.total));
      expect(bench.world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
      expect(bench.witness.counts.registers).toBe(0);
      expect(bench.worker.counts.execute).toBe(0);
      expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl"))).consumed).toBe(0n);
    });
  }

  it("a target outside the mandate is refused before the witness or the worker is asked anything", async () => {
    const bench = newBench();
    const planned = await bench.plan({ target: { method: "GET", host: "api.example.com", path: "/v1/other" } });
    expect(planned).toMatchObject({ ok: false, stage: "policy", signed: false });
    expect(bench.witness.counts.asked).toBe(0);
    expect(bench.worker.counts.asked).toBe(0);
    expect(bench.world.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  });

  it("a call the witness refuses to register is charged once and never bought or handed over again", async () => {
    const bench = newBench();
    bench.witness.refuse.register.push("mode_off");
    const planned = await bench.plan();
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:grant_refused:mode_off", signed: true });
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl")))).toMatchObject({ consumed: 11_000n, calls: 1 });
    const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport, now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(resumed).toMatchObject({ action: "verify", execution: "refused" });
    expect(bench.world.router.counts.purchase).toBe(1);
    expect(bench.worker.counts.execute).toBe(0);
    expect(bench.world.signedTexts).toHaveLength(1);
    expect(summarize(readLedger(path.join(bench.world.home, "ledger.jsonl"))).consumed).toBe(11_000n);
  });
});

describe("requester strings before signing, both modes, three states (WET-14)", () => {
  it("worker-executor: lines 1 and 2 unchanged, then the five lines of 11.1 with the state's sentence in the fourth", () => {
    for (const state of STATES) {
      const lines = disclosuresFor("worker-executor", state);
      expect(lines).toEqual([DISCLOSURES[0], DISCLOSURES[1], ...workerExecutorDisclosures(state)]);
      expect(lines).toHaveLength(7);
      expect(lines[3]).toBe(`The worker you hired runs the TLS session and the proof on its own host. SubEtha's executor is not used and this machine does not run the call. SubEtha's Verifier sees the request (request line, Host and the payment header), the status line and the receipt header. ${BODY[state]}`);
      expect(lines.join("\n").includes("does not disclose")).toBe(state === "demonstrated");
      expect(workerExecutorDisclosureLines(state)).toEqual([...lines]);
    }
    expect(WORKER_EXECUTOR_DISCLOSURES).toEqual([...disclosuresFor("worker-executor", BODY_PRIVACY_STATE)]);
    expect(disclosuresFor("worker-executor")).toBe(WORKER_EXECUTOR_DISCLOSURES);
  });

  it("requester-executor: only the fourth line follows the state — the design's line when demonstrated, else the state's sentence", () => {
    const demonstrated = disclosuresFor("requester-executor", "demonstrated");
    expect(demonstrated[3]).toBe(
      "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used, and the execution protocol does not disclose the response body to SubEtha's Verifier or front. The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header.",
    );
    expect(disclosuresFor("requester-executor", "inconclusive")[3]).toBe(
      "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated. The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header.",
    );
    expect(disclosuresFor("requester-executor", "contrary")[3]).toBe(
      "This requester runs the TLS session and the proof on this machine. SubEtha's executor is not used. SubEtha's Verifier or front can obtain the response body. The Verifier sees the request (request line, Host and the payment header), the status line and the receipt header.",
    );
    for (const state of STATES) {
      const lines = disclosuresFor("requester-executor", state);
      expect(lines).toHaveLength(7);
      expect(lines.filter((_line, index) => index !== 3)).toEqual(demonstrated.filter((_line, index) => index !== 3));
      expect(lines.join("\n").includes("does not disclose")).toBe(state === "demonstrated");
      expect(lines.join("\n").includes("has not been demonstrated")).toBe(state === "inconclusive");
      expect(requesterExecutorDisclosures(state)).toEqual([...lines]);
      expect(Object.isFrozen(lines)).toBe(true);
    }
    // What the mode logs today is the release's state, and nothing else decides it.
    expect(REQUESTER_EXECUTOR_DISCLOSURES).toEqual([...requesterExecutorDisclosures(BODY_PRIVACY_STATE)]);
    expect(disclosuresFor("requester-executor")).toBe(REQUESTER_EXECUTOR_DISCLOSURES);
  });

  it("the release's state is inconclusive: neither mode states body privacy before signing", () => {
    expect(BODY_PRIVACY_STATE).toBe("inconclusive");
    for (const kind of ["requester-executor", "worker-executor"] as const) {
      const text = disclosuresFor(kind).join("\n");
      expect(text).toContain("has not been demonstrated");
      expect(text).not.toContain("does not disclose");
    }
  });

  it("local and witness-executor do not depend on the state; an unknown state is refused", () => {
    for (const state of STATES) {
      expect(disclosuresFor("local", state)).toBe(DISCLOSURES);
      expect(disclosuresFor("witness", state)).toBe(WITNESS_DISCLOSURES);
    }
    expect(() => disclosuresFor("requester-executor", "proven" as BodyPrivacyState)).toThrow();
    expect(() => disclosuresFor("worker-executor", "proven" as BodyPrivacyState)).toThrow();
  });

  it("no pre-signing line or non-claim of this mode says more than the forbidden phrases allow", () => {
    for (const state of STATES) {
      const lines = disclosuresFor("worker-executor", state).join("\n").toLowerCase();
      const text = [lines, ...workerExecutorNonClaims(state)].join("\n").toLowerCase();
      // The forbidden phrases are claims; they are searched in everything this mode says here.
      for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(text.includes(phrase), phrase).toBe(false);
      // The witness's record is described as "authenticated ... and connected", never as more.
      for (const phrase of ["opened the session", "received the response", "ran the session"]) expect(lines.includes(phrase), phrase).toBe(false);
      // Who ran the session is never claimed: the texts speak of the worker's key.
      expect(text).toContain("signed by the worker's key");
    }
    expect(verdictNonClaims("worker-executor").slice(0, NON_CLAIMS.length)).toEqual([...NON_CLAIMS]);
  });
});

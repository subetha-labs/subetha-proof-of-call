/**
 * The live demo service with the test doubles behind its steps: scenarios, queue, pacing, spending caps, rate
 * limits, storage and what never leaves the service. Nothing here reaches a network.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Durability is not what this file checks (tests/durability.test.ts does): the fsync of every durable write the
 * service and its steps make is skipped here; the writes, renames, modes and contents stay real. Measured on this
 * machine, a verified run makes 99 fsyncs and spends ~1.5 s of its ~1.6 s in them and in the file-system calls queued
 * behind them; with fsync skipped it takes ~20 ms. While other test files fsync at the same time, every one of those
 * calls waits longer, which is how the multi-run tests here passed 30 s in full runs.
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fsyncSync = (_fd: number): void => undefined;
  return { ...actual, fsyncSync, default: { ...actual, fsyncSync } };
});

import { outputGuard } from "../live/src/guard.js";
import { Budget, initializeBudget, RateLimiter, type BudgetState } from "../live/src/limits.js";
import type { RunRecord } from "../live/src/model.js";
import { DEFAULT_ASKED_API, reportLineOf, sensitiveValuesOf } from "../live/src/runner.js";
import { LiveService, resumePaidRuns, type ServiceDeps } from "../live/src/service.js";
import type { Steps } from "../live/src/steps.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock, type Doubles } from "./live-doubles.js";

let root: string;
let clock: Clock;
let fake: Doubles;
const now = (): number => clock.ms;

function service(overrides: Parameters<typeof testConfig>[1] = {}, sleeps: number[] = [], more: Partial<ServiceDeps> = {}): LiveService {
  return new LiveService({
    config: testConfig(root, overrides),
    steps: fake.steps,
    now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
    ...more,
  });
}
/** A promise and the function that resolves it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
/** Resolves when the step `key` of run `id` has reached `state`. */
function stepReached(live: LiveService, id: string, key: string, state: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (record: RunRecord): void => {
      if (record.steps.some((step) => step.key === key && step.state === state)) resolve();
    };
    live.subscribe(id, check);
    check(live.get(id)!.record);
  });
}
const budgetFile = (): BudgetState => JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8")) as BudgetState;
async function run(live: LiveService, input: Record<string, unknown>, address = "198.51.100.7"): Promise<RunRecord> {
  const created = live.create(input, address);
  if (!created.ok) throw new Error(`not accepted: ${created.error}`);
  await live.idle();
  return live.get(created.record.id)!.record;
}
const usage = (): string => (existsSync(path.join(root, "router-usage.log")) ? readFileSync(path.join(root, "router-usage.log"), "utf8") : "");

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-live-"));
  // 12:00:05 UTC on a fixed day: well inside a clock minute.
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
  fake = doubles(clock);
  // A new deployment: the budget file is created once, explicitly. Without it paid runs are off.
  expect(initializeBudget(root, clock.ms)).toEqual({ ok: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scenarios", () => {
  it("verified: an honest worker's call ends as verified, with every check, the amounts, and the session closed", async () => {
    const live = service();
    const record = await run(live, { scenario: "verified", api: "eth-snapshot" });
    expect(record.state).toBe("done");
    expect(record.result?.outcome).toBe("verified");
    expect(record.result?.paid).toBe(true);
    // The test Router reports no settlement transaction, so the payment is "signed", not "settlement_confirmed".
    expect(record.result?.payment).toBe("signed");
    expect(record.result?.routerChecks?.every((check) => check.pass)).toBe(true);
    expect(record.result?.routerChecks).toHaveLength(7);
    expect(record.result?.requesterChecks?.every((check) => check.pass)).toBe(true);
    expect(record.result?.amounts).toEqual({ total: "11000", upstream: "10000", routerFee: "1000", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", network: "eip155:84532" });
    expect(record.result?.tlsMode).toBe("proxy");
    expect(record.result?.budget).toEqual({ consumed: "11000", totalMax: "12000", paidCalls: 1, verifiedCalls: 1 });
    expect(record.result?.workerReport).toContain("priceUsdcPerWeth");
    expect(record.steps.map((step) => [step.key, step.state])).toEqual([["mandate", "done"], ["task", "done"], ["plan", "done"], ["work", "done"], ["verify", "done"], ["summary", "done"]]);
    expect(record.result?.reportPath).toBe(`/runs/${record.id}/report`);
    expect(live.report(record.id)).toContain("<!doctype html>");
    // One quote, one session opened and closed.
    expect(usage().split("\n").filter((line) => line !== "").map((line) => line.replace(/^[0-9]+ /, ""))).toEqual(["quote", `open live:${record.id}`, `close live:${record.id}`]);
    expect(fake.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
  });

  it("skipped-api: a report with no proof is not verified, the payment still counts, and the Router's session stays noted as held", async () => {
    const live = service();
    const record = await run(live, { scenario: "skipped-api", api: "eth-snapshot" });
    expect(record.result?.outcome).toBe("not_verified");
    expect(record.result?.reason).toBe("no_bundle");
    expect(record.result?.paid).toBe(true);
    expect(record.result?.outboundTx).toBeUndefined();
    expect(record.result?.budget).toMatchObject({ consumed: "11000", paidCalls: 1, verifiedCalls: 0 });
    expect(record.steps.find((step) => step.key === "skip")?.state).toBe("done");
    expect(usage()).toContain(`open live:${record.id}`);
    expect(usage()).not.toContain(`close live:${record.id}`);
    expect(live.status().remainingTodayAtomic).toBe("589000");
  });

  it("refused: an API the visitor typed is refused by the mandate check alone: no Router call, no lab call, nothing paid", async () => {
    const live = service();
    const record = await run(live, { scenario: "refused", api: "eth-snapshot", askHost: "Evil.Example.org", askPath: "/v2/drain" });
    expect(record.result).toMatchObject({ outcome: "refused_before_payment", reason: "api_not_allowed", paid: false, payment: "none" });
    expect(record.askedApi).toEqual({ method: "GET", host: "evil.example.org", path: "/v2/drain" });
    expect(record.result?.inboundTx).toBeUndefined();
    expect(record.result?.budget).toMatchObject({ consumed: "0", paidCalls: 0 });
    // The refused call ran with the Router port of a process that has no credentials: it was never used.
    expect(fake.trace.names).toContain("plan-offline");
    expect(fake.offline.calls).toBe(0);
    expect(fake.router.counts).toEqual({ quote: 0, sign: 0, purchase: 0, attest: 0, record: 0, status: 0 });
    expect(fake.lab.calls).toEqual([]);
    expect(usage()).toBe("");
    expect(live.status().remainingTodayAtomic).toBe("600000");
  });

  it("refused without a typed API uses the default one", async () => {
    const record = await run(service(), { scenario: "refused" });
    expect(record.result?.outcome).toBe("refused_before_payment");
    // The record says which API the worker asked for, and that it is the built-in example.
    expect(record.askedApi).toEqual({ method: "GET", host: DEFAULT_ASKED_API.host, path: DEFAULT_ASKED_API.path });
    expect(record.askedApiIsExample).toBe(true);
    const typed = await run(service(), { scenario: "refused", askHost: "other.example.org", askPath: "/x" });
    expect(typed.askedApi).toEqual({ method: "GET", host: "other.example.org", path: "/x" });
    expect(typed.askedApiIsExample).toBeUndefined();
  });

  it("a Router refusal before signing ends as failed, unpaid, and frees the budget and the session", async () => {
    fake.router.tamperQuote = (quote) => {
      quote["pricing"]["total"] = "99999";
      quote["source"]["offer"]["amount"] = "99999";
      quote["private"]["inbound"]["total"] = "99999";
    };
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(record.result?.outcome).toBe("failed");
    expect(record.result?.paid).toBe(false);
    expect(record.result?.payment).toBe("none");
    expect(record.steps.find((step) => step.key === "plan")?.note).toContain("before signing: nothing was paid");
    expect(record.steps.find((step) => step.key === "work")?.state).toBe("skipped");
    expect(live.status().remainingTodayAtomic).toBe("600000");
    expect(usage()).toContain(`close live:${record.id}`);
  });

  it("a failed purchase after signing counts the amount as spent", async () => {
    fake.router.purchaseOutcome = "unknown";
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", paid: true, payment: "signed" });
    expect(live.status().remainingTodayAtomic).toBe("589000");
    expect(usage()).not.toContain(`close live:${record.id}`);
  });
});

describe("what a visitor may and may not ask for", () => {
  it("rejects unknown scenarios and APIs, a typed API outside the refused scenario, malformed hosts and paths, and the allowed API itself", () => {
    const live = service();
    const bad = (input: Record<string, unknown>): string => {
      const created = live.create(input, "198.51.100.7");
      return created.ok ? "accepted" : `${created.status} ${created.error}`;
    };
    expect(bad({ scenario: "everything" })).toBe("400 bad_scenario");
    expect(bad({})).toBe("400 bad_scenario");
    expect(bad({ scenario: "verified", api: "https://attacker.example/pay" })).toBe("400 bad_api");
    expect(bad({ scenario: "verified", askHost: "evil.example.org", askPath: "/" })).toBe("400 ask_not_allowed_here");
    expect(bad({ scenario: "skipped-api", askHost: "evil.example.org" })).toBe("400 ask_not_allowed_here");
    for (const askHost of ["localhost", "127.0.0.1", "a b.example.org", "evil.example.org:8080", "evil.example.org/x", "-x.example.org", "x".repeat(300) + ".org", 7]) {
      expect(bad({ scenario: "refused", askHost, askPath: "/v1" })).toBe("400 bad_ask");
    }
    for (const askPath of ["v1", "/v1?x=1", "/v1#y", "/a b", "/%2e%2e", "/" + "a".repeat(201)]) {
      expect(bad({ scenario: "refused", askHost: "evil.example.org", askPath })).toBe("400 bad_ask");
    }
    expect(bad({ scenario: "refused", api: "eth-snapshot", askHost: "API.example.com", askPath: "/v1/price" })).toBe("400 ask_is_the_allowed_api");
    expect(fake.trace.names).toEqual([]);
  });

  it("the kill switch refuses every new run and still serves old ones", async () => {
    const first = await run(service(), { scenario: "refused" });
    const paused = service({ disabled: true });
    expect(paused.create({ scenario: "refused" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "demo_paused" });
    expect(paused.get(first.id)?.record.result?.outcome).toBe("refused_before_payment");
    expect(paused.status().acceptingRuns).toBe(false);
  });
});

describe("queue and pacing", () => {
  it("runs one at a time, in order, and reports queue positions", async () => {
    const live = service();
    const a = live.create({ scenario: "refused" }, "198.51.100.1");
    const b = live.create({ scenario: "verified" }, "198.51.100.2");
    const c = live.create({ scenario: "refused" }, "198.51.100.3");
    if (!a.ok || !b.ok || !c.ok) throw new Error("not accepted");
    expect([a.queue.position, b.queue.position, c.queue.position]).toEqual([1, 2, 3]);
    expect(c.queue.etaSeconds).toBeGreaterThan(b.queue.etaSeconds);
    await live.idle();
    expect(fake.trace.maxActive).toBe(1);
    const finished = [a, b, c].map((created) => live.get(created.record.id)!.record);
    expect(finished.map((record) => record.result?.outcome)).toEqual(["refused_before_payment", "verified", "refused_before_payment"]);
    expect(finished[0]!.finishedAt! <= finished[1]!.startedAt!).toBe(true);
    expect(finished[1]!.finishedAt! <= finished[2]!.startedAt!).toBe(true);
  });

  it("refuses new runs when the queue is full", () => {
    const live = service({ maxQueue: 2 });
    expect(live.create({ scenario: "refused" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "b").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "c")).toMatchObject({ ok: false, status: 503, error: "queue_full" });
  });

  it("waits for the next clock minute when the Router's quote limit is used up, and says why", async () => {
    const second = Math.floor(clock.ms / 1000);
    writeFileSync(path.join(root, "router-usage.log"), `${second - 3} quote\n${second - 2} quote\n${second - 1} quote\n`);
    const sleeps: number[] = [];
    const seen: string[] = [];
    const live = service({}, sleeps);
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    live.subscribe(created.record.id, (record) => seen.push(`${record.state}${record.wait === undefined ? "" : `:${record.wait.reason}`}`));
    await live.idle();
    expect(sleeps).toEqual([56_000]);
    expect(seen.some((line) => line.startsWith("waiting:the Router allows 3 quotes per minute"))).toBe(true);
    expect(live.get(created.record.id)?.record.result?.outcome).toBe("verified");
    expect(live.get(created.record.id)?.record.wait).toBeUndefined();
  });

  it("waits for a held zkTLS session: after two unproven calls a third paid run starts only when one has expired", async () => {
    const sleeps: number[] = [];
    const live = service({}, sleeps);
    await run(live, { scenario: "skipped-api" });
    await run(live, { scenario: "skipped-api" });
    expect(sleeps).toEqual([]);
    const third = await run(live, { scenario: "verified" });
    expect(third.result?.outcome).toBe("verified");
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]!).toBeGreaterThan(120_000);
    expect(sleeps[0]!).toBeLessThanOrEqual(182_000);
  });

  it("the refused scenario never waits for the Router's limits", async () => {
    const second = Math.floor(clock.ms / 1000);
    writeFileSync(path.join(root, "router-usage.log"), `${second - 3} quote\n${second - 2} quote\n${second - 1} quote\n`);
    const sleeps: number[] = [];
    await run(service({}, sleeps), { scenario: "refused" });
    expect(sleeps).toEqual([]);
  });
});

describe("spending caps and rate limits", () => {
  it("stops paid runs when the day's budget is used up, keeps the free scenario, and opens again the next day", async () => {
    const live = service({ dailyBudget: 20_000n });
    await run(live, { scenario: "verified" });
    expect(live.status()).toMatchObject({ paidRunsPossible: true, remainingTodayAtomic: "9000" });
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_exhausted_today" });
    expect((await run(live, { scenario: "refused" })).result?.outcome).toBe("refused_before_payment");
    clock.ms += 86_400_000;
    expect((await run(live, { scenario: "verified" })).result?.outcome).toBe("verified");
  });

  it("a queued paid run holds its cap, so the queue cannot overbook the budget", () => {
    const live = service({ dailyBudget: 20_000n });
    expect(live.create({ scenario: "verified" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "verified" }, "b")).toMatchObject({ ok: false, error: "budget_exhausted_today" });
  });

  it("the lifetime cap survives a restart", async () => {
    await run(service({ lifetimeBudget: 15_000n }), { scenario: "verified" });
    const again = service({ lifetimeBudget: 15_000n });
    expect(again.create({ scenario: "verified" }, "a")).toMatchObject({ ok: false, error: "budget_exhausted" });
    expect(again.status().paidRunsPossible).toBe(true);
    expect(again.status().remainingTodayAtomic).toBe("4000");
  });

  it("limits runs per address and overall", () => {
    const live = service({ freePerIpPerHour: 2, freeGlobalPerHour: 3, maxQueue: 50 });
    expect(live.create({ scenario: "refused" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "a")).toMatchObject({ ok: false, status: 429, error: "rate_limited_address", retryAfterSeconds: 3600 });
    expect(live.create({ scenario: "refused" }, "b").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "c")).toMatchObject({ ok: false, status: 429, error: "rate_limited_global" });
    // The free bucket is its own: an address that used it up can still start a paid run, and the other way round.
    expect(live.create({ scenario: "verified" }, "a").ok).toBe(true);
    const paid = service({ perIpPerHour: 1, maxQueue: 50 });
    expect(paid.create({ scenario: "verified" }, "a").ok).toBe(true);
    const refusedPaid = paid.create({ scenario: "verified" }, "a");
    expect(refusedPaid).toMatchObject({ ok: false, status: 429, error: "rate_limited_address" });
    expect((refusedPaid as { detail: string }).detail).toContain("1 an hour");
    expect(paid.create({ scenario: "refused" }, "a").ok).toBe(true);
  });

  it("RateLimiter: the hour window slides, the day window holds", () => {
    const limiter = new RateLimiter({ perIpPerHour: 1, perIpPerDay: 2, globalPerHour: 100 });
    limiter.record("a", 0);
    expect(limiter.check("a", 1_000)).toMatchObject({ ok: false, retryAfterSeconds: 3599 });
    expect(limiter.check("a", 3_600_001)).toEqual({ ok: true });
    limiter.record("a", 3_600_001);
    expect(limiter.check("a", 7_300_000)).toMatchObject({ ok: false, reason: "rate_limited_address" });
    expect(limiter.check("b", 7_300_000)).toEqual({ ok: true });
  });

  it("Budget: an unreadable budget file blocks paid runs instead of resetting to zero", () => {
    const file = path.join(root, "budget.json");
    writeFileSync(file, "{not json");
    const budget = new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms);
    expect(budget.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(budget.view(clock.ms).paidRunsPossible).toBe(false);
  });

  it("Budget: a reservation is on disk before it is granted, and settling to zero releases it on disk", () => {
    const file = path.join(root, "budget.json");
    const budget = new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms);
    expect(budget.reserve("aaaaaaaaaaaa", 60n, clock.ms).ok).toBe(true);
    expect(budgetFile().reservations).toEqual({ aaaaaaaaaaaa: "60" });
    expect(budget.reserve("bbbbbbbbbbbb", 60n, clock.ms)).toEqual({ ok: false, reason: "budget_exhausted" });
    expect(budget.reserve("aaaaaaaaaaaa", 1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(budget.reserve("not-an-id", 1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    budget.settle("aaaaaaaaaaaa", 0n, clock.ms);
    expect(budgetFile()).toMatchObject({ spentToday: "0", spentLifetime: "0", reservations: {} });
    expect(budget.reserve("bbbbbbbbbbbb", 60n, clock.ms).ok).toBe(true);
  });

  it("Budget: a reservation left on disk by a process that died is still counted by the next one until it is resolved", () => {
    const file = path.join(root, "budget.json");
    expect(new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms).reserve("aaaaaaaaaaaa", 60n, clock.ms).ok).toBe(true);
    // The first object is dropped without settling: a crash.
    const next = new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms);
    expect(next.unresolved()).toEqual([{ id: "aaaaaaaaaaaa", amount: 60n }]);
    expect(next.view(clock.ms).remainingToday).toBe("40");
    expect(next.reserve("bbbbbbbbbbbb", 60n, clock.ms).ok).toBe(false);
    next.settle("aaaaaaaaaaaa", 60n, clock.ms);
    expect(next.unresolved()).toEqual([]);
    expect(budgetFile()).toMatchObject({ spentToday: "60", spentLifetime: "60", reservations: {} });
    // A file whose reservations cannot be read stops paid runs instead of forgetting them.
    writeFileSync(file, JSON.stringify({ day: "2026-12-04", spentToday: "0", spentLifetime: "0", reservations: { aaaaaaaaaaaa: "-5" } }));
    expect(new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms).check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
  });

  it("Budget: when the file cannot be written, the reservation is refused and paid runs stay off", () => {
    const file = path.join(root, "budget.json");
    let fail = true;
    const budget = new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms, (target, state) => {
      if (fail) throw new Error("disk full");
      writeFileSync(target, JSON.stringify(state));
    });
    expect(budget.reserve("aaaaaaaaaaaa", 10n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    fail = false;
    // Not silently healed: what is on disk is unknown, an operator has to look.
    expect(budget.reserve("bbbbbbbbbbbb", 10n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(budget.view(clock.ms).paidRunsPossible).toBe(false);
  });
});

describe("storage", () => {
  it("deletes each run's private working files and keeps only the public record and the report", async () => {
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(readdirSync(path.join(root, "work"))).toEqual([]);
    // The public record, the checked report, and the proven response body (public by design: see the judge items' tests).
    expect(readdirSync(path.join(root, "runs", record.id)).sort()).toEqual(["record.json", "report.html", "response.bin"]);
  });

  it("nothing stored or returned carries a secret, the payment credential or a local path", async () => {
    const live = service();
    const records = [await run(live, { scenario: "verified" }), await run(live, { scenario: "skipped-api" }), await run(live, { scenario: "refused", askHost: "evil.example.org", askPath: "/x" })];
    const emitted = [JSON.stringify(records), JSON.stringify(live.list(10)), JSON.stringify(live.status()), ...records.map((record) => live.report(record.id) ?? ""), ...records.flatMap((record) => readdirSync(path.join(root, "runs", record.id)).map((file) => readFileSync(path.join(root, "runs", record.id, file), "utf8")))].join("\n");
    for (const secret of [CANARY.grumpkinSecret, CANARY.ownerKey, CANARY.fundingKey, CANARY.principalToken, CANARY.bearer]) expect(emitted).not.toContain(secret);
    expect(emitted).not.toContain(root);
    expect(emitted).not.toContain(os.tmpdir());
    expect(emitted).not.toContain("order_final");
    expect(emitted).not.toContain("127.0.0.1:41234");
  });

  it("a run the process did not finish is shown as failed after a restart, and old runs are pruned", async () => {
    const live = service({ retainRuns: 2 });
    const first = await run(live, { scenario: "refused" });
    clock.ms += 1000;
    const second = await run(live, { scenario: "refused" });
    clock.ms += 1000;
    const third = await run(live, { scenario: "refused" });
    expect(live.get(first.id)).toBeUndefined();
    expect(existsSync(path.join(root, "runs", first.id))).toBe(false);
    // Simulate a crash in the middle of the newest run.
    const file = path.join(root, "runs", third.id, "record.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
    writeFileSync(file, JSON.stringify({ ...saved, state: "running", result: undefined, steps: saved.steps.map((step, index) => (index < 2 ? step : { ...step, state: "running" })) }));
    const restarted = service({ retainRuns: 2 });
    expect(restarted.get(third.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "service_restarted" } });
    expect(restarted.get(second.id)?.record.result?.outcome).toBe("refused_before_payment");
    expect(restarted.get("../../etc")).toBeUndefined();
    expect(restarted.report("zzzzzzzzzzzz")).toBeUndefined();
  });
});

describe("what was paid is decided by the requester's ledger, not by what a tool printed", () => {
  const TX = `0x${"ab".repeat(32)}`;

  it("a settlement transaction the Router reports makes the payment settlement_confirmed, with its link", async () => {
    const steps: Steps = {
      ...fake.steps,
      verify: async (dirs, call) => {
        const result = await fake.steps.verify(dirs, call);
        const json = result.json as { verdict: { router: Record<string, unknown> } };
        json.verdict.router["inboundTxRef"] = TX;
        return result;
      },
    };
    const record = await run(service({}, [], { steps }), { scenario: "skipped-api" });
    expect(record.result).toMatchObject({ outcome: "not_verified", payment: "settlement_confirmed", paid: true, inboundTx: TX, inboundTxUrl: `https://sepolia.basescan.org/tx/${TX}` });
    expect(record.result?.outboundTxUrl).toBeUndefined();
  });

  it("plan-call pays and then gives no answer (timeout, crash, cut-off output): the amount in the ledger is spent and the payment is unknown, never 'not paid'", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async (dirs, trust, target, options) => {
        // The real step runs to the end (reservation, signature, purchase, hand-over) and its output is lost.
        await fake.steps.planCall(dirs, trust, target, options);
        return { ok: false };
      },
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(fake.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    expect(record.result).toMatchObject({ outcome: "failed", paid: true, payment: "unknown" });
    expect(record.result?.budget).toMatchObject({ consumed: "11000", paidCalls: 1 });
    expect(record.steps.find((step) => step.key === "plan")?.note).toContain("decided from the requester's ledger");
    expect(record.steps.find((step) => step.key === "plan")?.note).not.toContain("nothing was paid");
    // The budget keeps what the ledger says, and the Router's session is treated as still held.
    expect(live.status().remainingTodayAtomic).toBe("589000");
    expect(budgetFile()).toMatchObject({ spentToday: "11000", reservations: {} });
    expect(usage()).not.toContain(`close live:${record.id}`);
  });

  it("the same with malformed output that claims nothing was signed: a ledger reservation still counts", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async (dirs, trust, target, options) => {
        await fake.steps.planCall(dirs, trust, target, options);
        return { ok: false, json: "signed: false" };
      },
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", payment: "unknown" });
    expect(live.status().remainingTodayAtomic).toBe("589000");
  });

  it("no answer and nothing reserved in the ledger: nothing was signed, and the whole reservation is released", async () => {
    const steps: Steps = { ...fake.steps, planCall: async () => ({ ok: false }) };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", paid: false, payment: "none" });
    expect(live.status().remainingTodayAtomic).toBe("600000");
    expect(usage()).toContain(`close live:${record.id}`);
  });

  it("no answer and the ledger cannot be read: the whole mandate cap stays counted and the payment is unknown", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async (dirs, trust, target, options) => {
        await fake.steps.planCall(dirs, trust, target, options);
        return { ok: false };
      },
      ledger: async () => ({ ok: false }),
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", paid: true, payment: "unknown" });
    expect(record.steps.find((step) => step.key === "summary")?.state).toBe("failed");
    // 12000 is the cap of the mandate (the call itself cost 11000): unknown means the larger figure.
    expect(live.status().remainingTodayAtomic).toBe("588000");
    expect(usage()).not.toContain(`close live:${record.id}`);
  });

  it("even a well-formed 'stopped before signing' answer is not believed when the ledger cannot be read", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async () => ({ ok: false, json: { ok: false, stage: "quote", reason: "quote_failed:rate_limited", signed: false } }),
      ledger: async () => ({ ok: true, json: { consumed: "not a number" } }),
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", paid: true, payment: "unknown" });
    expect(live.status().remainingTodayAtomic).toBe("588000");
    expect(usage()).not.toContain(`close live:${record.id}`);
  });

  it("a step that throws after the paid step began leaves the cap counted", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async () => {
        throw new Error("spawn failed");
      },
      ledger: async () => {
        throw new Error("spawn failed");
      },
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", payment: "unknown" });
    expect(live.status().remainingTodayAtomic).toBe("588000");
  });
});

describe("a crash between signing and settling does not lose the reservation", () => {
  it("the next process finds the reservation, keeps it counted for a run whose paid step had begun, releases it for runs that never started, and only then deletes the old working files", async () => {
    const hold = gate();
    const steps: Steps = {
      ...fake.steps,
      work: async (dirs, call, skip) => {
        await hold.wait;
        return fake.steps.work(dirs, call, skip);
      },
    };
    const first = service({}, [], { steps });
    const a = first.create({ scenario: "verified" }, "198.51.100.1");
    const b = first.create({ scenario: "verified" }, "198.51.100.2");
    if (!a.ok || !b.ok) throw new Error("not accepted");
    // Both reservations are on disk before either run has done anything.
    expect(budgetFile().reservations).toEqual({ [a.record.id]: "12000", [b.record.id]: "12000" });
    await stepReached(first, a.record.id, "work", "running");
    expect(fake.router.counts.sign).toBe(1);
    expect(existsSync(path.join(root, "work", a.record.id, "requester", "ledger.jsonl"))).toBe(true);
    // The process dies here: `first` is never settled, never stopped.

    const order: string[] = [];
    const second = service({}, [], {
      writeBudget: (file, state) => {
        // Seen at the moment the old reservation is resolved: the old working files must still be there.
        order.push(`budget:${existsSync(path.join(root, "work", a.record.id)) ? "work-present" : "work-gone"}`);
        writeFileSync(file, JSON.stringify(state));
      },
    });
    expect(order.length).toBeGreaterThanOrEqual(2);
    expect(order.every((entry) => entry === "budget:work-present")).toBe(true);
    expect(existsSync(path.join(root, "work", a.record.id))).toBe(false);
    expect(second.get(a.record.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "service_restarted", paid: true, payment: "unknown" } });
    expect(second.get(b.record.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "service_restarted", paid: false, payment: "none" } });
    // A's cap stays counted as spent; B's reservation is released.
    expect(budgetFile()).toMatchObject({ spentToday: "12000", spentLifetime: "12000", reservations: {} });
    expect(second.status().remainingTodayAtomic).toBe("588000");
    hold.open();
    await first.idle();
  });

  it("repeated crashes cannot exceed the cap: each one keeps its reservation counted", async () => {
    for (let round = 0; round < 2; round += 1) {
      const steps: Steps = { ...fake.steps, work: () => new Promise(() => undefined) };
      const live = service({ dailyBudget: 24_000n }, [], { steps });
      const created = live.create({ scenario: "verified" }, `198.51.100.${round}`);
      if (!created.ok) throw new Error(`round ${round}: ${created.error}`);
      await stepReached(live, created.record.id, "work", "running");
    }
    const after = service({ dailyBudget: 24_000n });
    expect(after.status()).toMatchObject({ paidRunsPossible: false, remainingTodayAtomic: "0" });
    expect(after.create({ scenario: "verified" }, "198.51.100.9")).toMatchObject({ ok: false, error: "budget_exhausted_today" });
  });

  it("a paid run is refused when its reservation cannot be written, and nothing runs", () => {
    const live = service({}, [], {
      writeBudget: () => {
        throw new Error("read-only file system");
      },
    });
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_unavailable" });
    expect(live.create({ scenario: "refused" }, "198.51.100.7").ok).toBe(true);
    expect(fake.trace.names).not.toContain("plan");
  });
});

describe("stopping", () => {
  it("refuses new runs, cancels the queued ones with their reservations released on disk, and lets only the run that may have paid finish", async () => {
    const hold = gate();
    const steps: Steps = {
      ...fake.steps,
      work: async (dirs, call, skip) => {
        await hold.wait;
        return fake.steps.work(dirs, call, skip);
      },
    };
    const live = service({}, [], { steps });
    const a = live.create({ scenario: "verified" }, "198.51.100.1");
    const b = live.create({ scenario: "verified" }, "198.51.100.2");
    const c = live.create({ scenario: "refused" }, "198.51.100.3");
    if (!a.ok || !b.ok || !c.ok) throw new Error("not accepted");
    await stepReached(live, a.record.id, "work", "running");
    live.stop();
    expect(live.create({ scenario: "refused" }, "198.51.100.4")).toMatchObject({ ok: false, status: 503, error: "demo_stopping" });
    expect(live.status()).toMatchObject({ acceptingRuns: false, paidRunsPossible: false, queued: 0, running: true });
    // Cancelled at once, before the run in flight has finished.
    expect(live.get(b.record.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "service_stopping", paid: false, payment: "none" } });
    expect(live.get(c.record.id)?.record.result?.reason).toBe("service_stopping");
    expect(budgetFile().reservations).toEqual({ [a.record.id]: "12000" });
    hold.open();
    await live.idle();
    expect(live.get(a.record.id)?.record.result?.outcome).toBe("verified");
    expect(budgetFile()).toMatchObject({ spentToday: "11000", reservations: {} });
    // Only the first run ever reached a tool beyond its own steps.
    expect(fake.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(fake.trace.names.filter((name) => name === "mandate")).toHaveLength(1);
  });

  it("a run that is only waiting for the Router's limits is cancelled by a stop, without waiting out the delay", async () => {
    const second = Math.floor(clock.ms / 1000);
    writeFileSync(path.join(root, "router-usage.log"), `${second - 3} quote\n${second - 2} quote\n${second - 1} quote\n`);
    const live = service({}, [], { sleep: () => new Promise(() => undefined) });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    await new Promise<void>((resolve) => {
      live.subscribe(created.record.id, (record) => record.state === "waiting" && resolve());
    });
    live.stop();
    await live.idle();
    expect(live.get(created.record.id)?.record).toMatchObject({ state: "done", result: { reason: "service_stopping", payment: "none" } });
    expect(live.get(created.record.id)?.record.wait).toBeUndefined();
    expect(budgetFile().reservations).toEqual({});
    expect(fake.router.counts.quote).toBe(0);
  });

  it("a stop before anything started cancels everything", async () => {
    const live = service();
    const a = live.create({ scenario: "verified" }, "198.51.100.1");
    if (!a.ok) throw new Error("not accepted");
    live.stop();
    await live.idle();
    expect(live.get(a.record.id)?.record.result?.reason).toBe("service_stopping");
    expect(fake.trace.names).toEqual([]);
    expect(live.status().remainingTodayAtomic).toBe("600000");
  });
});

describe("the pacing notes stay small", () => {
  it("rewrites a long usage file with only the lines that can still matter, and pacing gives the same answer", async () => {
    const second = Math.floor(clock.ms / 1000);
    const old: string[] = [];
    for (let index = 0; index < 150; index += 1) old.push(`${second - 9000 + index} quote`, `${second - 9000 + index} open live:old${index}`, `${second - 8990 + index} close live:old${index}`);
    // Still relevant: one held session (60 s old), one quote in this clock minute, and one expired but never closed session.
    const lines = [...old, `${second - 4000} open live:expired`, `${second - 60} open live:held`, `${second - 2} quote`, "not a line"];
    writeFileSync(path.join(root, "router-usage.log"), `${lines.join("\n")}\n`);
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(record.result?.outcome).toBe("verified");
    const kept = usage().split("\n").filter((line) => line !== "").map((line) => line.replace(/^[0-9]+ /, ""));
    expect(kept).toEqual(["open live:held", "quote", "quote", `open live:${record.id}`, `close live:${record.id}`]);
    expect(readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("leaves a short file alone", async () => {
    const second = Math.floor(clock.ms / 1000);
    writeFileSync(path.join(root, "router-usage.log"), `${second - 9000} quote\n`);
    await run(service(), { scenario: "verified" });
    expect(usage().startsWith(`${second - 9000} quote\n`)).toBe(true);
  });
});

describe("nothing forbidden is stored: the guard runs before a record is written", () => {
  it("a record that would carry a forbidden value is replaced by a bare one before it reaches the disk, and its report is withheld too", async () => {
    // The worker's report line is copied into the public record; pretend one of its words is a secret.
    const live = service({}, [], { guard: outputGuard(["priceUsdcPerWeth"]) });
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", reason: "withheld_by_output_guard", paid: true });
    expect(record.result?.workerReport).toBeUndefined();
    expect(record.result?.reportPath).toBeUndefined();
    expect(live.report(record.id)).toBeUndefined();
    const stored = readdirSync(path.join(root, "runs", record.id)).map((file) => readFileSync(path.join(root, "runs", record.id, file), "utf8")).join("\n");
    expect(stored).not.toContain("priceUsdcPerWeth");
    // The spending is not affected by the withholding.
    expect(live.status().remainingTodayAtomic).toBe("589000");
  });

  it("values the tools print under sensitive field names are registered, and a record or report repeating one is withheld", async () => {
    const guard = outputGuard([]);
    const steps: Steps = {
      ...fake.steps,
      work: async (dirs, call, skip) => {
        const result = await fake.steps.work(dirs, call, skip);
        const json = result.json as { deliverable: { text: string }; debug?: unknown };
        // A tool that (wrongly) repeats a credential in its free text and names it in a field.
        json.debug = { paymentHeader: "x402-credential-0123456789abcdef" };
        json.deliverable.text = "the header was x402-credential-0123456789abcdef";
        return result;
      },
    };
    const record = await run(service({}, [], { steps, guard }), { scenario: "verified" });
    expect(guard.clean("x402-credential-0123456789abcdef")).toBe(false);
    expect(JSON.stringify(record)).not.toContain("x402-credential");
    expect(record.result?.reason).toBe("withheld_by_output_guard");
    expect(readFileSync(path.join(root, "runs", record.id, "record.json"), "utf8")).not.toContain("x402-credential");
  });

  it("sensitiveValuesOf: only strings directly under sensitive names, bounded, and nothing public by accident", () => {
    expect(sensitiveValuesOf({ ownerKey: "owner-key-0123456789", nested: { bearerToken: "bearer-0123456789abcdef", note: "public text that is long enough" }, tls: { mode: "proxy" } })).toEqual(["owner-key-0123456789", "bearer-0123456789abcdef"]);
    expect(sensitiveValuesOf({ secret: "short" })).toEqual([]);
    expect(sensitiveValuesOf({ secrets: { amount: "100000000000000000", payTo: "0x9014000000000000000000000000000000006fE1" } })).toEqual([]);
    expect(sensitiveValuesOf({ signature: ["sig-part-0123456789abcdef", 7] })).toEqual(["sig-part-0123456789abcdef"]);
    expect(sensitiveValuesOf("a plain string")).toEqual([]);
  });

  it("the guard also catches the JSON-escaped and HTML-escaped forms of a value, and says nothing about a split one", () => {
    const guard = outputGuard(['a"b<c&d-secret']);
    expect(guard.clean('x a"b<c&d-secret y')).toBe(false);
    expect(guard.clean(JSON.stringify({ v: 'a"b<c&d-secret' }))).toBe(false);
    expect(guard.clean("a&quot;b&lt;c&amp;d-secret")).toBe(false);
    // Detection, not a guarantee: a value cut in two is not seen.
    expect(guard.clean('a"b<c& d-secret')).toBe(true);
    guard.add("short");
    expect(guard.clean("short")).toBe(true);
  });
});

describe("the budget file is never guessed, repaired or replaced", () => {
  const file = (): string => path.join(root, "budget.json");
  const caps = { daily: 100n, lifetime: 1000n };

  it("a file with one invalid part is not used at all: nothing is loaded from it, nothing is resolved, and it is never rewritten", () => {
    // A valid reservation followed by an invalid one, with a large lifetime spend: none of it may be half-loaded.
    const broken = JSON.stringify({ day: "2026-12-04", spentToday: "0", spentLifetime: "900", reservations: { aaaaaaaaaaaa: "10", bbbbbbbbbbbb: "bad" } });
    writeFileSync(file(), broken);
    const budget = new Budget(file(), caps, clock.ms);
    expect(budget.trouble(clock.ms)).toBe("unreadable");
    expect(budget.unresolved()).toEqual([]);
    expect(budget.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(budget.reserve("cccccccccccc", 1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
    budget.settle("aaaaaaaaaaaa", 10n, clock.ms);
    budget.settle("cccccccccccc", 5n, clock.ms);
    expect(readFileSync(file(), "utf8")).toBe(broken);
    // Other ways of being invalid.
    for (const bad of ["", "[]", JSON.stringify({ day: "2026-12-04", spentToday: "5", spentLifetime: "1" }), JSON.stringify({ day: "yesterday", spentToday: "0", spentLifetime: "0" }), JSON.stringify({ day: "2026-12-04", spentToday: "0", spentLifetime: "0", reservations: [] }), JSON.stringify({ day: "2026-12-04", spentToday: "-1", spentLifetime: "0" })]) {
      writeFileSync(file(), bad);
      expect(new Budget(file(), caps, clock.ms).trouble(clock.ms), bad).toBe("unreadable");
      expect(readFileSync(file(), "utf8")).toBe(bad);
    }
  });

  it("the service starts with such a file, leaves it and the old private files exactly as they are, says so once, and keeps paid runs off", async () => {
    const broken = JSON.stringify({ day: "2026-12-04", spentToday: "0", spentLifetime: "900", reservations: { aaaaaaaaaaaa: "10", bbbbbbbbbbbb: "bad" } });
    writeFileSync(file(), broken);
    writeFileSync(path.join(root, "old-work-marker"), "x");
    const lines: string[] = [];
    // Left by an earlier process.
    const earlier = service({}, [], {});
    void earlier;
    const workFile = path.join(root, "work", "aaaaaaaaaaaa");
    writeFileSync(workFile, "private");
    writeFileSync(path.join(root, "recovery", "aaaaaaaaaaaa.json"), JSON.stringify({ id: "aaaaaaaaaaaa", cap: "10", paidStepBegun: true, at: "" }));
    const live = service({}, [], { log: (line) => lines.push(line) });
    expect(readFileSync(file(), "utf8")).toBe(broken);
    expect(existsSync(workFile)).toBe(true);
    expect(existsSync(path.join(root, "recovery", "aaaaaaaaaaaa.json"))).toBe(true);
    expect(lines.filter((line) => line.includes("budget file is not valid"))).toHaveLength(1);
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_unavailable" });
    expect(live.status()).toMatchObject({ paidRunsPossible: false, paidRunsOff: "budget_unavailable", remainingTodayAtomic: "0" });
    expect((await run(live, { scenario: "refused" })).result?.outcome).toBe("refused_before_payment");
    expect(readFileSync(file(), "utf8")).toBe(broken);
    expect(fake.trace.names).not.toContain("plan");
  });

  it("a missing budget file does not mean 'nothing spent': ordinary startup keeps paid runs off and creates nothing", async () => {
    // An established deployment: one paid run happened, then the file was lost.
    await run(service(), { scenario: "verified" });
    rmSync(file());
    const lines: string[] = [];
    const live = service({}, [], { log: (line) => lines.push(line) });
    expect(lines.filter((line) => line.includes("there is no budget file"))).toHaveLength(1);
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_unavailable" });
    expect((await run(live, { scenario: "refused" })).result?.outcome).toBe("refused_before_payment");
    expect(existsSync(file())).toBe(false);
    // The explicit initialisation refuses too: the data directory has been used, so the file was lost, not never there.
    expect(initializeBudget(root, clock.ms)).toEqual({ ok: false, reason: "data_directory_in_use" });
    expect(existsSync(file())).toBe(false);
  });

  it("initialisation happens once, on an unused data directory only", () => {
    expect(initializeBudget(root, clock.ms)).toEqual({ ok: false, reason: "budget_exists" });
    const fresh = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-live-fresh-"));
    try {
      expect(new Budget(path.join(fresh, "budget.json"), caps, clock.ms).trouble(clock.ms)).toBe("missing");
      expect(initializeBudget(fresh, clock.ms)).toEqual({ ok: true });
      expect(JSON.parse(readFileSync(path.join(fresh, "budget.json"), "utf8"))).toEqual({ day: "2026-12-04", spentToday: "0", spentLifetime: "0", reservations: {} });
      expect(new Budget(path.join(fresh, "budget.json"), caps, clock.ms).check(1n, clock.ms)).toEqual({ ok: true });
      expect(initializeBudget(fresh, clock.ms)).toEqual({ ok: false, reason: "budget_exists" });
      expect(initializeBudget(path.join(fresh, "nested", "new"), clock.ms, () => {
        throw new Error("disk full");
      })).toEqual({ ok: false, reason: "write_failed" });
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("moving the clock back does not hand the day's allowance out again, in a running process or across a restart", () => {
    const day = 86_400_000;
    const budget = new Budget(file(), caps, clock.ms);
    expect(budget.reserve("aaaaaaaaaaaa", 100n, clock.ms).ok).toBe(true);
    budget.settle("aaaaaaaaaaaa", 100n, clock.ms);
    expect(budget.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_exhausted_today" });
    // Yesterday: refused outright, and looking does not reset anything.
    expect(budget.check(1n, clock.ms - day)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(budget.trouble(clock.ms - day)).toBe("clock_behind");
    expect(budget.view(clock.ms - day)).toMatchObject({ paidRunsPossible: false, remainingToday: "0" });
    // Back to today: still used up.
    expect(budget.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_exhausted_today" });
    expect(budget.view(clock.ms).remainingToday).toBe("0");
    expect(budgetFile()).toMatchObject({ day: "2026-12-04", spentToday: "100", spentLifetime: "100" });
    // A restart with the clock set back, then forward again.
    const restarted = new Budget(file(), caps, clock.ms - day);
    expect(restarted.trouble(clock.ms - day)).toBe("clock_behind");
    expect(restarted.reserve("bbbbbbbbbbbb", 1n, clock.ms - day)).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(restarted.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_exhausted_today" });
    expect(budgetFile()).toMatchObject({ day: "2026-12-04", spentToday: "100" });
    // The next real day opens the allowance, and the mark moves forward only.
    expect(restarted.reserve("cccccccccccc", 60n, clock.ms + day).ok).toBe(true);
    expect(budgetFile()).toMatchObject({ day: "2026-12-05", spentToday: "0", spentLifetime: "100" });
    expect(restarted.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_unavailable" });
  });

  it("the service refuses paid runs while its clock is behind the budget's day", () => {
    const live = service({}, [], { now: () => clock.ms - 86_400_000 });
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_unavailable" });
    expect(live.create({ scenario: "refused" }, "198.51.100.7").ok).toBe(true);
  });
});

describe("the last point at which a run can be cancelled is immediately before its paid step", () => {
  it("a stop while the run is still preparing (mandate, task) cancels it at the gate: the paid step is never started", async () => {
    const hold = gate();
    const steps: Steps = {
      ...fake.steps,
      task: async (dirs, instruction) => {
        await hold.wait;
        return fake.steps.task(dirs, instruction);
      },
    };
    const live = service({}, [], { steps });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    await stepReached(live, created.record.id, "task", "running");
    expect(JSON.parse(readFileSync(path.join(root, "recovery", `${created.record.id}.json`), "utf8"))).toMatchObject({ paidStepBegun: false, cap: "12000" });
    live.stop();
    hold.open();
    await live.idle();
    const record = live.get(created.record.id)!.record;
    expect(record.result).toMatchObject({ outcome: "failed", reason: "service_stopping", paid: false, payment: "none" });
    expect(record.steps.find((step) => step.key === "plan")?.state).toBe("skipped");
    expect(fake.trace.names).not.toContain("plan");
    expect(fake.router.counts).toMatchObject({ quote: 0, sign: 0 });
    expect(budgetFile()).toMatchObject({ spentToday: "0", reservations: {} });
    expect(usage()).toBe("");
    expect(existsSync(path.join(root, "recovery", `${created.record.id}.json`))).toBe(false);
    // Cancelled before paying: it says nothing about the health of the paid path.
    expect(existsSync(path.join(root, "paid-admission.json"))).toBe(false);
  });

  it("the paid step begins only after 'it has begun' is on disk; if that cannot be written, nothing is signed", async () => {
    const seen: string[] = [];
    const steps: Steps = {
      ...fake.steps,
      planCall: async (dirs, trust, target, options) => {
        // At the moment the paid step starts, the recovery state already says so.
        seen.push(readFileSync(path.join(root, "recovery", readdirSync(path.join(root, "recovery"))[0]!), "utf8"));
        return fake.steps.planCall(dirs, trust, target, options);
      },
    };
    await run(service({}, [], { steps }), { scenario: "verified" });
    expect(JSON.parse(seen[0]!)).toMatchObject({ paidStepBegun: true });

    let writes = 0;
    const live = service({}, [], {
      writeRecovery: (target, state) => {
        writes += 1;
        if (state.paidStepBegun) throw new Error("disk full");
        writeFileSync(target, JSON.stringify(state));
      },
    });
    const before = fake.router.counts.sign;
    const record = await run(live, { scenario: "verified" });
    expect(writes).toBe(2);
    expect(record.result).toMatchObject({ outcome: "failed", reason: "recovery_state_not_writable", payment: "none" });
    expect(fake.router.counts.sign).toBe(before);
    expect(live.status().remainingTodayAtomic).toBe("589000");
  });

  it("a run is not accepted when its recovery state cannot be written at all, and its reservation is released", () => {
    const live = service({}, [], {
      writeRecovery: () => {
        throw new Error("disk full");
      },
    });
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "budget_unavailable" });
    expect(budgetFile().reservations).toEqual({});
    expect(live.create({ scenario: "refused" }, "198.51.100.7").ok).toBe(true);
  });
});

describe("what is stored and served is a clean projection; the run itself goes on", () => {
  it("a record whose visitor text is forbidden is stored without that text, from its first write to its last", async () => {
    // The typed path happens to equal a forbidden value (as a local path prefix would).
    const live = service({}, [], { guard: outputGuard(["/v1/secret-prefix"]) });
    const created = live.create({ scenario: "refused", askHost: "api.example.org", askPath: "/v1/secret-prefix" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    const stored = (): string => readFileSync(path.join(root, "runs", created.record.id, "record.json"), "utf8");
    const seen: RunRecord[] = [];
    live.subscribe(created.record.id, (record) => seen.push(record));
    // Already the first stored copy and the answer to the caller are projections.
    expect(stored()).not.toContain("secret-prefix");
    expect(created.record).toMatchObject({ withheld: true, state: "queued" });
    expect(created.record.askedApi).toBeUndefined();
    await live.idle();
    expect(stored()).not.toContain("secret-prefix");
    expect(JSON.stringify(seen)).not.toContain("secret-prefix");
    // The projection follows the run's real progress; it is not marked done early.
    expect(seen.map((record) => record.state)).toContain("running");
    expect(seen.every((record) => record.withheld === true)).toBe(true);
    const shown = live.get(created.record.id)!.record;
    expect(shown).toMatchObject({ state: "done", withheld: true, result: { outcome: "failed", reason: "withheld_by_output_guard", paid: false, payment: "none" } });
    expect(shown.steps.map((step) => [step.key, step.state, step.note])).toEqual([["mandate", "done", undefined], ["task", "done", undefined], ["ask", "done", undefined], ["summary", "done", undefined]]);
    expect(live.report(created.record.id)).toBeUndefined();
    expect(JSON.stringify(live.list(10))).not.toContain("secret-prefix");
    // The run itself was carried out as asked: the refusal step ran with the typed API.
    expect(fake.trace.names).toContain("plan-offline");
  });

  it("a paid run whose record is withheld is still executed, settled and counted exactly as any other", async () => {
    const live = service({}, [], { guard: outputGuard(["priceUsdcPerWeth"]) });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    const seen: RunRecord[] = [];
    live.subscribe(created.record.id, (record) => seen.push(record));
    await live.idle();
    // Not withheld until the forbidden text appears, and then until the end.
    expect(seen[0]!.withheld).toBeUndefined();
    expect(seen.at(-1)).toMatchObject({ state: "done", withheld: true, result: { reason: "withheld_by_output_guard", paid: true, payment: "signed" } });
    expect(fake.trace.names).toEqual(["mandate", "task", "plan", "work", "verify", "ledger", "report"]);
    expect(budgetFile()).toMatchObject({ spentToday: "11000", reservations: {} });
    expect(readdirSync(path.join(root, "runs", created.record.id))).toEqual(["record.json"]);
    // A known payment status: not an ambiguous failure.
    expect(existsSync(path.join(root, "evidence", created.record.id))).toBe(false);
  });
});

describe("a report is written privately, checked, and only then published", () => {
  it("while the run is in progress there is no report in the public directory, and the published one is the checked copy", async () => {
    const duringReport: boolean[] = [];
    const steps: Steps = {
      ...fake.steps,
      report: async (dirs, outFile) => {
        // The tool is told to write into the run's private working directory.
        expect(outFile.startsWith(path.join(root, "work"))).toBe(true);
        const result = await fake.steps.report(dirs, outFile);
        duringReport.push(readdirSync(path.join(root, "runs")).some((id) => existsSync(path.join(root, "runs", id, "report.html"))));
        return result;
      },
    };
    const live = service({}, [], { steps });
    const record = await run(live, { scenario: "verified" });
    expect(duringReport).toEqual([false]);
    expect(record.result?.reportPath).toBe(`/runs/${record.id}/report`);
    expect(live.report(record.id)).toContain("<!doctype html>");
    expect(readdirSync(path.join(root, "runs", record.id)).sort()).toEqual(["record.json", "report.html", "response.bin"]);
    expect(readdirSync(path.join(root, "work"))).toEqual([]);
  });

  it("a report that fails the check is never published, and the record names none", async () => {
    const steps: Steps = {
      ...fake.steps,
      report: async (_dirs, outFile) => {
        writeFileSync(outFile, "<!doctype html><p>leaked-credential-0123456789</p>");
        return { ok: true };
      },
    };
    const live = service({}, [], { steps, guard: outputGuard(["leaked-credential-0123456789"]) });
    const record = await run(live, { scenario: "verified" });
    expect(record.result?.outcome).toBe("verified");
    expect(record.result?.reportPath).toBeUndefined();
    expect(live.report(record.id)).toBeUndefined();
    expect(readdirSync(path.join(root, "runs", record.id)).sort()).toEqual(["record.json", "response.bin"]);
  });

  it("a file that happens to lie in the public directory is not served unless the stored record names it", async () => {
    const first = service();
    const record = await run(first, { scenario: "verified" });
    // As after a crash between writing the page and storing the record that names it.
    const file = path.join(root, "runs", record.id, "record.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
    const { reportPath: _dropped, ...rest } = saved.result!;
    writeFileSync(file, JSON.stringify({ ...saved, result: rest }));
    expect(existsSync(path.join(root, "runs", record.id, "report.html"))).toBe(true);
    const restarted = service();
    expect(restarted.report(record.id)).toBeUndefined();
    expect(restarted.get(record.id)?.record.result?.outcome).toBe("verified");
  });
});

describe("repeated runs whose payment status cannot be established pause paid runs", () => {
  /** The paid plan-call runs to the end and its output is lost; the unpaid refusal step is left alone. */
  const lostOutput = (): Steps => ({
    ...fake.steps,
    planCall: async (dirs, trust, target, options) => {
      const result = await fake.steps.planCall(dirs, trust, target, options);
      return options?.offline === true ? result : { ok: false };
    },
  });

  it("after the configured number in a row, paid runs are refused until the operator resumes them; the evidence is kept privately", async () => {
    const lines: string[] = [];
    const live = service({ ambiguousLimit: 2 }, [], { steps: lostOutput(), log: (line) => lines.push(line) });
    const first = await run(live, { scenario: "skipped-api" });
    expect(first.result?.payment).toBe("unknown");
    expect(live.create({ scenario: "refused" }, "198.51.100.7").ok).toBe(true);
    await live.idle();
    const second = await run(live, { scenario: "verified" });
    expect(second.result?.payment).toBe("unknown");
    // Paused: not refunded, not retried.
    expect(live.create({ scenario: "verified" }, "198.51.100.7")).toMatchObject({ ok: false, status: 503, error: "paid_runs_paused" });
    expect(live.status()).toMatchObject({ paidRunsPossible: false, paidRunsOff: "paid_runs_paused" });
    expect(lines.filter((line) => line.includes("paid runs are paused"))).toHaveLength(1);
    expect(budgetFile()).toMatchObject({ spentToday: "22000" });
    expect((await run(live, { scenario: "refused" })).result?.outcome).toBe("refused_before_payment");
    // What was kept for the operator: the requester's ledger and a note, in a private directory, not in the public one.
    for (const record of [first, second]) {
      expect(readdirSync(path.join(root, "evidence", record.id)).sort()).toEqual(["ledger.jsonl", "state.json"]);
      expect(readFileSync(path.join(root, "evidence", record.id, "ledger.jsonl"), "utf8")).toContain("call_reserved");
      expect(JSON.parse(readFileSync(path.join(root, "evidence", record.id, "state.json"), "utf8"))).toMatchObject({ id: record.id, reserved: "12000", countedAsSpent: "11000" });
      expect(readdirSync(path.join(root, "runs", record.id))).not.toContain("ledger.jsonl");
    }
    // It survives a restart, and only the explicit command lifts it.
    expect(service({ ambiguousLimit: 2 }).create({ scenario: "verified" }, "198.51.100.8")).toMatchObject({ ok: false, error: "paid_runs_paused" });
    expect(resumePaidRuns(root)).toEqual({ ok: true });
    const resumed = service({ ambiguousLimit: 2 });
    expect((await run(resumed, { scenario: "verified" }, "198.51.100.9")).result?.outcome).toBe("verified");
  });

  it("a paid run with a known payment status ends the streak", async () => {
    const flaky = lostOutput();
    let lose = true;
    const steps: Steps = { ...fake.steps, planCall: (dirs, trust, target, options) => (lose ? flaky.planCall(dirs, trust, target, options) : fake.steps.planCall(dirs, trust, target, options)) };
    const live = service({ ambiguousLimit: 2 }, [], { steps });
    expect((await run(live, { scenario: "verified" })).result?.payment).toBe("unknown");
    lose = false;
    expect((await run(live, { scenario: "verified" })).result?.outcome).toBe("verified");
    lose = true;
    expect((await run(live, { scenario: "verified" })).result?.payment).toBe("unknown");
    expect(live.status().paidRunsPossible).toBe(true);
    expect(JSON.parse(readFileSync(path.join(root, "paid-admission.json"), "utf8"))).toEqual({ consecutiveAmbiguous: 1, paused: false });
  });

  it("crashes count too, and an unreadable admission file means paused, not 'no failures yet'", async () => {
    for (let round = 0; round < 2; round += 1) {
      const steps: Steps = { ...fake.steps, work: () => new Promise(() => undefined) };
      const live = service({ ambiguousLimit: 2 }, [], { steps });
      const created = live.create({ scenario: "verified" }, `198.51.100.${round}`);
      if (!created.ok) throw new Error(`round ${round}: ${created.error}`);
      await stepReached(live, created.record.id, "work", "running");
    }
    const after = service({ ambiguousLimit: 2 });
    expect(after.create({ scenario: "verified" }, "198.51.100.9")).toMatchObject({ ok: false, error: "paid_runs_paused" });
    expect(readdirSync(path.join(root, "evidence"))).toHaveLength(2);
    writeFileSync(path.join(root, "paid-admission.json"), "{broken");
    expect(service().create({ scenario: "verified" }, "198.51.100.10")).toMatchObject({ ok: false, error: "paid_runs_paused" });
  });
});

describe("what turned paid runs off after a run was accepted holds for that run too", () => {
  it("when the pause trips, the paid runs still in the queue are cancelled with their reservations released; the free ones run", async () => {
    const steps: Steps = {
      ...fake.steps,
      planCall: async (dirs, trust, target, options) => {
        const result = await fake.steps.planCall(dirs, trust, target, options);
        return options?.offline === true ? result : { ok: false };
      },
    };
    const live = service({ ambiguousLimit: 1 }, [], { steps });
    const a = live.create({ scenario: "verified" }, "198.51.100.1");
    const b = live.create({ scenario: "verified" }, "198.51.100.2");
    const c = live.create({ scenario: "refused" }, "198.51.100.3");
    const d = live.create({ scenario: "skipped-api" }, "198.51.100.4");
    if (!a.ok || !b.ok || !c.ok || !d.ok) throw new Error("not accepted");
    expect(Object.keys(budgetFile().reservations ?? {})).toHaveLength(3);
    await live.idle();
    expect(live.get(a.record.id)?.record.result?.payment).toBe("unknown");
    for (const queued of [b, d]) {
      expect(live.get(queued.record.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "paid_runs_paused", paid: false, payment: "none" } });
      expect(existsSync(path.join(root, "recovery", `${queued.record.id}.json`))).toBe(false);
    }
    expect(live.get(c.record.id)?.record.result?.outcome).toBe("refused_before_payment");
    // Only the first run ever reached the Router.
    expect(fake.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(budgetFile()).toMatchObject({ spentToday: "11000", reservations: {} });
    // The queued paid runs were cancelled where they stood, not started and stopped at their gate: only the first
    // run and the free one ever wrote a mandate.
    expect(fake.trace.names.filter((name) => name === "mandate")).toHaveLength(2);
    expect(live.get(b.record.id)?.record.steps.every((step) => step.state === "skipped")).toBe(true);
    expect(live.get(b.record.id)?.record.startedAt).toBeUndefined();
  });

  it("the gate before the paid step checks again: a clock set back, or a budget that can no longer be written, after acceptance stops the run unpaid", async () => {
    // 1. The clock goes back a day between acceptance and the paid step.
    const live = service();
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    clock.ms -= 86_400_000;
    await live.idle();
    expect(live.get(created.record.id)?.record).toMatchObject({ state: "done", result: { outcome: "failed", reason: "budget_unavailable", paid: false, payment: "none" } });
    expect(fake.router.counts).toMatchObject({ quote: 0, sign: 0 });
    expect(budgetFile()).toMatchObject({ day: "2026-12-04", spentToday: "0", reservations: {} });
    clock.ms += 86_400_000;

    // 2. The budget file stops being writable while a second run waits in the queue.
    let fail = false;
    const flaky = service({}, [], {
      writeBudget: (file, state) => {
        if (fail) throw new Error("disk full");
        writeFileSync(file, JSON.stringify(state));
      },
    });
    const first = flaky.create({ scenario: "verified" }, "198.51.100.8");
    const second = flaky.create({ scenario: "verified" }, "198.51.100.9");
    if (!first.ok || !second.ok) throw new Error("not accepted");
    await stepReached(flaky, first.record.id, "plan", "running");
    fail = true;
    await flaky.idle();
    expect(flaky.get(first.record.id)?.record.result?.outcome).toBe("verified");
    expect(flaky.get(second.record.id)?.record.result).toMatchObject({ reason: "budget_unavailable", payment: "none" });
    expect(fake.router.counts.sign).toBe(1);
  });
});

describe("when no clean representation of a run exists, nothing of it is published", () => {
  it("a request whose every representation is forbidden is not started, and nothing is stored or reserved", () => {
    // The visitor's text is forbidden, and so is a word every fallback projection carries.
    const live = service({}, [], { guard: outputGuard(["secret-prefix", '"withheld"']) });
    expect(live.create({ scenario: "refused", askHost: "api.example.org", askPath: "/v1/secret-prefix" }, "198.51.100.7")).toMatchObject({ ok: false, status: 400, error: "run_withheld" });
    expect(readdirSync(path.join(root, "runs"))).toEqual([]);
    expect(live.list(10)).toEqual([]);
    expect(fake.trace.names).toEqual([]);
  });

  it("a paid run that becomes unpublishable half-way disappears from what is stored and served, and is still finished, settled and counted in private", async () => {
    const live = service({}, [], { guard: outputGuard(["priceUsdcPerWeth", '"withheld"']) });
    const created = live.create({ scenario: "verified" }, "198.51.100.7");
    if (!created.ok) throw new Error("not accepted");
    const seen: RunRecord[] = [];
    live.subscribe(created.record.id, (record) => seen.push(record));
    await live.idle();
    // Published while clean; from the moment the forbidden text appears, nothing.
    expect(seen.length).toBeGreaterThan(0);
    expect(JSON.stringify(seen)).not.toContain("priceUsdcPerWeth");
    expect(seen.every((record) => record.withheld === undefined && record.state !== "done")).toBe(true);
    expect(live.get(created.record.id)).toBeUndefined();
    expect(live.report(created.record.id)).toBeUndefined();
    expect(live.list(10)).toEqual([]);
    expect(existsSync(path.join(root, "runs", created.record.id, "record.json"))).toBe(false);
    // The run itself was carried out and accounted for.
    expect(fake.trace.names).toEqual(["mandate", "task", "plan", "work", "verify", "ledger", "report"]);
    expect(budgetFile()).toMatchObject({ spentToday: "11000", reservations: {} });
    expect(live.status().remainingTodayAtomic).toBe("589000");
    expect(existsSync(path.join(root, "recovery", `${created.record.id}.json`))).toBe(false);
  });

  it("the budget file must name a real calendar day", () => {
    for (const day of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-04-31"]) {
      const text = JSON.stringify({ day, spentToday: "0", spentLifetime: "0", reservations: {} });
      writeFileSync(path.join(root, "budget.json"), text);
      expect(new Budget(path.join(root, "budget.json"), { daily: 100n, lifetime: 100n }, clock.ms).trouble(clock.ms), day).toBe("unreadable");
      expect(readFileSync(path.join(root, "budget.json"), "utf8")).toBe(text);
    }
    writeFileSync(path.join(root, "budget.json"), JSON.stringify({ day: "2024-02-29", spentToday: "0", spentLifetime: "0" }));
    expect(new Budget(path.join(root, "budget.json"), { daily: 100n, lifetime: 100n }, clock.ms).trouble(clock.ms)).toBeUndefined();
  });
});

describe("the worker's report is untrusted text", () => {
  it("is cut to one printable line", () => {
    expect(reportLineOf("ok\u001b[31m red\nnext\u0000line")).toBe("ok [31m red next line");
    expect(reportLineOf("x".repeat(1000))).toHaveLength(400);
    expect(reportLineOf({ text: "x" })).toBeUndefined();
    expect(reportLineOf("\n\t ")).toBeUndefined();
  });
});

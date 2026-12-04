/**
 * The live demo service with the test doubles behind its steps: scenarios, queue, pacing, spending caps, rate
 * limits, storage and what never leaves the service. Nothing here reaches a network.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Budget, RateLimiter } from "../live/src/limits.js";
import type { RunRecord } from "../live/src/model.js";
import { reportLineOf } from "../live/src/runner.js";
import { LiveService } from "../live/src/service.js";
import { CANARY } from "./fakes.js";
import { doubles, testConfig, type Clock, type Doubles } from "./live-doubles.js";

let root: string;
let clock: Clock;
let fake: Doubles;
const now = (): number => clock.ms;

function service(overrides: Parameters<typeof testConfig>[1] = {}, sleeps: number[] = []): LiveService {
  return new LiveService({
    config: testConfig(root, overrides),
    steps: fake.steps,
    now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
  });
}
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
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scenarios", () => {
  it("verified: an honest worker's call ends as verified, with every check, the amounts, and the session closed", async () => {
    const live = service();
    const record = await run(live, { scenario: "verified", api: "eth-snapshot" });
    expect(record.state).toBe("done");
    expect(record.result?.outcome).toBe("verified");
    expect(record.result?.paid).toBe(true);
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
    expect(record.result).toMatchObject({ outcome: "refused_before_payment", reason: "api_not_allowed", paid: false });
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
    expect(record.askedApi).toBeUndefined();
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
    expect(record.steps.find((step) => step.key === "plan")?.note).toContain("before signing: nothing was paid");
    expect(record.steps.find((step) => step.key === "work")?.state).toBe("skipped");
    expect(live.status().remainingTodayAtomic).toBe("600000");
    expect(usage()).toContain(`close live:${record.id}`);
  });

  it("a failed purchase after signing counts the amount as spent", async () => {
    fake.router.purchaseOutcome = "unknown";
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(record.result).toMatchObject({ outcome: "failed", paid: true });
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
    const live = service({ perIpPerHour: 2, globalPerHour: 3, maxQueue: 50 });
    expect(live.create({ scenario: "refused" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "a").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "a")).toMatchObject({ ok: false, status: 429, error: "rate_limited_address", retryAfterSeconds: 3600 });
    expect(live.create({ scenario: "refused" }, "b").ok).toBe(true);
    expect(live.create({ scenario: "refused" }, "c")).toMatchObject({ ok: false, status: 429, error: "rate_limited_global" });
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
    expect(budget.check(1n, clock.ms)).toEqual({ ok: false, reason: "budget_exhausted" });
    expect(budget.view(clock.ms).paidRunsPossible).toBe(false);
  });

  it("Budget: settling to zero releases the reservation and writes nothing", () => {
    const file = path.join(root, "budget.json");
    const budget = new Budget(file, { daily: 100n, lifetime: 100n }, clock.ms);
    expect(budget.reserve(60n, clock.ms).ok).toBe(true);
    expect(budget.reserve(60n, clock.ms).ok).toBe(false);
    budget.settle(60n, 0n, clock.ms);
    expect(existsSync(file)).toBe(false);
    expect(budget.reserve(60n, clock.ms).ok).toBe(true);
  });
});

describe("storage", () => {
  it("deletes each run's private working files and keeps only the public record and the report", async () => {
    const live = service();
    const record = await run(live, { scenario: "verified" });
    expect(readdirSync(path.join(root, "work"))).toEqual([]);
    expect(readdirSync(path.join(root, "runs", record.id)).sort()).toEqual(["record.json", "report.html"]);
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

describe("the worker's report is untrusted text", () => {
  it("is cut to one printable line", () => {
    expect(reportLineOf("ok\u001b[31m red\nnext\u0000line")).toBe("ok [31m red next line");
    expect(reportLineOf("x".repeat(1000))).toHaveLength(400);
    expect(reportLineOf({ text: "x" })).toBeUndefined();
    expect(reportLineOf("\n\t ")).toBeUndefined();
  });
});

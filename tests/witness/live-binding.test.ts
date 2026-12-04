/**
 * D1-A shared binding (witness design 4.5, task T2c/T10): the live demo's lab step (the zkTLS session and its proof)
 * and the witness's executions go through ONE `FifoScheduler`, so they never prove at the same time; the live service
 * takes its ticket at the paid gate (before anything is paid) and gives it back when its lab step, or the run or job,
 * ends. Without a shared scheduler the live service behaves exactly as before (covered by tests/live-service.test.ts).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AgentSteps } from "../../live/src/agent-tasks.js";
import { initializeBudget } from "../../live/src/limits.js";
import type { RunRecord } from "../../live/src/model.js";
import { LAB_UNAVAILABLE, labGatedAgentSteps, LiveService } from "../../live/src/service.js";
import type { RunDirs, Steps } from "../../live/src/steps.js";
import { startShared } from "../../witness/src/main.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { doubles, testConfig, type Clock, type Doubles } from "../live-doubles.js";
import { Harness } from "./harness.js";

let root: string;
let clock: Clock;
let fake: Doubles;
let scheduler: FifoScheduler;
/** Lab work in progress right now (live and witness together), and the most ever seen at once. */
let lab: { active: number; maxActive: number; order: string[] };

const ticks = async (n = 30): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function labWork<T>(name: string, action: () => Promise<T>): Promise<T> {
  lab.active += 1;
  lab.maxActive = Math.max(lab.maxActive, lab.active);
  lab.order.push(`${name}:start`);
  try {
    await ticks(3);
    return await action();
  } finally {
    lab.order.push(`${name}:end`);
    lab.active -= 1;
  }
}

/** The fake steps, with the lab step counted as lab work. */
function countedSteps(): Steps {
  const steps = fake.steps;
  return { ...steps, work: (dirs, call, skip) => (skip ? steps.work(dirs, call, skip) : labWork("live", () => steps.work(dirs, call, skip))) };
}

function service(steps: Steps = countedSteps()): LiveService {
  return new LiveService({
    config: testConfig(root),
    steps,
    now: () => clock.ms,
    sleep: async (ms) => {
      clock.ms += ms;
    },
    lab: scheduler,
  });
}

/** A witness job holding the single runner until `open()`; its ticket is the witness's to release. */
function witnessJob(): { readonly ticket: string; readonly open: () => void } {
  const taken = scheduler.reserve("witness");
  if (taken === "full") throw new Error("no capacity for the witness job");
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  scheduler.enqueue(taken.ticket, () => labWork("witness", () => gate));
  return { ticket: taken.ticket, open };
}

function stepReached(live: LiveService, id: string, key: string, state: string): Promise<void> {
  return new Promise((resolve) => {
    const check = (record: RunRecord): void => {
      if (record.steps.some((step) => step.key === key && step.state === state)) resolve();
    };
    live.subscribe(id, check);
    check(live.get(id)!.record);
  });
}

function created(live: LiveService, input: Record<string, unknown>): string {
  const answer = live.create(input, "198.51.100.7");
  if (!answer.ok) throw new Error(`not accepted: ${answer.error}`);
  return answer.record.id;
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-binding-"));
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
  fake = doubles(clock);
  scheduler = new FifoScheduler({ capacity: 2 });
  lab = { active: 0, maxActive: 0, order: [] };
  expect(initializeBudget(root, clock.ms)).toEqual({ ok: true });
});
afterEach(async () => {
  await scheduler.drain();
  rmSync(root, { recursive: true, force: true });
});

describe("a demo run and a witness execution never prove at the same time", () => {
  it("a verified run's lab step waits behind a running witness job, then runs; its ticket is given back", async () => {
    const witness = witnessJob();
    await ticks();
    expect(lab.order).toEqual(["witness:start"]);
    const live = service();
    const id = created(live, { scenario: "verified" });
    // The run pays and reaches its lab step, which is queued behind the witness job.
    await stepReached(live, id, "work", "running");
    await ticks();
    expect(fake.router.counts.purchase).toBe(1);
    expect(lab.order).toEqual(["witness:start"]);
    expect(scheduler.outstanding).toBe(2);
    witness.open();
    await live.idle();
    expect(live.get(id)!.record.result?.outcome).toBe("verified");
    expect(lab.order).toEqual(["witness:start", "witness:end", "live:start", "live:end"]);
    expect(lab.maxActive).toBe(1);
    // The live ticket is back; the witness's stays until the gateway publishes a terminal state.
    expect(scheduler.outstanding).toBe(1);
    expect(scheduler.holds(witness.ticket)).toBe(true);
  });

  it("a witness job enqueued while the live lab step runs waits for it", async () => {
    let witnessQueued = false;
    let release: (() => void) | undefined;
    const steps = countedSteps();
    const blocking: Steps = {
      ...steps,
      work: async (dirs, call, skip) => {
        if (!witnessQueued) {
          witnessQueued = true;
          const taken = scheduler.reserve("witness");
          if (taken === "full") throw new Error("no capacity");
          release = () => scheduler.release(taken.ticket);
          scheduler.enqueue(taken.ticket, () => labWork("witness", async () => undefined));
        }
        return steps.work(dirs, call, skip);
      },
    };
    const gated = service(blocking);
    const id = created(gated, { scenario: "verified" });
    await gated.idle();
    await scheduler.drain();
    expect(gated.get(id)!.record.result?.outcome).toBe("verified");
    expect(lab.order).toEqual(["live:start", "live:end", "witness:start", "witness:end"]);
    expect(lab.maxActive).toBe(1);
    release?.();
    expect(scheduler.outstanding).toBe(0);
  });

  it("capacity is taken before anything is paid: with every ticket held, a verified run waits unpaid, then runs when one is released", async () => {
    const first = scheduler.reserve("witness");
    const second = scheduler.reserve("witness");
    if (first === "full" || second === "full") throw new Error("no capacity");
    const live = service();
    const id = created(live, { scenario: "verified" });
    await ticks(60);
    expect(fake.router.counts.quote).toBe(0);
    expect(live.get(id)!.record.state).not.toBe("done");
    scheduler.release(first.ticket);
    await live.idle();
    expect(live.get(id)!.record.result?.outcome).toBe("verified");
    expect(scheduler.outstanding).toBe(1);
    scheduler.release(second.ticket);
  });

  it("the refused and skipped-api scenarios run no lab step and take no ticket, even with every ticket held", async () => {
    const first = scheduler.reserve("witness");
    const second = scheduler.reserve("witness");
    if (first === "full" || second === "full") throw new Error("no capacity");
    const live = service();
    const refused = created(live, { scenario: "refused" });
    const skipped = created(live, { scenario: "skipped-api" });
    await live.idle();
    expect(live.get(refused)!.record.result?.outcome).toBe("refused_before_payment");
    expect(live.get(skipped)!.record.result?.outcome).toBe("not_verified");
    expect(lab.order).toEqual([]);
    expect(scheduler.outstanding).toBe(2);
  });

  it("a run whose paid step fails before its lab step gives its ticket back", async () => {
    fake.router.tamperQuote = (quote) => {
      quote["pricing"]["total"] = "99999";
      quote["source"]["offer"]["amount"] = "99999";
      quote["private"]["inbound"]["total"] = "99999";
    };
    const live = service();
    const id = created(live, { scenario: "verified" });
    await live.idle();
    expect(live.get(id)!.record.result).toMatchObject({ outcome: "failed", paid: false });
    expect(lab.order).toEqual([]);
    expect(scheduler.outstanding).toBe(0);
  });

  it("a fenced scheduler (fatal witness stop): a new verified run is cancelled before paying", async () => {
    scheduler.fence();
    const live = service();
    const id = created(live, { scenario: "verified" });
    await live.idle();
    expect(live.get(id)!.record.result).toMatchObject({ outcome: "failed", reason: LAB_UNAVAILABLE, paid: false, payment: "none" });
    expect(fake.router.counts.quote).toBe(0);
    expect(live.status().remainingTodayAtomic).toBe("600000");
  });

  it("a fence after the run took its ticket but before its paid step: nothing is paid", async () => {
    const steps = countedSteps();
    const live = service({ ...steps, task: async (dirs, instruction) => {
      scheduler.fence();
      return steps.task(dirs, instruction);
    } });
    const id = created(live, { scenario: "verified" });
    await live.idle();
    expect(live.get(id)!.record.result).toMatchObject({ outcome: "failed", reason: LAB_UNAVAILABLE, paid: false, payment: "none" });
    expect(fake.router.counts.quote).toBe(0);
    expect(live.status().remainingTodayAtomic).toBe("600000");
  });

  it("a fence while the live lab step is queued: the step fails instead of waiting for ever, and nothing runs next to the witness job", async () => {
    const witness = witnessJob();
    const live = service();
    const id = created(live, { scenario: "verified" });
    await stepReached(live, id, "work", "running");
    await ticks();
    scheduler.fence();
    await live.idle();
    const record = live.get(id)!.record;
    expect(record.steps.find((step) => step.key === "work")?.state).toBe("failed");
    expect(record.result?.outcome).not.toBe("verified");
    expect(lab.order).toEqual(["witness:start"]);
    witness.open();
    await ticks();
    expect(lab.maxActive).toBe(1);
  });

  it("a stop while waiting for capacity cancels the run unpaid", async () => {
    const first = scheduler.reserve("witness");
    const second = scheduler.reserve("witness");
    if (first === "full" || second === "full") throw new Error("no capacity");
    const live = service();
    const id = created(live, { scenario: "verified" });
    await ticks(30);
    live.stop();
    await live.idle();
    expect(live.get(id)!.record.result).toMatchObject({ outcome: "failed", reason: "service_stopping", paid: false });
    expect(fake.router.counts.quote).toBe(0);
    expect(scheduler.outstanding).toBe(2);
  });
});

describe("startup of the shared witness (startShared)", () => {
  const harnesses: Harness[] = [];
  afterEach(() => {
    for (const h of harnesses.splice(0)) rmSync(h.root, { recursive: true, force: true });
  });
  const built = (): Harness => {
    const h = new Harness();
    harnesses.push(h);
    h.build();
    return h;
  };
  /** A demo service on the harness's scheduler: does a verified run still get to pay? */
  const verifiedRunOn = async (h: Harness): Promise<RunRecord> => {
    scheduler = h.scheduler;
    const live = service();
    const id = created(live, { scenario: "verified" });
    await live.idle();
    return live.get(id)!.record;
  };

  it("a successful start leaves the scheduler open to both sides", async () => {
    const h = built();
    expect(await startShared({ gateway: h.gateway, scheduler: h.scheduler })).toMatchObject({ ok: true });
    expect(h.scheduler.fenced).toBe(false);
    expect((await verifiedRunOn(h)).result?.outcome).toBe("verified");
  });

  it("a failed containment check fences the scheduler: no live lab step runs next to a possible leftover", async () => {
    const h = built();
    h.containment = () => ({ ok: false, reason: "cgroup_not_alone" });
    expect(await startShared({ gateway: h.gateway, scheduler: h.scheduler })).toEqual({ ok: false, reason: "cgroup_not_alone" });
    expect(h.scheduler.fenced).toBe(true);
    expect((await verifiedRunOn(h)).result).toMatchObject({ outcome: "failed", reason: LAB_UNAVAILABLE, paid: false });
    expect(fake.router.counts.quote).toBe(0);
  });

  it("a store owned by another live process (owner lock held) fences the scheduler", async () => {
    const h = built();
    h.store.tryLock({ pid: 999, bootId: h.bootId });
    h.alive.add(999);
    expect(await startShared({ gateway: h.gateway, scheduler: h.scheduler })).toEqual({ ok: false, reason: "owner_lock_held" });
    expect(h.scheduler.fenced).toBe(true);
  });

  it("a recovery that throws fences the scheduler and says recovery_failed", async () => {
    const h = built();
    h.store.list = () => {
      throw new Error("EIO");
    };
    expect(await startShared({ gateway: h.gateway, scheduler: h.scheduler })).toEqual({ ok: false, reason: "recovery_failed" });
    expect(h.scheduler.fenced).toBe(true);
  });
});

describe("agent tasks' paid calls use the same binding", () => {
  const dirs: RunDirs = { root: "/nonexistent", requesterHome: "/nonexistent/r", workerHome: "/nonexistent/w", handoffDir: "/nonexistent/h" };
  const agentSteps = (): AgentSteps => ({
    prepare: async () => ({ ok: true }),
    planCall: async () => ({ ok: true }),
    workCall: (_dirs, call) => labWork("task", async () => ({ ok: true, json: { call } })),
    verify: async () => ({ ok: true }),
    ledger: async () => ({ ok: true }),
    finish: async () => ({ ok: true }),
  });

  it("paceCall takes the ticket, workCall runs as a scheduler job behind a witness job, and the ticket is back after the job", async () => {
    const witness = witnessJob();
    const live = service();
    const gated = labGatedAgentSteps(agentSteps(), live);
    const submitted = live.submit({
      paid: true,
      run: async () => {
        const gate = await live.paceCall("task:t1:1");
        if (!gate.ok) return gate.reason;
        expect(scheduler.outstanding).toBe(2);
        const worked = await gated.workCall(dirs, 1);
        return worked.ok ? "worked" : "failed";
      },
      cancelled: (reason) => reason,
    });
    if (!submitted.ok) throw new Error("not submitted");
    await ticks();
    expect(lab.order).toEqual(["witness:start"]);
    witness.open();
    expect(await submitted.done).toBe("worked");
    expect(lab.order).toEqual(["witness:start", "witness:end", "task:start", "task:end"]);
    expect(lab.maxActive).toBe(1);
    expect(scheduler.outstanding).toBe(1);
  });

  it("a job that passed the gate but never reached its lab step gives its ticket back when it ends", async () => {
    const live = service();
    const submitted = live.submit({
      paid: true,
      run: async () => {
        const gate = await live.paceCall("task:t2:1");
        return gate.ok ? "gated" : gate.reason;
      },
      cancelled: (reason) => reason,
    });
    if (!submitted.ok) throw new Error("not submitted");
    expect(await submitted.done).toBe("gated");
    await live.idle();
    expect(scheduler.outstanding).toBe(0);
  });

  it("a fence after paceCall (e.g. during the ledger read): the gated planCall answers 'not signed' and never reaches the Router", async () => {
    const live = service();
    let planned = 0;
    const gated = labGatedAgentSteps({ ...agentSteps(), planCall: async () => {
      planned += 1;
      return { ok: true };
    } }, live);
    const submitted = live.submit({
      paid: true,
      run: async () => {
        const gate = await live.paceCall("task:t4:1");
        if (!gate.ok) return gate.reason;
        scheduler.fence();
        return gated.planCall(dirs, "mozilla", { method: "GET", host: "api.example.com", path: "/v1/price" });
      },
      cancelled: (reason) => reason,
    });
    if (!submitted.ok) throw new Error("not submitted");
    expect(await submitted.done).toEqual({ ok: false, json: { signed: false, stage: "lab", reason: LAB_UNAVAILABLE } });
    expect(planned).toBe(0);
    // The offline (refusal-only) plan-call is not affected: it cannot pay.
    expect(await gated.planCall(dirs, "mozilla", { method: "GET", host: "x.example.org", path: "/" }, { offline: true })).toEqual({ ok: true });
    expect(planned).toBe(1);
  });

  it("paceCall with a fenced scheduler refuses before anything is noted or paid", async () => {
    scheduler.fence();
    const live = service();
    expect(await live.paceCall("task:t3:1")).toEqual({ ok: false, reason: LAB_UNAVAILABLE });
  });
});

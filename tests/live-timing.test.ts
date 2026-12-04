/**
 * How long paid work takes is said from what the service measured on its own host, never as a fixed figure: the
 * median of its recent verified paid runs (and verified calls of agent tasks), with a range in words when nothing
 * was measured yet. The same figure feeds the queue estimate, `/api/status`, `/api`, `/llms.txt` and the MCP texts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { agentTaskTakes, apiDoc, llmsTxt } from "../live/src/guide.js";
import { NO_GUARD } from "../live/src/guard.js";
import { initializeBudget } from "../live/src/limits.js";
import { MCP_INSTRUCTIONS } from "../live/src/mcp.js";
import { paidRunTakes, type RunRecord } from "../live/src/model.js";
import { createLiveServer } from "../live/src/server.js";
import { LiveService } from "../live/src/service.js";
import type { Steps } from "../live/src/steps.js";
import { doubles, testConfig, type Clock } from "./live-doubles.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "live", "public");
const FALLBACK = "typically 20–90 seconds depending on the host";

let root: string;
let clock: Clock;
/** What the worker's step takes on "this host", in milliseconds of the test clock. */
let workMs: number;
let server: Server | undefined;

function service(): LiveService {
  const fake = doubles(clock);
  // A host on which a paid run takes `workMs` longer (a slow prover): the only thing that differs between hosts. The
  // time is added after the verdict, so the doubles' own deadlines for the session are not what is being tested.
  const steps: Steps = { ...fake.steps, ledger: async (dirs) => { clock.ms += workMs; return fake.steps.ledger(dirs); } };
  return new LiveService({ config: testConfig(root), steps, now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) });
}

async function run(live: LiveService, scenario: "verified" | "skipped-api" | "refused"): Promise<RunRecord> {
  const created = live.create({ scenario, api: "eth-snapshot" }, "198.51.100.1");
  if (!created.ok) throw new Error(created.error);
  await live.idle();
  // Runs of this test are a few minutes apart: the Router's limits are never in the way.
  clock.ms += 200_000;
  return live.get(created.record.id)!.record;
}

const secondsOf = (record: RunRecord): number => Math.round((Date.parse(record.finishedAt!) - Date.parse(record.startedAt!)) / 1000);

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-timing-"));
  clock = { ms: Date.UTC(2026, 11, 4, 12, 0, 5) };
  workMs = 80_000;
  expect(initializeBudget(root, clock.ms)).toEqual({ ok: true });
});
afterEach(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolve) => {
      server!.closeAllConnections();
      server!.close(() => resolve());
    });
    server = undefined;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("how long a paid run takes is measured, not assumed", () => {
  it("says a range in words until a verified run has finished on this host", () => {
    const live = service();
    expect(live.typicalPaidSeconds()).toBeUndefined();
    expect(live.status().typicalPaidRunSeconds).toBeUndefined();
    expect(live.status().paidRunTakes).toBe(FALLBACK);
    expect(paidRunTakes(undefined)).toBe(FALLBACK);
    for (const text of [llmsTxt(testConfig(root)), JSON.stringify(apiDoc(testConfig(root)))]) {
      expect(text).toContain(FALLBACK);
      expect(text).not.toMatch(/about 20 seconds|takes about 20/);
    }
  });

  it("reports the median of the recent verified runs, on a slow host as on a fast one", async () => {
    const live = service();
    const slow = await run(live, "verified");
    expect(slow.result?.outcome).toBe("verified");
    // About 80 s on this "host", and that is what the service says — not 20.
    expect(secondsOf(slow)).toBeGreaterThanOrEqual(80);
    expect(live.typicalPaidSeconds()).toBe(secondsOf(slow));
    workMs = 20_000;
    const fast = await run(live, "verified");
    workMs = 50_000;
    const middle = await run(live, "verified");
    // Three measurements: the median is the middle one, whatever the order.
    expect(live.typicalPaidSeconds()).toBe(secondsOf(middle));
    expect(secondsOf(fast)).toBeLessThan(secondsOf(middle));
    expect(live.status()).toMatchObject({ typicalPaidRunSeconds: secondsOf(middle), paidRunTakes: `about ${secondsOf(middle)} seconds on this host (the median of its last few verified runs)` });
  });

  it("measures verified runs only: a refused run, or one without a proof, is not what a paid run takes", async () => {
    const live = service();
    workMs = 5_000;
    expect((await run(live, "refused")).result?.outcome).toBe("refused_before_payment");
    expect((await run(live, "skipped-api")).result?.outcome).toBe("not_verified");
    expect(live.typicalPaidSeconds()).toBeUndefined();
    expect(live.status().paidRunTakes).toBe(FALLBACK);
  });

  it("keeps the measure of its stored runs across a restart, and ignores nonsense durations", async () => {
    const first = service();
    const record = await run(first, "verified");
    const next = service();
    expect(next.typicalPaidSeconds()).toBe(secondsOf(record));
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 4_000_000]) next.notePaidDuration(bad);
    expect(next.typicalPaidSeconds()).toBe(secondsOf(record));
    // An even number of measurements: the median is between the two in the middle.
    next.notePaidDuration(secondsOf(record) * 1000 + 10_000);
    expect(next.typicalPaidSeconds()).toBe(secondsOf(record) + 5);
  });

  it("uses the measured figure for the queue estimate and shows it next to it", async () => {
    const live = service();
    const record = await run(live, "verified");
    const typical = secondsOf(record);
    // Two paid runs queued behind nothing: the second waits about one measured run.
    const a = live.create({ scenario: "verified", api: "eth-snapshot" }, "198.51.100.2");
    const b = live.create({ scenario: "verified", api: "eth-snapshot" }, "198.51.100.3");
    if (!a.ok || !b.ok) throw new Error("not accepted");
    expect(b.queue).toMatchObject({ position: 2, typicalPaidRunSeconds: typical });
    expect(b.queue.etaSeconds).toBeGreaterThanOrEqual(typical);
    await live.idle();
  });

  it("the guides, the status and the page's data carry the measured figure; agent tasks state it per call and per task", async () => {
    const live = service();
    const record = await run(live, "verified");
    const typical = secondsOf(record);
    const config = testConfig(root);
    server = createLiveServer({ config, service: live, guard: NO_GUARD, publicDir, advertiseAgentTasks: true });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const guide = await (await fetch(`${base}/llms.txt`)).text();
    expect(guide).toContain(`about ${typical} seconds on this host (the median of its last few verified runs)`);
    expect(guide).toContain(`one paid call takes about ${typical} seconds on this host`);
    expect(guide).toContain(`a task of 2 calls about ${2 * typical} seconds and one of 3 about ${3 * typical} seconds`);
    expect(guide).not.toMatch(/about 20 seconds|takes about 20/);
    const api = (await (await fetch(`${base}/api`)).json()) as { timing: { typicalPaidRunSeconds: number; paidRun: string; agentTask: string } };
    expect(api.timing).toMatchObject({ typicalPaidRunSeconds: typical });
    expect(api.timing.agentTask).toBe(agentTaskTakes(typical));
    const status = (await (await fetch(`${base}/api/status`)).json()) as { typicalPaidRunSeconds: number; paidRunTakes: string };
    expect(status).toMatchObject({ typicalPaidRunSeconds: typical, paidRunTakes: paidRunTakes(typical) });
    // The page shows the service's words next to the status and the queue position.
    const script = await (await fetch(`${base}/app.js`)).text();
    expect(script).toContain("status.paidRunTakes");
    expect(script).toContain("view.queue.typicalPaidRunSeconds");
  });

  it("tells an MCP client that a call may take over a minute and to poll task_status rather than retry", () => {
    expect(MCP_INSTRUCTIONS).toContain("over a minute");
    expect(MCP_INSTRUCTIONS).toContain("task_status");
    expect(MCP_INSTRUCTIONS).toContain("second paid call");
    expect(agentTaskTakes(undefined)).toContain(FALLBACK);
    expect(agentTaskTakes(80)).toContain("a task of 2 calls about 160 seconds and one of 3 about 240 seconds");
  });
});

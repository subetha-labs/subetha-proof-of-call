/**
 * The operator's resolution (`WorkerExecutor.resolve`, behind `main.ts executor-resolve <key>`) can answer
 * `unconfirmed` AFTER part of it is done (specs/worker-executor-tasks.md section 10, "Open code item"; runbook
 * live/DEPLOY.md, "Quarantine and executor-resolve", exit 1). With the WK2 doubles (the fake runner, a real execution
 * store), the slot release is made to fail once:
 *
 *  - an execution-origin quarantine: its run directory is removed and the quarantine (with the record) resolved, THEN
 *    the slot release fails → `unconfirmed`;
 *  - an execution record: its run directory is removed and the record published `cleanup: "done"`, THEN the slot
 *    release fails → `unconfirmed`.
 *
 * In both, the key is no longer outstanding afterwards (a second `resolve` says `unknown`) and the next start is ready.
 * So the command's exit-1 lines must not say that nothing was changed — their exact text is asserted against the real
 * command in `executor-kill.test.ts`; this file shows that the `unconfirmed` outcome they are printed for really does
 * follow a change. The command prints the same fixed lines for every `unconfirmed` outcome.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Clock, makeBed, makeFakeRunner, plantExecution, removeTempDirs, type Bed, type FakeHarness } from "./executor-fakes.js";

let clock: Clock;
let harness: FakeHarness;
const beds: Bed[] = [];

async function open(previous?: Bed): Promise<Bed> {
  const bed = await makeBed(harness, clock, {}, previous);
  beds.push(bed);
  return bed;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const bed of beds.splice(0)) {
    await bed.executor.idle();
    bed.executor.stop();
    bed.store.close();
  }
  await harness?.close();
  removeTempDirs();
});

const failReleaseOnce = (bed: Bed): void => {
  vi.spyOn(bed.store, "releaseSlot").mockImplementationOnce(() => {
    throw new Error("injected store write failure");
  });
};

describe("executor-resolve: `unconfirmed` after part of the resolution is done", () => {
  it("an execution-origin quarantine holding the slot: cleaned and resolved, then the slot release fails → unconfirmed; the key is no longer outstanding", async () => {
    clock = new Clock();
    harness = await makeFakeRunner({ clock: clock.now });
    let bed = await open();
    const alive = await harness.liveGroup();
    const record = plantExecution(bed, harness, clock, "t-part-q", { supervisors: [alive], cleanup: "unconfirmed" });
    clock.nowMs = record.recordRetainUntilMs + 1;
    bed.executor.collect();
    expect(bed.store.readQuarantine("t-part-q-1")).toMatchObject({ origin: "execution", holdsSlot: true });
    await harness.endGroup(alive);

    failReleaseOnce(bed);
    expect(await bed.executor.resolve("t-part-q-1")).toBe("unconfirmed");
    // Changed all the same: the run directory is gone and the quarantine (with its record) is resolved.
    expect(existsSync(path.join(harness.runDir, record.runToken))).toBe(false);
    expect(bed.store.readQuarantine("t-part-q-1")).toBeUndefined();
    expect(bed.store.read("t-part-q", 1)?.kind).not.toBe("record");
    expect(bed.executor.enabled()).toBe(false);
    // The key does not remain outstanding.
    expect(await bed.executor.resolve("t-part-q-1")).toBe("unknown");
    bed = await open(bed);
    expect(bed.report).toEqual({ enabled: true, reasons: [] });
  });

  it("an execution record: cleaned and published `cleanup: \"done\"`, then the slot release fails → unconfirmed; the key is no longer outstanding", async () => {
    clock = new Clock();
    harness = await makeFakeRunner({ clock: clock.now });
    let bed = await open();
    const alive = await harness.liveGroup();
    const record = plantExecution(bed, harness, clock, "t-part-r", { supervisors: [alive], cleanup: "unconfirmed" });
    await harness.endGroup(alive);

    failReleaseOnce(bed);
    expect(await bed.executor.resolve("t-part-r-1")).toBe("unconfirmed");
    expect(existsSync(path.join(harness.runDir, record.runToken))).toBe(false);
    const after = bed.store.read("t-part-r", 1);
    expect(after?.kind === "record" && after.record.cleanup).toBe("done");
    expect(await bed.executor.resolve("t-part-r-1")).toBe("unknown");
    bed = await open(bed);
    expect(bed.report).toEqual({ enabled: true, reasons: [] });
  });
});

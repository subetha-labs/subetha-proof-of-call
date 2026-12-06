/**
 * WK3: the storage cases of WET-8 that need the REAL runner and real processes (design 7.1, mechanisms 1 to 3; 7.4).
 *
 * On a real size-capped filesystem where this host can make one (a 16 MiB disk image on macOS, a tmpfs on Linux as
 * root; acquired in the suite's own setup, detached and confirmed in its teardown): the real filesystem checks pass and
 * a whole call runs there; contents are judged by reconciliation, never by the filesystem check — (a) recoverable crash
 * residue is removed and readiness reached, (b) the same residue on a run root that fails its cap check is removed all
 * the same and the executor is off for the cap reason only, (c) unexpected contents are quarantined and nothing is
 * deleted; a stand-in that writes without pause is stopped by the FILESYSTEM's size (`failed{storage: run_fs_full}`).
 *
 * On any filesystem: the same residue on a run root that is not a mount of its own; (d) a run root that cannot be
 * listed; a missing run root; a slower writer stopped by the poll at 90% (`failed{storage: run_bytes}`); a stand-in
 * writing one large file OUTSIDE the run root stopped by the per-file limit.
 *
 * Here the filesystem checks are the real `checkRunRoot` (WK2's beds stub it). Where no capped filesystem can be made
 * the first suite is skipped and shows as skipped.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { ExecutionStore, unownedQuarantineKey, type ExecutionRecord, type ExecutorBounds } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor, type ExecutorConfig, type RunResult, type StoredTaskView } from "../../agents/worker-service/src/executor.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import { listProcesses } from "../../packages/runtime/src/gated-exec.js";
import { admitCall, bedView, Clock, DEAD_PID, makeKeys, plantExecution, removeTempDirs, secretOf, tempDir, type Bed } from "./executor-fakes.js";
import { attachCappedMount, CAN_MOUNT, detachCappedMount, emptyRunRoot, isMounted, makeRealHarness, plaintextLeft, type CappedMount, type RealHarness, type RealHarnessOptions } from "./executor-kill-daemon.js";

const MIB = 1024 * 1024;

/**
 * The stand-in of the writer cases (`control.mode`): `fill` writes `<executor-dir>/fill-0.bin` until the filesystem
 * refuses even a 512-byte piece;
 * `hold` writes `control.files` files of `control.bytes` each there and then stays alive; `outside` writes
 * `control.bytes` to `control.outsideFile`.
 * It notes what happened in `control.noteFile` (outside the run root) and exits 9 when a write failed.
 */
const WRITER = `
import { appendFileSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
const control = JSON.parse(readFileSync(process.env.DELIVERY_SRS_DAT, "utf8"));
const args = process.argv.slice(2);
const dir = args[args.indexOf("--executor-dir") + 1];
appendFileSync(control.counterFile, args[0] + " " + path.basename(path.dirname(dir)) + "\\n");
const note = (text) => appendFileSync(control.noteFile, text + "\\n");
const piece = Buffer.alloc(64 * 1024, 0x61);
let written = 0;
if (control.mode === "fill") {
  // To the last block: when a piece no longer fits, smaller ones are written until those are refused too.
  const fd = openSync(path.join(dir, "fill-0.bin"), "w");
  let code = "none";
  for (const size of [piece.length, 4096, 512]) {
    try {
      for (;;) written += writeSync(fd, piece.subarray(0, size));
    } catch (error) {
      code = error.code;
    }
  }
  note("error " + code + " after " + written);
  process.exit(9);
}
try {
  for (let index = 0; index < (control.files ?? 1); index += 1) {
    const fd = openSync(control.mode === "outside" ? control.outsideFile : path.join(dir, "fill-" + index + ".bin"), "w");
    for (let inFile = 0; inFile < (control.bytes ?? Number.MAX_SAFE_INTEGER); ) {
      const count = writeSync(fd, piece);
      inFile += count;
      written += count;
    }
    fsyncSync(fd);
  }
  note("written " + written);
} catch (error) {
  note("error " + error.code + " after " + written);
  process.exit(9);
}
if (control.mode === "hold") setInterval(() => {}, 1000);
else process.exit(0);
`;

let clock: Clock;
let harness: RealHarness | undefined;
const beds: Bed[] = [];

/** A bed like WK2's `makeBed`, with the REAL filesystem checks (`storage: "capped"`, no stub). */
async function openBed(over: { bounds?: Partial<ExecutorBounds>; previous?: Bed } = {}): Promise<Bed> {
  const real = harness!;
  const previous = over.previous;
  const keys = previous?.keys ?? makeKeys();
  const execDir = previous?.execDir ?? path.join(tempDir("poc-wk3-exec-"), "executions");
  const views = previous?.views ?? new Map<string, StoredTaskView>();
  if (previous !== undefined) {
    previous.executor.stop();
    // Gone as after SIGKILL: the lock names a dead process.
    writeFileSync(path.join(previous.execDir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: clock.nowMs }));
  }
  const store = new ExecutionStore(execDir, { ...executorBoundsV1(), ...over.bounds }, clock.now);
  const logs: string[] = previous?.logs ?? [];
  const signed: string[] = [];
  const config: ExecutorConfig = { on: true, witnessOrigins: [real.witnessOrigin], deliveryBin: real.standIn.file, srsDat: real.standIn.controlFile, deliverySha256: real.deliverySha256, runDir: real.runDir, executionDir: execDir, storage: "capped" };
  const executor = new WorkerExecutor({
    store, runner: real.runner, sign: (text) => keys.worker.signText(text), address: keys.worker.address, config, now: clock.now, taskOf: (taskId) => views.get(taskId), log: (line) => logs.push(line), collectEveryMs: 0,
  });
  const report = await executor.startup();
  const bed: Bed = { harness: real, keys, execDir, store, executor, runner: real.runner, views, logs, signed, report };
  beds.push(bed);
  return bed;
}

async function setup(options: RealHarnessOptions): Promise<RealHarness> {
  clock = new Clock();
  harness = await makeRealHarness({ clock: clock.now }, options);
  return harness;
}

afterEach(async () => {
  for (const bed of beds.splice(0)) {
    await bed.executor.idle();
    bed.executor.stop();
    bed.store.close();
  }
  await harness?.close();
  harness = undefined;
  removeTempDirs();
});

/** An admitted record for a call run straight through the runner (it reads the tokens, ids and times; no store is involved). */
const bareRecord = (taskId: string): ExecutionRecord => ({
  version: "subetha-worker-execution-v1", taskId, seq: 1, taskSecretSha256: sha256Hex(secretOf(taskId)), taskDeadlineAtMs: clock.nowMs + 3_600_000, handoverSha256: sha256Hex(`handover-${taskId}`),
  paymentId: `pay-${taskId}`, grantSha256: sha256Hex(`grant-${taskId}`), state: "admitted", runToken: `run${sha256Hex(taskId).slice(0, 20)}`, supervisors: [],
  bundleRetainUntilMs: clock.nowMs + 4_200_000, recordRetainUntilMs: clock.nowMs + 90_000_000, cleanup: "pending", admittedAtMs: clock.nowMs, updatedAtMs: clock.nowMs,
});
const failure = (result: RunResult): string => (result.outcome === "failed" ? `${result.failure.stage}:${result.failure.reason}` : "bundle");
const recordOf = (bed: Bed, taskId: string) => {
  const found = bed.store.read(taskId, 1);
  if (found?.kind !== "record") throw new Error(`no record of ${taskId}`);
  return found.record;
};
const reserveNew = (bed: Bed, taskId: string) => {
  bed.views.set(taskId, bedView(bed, taskId, { seq: 1 }));
  return bed.executor.reserve({ taskId, taskSecret: secretOf(taskId), seq: 1 }, bed.views.get(taskId));
};
const tokenBearers = async (real: RealHarness): Promise<number> => {
  const tokens = real.supervisors().map((entry) => entry.identity.token);
  return (await listProcesses()).filter((entry) => tokens.some((token) => entry.command.includes(token))).length;
};

describe.skipIf(!CAN_MOUNT)("WET-8 storage on a real size-capped run root (disk image on macOS, tmpfs on Linux as root)", () => {
  let capped: CappedMount | undefined;
  let mount = "";

  // Acquired in the suite's own setup, so a run that selects no test of this suite never mounts anything.
  beforeAll(() => {
    capped = attachCappedMount();
    mount = capped.mount;
  }, 120_000);
  afterAll(() => {
    if (capped !== undefined) detachCappedMount(capped);
    capped = undefined;
  }, 120_000);
  afterEach(() => {
    if (mount !== "" && isMounted(mount)) emptyRunRoot(mount);
  });
  const freeBytes = (): number => {
    const stats = statfsSync(mount);
    return stats.bfree * stats.bsize;
  };
  const totalBytes = (): number => {
    const stats = statfsSync(mount);
    return stats.blocks * stats.bsize;
  };

  it("the real filesystem checks pass and a whole call runs there: the bundle is copied OUT of the run root, which is empty again afterwards", async () => {
    const real = await setup({ runDir: mount });
    const bed = await openBed();
    expect(bed.report).toEqual({ enabled: true, reasons: [] });
    expect(totalBytes()).toBeLessThanOrEqual(executorBoundsV1().runFsBytesMax);
    await admitCall(bed, clock, "s-ok");
    await bed.executor.idle();
    expect(recordOf(bed, "s-ok")).toMatchObject({ state: "bundle_ready", cleanup: "done" });
    expect(readdirSync(mount)).toEqual([]);
    // The service's own copy lives in the execution directory, on another filesystem.
    expect(existsSync(path.join(bed.execDir, "s-ok-1.bundle"))).toBe(true);
    expect(statSync(bed.execDir).dev).not.toBe(statSync(mount).dev);
    expect(plaintextLeft([mount, bed.execDir], [real.standIn.marker, `CREDENTIAL-MARKER-${real.standIn.marker}`])).toEqual({ named: [], marked: [] });
    expect(reserveNew(bed, "s-next")).toMatchObject({ ok: true });
  });

  it("(a) recoverable crash residue — the directory of a record with cleanup pending, its group gone — is removed, readiness is reached, a new reservation is granted", async () => {
    const real = await setup({ runDir: mount });
    let bed = await openBed();
    const gone = await real.goneGroup();
    const record = plantExecution(bed, real, clock, "s-a", { supervisors: [gone], attachSentAtMs: clock.nowMs, state: "attached" });
    expect(readdirSync(mount)).toEqual([record.runToken]);
    bed = await openBed({ previous: bed });
    expect(bed.report).toEqual({ enabled: true, reasons: [] });
    expect(recordOf(bed, "s-a")).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" }, cleanup: "done" });
    expect(readdirSync(mount)).toEqual([]);
    expect(reserveNew(bed, "s-a2")).toMatchObject({ ok: true });
  });

  it("(b) the same residue on a run root that FAILS its cap check is removed all the same; the executor is off for the cap reason only", async () => {
    const real = await setup({ runDir: mount });
    let bed = await openBed();
    const gone = await real.goneGroup();
    const record = plantExecution(bed, real, clock, "s-b", { supervisors: [gone], attachSentAtMs: clock.nowMs });
    writeFileSync(path.join(mount, record.runToken, "order_final.json"), "CREDENTIAL-MARKER-left-behind");
    // The same filesystem, judged against a smaller bound: it is not capped at that bound.
    bed = await openBed({ previous: bed, bounds: { runFsBytesMax: 8 * MIB } });
    expect(bed.report).toEqual({ enabled: false, reasons: ["run_root_not_capped"] });
    expect(recordOf(bed, "s-b")).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" }, cleanup: "done" });
    expect(readdirSync(mount)).toEqual([]);
    expect(plaintextLeft([mount], ["CREDENTIAL-MARKER-left-behind"])).toEqual({ named: [], marked: [] });
    expect(bed.store.slotHolder()).toBeUndefined();
    expect(reserveNew(bed, "s-b2")).toEqual({ ok: false, reason: "executor_off" });
  });

  it("(c) unexpected contents — a directory no record names, a stray file — are never deleted: quarantined, the executor off until the operator resolves each", async () => {
    await setup({ runDir: mount });
    mkdirSync(path.join(mount, "nobody-owns-this"));
    writeFileSync(path.join(mount, "nobody-owns-this", "inside"), "left");
    writeFileSync(path.join(mount, "stray-file"), "left");
    let bed = await openBed();
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("cleanup_unconfirmed");
    expect(bed.report.reasons).not.toContain("run_root_not_capped");
    for (let restarts = 0; restarts < 2; restarts += 1) {
      bed = await openBed({ previous: bed });
      expect(bed.report.enabled).toBe(false);
      expect(readFileSync(path.join(mount, "nobody-owns-this", "inside"), "utf8")).toBe("left");
      expect(readFileSync(path.join(mount, "stray-file"), "utf8")).toBe("left");
    }
    expect(bed.store.list().quarantine.map((record) => record.entryName).sort()).toEqual(["nobody-owns-this", "stray-file"]);
    expect(reserveNew(bed, "s-c")).toEqual({ ok: false, reason: "executor_off" });
    expect(await bed.executor.resolve(unownedQuarantineKey("nobody-owns-this"))).toBe("resolved");
    expect(bed.executor.enabled()).toBe(false);
    expect(await bed.executor.resolve(unownedQuarantineKey("stray-file"))).toBe("resolved");
    expect(readdirSync(mount)).toEqual([]);
    expect(bed.executor.enabled()).toBe(true);
    expect(reserveNew(bed, "s-c")).toMatchObject({ ok: true });
  });

  it("an unrelated failure with little room left is NOT reported as storage: under 1% free, a session that exits non-zero for its own reasons stays failed{session: session_failed}", async () => {
    const real = await setup({ runDir: mount });
    // All but 96 KiB of the filesystem is taken: far less than 1% is free, yet a write still succeeds.
    const filler = Math.floor((freeBytes() - 96 * 1024) / 4096) * 4096;
    writeFileSync(path.join(mount, "filler.bin"), Buffer.alloc(filler, 0x61));
    expect(freeBytes()).toBeLessThan(totalBytes() / 100);
    expect(freeBytes()).toBeGreaterThanOrEqual(64 * 1024);
    real.standIn.control({ session: { exit: 1 } });
    const record = bareRecord("s-low");
    const result = await real.runner.run(await real.prepareCall(record, clock.nowMs), async () => undefined);
    expect(failure(result)).toBe("session:session_failed");
    expect(real.standIn.starts("executor-session")).toHaveLength(1);
    expect(await real.runner.cleanup({ ...record, supervisors: real.supervisors().map((entry) => entry.identity) })).toBe("done");
    // The runner's probe left nothing behind; only the test's own filler remains.
    expect(readdirSync(mount)).toEqual(["filler.bin"]);
  }, 60_000);

  it("a stand-in that writes without pause is stopped by the FILESYSTEM's size: its write fails with ENOSPC, the call ends failed{storage: run_fs_full}, and cleanup gives the space back", async () => {
    // The poll is taken out of the picture (one hour): the claim tested is the filesystem's cap, not the poll.
    const real = await setup({ runDir: mount, scriptSource: WRITER, pollMs: 3_600_000 });
    const noteFile = path.join(real.base, "note.txt");
    real.standIn.control({ mode: "fill", noteFile });
    const bed = await openBed();
    expect(bed.report).toEqual({ enabled: true, reasons: [] });
    const freeBefore = freeBytes();
    await admitCall(bed, clock, "s-full");
    await bed.executor.idle();
    const record = recordOf(bed, "s-full");
    expect(record).toMatchObject({ state: "failed", failure: { stage: "storage", reason: "run_fs_full" }, cleanup: "done" });
    expect(record.statement?.text).toContain("reason: storage:run_fs_full");
    // The writer's own account: the filesystem refused the write, after less than the filesystem's size.
    const note = /^error (\w+) after (\d+)$/m.exec(readFileSync(noteFile, "utf8"));
    expect(note?.[1]).toBe("ENOSPC");
    expect(Number(note?.[2])).toBeGreaterThan(8 * MIB);
    expect(Number(note?.[2])).toBeLessThanOrEqual(totalBytes());
    expect(real.standIn.starts("executor-session")).toHaveLength(1);
    expect(real.standIn.starts("executor-prove")).toEqual([]);
    expect(readdirSync(mount)).toEqual([]);
    expect(freeBytes()).toBeGreaterThanOrEqual(freeBefore - 64 * 1024);
    expect(await tokenBearers(real)).toBe(0);
    expect(reserveNew(bed, "s-after-full")).toMatchObject({ ok: true });
  }, 60_000);
});

describe("WET-8 storage with the real runner, on any filesystem", () => {
  it("a run root that is NOT a mount of its own: the executor is off (`run_root_same_filesystem`), and crash residue is still removed", async () => {
    const real = await setup({});
    let bed = await openBed();
    expect(bed.report).toEqual({ enabled: false, reasons: ["run_root_same_filesystem"] });
    const gone = await real.goneGroup();
    const record = plantExecution(bed, real, clock, "u-same", { supervisors: [gone], state: "proving", attachSentAtMs: clock.nowMs });
    bed = await openBed({ previous: bed });
    expect(bed.report).toEqual({ enabled: false, reasons: ["run_root_same_filesystem"] });
    expect(recordOf(bed, "u-same")).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "prove_interrupted" }, cleanup: "done" });
    expect(existsSync(path.join(real.runDir, record.runToken))).toBe(false);
    // No proof was started for the interrupted one.
    expect(real.actions()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("(d) a run root that cannot be listed: cleanup stays outstanding and nothing is marked done; the next start, with the run root back, cleans it", async () => {
    const real = await setup({});
    let bed = await openBed();
    const gone = await real.goneGroup();
    const record = plantExecution(bed, real, clock, "u-list", { supervisors: [gone], attachSentAtMs: clock.nowMs });
    chmodSync(real.runDir, 0o000);
    try {
      bed = await openBed({ previous: bed });
      expect(bed.report.enabled).toBe(false);
      expect(bed.report.reasons).toContain("run_root_inaccessible");
      // The interrupted call is over, but its cleanup is not claimed.
      expect(recordOf(bed, "u-list")).toMatchObject({ state: "failed", cleanup: "pending" });
      expect(bed.store.slotHolder()).toEqual({ key: "u-list-1", kind: "execution" });
    } finally {
      chmodSync(real.runDir, 0o700);
    }
    expect(existsSync(path.join(real.runDir, record.runToken))).toBe(true);
    bed = await openBed({ previous: bed });
    expect(recordOf(bed, "u-list")).toMatchObject({ state: "failed", cleanup: "done" });
    expect(readdirSync(real.runDir)).toEqual([]);
    expect(bed.store.slotHolder()).toBeUndefined();
  });

  it("a missing run root: the executor is not enabled, with the named reason; nothing is created in its place", async () => {
    const real = await setup({});
    rmSync(real.runDir, { recursive: true });
    const bed = await openBed();
    expect(bed.report.enabled).toBe(false);
    expect(bed.report.reasons).toContain("run_root_missing");
    expect(existsSync(real.runDir)).toBe(false);
    expect(reserveNew(bed, "u-missing")).toEqual({ ok: false, reason: "executor_off" });
  });

  it("mechanism 3: a writer that passes 90% of the bound is stopped by the poll — failed{storage: run_bytes} — and its group is gone", async () => {
    const bound = 4 * MIB;
    const real = await setup({ scriptSource: WRITER, bounds: { runFsBytesMax: bound } });
    const noteFile = path.join(real.base, "note.txt");
    // Two files of 1.875 MiB: 3.75 MiB in all, above 90% of 4 MiB, each below the per-file limit (also where the
    // shell halves it); then the stand-in stays alive.
    real.standIn.control({ mode: "hold", files: 2, bytes: 1.875 * MIB, noteFile });
    const record = bareRecord("u-poll");
    const result = await real.runner.run(await real.prepareCall(record, clock.nowMs), async () => undefined);
    expect(failure(result)).toBe("storage:run_bytes");
    // It was stopped from outside, at or after the 90% mark: no write of its own had failed. (The poll may catch it
    // during its last pieces, before it notes that it wrote everything; it never notes an error.)
    expect(existsSync(noteFile) ? readFileSync(noteFile, "utf8") : "").toMatch(/^(written 3932160\n)?$/);
    expect(real.standIn.starts("executor-session")).toHaveLength(1);
    expect(real.standIn.starts("executor-prove")).toEqual([]);
    expect(await real.runner.cleanup({ ...record, supervisors: real.supervisors().map((entry) => entry.identity) })).toBe("done");
    expect(readdirSync(real.runDir)).toEqual([]);
    expect(await tokenBearers(real)).toBe(0);
  }, 60_000);

  it("mechanism 2: a stand-in writing one large file OUTSIDE the run root is stopped by the per-file limit the runner sets (RUN_FS_BYTES_MAX)", async () => {
    const bound = 1 * MIB;
    const real = await setup({ scriptSource: WRITER, bounds: { runFsBytesMax: bound } });
    const noteFile = path.join(real.base, "note.txt");
    const outsideFile = path.join(real.base, "outside.bin");
    real.standIn.control({ mode: "outside", bytes: 8 * MIB, outsideFile, noteFile });
    const record = bareRecord("u-fsize");
    const result = await real.runner.run(await real.prepareCall(record, clock.nowMs), async () => undefined);
    // Nothing under the run root grew, so neither the poll nor the filesystem ended it: the limit did.
    expect(failure(result)).toBe("session:session_failed");
    expect(readFileSync(noteFile, "utf8")).toMatch(/^error EFBIG after \d+\n$/);
    // 1 MiB where `sh` counts 1024-byte blocks, half of it where it counts 512: never more than the bound.
    const size = statSync(outsideFile).size;
    expect(size).toBeLessThanOrEqual(bound);
    expect([bound / 2, bound]).toContain(size);
    expect(await real.runner.cleanup({ ...record, supervisors: real.supervisors().map((entry) => entry.identity) })).toBe("done");
  }, 60_000);
});

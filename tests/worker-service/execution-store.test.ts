/**
 * WK1: the worker's execution store (specs/worker-executor-design.md 7.1, 7.3, 7.4; tasks 4A). The store, accounting
 * and retention parts of WET-8, and the store's share of WET-9's rules (the slot through a quarantine, nothing
 * deleted while cleanup is outstanding, a crash at every write boundary).
 *
 * The clock is injected; there is no sleep and no timer. A "crash" is a throw from the store's `crashAt` seam at one
 * named write boundary; a "restart" abandons that instance (its lock rewritten as a dead process's) and builds a new
 * store over the same directory.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { tsxLoaderUrl } from "../../agents/requester-mcp/src/workers.js";
import { fsHooks, sha256Hex } from "../../packages/runtime/src/fsutil.js";
import {
  ACCOUNTING_BLOCK_BYTES, ExecutionStore, ExecutionStoreError, executionKey, executionStoreFs, LOCK_MAINTENANCE_BYTES, MAX_EXECUTION_RECORD_BYTES, validEntryName, MAX_QUARANTINE_RECORD_BYTES, MAX_RETAINED_BUNDLE_BYTES,
  parseExecutionRecord, parseQuarantineRecord, unownedQuarantineKey,
  type ExecutionRecord, type ExecutorBounds, type QuarantineRecord, type StorePoint, type SupervisorIdentityRef,
} from "../../agents/worker-service/src/execution-store.js";

const KIB = 1024;
const MIB = 1024 * 1024;
/** The values of design 7.1 (`WORKER_EXECUTOR_BOUNDS_V1`), restated here: this task imports nothing from the protocol module. */
const BOUNDS: ExecutorBounds = {
  reservationMs: 120_000, executionMaxMs: 240_000, runFsBytesMax: 32 * MIB, execDirBytesMax: 16 * MIB, callDataReserveBytes: 640 * KIB,
  bundleRetainAfterDeadlineMs: 600_000, recordRetainAfterDeadlineMs: 86_400_000, deletionGraceMs: 120_000, maxExecutionRecords: 256,
};
const T0 = 1_800_000_000_000;
const TASK_WALL_MS = 3_600_000;
const BLOCK = ACCOUNTING_BLOCK_BYTES;

/** The pid of a process that has exited: what a killed instance's lock names. */
const DEAD_PID = spawnSync(process.execPath, ["-e", "0"]).pid;

let nowMs = T0;
const clock = () => nowMs;
let dirs: string[] = [];
let stores: ExecutionStore[] = [];
const realWrite = fsHooks.write;
const realFsyncDir = fsHooks.fsyncDir;

function freshDir(): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "poc-exec-store-")), "executions");
  dirs.push(path.dirname(dir));
  return dir;
}
function open(dir: string, bounds: ExecutorBounds = BOUNDS): ExecutionStore {
  const store = new ExecutionStore(dir, bounds, clock);
  stores.push(store);
  store.lock();
  return store;
}
/** The instance is gone as after SIGKILL: nothing is flushed or released, its lock names a dead process. */
function restart(store: ExecutionStore, bounds: ExecutorBounds = store.bounds): ExecutionStore {
  store.crashAt = undefined;
  writeFileSync(path.join(store.dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: nowMs }));
  return open(store.dir, bounds);
}
/** The baton directory (`executor.lock.acquire/`, permanent once made) is left out: it is there in every state. */
const ACQUIRE = "executor.lock.acquire";
const listing = (dir: string) => readdirSync(dir).filter((name) => name !== ACQUIRE).sort();
const names = (store: ExecutionStore) => listing(store.dir);
const baton = (dir: string) => readdirSync(path.join(dir, ACQUIRE));
/** What a locked, otherwise empty directory accounts for: the lock, the baton directory, the baton. */
const LOCKED = 3 * ACCOUNTING_BLOCK_BYTES;
const supervisor = (n: number): SupervisorIdentityRef => ({ pgid: 40_000 + n, token: `${n}`.repeat(32), bootId: "boot-0001", startedAtMs: T0 + n });

function recordOf(taskId: string, seq: number, over: Partial<ExecutionRecord> = {}): ExecutionRecord {
  const taskDeadlineAtMs = T0 + TASK_WALL_MS;
  return {
    version: "subetha-worker-execution-v1", taskId, seq, taskSecretSha256: sha256Hex(`secret-${taskId}`), taskDeadlineAtMs, handoverSha256: sha256Hex(`handover-${taskId}-${seq}`),
    paymentId: `pay-${taskId}-${seq}`, grantSha256: sha256Hex(`grant-${taskId}-${seq}`), state: "admitted", runToken: sha256Hex(`run-${taskId}-${seq}`).slice(0, 32), supervisors: [],
    bundleRetainUntilMs: taskDeadlineAtMs + BOUNDS.bundleRetainAfterDeadlineMs, recordRetainUntilMs: taskDeadlineAtMs + BOUNDS.recordRetainAfterDeadlineMs,
    cleanup: "pending", admittedAtMs: nowMs, updatedAtMs: nowMs, ...over,
  };
}
const STATEMENT = { text: "subetha-worker-execution-statement-v1\noutcome: bundle", signer: `0x${"Ab".repeat(20)}`, signature: `0x${"1b".repeat(65)}` };
const BUNDLE = Buffer.from("bundle-bytes-".repeat(100));
const BUNDLE_RETAIN = T0 + TASK_WALL_MS + BOUNDS.bundleRetainAfterDeadlineMs;
const RECORD_RETAIN = T0 + TASK_WALL_MS + BOUNDS.recordRetainAfterDeadlineMs;

/** reserve + consume: the execution is admitted and holds the slot. */
function admit(store: ExecutionStore, taskId: string, seq: number, over: Partial<ExecutionRecord> = {}): ExecutionRecord {
  const reserved = store.reserve(taskId, seq);
  if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
  const record = recordOf(taskId, seq, over);
  expect(store.consume(taskId, seq, reserved.reservationId, record)).toBe("ok");
  return record;
}
/** A whole call: admitted, bundle published, `bundle_ready`, cleanup done, slot released. */
function finish(store: ExecutionStore, taskId: string, seq: number): ExecutionRecord {
  const admitted = admit(store, taskId, seq);
  const bundle = store.publishBundle(taskId, seq, BUNDLE);
  const done: ExecutionRecord = { ...admitted, state: "bundle_ready", bundle, statement: STATEMENT, cleanup: "done", updatedAtMs: nowMs };
  store.publish(done);
  store.releaseSlot(executionKey(taskId, seq));
  return done;
}
/** The boundaries `lock()` passes, by case (the store's `crashAt` seam). */
const OWNER = `${ACQUIRE}/owner`;
const FIRST_LOCK_BOUNDARIES = [
  `before_write ${ACQUIRE}`, `published ${ACQUIRE}`, `published ${ACQUIRE}/free`, `renamed ${OWNER}`, "tmp_written executor.lock.tmp", "renamed executor.lock",
  "removed executor.lock.tmp", `removed ${OWNER}`, "published executor.lock",
];
const FRESH_BOUNDARIES = [`before_write ${ACQUIRE}`, `renamed ${OWNER}`, "tmp_written executor.lock.tmp", "renamed executor.lock", "removed executor.lock.tmp", `removed ${OWNER}`, "published executor.lock"];
const TAKEOVER_BOUNDARIES = [`before_write ${ACQUIRE}`, `renamed ${OWNER}`, "tmp_written executor.lock.tmp", "renamed executor.lock", `removed ${OWNER}`, "published executor.lock"];

/** Fills the directory with ordinary, size-checked publications until the store refuses; returns how many fitted. */
function fillToTheBrim(store: ExecutionStore): number {
  let published = 0;
  for (;;) {
    const entry = `entry-${published}`;
    const record: QuarantineRecord = { version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entry), origin: "unowned", entryName: entry, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs };
    if (code(() => store.publishQuarantine(record)) !== "no error") break;
    published += 1;
  }
  expect(code(() => store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey("one-more"), origin: "unowned", entryName: "one-more", holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs }))).toBe("storage");
  return published;
}

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ExecutionStoreError) return error.code;
    throw error;
  }
  return "no error";
}

beforeEach(() => {
  nowMs = T0;
});
afterEach(() => {
  fsHooks.write = realWrite;
  fsHooks.fsyncDir = realFsyncDir;
  for (const store of stores) store.close();
  stores = [];
  for (const dir of dirs) {
    try {
      chmodSync(path.join(dir, "executions"), 0o700);
    } catch {
      // already gone
    }
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

describe("WK1 single-instance lock (design 7.4 step i)", () => {
  it("a second instance does not start while the first is alive; an orderly close frees the directory", () => {
    const dir = freshDir();
    const first = open(dir);
    const second = new ExecutionStore(dir, BOUNDS, clock);
    expect(code(() => second.lock())).toBe("locked");
    expect(code(() => second.reserve("task-a", 1))).toBe("not_locked");
    first.close();
    second.lock();
    stores.push(second);
    expect(second.reserve("task-a", 1).ok).toBe(true);
  });

  it("the first initialization fsyncs the baton's directory itself, holding its one child, before the lock is reported", () => {
    const dir = freshDir();
    const store = new ExecutionStore(dir, BOUNDS, clock);
    const synced: { dir: string; children: string[] }[] = [];
    fsHooks.fsyncDir = (target) => {
      synced.push({ dir: target, children: target === path.join(dir, ACQUIRE) ? readdirSync(target) : [] });
      realFsyncDir(target);
    };
    store.lock();
    stores.push(store);
    fsHooks.fsyncDir = realFsyncDir;
    const acquire = synced.findIndex((entry) => entry.dir === path.join(dir, ACQUIRE));
    expect(acquire).toBeGreaterThanOrEqual(0);
    // Exactly one child when synced (the baton, held by this process at that moment), and the data directory that
    // names the baton's directory is synced after it — all before `lock()` returned.
    expect(synced[acquire]?.children).toEqual([expect.stringMatching(/^owner\./) as string]);
    expect(synced.slice(acquire + 1).some((entry) => entry.dir === dir)).toBe(true);
    expect(baton(dir)).toEqual(["free"]);
  });

  it("takes over the lock of a dead process, and derives the slot holder from the files again", () => {
    const first = open(freshDir());
    const reserved = first.reserve("task-a", 1);
    const second = restart(first);
    expect(second.slotHolder()).toEqual({ key: "task-a-1", kind: "reservation" });
    expect(second.reserve("task-a", 1)).toEqual(reserved);
    expect(JSON.parse(readFileSync(path.join(second.dir, "executor.lock"), "utf8"))).toMatchObject({ pid: process.pid, host: os.hostname() });
  });

  it("refuses a lock from another host, an unreadable lock, and a lock naming a live process (pid reuse included)", () => {
    for (const body of [JSON.stringify({ pid: DEAD_PID, host: "another-host.invalid" }), "not json", "", JSON.stringify({ pid: "1", host: os.hostname() }), JSON.stringify({ pid: process.ppid, host: os.hostname() })]) {
      const dir = freshDir();
      new ExecutionStore(dir, BOUNDS, clock);
      writeFileSync(path.join(dir, "executor.lock"), body);
      expect(code(() => new ExecutionStore(dir, BOUNDS, clock).lock()), body).toBe("locked");
      // Refused, and nothing of the attempt stays: the lock as it was, no temp file, the baton given back.
      expect(listing(dir), body).toEqual(["executor.lock"]);
      expect(readFileSync(path.join(dir, "executor.lock"), "utf8"), body).toBe(body);
      expect(baton(dir), body).toEqual(["free"]);
    }
  });

  it("every mutation needs the lock; reads do not", () => {
    const dir = freshDir();
    const owner = open(dir);
    const record = finish(owner, "task-a", 1);
    const reader = new ExecutionStore(dir, BOUNDS, clock);
    expect(reader.read("task-a", 1)).toEqual({ kind: "record", record, expired: false });
    expect(reader.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
    expect(reader.list().records).toHaveLength(1);
    for (const mutation of [
      () => reader.reserve("task-b", 1), () => reader.consume("task-b", 1, "0".repeat(32), recordOf("task-b", 1)), () => reader.publish(record),
      () => reader.publishBundle("task-a", 1, BUNDLE), () => reader.releaseSlot("task-a-1"), () => reader.collect(), () => reader.removeTemps(),
      () => reader.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey("x"), origin: "unowned", entryName: "x", holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs }),
      () => reader.resolveQuarantine(unownedQuarantineKey("x")),
    ]) expect(code(mutation)).toBe("not_locked");
  });

  it("the directory is 0700 and every published file 0600", () => {
    const store = open(freshDir());
    finish(store, "task-a", 1);
    store.reserve("task-b", 1);
    expect(statSync(store.dir).mode & 0o777).toBe(0o700);
    for (const name of names(store)) expect(statSync(path.join(store.dir, name)).mode & 0o777, name).toBe(0o600);
  });

  it("refuses bounds that are not positive integers", () => {
    expect(code(() => new ExecutionStore(freshDir(), { ...BOUNDS, reservationMs: 0 }, clock))).toBe("invalid");
    expect(code(() => new ExecutionStore(freshDir(), { ...BOUNDS, callDataReserveBytes: BOUNDS.execDirBytesMax + 1 }, clock))).toBe("invalid");
  });
});

describe("WET-8 reservation: one slot, one reservation per seq [WW-8]", () => {
  it("a repeated reserve returns the same id and the same expiry, never renewed — also after a restart", () => {
    const store = open(freshDir());
    const first = store.reserve("task-a", 1);
    expect(first).toEqual({ ok: true, reservationId: expect.stringMatching(/^[0-9a-f]{32}$/) as string, expiresAtMs: T0 + BOUNDS.reservationMs });
    nowMs = T0 + 60_000;
    expect(store.reserve("task-a", 1)).toEqual(first);
    nowMs = T0 + BOUNDS.reservationMs - 1;
    expect(restart(store).reserve("task-a", 1)).toEqual(first);
  });

  it("two hires competing: the second is refused no_capacity with the time until the reservation lapses", () => {
    const store = open(freshDir());
    expect(store.reserve("task-a", 1).ok).toBe(true);
    nowMs = T0 + 20_000;
    expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "no_capacity", retryAfterMs: BOUNDS.reservationMs - 20_000 });
    expect(store.reserve("task-a", 2)).toEqual({ ok: false, reason: "no_capacity", retryAfterMs: BOUNDS.reservationMs - 20_000 });
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "reservation" });
    expect(store.slotHeld()).toBe(true);
  });

  it("an unconsumed reservation frees the slot at its expiry and is never granted again for that seq", () => {
    const store = open(freshDir());
    const first = store.reserve("task-a", 1);
    if (!first.ok) throw new Error("reserve");
    nowMs = first.expiresAtMs - 1;
    expect(store.slotHeld()).toBe(true);
    nowMs = first.expiresAtMs;
    expect(store.slotHolder()).toBeUndefined();
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
    expect(store.consume("task-a", 1, first.reservationId, recordOf("task-a", 1))).toBe("expired");
    expect(store.read("task-a", 1)).toBeUndefined();
    const other = store.reserve("task-b", 1);
    expect(other.ok).toBe(true);
    const again = restart(store);
    expect(again.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
    expect(again.slotHolder()).toEqual({ key: "task-b-1", kind: "reservation" });
  });

  it("a reservation seen expired when the slot was granted on stays expired when the clock is set back", () => {
    const store = open(freshDir());
    store.reserve("task-a", 1);
    nowMs = T0 + BOUNDS.reservationMs;
    expect(store.reserve("task-b", 1).ok).toBe(true);
    nowMs = T0 + 1; // the wall clock stepped back across a restart
    const again = restart(store);
    expect(again.slotHolder()).toEqual({ key: "task-b-1", kind: "reservation" });
    expect(again.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
  });

  it("the first hand-over just before the expiry consumes the reservation; the record then is the consumption", () => {
    const store = open(freshDir());
    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error("reserve");
    expect(store.peekReservation("task-a", 1, reserved.reservationId)).toBe("live");
    expect(store.peekReservation("task-a", 1, "f".repeat(32))).toBe("unknown");
    expect(store.consume("task-a", 1, "f".repeat(32), recordOf("task-a", 1))).toBe("unknown");
    expect(store.consume("task-a", 2, reserved.reservationId, recordOf("task-a", 2))).toBe("unknown");
    nowMs = reserved.expiresAtMs - 1;
    const record = recordOf("task-a", 1);
    expect(store.consume("task-a", 1, reserved.reservationId, record)).toBe("ok");
    expect(names(store)).toEqual(["executor.lock", "task-a-1.json"]);
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record, expired: false });
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    // After the reservation's own expiry the admitted work still holds the slot, and the seq stays consumed.
    nowMs = reserved.expiresAtMs + 60_000;
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "consumed" });
    expect(store.consume("task-a", 1, reserved.reservationId, record)).toBe("consumed");
    expect(store.peekReservation("task-a", 1, reserved.reservationId)).toBe("consumed");
    expect(store.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "no_capacity" });
  });

  it("consume refuses a record that is not this call's, not pending, or not carrying the bounds' retention times", () => {
    const store = open(freshDir());
    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error("reserve");
    for (const bad of [
      recordOf("task-b", 1), recordOf("task-a", 2), recordOf("task-a", 1, { cleanup: "done" }), recordOf("task-a", 1, { recordRetainUntilMs: RECORD_RETAIN - 1 }),
      recordOf("task-a", 1, { bundleRetainUntilMs: BUNDLE_RETAIN + 1 }), { ...recordOf("task-a", 1), taskSecret: "s" } as ExecutionRecord,
    ]) expect(code(() => store.consume("task-a", 1, reserved.reservationId, bad))).toBe("invalid");
    expect(store.read("task-a", 1)).toBeUndefined();
    expect(store.reserve("task-a", 1)).toEqual(reserved);
    expect(code(() => store.reserve("../task", 1))).toBe("invalid");
    expect(code(() => store.reserve("task-a", -1))).toBe("invalid");
    expect(code(() => store.reserve("task-a", 1.5))).toBe("invalid");
  });

  it("releasing an unconsumed reservation (task end, hard switch) is durable and does not reopen its seq", () => {
    const store = open(freshDir());
    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error("reserve");
    store.releaseSlot("task-b-1"); // not the holder: a no-op
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "reservation" });
    store.releaseSlot("task-a-1");
    expect(store.slotHolder()).toBeUndefined();
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
    expect(store.consume("task-a", 1, reserved.reservationId, recordOf("task-a", 1))).toBe("expired");
    const again = restart(store);
    expect(again.slotHolder()).toBeUndefined();
    expect(again.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
    expect(again.reserve("task-b", 1).ok).toBe(true);
  });

  it("an unconsumed reservation's record is kept 24 h past its expiry, then collected", () => {
    const store = open(freshDir());
    store.reserve("task-a", 1);
    nowMs = T0 + BOUNDS.reservationMs + BOUNDS.recordRetainAfterDeadlineMs - 1;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "expired" });
    nowMs += 1;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 1 });
    expect(names(store)).toEqual(["executor.lock"]);
  });
});

describe("WET-8 / WET-9 the slot is released only by releaseSlot, after cleanup [design 7.1 'The slot']", () => {
  it("a terminal publication does not free the slot; cleanup done does not either until releaseSlot; then a new reservation is granted", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const bundle = store.publishBundle("task-a", 1, BUNDLE);
    const ready: ExecutionRecord = { ...admitted, state: "bundle_ready", bundle, statement: STATEMENT };
    store.publish(ready);
    expect(store.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "no_capacity", retryAfterMs: BOUNDS.executionMaxMs });
    expect(code(() => store.releaseSlot("task-a-1"))).toBe("slot_unresolved");
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    store.publish({ ...ready, cleanup: "unconfirmed" });
    expect(code(() => store.releaseSlot("task-a-1"))).toBe("slot_unresolved");
    store.publish({ ...ready, cleanup: "done" });
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(store.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "no_capacity" });
    store.releaseSlot("task-a-1");
    expect(store.slotHolder()).toBeUndefined();
    expect(store.reserve("task-b", 1).ok).toBe(true);
    expect(store.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
  });

  it("a crash between cleanup done and releaseSlot leaves no holder on disk", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    store.publish({ ...admitted, state: "failed", failure: { stage: "attach", reason: "outcome_unknown" }, statement: STATEMENT, cleanup: "done" });
    const again = restart(store);
    expect(again.slotHolder()).toBeUndefined();
    expect(again.reserve("task-b", 1).ok).toBe(true);
  });

  it("the holder is rebuilt from the files: an execution with cleanup pending or unconfirmed holds the slot across restarts", () => {
    let store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    store = restart(store);
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    store.publish({ ...admitted, state: "failed", failure: { stage: "restart", reason: "not_started" }, cleanup: "unconfirmed" });
    store = restart(store);
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(store.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "no_capacity" });
  });

  it("more than one holder on disk is a store error: no reservation, slotHeld() true — until the files are consistent again", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    // A second execution with cleanup outstanding cannot be produced through the store; it is planted.
    writeFileSync(path.join(store.dir, "task-b-1.json"), `${JSON.stringify(recordOf("task-b", 1))}\n`);
    const again = restart(store);
    expect(code(() => again.slotHolder())).toBe("inconsistent");
    expect(again.slotHeld()).toBe(true);
    expect(code(() => again.reserve("task-c", 1))).toBe("inconsistent");
    expect(again.list().records).toHaveLength(2);
    // Recovery can still publish; once at most one obligation is left the store answers again.
    again.publish({ ...recordOf("task-b", 1), cleanup: "done" });
    expect(again.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    again.publish({ ...admitted, cleanup: "done" });
    again.releaseSlot("task-a-1");
    expect(again.reserve("task-c", 1).ok).toBe(true);
  });

  it("publish refuses cleanup outstanding for an execution that does not hold the slot, and never takes done back", () => {
    const store = open(freshDir());
    const done = finish(store, "task-a", 1);
    expect(code(() => store.publish({ ...done, cleanup: "pending" }))).toBe("conflict");
    expect(code(() => store.publish({ ...done, cleanup: "unconfirmed" }))).toBe("conflict");
    expect(code(() => store.publish(recordOf("task-z", 9)))).toBe("unknown_execution");
    expect(store.slotHolder()).toBeUndefined();
  });
});

describe("WK1 records: strict, bounded, fail closed [design 7.3]", () => {
  it("no order, signature of the grant, credential or response fits in a record — by type and by the parser", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    // @ts-expect-error an execution record has no member for the final order
    const withOrder: ExecutionRecord = { ...admitted, finalOrderB64: "AAAA" };
    // @ts-expect-error nor for the grant's signature
    const withGrantSignature: ExecutionRecord = { ...admitted, payerSignature: `0x${"11".repeat(65)}` };
    // @ts-expect-error nor for the response
    const withResponse: ExecutionRecord = { ...admitted, responseText: "ETH is 1" };
    const nested = { ...admitted, bundle: { sha256: sha256Hex("b"), bytes: 4, b64: "AAAA" } } as ExecutionRecord;
    const inStatement = { ...admitted, statement: { ...STATEMENT, response: "x" } } as ExecutionRecord;
    const inSupervisor = { ...admitted, supervisors: [{ ...supervisor(1), env: "SECRET=1" }] } as unknown as ExecutionRecord;
    for (const bad of [withOrder, withGrantSignature, withResponse, nested, inStatement, inSupervisor]) {
      expect(parseExecutionRecord(bad)).toBeUndefined();
      expect(code(() => store.publish(bad))).toBe("invalid");
    }
    expect(Object.keys(JSON.parse(readFileSync(path.join(store.dir, "task-a-1.json"), "utf8")) as object).sort()).toEqual(Object.keys(admitted).sort());
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: admitted, expired: false });
  });

  it("each member has its format", () => {
    const base = recordOf("task-a", 1);
    expect(parseExecutionRecord(base)).toEqual(base);
    for (const over of [
      { version: "subetha-worker-execution-v2" }, { taskId: "a/b" }, { seq: -1 }, { seq: 1.5 }, { taskSecretSha256: "AB".repeat(32) }, { handoverSha256: "0x" + "1".repeat(64) }, { grantSha256: "1".repeat(63) },
      { paymentId: "" }, { state: "Bundle Ready" }, { runToken: "../../etc" }, { runToken: "short" }, { cleanup: "maybe" }, { admittedAtMs: -1 }, { updatedAtMs: 1.5 },
      { bundleRetainUntilMs: base.recordRetainUntilMs + 1 }, { attachSentAtMs: "now" }, { failure: { stage: "attach", reason: "has space" } }, { failure: { stage: "attach" } },
      { bundle: { sha256: sha256Hex("b"), bytes: MAX_RETAINED_BUNDLE_BYTES + 1 } }, { bundle: { sha256: sha256Hex("b"), bytes: 0 } }, { statement: { ...STATEMENT, signature: "0x12" } },
      { statement: { ...STATEMENT, text: "" } }, { supervisors: [{ ...supervisor(1), pgid: 1 }] }, { supervisors: [{ ...supervisor(1), pgid: 0 }] }, { supervisors: [{ ...supervisor(1), token: "a b" }] },
      { supervisors: Array.from({ length: 9 }, (_, n) => supervisor(n + 1)) }, { supervisors: "none" },
    ] as Record<string, unknown>[]) expect(parseExecutionRecord({ ...base, ...over }), JSON.stringify(over)).toBeUndefined();
    const { cleanup: _cleanup, ...withoutCleanup } = base;
    expect(parseExecutionRecord(withoutCleanup)).toBeUndefined();
    expect(parseExecutionRecord(null)).toBeUndefined();
    expect(parseExecutionRecord([base])).toBeUndefined();
  });

  it("what identifies an execution cannot be changed, and a recorded supervisor identity cannot be dropped", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const supervised = { ...admitted, supervisors: [supervisor(1)] };
    store.publish(supervised);
    for (const over of [
      { taskSecretSha256: sha256Hex("other") }, { taskDeadlineAtMs: admitted.taskDeadlineAtMs + 1 }, { handoverSha256: sha256Hex("other") }, { paymentId: "pay-other" },
      { grantSha256: sha256Hex("other") }, { runToken: "another-run-token-0001" }, { recordRetainUntilMs: admitted.recordRetainUntilMs + 1 }, { bundleRetainUntilMs: admitted.bundleRetainUntilMs - 1 },
      { admittedAtMs: admitted.admittedAtMs + 1 }, { supervisors: [] }, { supervisors: [supervisor(2)] }, { supervisors: [supervisor(2), supervisor(1)] },
    ] as Partial<ExecutionRecord>[]) expect(code(() => store.publish({ ...supervised, ...over })), JSON.stringify(over)).toBe("conflict");
    const both = { ...supervised, state: "proving", supervisors: [supervisor(1), supervisor(2)], attachSentAtMs: nowMs, gateOpenedAtMs: nowMs };
    store.publish(both);
    expect(restart(store).read("task-a", 1)).toEqual({ kind: "record", record: both, expired: false });
  });

  it("a record over 8 KiB is refused before any write", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const seen: string[] = [];
    store.crashAt = (point, name) => seen.push(`${point} ${name}`);
    const big = { ...admitted, statement: { ...STATEMENT, text: "あ".repeat(4096) } };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_EXECUTION_RECORD_BYTES);
    expect(code(() => store.publish(big))).toBe("too_large");
    expect(seen).toEqual([]);
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: admitted, expired: false });
  });

  it("an unreadable record is never 'absent': read throws, list reports it, and the slot is not granted", () => {
    const plant: [string, (file: string, good: string) => void][] = [
      ["garbage", (file) => writeFileSync(file, "{ not json")],
      ["an unknown member", (file, good) => writeFileSync(file, JSON.stringify({ ...(JSON.parse(good) as object), response: "x" }))],
      ["another execution's record under this name", (file) => writeFileSync(file, JSON.stringify(recordOf("task-b", 1, { cleanup: "done" })))],
      ["over the maximum", (file) => writeFileSync(file, Buffer.alloc(MAX_EXECUTION_RECORD_BYTES + 1, 0x20))],
      ["empty", (file) => writeFileSync(file, "")],
    ];
    for (const [label, damage] of plant) {
      const store = open(freshDir());
      finish(store, "task-a", 1);
      const file = path.join(store.dir, "task-a-1.json");
      damage(file, readFileSync(file, "utf8"));
      expect(code(() => store.read("task-a", 1)), label).toBe("unreadable");
      expect(code(() => store.readBundle("task-a", 1)), label).toBe("unreadable");
      expect(code(() => store.reserve("task-a", 1)), label).toBe("unreadable");
      const again = restart(store);
      expect(again.list(), label).toMatchObject({ records: [], unreadable: ["task-a-1.bundle", "task-a-1.json"] });
      expect(code(() => again.slotHolder()), label).toBe("inconsistent");
      expect(again.slotHeld(), label).toBe(true);
      expect(code(() => again.reserve("task-b", 1)), label).toBe("inconsistent");
      // The collector leaves what it cannot read.
      nowMs = RECORD_RETAIN + BOUNDS.deletionGraceMs;
      again.collect();
      expect(existsSync(file), label).toBe(true);
      nowMs = T0;
    }
  });

  it("a stray .json the store cannot attribute, and an unreadable reservation or quarantine file, close the slot too", () => {
    for (const name of ["notes.json", "task-a-01.json", "task-b-1.reservation.json", "entry-zz.quarantine.json", "task-b-1.quarantine.json"]) {
      const planted = open(freshDir());
      writeFileSync(path.join(planted.dir, name), "{}");
      const store = restart(planted);
      expect(code(() => store.slotHolder()), name).toBe("inconsistent");
      expect(store.list().unreadable, name).toEqual([name]);
      rmSync(path.join(store.dir, name));
      expect(store.slotHolder(), name).toBeUndefined();
    }
  });

  it.skipIf(process.getuid?.() === 0)("a permission error on a record, and a directory that cannot be listed, throw instead of answering 'absent'", () => {
    const store = open(freshDir());
    finish(store, "task-a", 1);
    chmodSync(path.join(store.dir, "task-a-1.json"), 0o000);
    expect(code(() => store.read("task-a", 1))).toBe("unreadable");
    chmodSync(path.join(store.dir, "task-a-1.json"), 0o600);
    expect(store.read("task-b", 7)).toBeUndefined();
    chmodSync(store.dir, 0o000);
    expect(code(() => store.read("task-b", 7))).toBe("unreadable");
    expect(code(() => store.readQuarantine("task-b-7"))).toBe("unreadable");
    expect(code(() => store.usedBytes())).toBe("unreadable");
    expect(code(() => store.list())).toBe("unreadable");
    chmodSync(store.dir, 0o700);
  });

  it("a vanished directory is not 'no record' either", () => {
    const store = open(freshDir());
    rmSync(store.dir, { recursive: true, force: true });
    expect(code(() => store.read("task-a", 1))).toBe("unreadable");
    expect(code(() => store.reserve("task-a", 1))).toBe("unreadable");
  });

  it("an id the grammar refuses has no record and reaches no file", () => {
    const store = open(freshDir());
    expect(store.read("../executor.lock", 0)).toBeUndefined();
    expect(store.read("task-a", Number.NaN)).toBeUndefined();
    expect(store.readBundle("a/b", 1)).toBeUndefined();
    expect(store.readQuarantine("../x")).toBeUndefined();
    expect(code(() => store.resolveQuarantine("../x"))).toBe("invalid");
  });
});

describe("WET-8 bundles [design 7.3 step 6]", () => {
  it("publishes the service's own copy; identical republication is a no-op; a different bundle is refused", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const published = store.publishBundle("task-a", 1, BUNDLE);
    expect(published).toEqual({ sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length });
    expect(store.publishBundle("task-a", 1, BUNDLE)).toEqual(published);
    expect(code(() => store.publishBundle("task-a", 1, Buffer.from("other")))).toBe("conflict");
    expect(code(() => store.publishBundle("task-z", 1, BUNDLE))).toBe("unknown_execution");
    // Before bundle_ready (recovery reads it in state proving) the file is returned as it is.
    expect(store.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
    store.publish({ ...admitted, state: "bundle_ready", bundle: published, statement: STATEMENT });
    expect(store.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
    writeFileSync(path.join(store.dir, "task-a-1.bundle"), "tampered");
    expect(code(() => store.readBundle("task-a", 1))).toBe("unreadable");
  });

  it("an oversized or empty bundle is refused before any write", () => {
    const store = open(freshDir());
    admit(store, "task-a", 1);
    const before = names(store);
    const seen: string[] = [];
    store.crashAt = (point, name) => seen.push(`${point} ${name}`);
    expect(code(() => store.publishBundle("task-a", 1, Buffer.alloc(MAX_RETAINED_BUNDLE_BYTES + 1, 1)))).toBe("too_large");
    expect(code(() => store.publishBundle("task-a", 1, Buffer.alloc(0)))).toBe("too_large");
    expect(seen).toEqual([]);
    expect(names(store)).toEqual(before);
    expect(store.publishBundle("task-a", 1, Buffer.alloc(MAX_RETAINED_BUNDLE_BYTES, 1)).bytes).toBe(MAX_RETAINED_BUNDLE_BYTES);
  });
});

describe("WET-8 accounting of the data directory [design 7.1 mechanism 4, WW-10]", () => {
  const SMALL: ExecutorBounds = { ...BOUNDS, execDirBytesMax: MIB };

  it("usedBytes is block-rounded and counts temporary files, quarantine records and the lock", () => {
    const store = open(freshDir());
    expect(store.usedBytes()).toBe(LOCKED); // the lock, the baton directory and the baton in it
    expect(baton(store.dir)).toEqual(["free"]);
    writeFileSync(path.join(store.dir, "task-a-1.bundle.tmp"), Buffer.alloc(1));
    expect(store.usedBytes()).toBe(LOCKED + BLOCK);
    writeFileSync(path.join(store.dir, "task-a-2.bundle.tmp"), Buffer.alloc(BLOCK + 1));
    expect(store.usedBytes()).toBe(LOCKED + 3 * BLOCK);
    writeFileSync(path.join(store.dir, "task-a-3.json.tmp"), Buffer.alloc(0));
    expect(store.usedBytes()).toBe(LOCKED + 4 * BLOCK);
    const entry = "stray-dir";
    store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entry), origin: "unowned", entryName: entry, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs });
    expect(store.usedBytes()).toBe(LOCKED + 5 * BLOCK);
    expect(store.removeTemps()).toBe(3);
    expect(store.usedBytes()).toBe(LOCKED + BLOCK);
    expect(names(store)).toEqual([`${unownedQuarantineKey(entry)}.quarantine.json`, "executor.lock"]);
  });

  it("a reservation is granted exactly while used + CALL_DATA_RESERVE + the lock-maintenance block fits the budget — temporary files counted", () => {
    const store = open(freshDir(), SMALL);
    const filler = path.join(store.dir, "task-x-1.bundle.tmp");
    // Design 7.1's formula is `used + CALL_DATA_RESERVE <= EXEC_DIR_BYTES_MAX`. The store is more conservative by
    // LOCK_MAINTENANCE_BYTES (one block): the block a restart's lock acquisition needs is never given to ordinary data.
    const budget = SMALL.execDirBytesMax - LOCK_MAINTENANCE_BYTES;
    writeFileSync(filler, Buffer.alloc(budget - SMALL.callDataReserveBytes - LOCKED + 1));
    expect(store.usedBytes() + SMALL.callDataReserveBytes).toBe(budget + BLOCK);
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "storage" });
    expect(store.slotHolder()).toBeUndefined();
    expect(names(store)).toEqual(["executor.lock", "task-x-1.bundle.tmp"]);
    writeFileSync(filler, Buffer.alloc(budget - SMALL.callDataReserveBytes - LOCKED));
    expect(store.usedBytes() + SMALL.callDataReserveBytes).toBe(budget);
    expect(store.reserve("task-a", 1).ok).toBe(true);
  });

  it("lock maintenance is inside the budget: ordinary writes stop one block short, and a takeover at that point peaks exactly at the maximum", () => {
    const tight: ExecutorBounds = { ...BOUNDS, callDataReserveBytes: 4 * BLOCK, execDirBytesMax: 16 * BLOCK };
    const first = open(freshDir(), tight);
    expect(fillToTheBrim(first)).toBe(12); // 16 blocks: lock, baton directory, baton, 12 records, one block of headroom
    expect(first.usedBytes()).toBe(tight.execDirBytesMax - LOCK_MAINTENANCE_BYTES);
    const before = names(first);

    // The instance dies; the next one takes the lock over. Usage is sampled at every boundary of the takeover.
    writeFileSync(path.join(first.dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: nowMs }));
    const second = new ExecutionStore(first.dir, tight, clock);
    stores.push(second);
    const samples: [string, number][] = [];
    second.crashAt = (point, name) => samples.push([`${point} ${name}`, second.usedBytes()]);
    second.lock();
    second.crashAt = undefined;
    expect(samples.map(([at]) => at)).toEqual(TAKEOVER_BOUNDARIES);
    expect(Math.max(...samples.map(([, used]) => used))).toBe(tight.execDirBytesMax);
    expect(names(second)).toEqual(before);
    expect(baton(second.dir)).toEqual(["free"]);
    expect(second.usedBytes()).toBe(tight.execDirBytesMax - LOCK_MAINTENANCE_BYTES);
    expect(JSON.parse(readFileSync(path.join(second.dir, "executor.lock"), "utf8"))).toMatchObject({ pid: process.pid });

    // One block more than ordinary writes can leave (a foreign file): the takeover is refused before it writes
    // anything, and the baton is given back.
    writeFileSync(path.join(second.dir, "foreign-2.bin"), "x");
    writeFileSync(path.join(second.dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: nowMs }));
    const full = names(second);
    const third = new ExecutionStore(second.dir, tight, clock);
    expect(code(() => third.lock())).toBe("storage");
    expect(names(second)).toEqual(full);
    expect(baton(second.dir)).toEqual(["free"]);
    expect(code(() => third.reserve("task-a", 1))).toBe("not_locked");
  });

  it("the first lock of a directory is checked against the budget too: baton directory, baton, temp file and lock all fit, or nothing is made", () => {
    const tight: ExecutorBounds = { ...BOUNDS, callDataReserveBytes: 4 * BLOCK, execDirBytesMax: 16 * BLOCK };
    const dir = freshDir();
    const store = new ExecutionStore(dir, tight, clock);
    stores.push(store);
    writeFileSync(path.join(dir, "foreign.bin"), Buffer.alloc(tight.execDirBytesMax - 3 * BLOCK));
    expect(code(() => store.lock())).toBe("storage");
    expect(readdirSync(dir)).toEqual(["foreign.bin"]);
    writeFileSync(path.join(dir, "foreign.bin"), Buffer.alloc(tight.execDirBytesMax - 4 * BLOCK));
    const samples: [string, number][] = [];
    store.crashAt = (point, name) => samples.push([`${point} ${name}`, store.usedBytes()]);
    store.lock();
    expect(samples.map(([at]) => at)).toEqual(FIRST_LOCK_BOUNDARIES);
    expect(Math.max(...samples.map(([, used]) => used))).toBe(tight.execDirBytesMax);
    expect(store.usedBytes()).toBe(tight.execDirBytesMax - LOCK_MAINTENANCE_BYTES);
    // A later fresh lock (after an orderly close) needs the temp file and the lock: two blocks.
    store.close();
    writeFileSync(path.join(dir, "foreign-2.bin"), "x");
    expect(code(() => store.lock())).toBe("storage");
    expect(listing(dir)).toEqual(["foreign-2.bin", "foreign.bin"]);
    rmSync(path.join(dir, "foreign-2.bin"));
    const again: [string, number][] = [];
    store.crashAt = (point, name) => again.push([`${point} ${name}`, store.usedBytes()]);
    store.lock();
    expect(again.map(([at]) => at)).toEqual(FRESH_BOUNDARIES);
    expect(Math.max(...again.map(([, used]) => used))).toBe(tight.execDirBytesMax);
  });

  it("quarantine records are counted: enough of them and the reservation is refused; resolved, it is granted", () => {
    const tight: ExecutorBounds = { ...SMALL, execDirBytesMax: SMALL.callDataReserveBytes + LOCK_MAINTENANCE_BYTES + LOCKED + 3 * BLOCK };
    const store = open(freshDir(), tight);
    const keys: string[] = [];
    for (const entry of ["a", "b", "c", "d"]) {
      const key = unownedQuarantineKey(entry);
      keys.push(key);
      store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key, origin: "unowned", entryName: entry, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs });
    }
    expect(store.usedBytes()).toBe(LOCKED + 4 * BLOCK);
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "storage" });
    store.resolveQuarantine(keys[0] as string);
    expect(store.reserve("task-a", 1).ok).toBe(true);
  });

  it("a refusal for storage names when the collector can next free something", () => {
    const store = open(freshDir(), SMALL);
    finish(store, "task-a", 1);
    writeFileSync(path.join(store.dir, "filler.tmp"), Buffer.alloc(SMALL.execDirBytesMax - SMALL.callDataReserveBytes));
    nowMs = T0 + 1000;
    expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "storage", retryAfterMs: BUNDLE_RETAIN - nowMs + BOUNDS.deletionGraceMs });
  });

  it("every write is size-checked first: with the budget exhausted nothing is written, not even a temporary file", () => {
    const store = open(freshDir(), SMALL);
    const admitted = admit(store, "task-a", 1);
    writeFileSync(path.join(store.dir, "foreign.bin"), Buffer.alloc(SMALL.execDirBytesMax - store.usedBytes()));
    expect(store.usedBytes()).toBe(SMALL.execDirBytesMax);
    const before = names(store);
    expect(code(() => store.publish({ ...admitted, state: "attached" }))).toBe("storage");
    expect(code(() => store.publishBundle("task-a", 1, BUNDLE))).toBe("storage");
    expect(code(() => store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey("x"), origin: "unowned", entryName: "x", holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs }))).toBe("storage");
    expect(names(store)).toEqual(before);
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: admitted, expired: false });
  });

  it("usage sampled at every write boundary of a maximum-size call stays within the budget and within the call's reserve", () => {
    const store = open(freshDir());
    // The directory as full as admission allows: used + CALL_DATA_RESERVE + the lock headroom == EXEC_DIR_BYTES_MAX.
    writeFileSync(path.join(store.dir, "earlier-calls.bin"), Buffer.alloc(BOUNDS.execDirBytesMax - LOCK_MAINTENANCE_BYTES - BOUNDS.callDataReserveBytes - LOCKED));
    const atAdmission = store.usedBytes();
    expect(atAdmission + BOUNDS.callDataReserveBytes + LOCK_MAINTENANCE_BYTES).toBe(BOUNDS.execDirBytesMax);
    const samples: number[] = [];
    store.crashAt = () => samples.push(store.usedBytes());

    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error(`reserve refused: ${reserved.reason}`);
    const supervisors = Array.from({ length: 8 }, (_, n) => ({ pgid: 50_000 + n, token: `${n}`.repeat(64), bootId: "b".repeat(64), startedAtMs: T0 }));
    let record = recordOf("task-a", 1);
    expect(store.consume("task-a", 1, reserved.reservationId, record)).toBe("ok");
    for (const state of ["attached", "session_done", "proving"]) {
      record = { ...record, state, supervisors, attachSentAtMs: nowMs, gateOpenedAtMs: nowMs, updatedAtMs: nowMs };
      store.publish(record);
    }
    const bundle = store.publishBundle("task-a", 1, Buffer.alloc(MAX_RETAINED_BUNDLE_BYTES, 7));
    record = { ...record, state: "bundle_ready", bundle, statement: { ...STATEMENT, text: "s".repeat(4096) }, cleanup: "unconfirmed" };
    expect(Buffer.byteLength(JSON.stringify(record))).toBeGreaterThan(MAX_EXECUTION_RECORD_BYTES - 2 * KIB);
    store.publish(record);
    // Never collected, cleanup unconfirmed: at the record's expiry it is rewritten as a quarantine record.
    nowMs = RECORD_RETAIN;
    expect(store.collect()).toMatchObject({ quarantined: 1, bundles: 1 });

    expect(samples.length).toBeGreaterThan(20);
    expect(Math.max(...samples)).toBeLessThanOrEqual(BOUNDS.execDirBytesMax - LOCK_MAINTENANCE_BYTES);
    expect(Math.max(...samples) - atAdmission).toBeLessThanOrEqual(BOUNDS.callDataReserveBytes);
    // What stays of the call is one quarantine record, and with it the directory is over the admission line: no new reservation.
    expect(store.usedBytes()).toBe(atAdmission + BLOCK);
    store.resolveQuarantine("task-a-1");
    store.releaseSlot("task-a-1");
    expect(store.reserve("task-b", 1).ok).toBe(true);
  });

  it("the record limit: reservations are refused at MAX_EXECUTION_RECORDS until the collector removed one", () => {
    const limited: ExecutorBounds = { ...BOUNDS, maxExecutionRecords: 3 };
    const store = open(freshDir(), limited);
    finish(store, "task-a", 1);
    finish(store, "task-a", 2);
    store.reserve("task-a", 3);
    nowMs = T0 + BOUNDS.reservationMs; // the third lapsed unconsumed: its reservation record still counts
    expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "record_limit", retryAfterMs: BUNDLE_RETAIN - nowMs + BOUNDS.deletionGraceMs });
    nowMs = BUNDLE_RETAIN;
    expect(store.collect()).toMatchObject({ bundles: 2, records: 0 });
    expect(store.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "record_limit" });
    nowMs = RECORD_RETAIN;
    expect(store.collect()).toMatchObject({ records: 2 });
    expect(store.reserve("task-b", 1).ok).toBe(true);
  });
});

describe("WET-8 retention: expiry is logical, deletion is the collector's [design 3.5, 7.1; WW-8]", () => {
  it("access ends by the clock at the request, with the collector paused: the bundle at bundleRetainUntilMs, the record at recordRetainUntilMs", () => {
    const store = open(freshDir());
    const done = finish(store, "task-a", 1);
    expect(done.bundleRetainUntilMs).toBe(BUNDLE_RETAIN);
    nowMs = BUNDLE_RETAIN - 1;
    expect(store.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
    nowMs = BUNDLE_RETAIN;
    expect(store.readBundle("task-a", 1)).toBeUndefined();
    nowMs = BUNDLE_RETAIN + 1;
    expect(store.readBundle("task-a", 1)).toBeUndefined();
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: done, expired: false });
    nowMs = RECORD_RETAIN - 1;
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: false });
    nowMs = RECORD_RETAIN;
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: true });
    nowMs = RECORD_RETAIN + 1;
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: true });
    expect(store.readBundle("task-a", 1)).toBeUndefined();
    // Nothing was deleted: no collector pass has run.
    expect(names(store)).toEqual(["executor.lock", "task-a-1.bundle", "task-a-1.json"]);
    // The seq stays consumed for as long as the record is on disk, expired or not.
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "consumed" });
  });

  it("the collector deletes nothing before an expiry, the bundle from its bound, the record from its bound — never collected by R", () => {
    const store = open(freshDir());
    finish(store, "task-a", 1);
    nowMs = BUNDLE_RETAIN - 1;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    nowMs = BUNDLE_RETAIN + BOUNDS.deletionGraceMs; // a pass within the grace
    expect(store.collect()).toEqual({ bundles: 1, records: 0, quarantined: 0, reservations: 0 });
    expect(names(store)).toEqual(["executor.lock", "task-a-1.json"]);
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: false });
    nowMs = RECORD_RETAIN - 1;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    nowMs = RECORD_RETAIN + BOUNDS.deletionGraceMs;
    expect(store.collect()).toEqual({ bundles: 0, records: 1, quarantined: 0, reservations: 0 });
    expect(names(store)).toEqual(["executor.lock"]);
    expect(store.read("task-a", 1)).toBeUndefined();
  });

  it("an expiry that passes while the service is down: no access at the first request after the restart, deletion at the first pass", () => {
    let store = open(freshDir());
    finish(store, "task-a", 1);
    nowMs = RECORD_RETAIN + 5;
    store = restart(store);
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: true });
    expect(store.readBundle("task-a", 1)).toBeUndefined();
    expect(store.slotHolder()).toBeUndefined();
    expect(store.collect()).toEqual({ bundles: 1, records: 1, quarantined: 0, reservations: 0 });
    expect(names(store)).toEqual(["executor.lock"]);
  });

  it("once the record was collected the store itself no longer remembers the seq (the rule then rests on the task not being live)", () => {
    const store = open(freshDir());
    finish(store, "task-a", 1);
    nowMs = RECORD_RETAIN;
    expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "consumed" });
    store.collect();
    expect(store.reserve("task-a", 1).ok).toBe(true);
  });
});

describe("WET-9 containment before collection: cleanup outstanding is never collected [design 7.1]", () => {
  function unconfirmed(store: ExecutionStore): ExecutionRecord {
    const admitted = admit(store, "task-a", 1);
    const bundle = store.publishBundle("task-a", 1, BUNDLE);
    const record: ExecutionRecord = { ...admitted, state: "bundle_ready", bundle, statement: STATEMENT, supervisors: [supervisor(1), supervisor(2)], cleanup: "unconfirmed" };
    store.publish(record);
    return record;
  }

  it("expiry ends requester access and nothing else; at recordRetainUntilMs the record becomes a quarantine record that keeps the slot, on disk", () => {
    let store = open(freshDir());
    const record = unconfirmed(store);
    nowMs = BUNDLE_RETAIN + BOUNDS.deletionGraceMs;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    expect(store.readBundle("task-a", 1)).toBeUndefined(); // access ended by the clock
    expect(names(store)).toEqual(["executor.lock", "task-a-1.bundle", "task-a-1.json"]); // nothing deleted
    store = restart(store);
    nowMs = RECORD_RETAIN - 1;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record, expired: false });

    nowMs = RECORD_RETAIN;
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record", expired: true }); // before the collector ran
    expect(store.collect()).toEqual({ bundles: 1, records: 0, quarantined: 1, reservations: 0 });
    const quarantine: QuarantineRecord = {
      version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, runToken: record.runToken, holdsSlot: true,
      supervisors: record.supervisors, cleanup: "unconfirmed", createdAtMs: RECORD_RETAIN, recordRetainUntilMs: RECORD_RETAIN,
    };
    expect(store.read("task-a", 1)).toEqual({ kind: "quarantine", record: quarantine });
    expect(store.readQuarantine("task-a-1")).toEqual(quarantine);
    expect(store.readBundle("task-a", 1)).toBeUndefined();
    expect(names(store)).toEqual(["executor.lock", "task-a-1.quarantine.json"]);
    // No secret digest, no statement, no handover digest in what is kept.
    const stored = readFileSync(path.join(store.dir, "task-a-1.quarantine.json"), "utf8");
    for (const absent of [record.taskSecretSha256, record.handoverSha256, STATEMENT.signature, "statement"]) expect(stored).not.toContain(absent);
    expect(store.usedBytes()).toBe(LOCKED + BLOCK);
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });

    // Any number of passes and restarts later it is all still there, counted, and holding the slot.
    for (let pass = 0; pass < 3; pass += 1) {
      nowMs += 30 * 86_400_000;
      expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
      store = restart(store);
      expect(store.readQuarantine("task-a-1")).toEqual(quarantine);
      expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });
      expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "no_capacity" });
      expect(store.reserve("task-a", 1)).toEqual({ ok: false, reason: "consumed" });
      expect(store.list()).toEqual({ records: [], quarantine: [quarantine], unreadable: [] });
    }
  });

  it("a pending cleanup is quarantined as pending; the executor may later mark it unconfirmed without touching holdsSlot", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    nowMs = RECORD_RETAIN;
    expect(store.collect()).toMatchObject({ quarantined: 1, bundles: 0 });
    const quarantine = store.readQuarantine("task-a-1");
    expect(quarantine).toMatchObject({ cleanup: "pending", holdsSlot: true, runToken: admitted.runToken, supervisors: [] });
    if (quarantine === undefined) throw new Error("quarantine");
    expect(code(() => store.publishQuarantine({ ...quarantine, holdsSlot: false }))).toBe("conflict");
    store.publishQuarantine({ ...quarantine, cleanup: "unconfirmed" });
    expect(store.readQuarantine("task-a-1")).toMatchObject({ cleanup: "unconfirmed", holdsSlot: true });
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });
    // The execution cannot be published again once it is a quarantine.
    writeFileSync(path.join(store.dir, "task-a-1.json"), `${JSON.stringify(admitted)}\n`);
    expect(code(() => store.publish({ ...admitted, cleanup: "done" }))).toBe("conflict");
  });

  it("expiry -> quarantine -> resolution -> releaseSlot -> a new reservation succeeds; resolution alone does not free the slot in the running process", () => {
    const store = open(freshDir());
    unconfirmed(store);
    nowMs = RECORD_RETAIN;
    store.collect();
    expect(code(() => store.releaseSlot("task-a-1"))).toBe("slot_unresolved");
    expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "no_capacity" });
    store.resolveQuarantine("task-a-1");
    expect(store.readQuarantine("task-a-1")).toBeUndefined();
    expect(store.read("task-a", 1)).toBeUndefined();
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });
    expect(store.reserve("task-b", 1)).toEqual({ ok: false, reason: "no_capacity" });
    store.releaseSlot("task-a-1");
    expect(store.slotHolder()).toBeUndefined();
    expect(store.reserve("task-b", 1).ok).toBe(true);
    store.resolveQuarantine("task-a-1"); // unknown now: a no-op
  });

  it("a crash between resolveQuarantine and releaseSlot leaves the slot free, with nothing to resolve", () => {
    const store = open(freshDir());
    unconfirmed(store);
    nowMs = RECORD_RETAIN;
    store.collect();
    store.resolveQuarantine("task-a-1");
    const again = restart(store);
    expect(again.slotHolder()).toBeUndefined();
    expect(again.list()).toEqual({ records: [], quarantine: [], unreadable: [] });
    expect(again.reserve("task-b", 1).ok).toBe(true);
  });

  it("an execution cannot be quarantined by hand while its record is still retained", () => {
    const store = open(freshDir());
    const record = unconfirmed(store);
    const early: QuarantineRecord = { version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, runToken: record.runToken, holdsSlot: true, supervisors: record.supervisors, cleanup: "unconfirmed", createdAtMs: nowMs };
    expect(code(() => store.publishQuarantine(early))).toBe("conflict");
    expect(store.read("task-a", 1)).toMatchObject({ kind: "record" });
  });
});

describe("WK1 quarantine records of unowned run-root entries [tasks 4A]", () => {
  const unowned = (entryName: string, over: Partial<QuarantineRecord> = {}): QuarantineRecord => ({
    version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entryName), origin: "unowned", entryName, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs, ...over,
  });

  it("is durable, addressed by entry-<sha256 of the name>, never holds the slot, and survives collection and restarts until resolved", () => {
    let store = open(freshDir());
    const record = unowned("left behind (1).dir");
    expect(record.key).toBe(`entry-${sha256Hex("left behind (1).dir")}`);
    store.publishQuarantine(record);
    expect(store.readQuarantine(record.key)).toEqual(record);
    expect(store.slotHolder()).toBeUndefined();
    nowMs += 365 * 86_400_000;
    expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    store = restart(store);
    expect(store.list()).toEqual({ records: [], quarantine: [record], unreadable: [] });
    expect(store.slotHolder()).toBeUndefined();
    store.resolveQuarantine(record.key);
    expect(store.readQuarantine(record.key)).toBeUndefined();
    expect(names(store)).toEqual(["executor.lock"]);
  });

  it("the per-origin member rules are enforced, and the 4 KiB bound", () => {
    const store = open(freshDir());
    const good = unowned("x");
    expect(parseQuarantineRecord(good)).toEqual(good);
    for (const bad of [
      unowned("x", { holdsSlot: true }), unowned("x", { key: unownedQuarantineKey("y") }), unowned("x", { key: "task-a-1" }), unowned("x", { taskId: "task-a", seq: 1 }), unowned("", {}),
      unowned("x", { cleanup: "done" as "pending" }), { ...good, origin: "other" } as unknown as QuarantineRecord, { ...good, statement: "s" } as unknown as QuarantineRecord,
      { ...good, taskSecretSha256: sha256Hex("s") } as unknown as QuarantineRecord, unowned("x", { runToken: "../up" }),
      { version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 2, holdsSlot: false, supervisors: [], cleanup: "pending", createdAtMs: nowMs } as QuarantineRecord,
      { version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, entryName: "x", holdsSlot: false, supervisors: [], cleanup: "pending", createdAtMs: nowMs } as QuarantineRecord,
    ]) {
      expect(parseQuarantineRecord(bad)).toBeUndefined();
      expect(code(() => store.publishQuarantine(bad))).toBe("invalid");
    }
    // A new record cannot claim the slot for a key that does not hold it.
    expect(code(() => store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, holdsSlot: true, supervisors: [], cleanup: "pending", createdAtMs: nowMs }))).toBe("conflict");
    const long = unowned("n".repeat(255), { supervisors: Array.from({ length: 8 }, (_, n) => ({ pgid: 60_000 + n, token: "t".repeat(128), bootId: "b".repeat(128), startedAtMs: T0 })), runToken: "r".repeat(128) });
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(MAX_QUARANTINE_RECORD_BYTES);
    store.publishQuarantine(long);
    expect(names(store)).toEqual([`${long.key}.quarantine.json`, "executor.lock"]);
  });
});

// ---- crash safety: a throw at every write boundary of every operation, then a restart --------------------------------

class Crash extends Error {}

interface Scenario<C> {
  readonly name: string;
  /** Brings a fresh store to the state before the operation. */
  setup(store: ExecutionStore): C;
  op(store: ExecutionStore, ctx: C): void;
  /** Must hold after a restart, whichever boundary the crash hit — and when there was none. */
  check(store: ExecutionStore, ctx: C, at: string): void;
  /** The boundaries the operation is expected to pass, in order (so a boundary cannot silently disappear). */
  readonly boundaries: readonly string[];
}

const B = (name: string) => [`before_write ${name}`, `tmp_written ${name}`, `renamed ${name}`, `published ${name}`];

function crashEverywhere<C>(scenario: Scenario<C>): void {
  nowMs = T0;
  const reference = open(freshDir());
  const context = scenario.setup(reference);
  const boundaries: string[] = [];
  reference.crashAt = (point: StorePoint, name: string) => boundaries.push(`${point} ${name}`);
  scenario.op(reference, context);
  expect(boundaries).toEqual(scenario.boundaries);
  scenario.check(restart(reference), context, "no crash");

  for (let index = 0; index < boundaries.length; index += 1) {
    nowMs = T0;
    const store = open(freshDir());
    const ctx = scenario.setup(store);
    let calls = 0;
    store.crashAt = () => {
      if (calls++ === index) throw new Crash();
    };
    expect(() => scenario.op(store, ctx), boundaries[index]).toThrow(Crash);
    const again = restart(store);
    // Whatever was interrupted, the files name at most one slot holder and every one of them can be read.
    expect(() => again.slotHolder(), boundaries[index]).not.toThrow();
    expect(again.list().unreadable, boundaries[index]).toEqual([]);
    scenario.check(again, ctx, boundaries[index] as string);
    // Temporary files are the only residue, and they are removed at start.
    again.removeTemps();
    expect(names(again).filter((name) => name.endsWith(".tmp")), boundaries[index]).toEqual([]);
    expect(() => again.slotHolder(), boundaries[index]).not.toThrow();
  }
}

describe("WK1 crash at each write boundary: every publication is all-or-nothing and the slot holder follows the files", () => {
  it("reserve", () => {
    crashEverywhere<undefined>({
      name: "reserve",
      boundaries: B("task-a-1.reservation.json"),
      setup: () => undefined,
      op: (store) => void store.reserve("task-a", 1),
      check: (store, _ctx, at) => {
        // Either nothing was reserved or the reservation exists whole: asking again answers one live reservation.
        const granted = /renamed|published|no crash/.test(at);
        expect(store.slotHolder(), at).toEqual(granted ? { key: "task-a-1", kind: "reservation" } : undefined);
        const reserved = store.reserve("task-a", 1);
        expect(reserved, at).toMatchObject({ ok: true, expiresAtMs: T0 + BOUNDS.reservationMs });
        expect(store.reserve("task-b", 1), at).toMatchObject({ ok: false, reason: "no_capacity" });
      },
    });
  });

  it("reserve after another reservation lapsed: the lapsed one is marked first; at no boundary are there two holders", () => {
    crashEverywhere<undefined>({
      name: "reserve after a lapse",
      boundaries: [...B("task-a-1.reservation.json"), ...B("task-b-1.reservation.json")],
      setup: (store) => {
        store.reserve("task-a", 1);
        nowMs = T0 + BOUNDS.reservationMs;
        return undefined;
      },
      op: (store) => void store.reserve("task-b", 1),
      check: (store, _ctx, at) => {
        expect(store.reserve("task-a", 1), at).toEqual({ ok: false, reason: "expired" });
        const granted = /(renamed|published) task-b-1|no crash/.test(at);
        expect(store.slotHolder(), at).toEqual(granted ? { key: "task-b-1", kind: "reservation" } : undefined);
        expect(store.reserve("task-b", 1), at).toMatchObject({ ok: true, expiresAtMs: T0 + 2 * BOUNDS.reservationMs });
      },
    });
  });

  it("consume: the record's rename is the commit — never a consumed reservation without its execution, never both usable", () => {
    crashEverywhere<{ reservationId: string; record: ExecutionRecord }>({
      name: "consume",
      boundaries: [...B("task-a-1.json"), "removed task-a-1.reservation.json"],
      setup: (store) => {
        const reserved = store.reserve("task-a", 1);
        if (!reserved.ok) throw new Error("reserve");
        return { reservationId: reserved.reservationId, record: recordOf("task-a", 1) };
      },
      op: (store, ctx) => void store.consume("task-a", 1, ctx.reservationId, ctx.record),
      check: (store, ctx, at) => {
        const found = store.read("task-a", 1);
        if (found === undefined) {
          expect(at).toMatch(/^(before_write|tmp_written) /);
          expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "reservation" });
          expect(store.consume("task-a", 1, ctx.reservationId, ctx.record), at).toBe("ok");
        } else {
          expect(found, at).toEqual({ kind: "record", record: ctx.record, expired: false });
          expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "execution" });
          expect(store.consume("task-a", 1, ctx.reservationId, ctx.record), at).toBe("consumed");
          expect(store.reserve("task-a", 1), at).toEqual({ ok: false, reason: "consumed" });
          // An interrupted removal of the reservation file is finished by the collector.
          store.collect();
        }
        expect(names(store).filter((name) => !name.endsWith(".tmp")), at).toEqual(["executor.lock", "task-a-1.json"]);
        expect(store.reserve("task-b", 1), at).toMatchObject({ ok: false, reason: "no_capacity" });
      },
    });
  });

  it("publish: the old record or the new one, whole", () => {
    crashEverywhere<{ before: ExecutionRecord; after: ExecutionRecord }>({
      name: "publish",
      boundaries: B("task-a-1.json"),
      setup: (store) => {
        const before = admit(store, "task-a", 1);
        return { before, after: { ...before, state: "attached", supervisors: [supervisor(1)], attachSentAtMs: T0 + 5, updatedAtMs: T0 + 5 } };
      },
      op: (store, ctx) => store.publish(ctx.after),
      check: (store, ctx, at) => {
        const published = /renamed|published|no crash/.test(at);
        expect(store.read("task-a", 1), at).toEqual({ kind: "record", record: published ? ctx.after : ctx.before, expired: false });
        expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "execution" });
      },
    });
  });

  it("publish of cleanup done: the slot is held exactly while the record on disk says cleanup is outstanding", () => {
    crashEverywhere<{ before: ExecutionRecord }>({
      name: "publish done",
      boundaries: B("task-a-1.json"),
      setup: (store) => ({ before: admit(store, "task-a", 1) }),
      op: (store, ctx) => store.publish({ ...ctx.before, state: "failed", failure: { stage: "timeout", reason: "execution_max" }, statement: STATEMENT, cleanup: "done" }),
      check: (store, _ctx, at) => {
        const found = store.read("task-a", 1);
        if (found?.kind !== "record") throw new Error("record");
        expect(store.slotHolder(), at).toEqual(found.record.cleanup === "done" ? undefined : { key: "task-a-1", kind: "execution" });
        expect(found.record.cleanup, at).toBe(/renamed|published|no crash/.test(at) ? "done" : "pending");
      },
    });
  });

  it("publishBundle: no bundle or the complete bundle, never a partial one under the final name", () => {
    crashEverywhere<undefined>({
      name: "publishBundle",
      boundaries: B("task-a-1.bundle"),
      setup: (store) => void admit(store, "task-a", 1),
      op: (store) => void store.publishBundle("task-a", 1, BUNDLE),
      check: (store, _ctx, at) => {
        const bundle = store.readBundle("task-a", 1);
        if (/renamed|published|no crash/.test(at)) expect(bundle?.equals(BUNDLE), at).toBe(true);
        else expect(bundle, at).toBeUndefined();
        if (at.startsWith("tmp_written")) expect(store.usedBytes(), at).toBe(LOCKED + BLOCK + Math.ceil(BUNDLE.length / BLOCK) * BLOCK); // lock, record, the temp file — counted
        expect(store.publishBundle("task-a", 1, BUNDLE), at).toEqual({ sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length });
      },
    });
  });

  it("collect, deleting an expired cleaned execution: the bundle goes before the record; a second pass finishes", () => {
    crashEverywhere<undefined>({
      name: "collect done",
      boundaries: ["removed task-a-1.bundle", "removed task-a-1.json"],
      setup: (store) => {
        finish(store, "task-a", 1);
        nowMs = RECORD_RETAIN;
        return undefined;
      },
      op: (store) => void store.collect(),
      check: (store, _ctx, at) => {
        expect(store.slotHolder(), at).toBeUndefined();
        expect(store.readBundle("task-a", 1), at).toBeUndefined();
        store.collect();
        expect(names(store), at).toEqual(["executor.lock"]);
      },
    });
  });

  it("collect, rewriting an expired unconfirmed execution as a quarantine: the slot is never free and no identity is lost at any boundary", () => {
    crashEverywhere<{ record: ExecutionRecord }>({
      name: "collect quarantine",
      boundaries: [...B("task-a-1.quarantine.json"), "removed task-a-1.bundle", "removed task-a-1.json"],
      setup: (store) => {
        const admitted = admit(store, "task-a", 1);
        const bundle = store.publishBundle("task-a", 1, BUNDLE);
        const record: ExecutionRecord = { ...admitted, state: "bundle_ready", bundle, statement: STATEMENT, supervisors: [supervisor(1), supervisor(2)], cleanup: "unconfirmed" };
        store.publish(record);
        nowMs = RECORD_RETAIN;
        return { record };
      },
      op: (store) => void store.collect(),
      check: (store, ctx, at) => {
        const holder = store.slotHolder();
        expect(holder?.key, at).toBe("task-a-1");
        const found = store.read("task-a", 1);
        expect(found, at).toBeDefined();
        expect(found?.record.supervisors, at).toEqual(ctx.record.supervisors);
        expect(found?.record.runToken, at).toBe(ctx.record.runToken);
        expect(store.reserve("task-b", 1), at).toMatchObject({ ok: false, reason: "no_capacity" });
        // The next pass completes the rewrite from wherever it stopped.
        store.removeTemps();
        store.collect();
        expect(names(store), at).toEqual(["executor.lock", "task-a-1.quarantine.json"]);
        expect(store.readQuarantine("task-a-1"), at).toMatchObject({ holdsSlot: true, cleanup: "unconfirmed", supervisors: ctx.record.supervisors });
        expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "quarantine" });
        expect(restart(store).slotHolder(), at).toEqual({ key: "task-a-1", kind: "quarantine" });
      },
    });
  });

  it("resolveQuarantine over an interrupted rewrite: the record goes before the quarantine, so the obligation cannot come back", () => {
    crashEverywhere<undefined>({
      name: "resolve",
      boundaries: ["removed task-a-1.bundle", "removed task-a-1.json", "removed task-a-1.quarantine.json"],
      setup: (store) => {
        const admitted = admit(store, "task-a", 1);
        store.publishBundle("task-a", 1, BUNDLE);
        store.publish({ ...admitted, supervisors: [supervisor(1)], cleanup: "unconfirmed" });
        nowMs = RECORD_RETAIN;
        // Stop the collector's rewrite right after the quarantine record is durable: record and bundle are still there.
        store.crashAt = (point) => {
          if (point === "published") throw new Crash();
        };
        expect(() => store.collect()).toThrow(Crash);
        store.crashAt = undefined;
        expect(names(store)).toEqual(["executor.lock", "task-a-1.bundle", "task-a-1.json", "task-a-1.quarantine.json"]);
        return undefined;
      },
      op: (store) => store.resolveQuarantine("task-a-1"),
      check: (store, _ctx, at) => {
        if (store.readQuarantine("task-a-1") === undefined) {
          expect(at).toMatch(/removed task-a-1.quarantine.json|no crash/);
          expect(store.slotHolder(), at).toBeUndefined();
          expect(names(store), at).toEqual(["executor.lock"]);
          expect(store.collect(), at).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
          expect(store.reserve("task-b", 1).ok, at).toBe(true);
        } else {
          expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "quarantine" });
          store.resolveQuarantine("task-a-1");
          expect(names(store), at).toEqual(["executor.lock"]);
        }
      },
    });
  });

  it("releaseSlot of an unconsumed reservation: live and holding, or released and free", () => {
    crashEverywhere<undefined>({
      name: "release reservation",
      boundaries: B("task-a-1.reservation.json"),
      setup: (store) => void store.reserve("task-a", 1),
      op: (store) => store.releaseSlot("task-a-1"),
      check: (store, _ctx, at) => {
        if (/renamed|published|no crash/.test(at)) {
          expect(store.slotHolder(), at).toBeUndefined();
          expect(store.reserve("task-a", 1), at).toEqual({ ok: false, reason: "expired" });
        } else {
          expect(store.slotHolder(), at).toEqual({ key: "task-a-1", kind: "reservation" });
          expect(store.reserve("task-a", 1), at).toMatchObject({ ok: true });
        }
      },
    });
  });

  it("publishQuarantine of an unowned entry: absent or whole", () => {
    const record: QuarantineRecord = { version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey("stray"), origin: "unowned", entryName: "stray", holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: T0 };
    crashEverywhere<undefined>({
      name: "publishQuarantine",
      boundaries: B(`${record.key}.quarantine.json`),
      setup: () => undefined,
      op: (store) => store.publishQuarantine(record),
      check: (store, _ctx, at) => {
        expect(store.readQuarantine(record.key), at).toEqual(/renamed|published|no crash/.test(at) ? record : undefined);
        expect(store.slotHolder(), at).toBeUndefined();
      },
    });
  });
});

describe("WK1 write failures (short write, full disk, directory fsync)", () => {
  it("a write that fails part-way publishes nothing and leaves no temporary file; the previous record stands", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const before = names(store);
    let calls = 0;
    fsHooks.write = (fd, bytes, offset, length) => {
      calls += 1;
      if (calls === 1) return realWrite(fd, bytes, offset, Math.min(length, 10)); // a short write, continued
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    expect(() => store.publish({ ...admitted, state: "attached" })).toThrow(/ENOSPC/);
    expect(() => store.publishBundle("task-a", 1, BUNDLE)).toThrow(/ENOSPC/);
    fsHooks.write = realWrite;
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(names(store)).toEqual(before);
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: admitted, expired: false });
    expect(store.readBundle("task-a", 1)).toBeUndefined();
  });

  it("short writes are continued until every byte is on disk", () => {
    const store = open(freshDir());
    admit(store, "task-a", 1);
    fsHooks.write = (fd, bytes, offset, length) => realWrite(fd, bytes, offset, Math.min(length, 97));
    store.publishBundle("task-a", 1, BUNDLE);
    fsHooks.write = realWrite;
    expect(store.readBundle("task-a", 1)?.equals(BUNDLE)).toBe(true);
  });

  it("a failed reservation write grants nothing", () => {
    const store = open(freshDir());
    fsHooks.write = () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    expect(() => store.reserve("task-a", 1)).toThrow(/EIO/);
    fsHooks.write = realWrite;
    expect(store.slotHolder()).toBeUndefined();
    expect(names(store)).toEqual(["executor.lock"]);
    expect(store.reserve("task-a", 1).ok).toBe(true);
  });

  it("a directory fsync that fails after the rename is reported as uncertain, and the store's memory follows what is visible", () => {
    const store = open(freshDir());
    fsHooks.fsyncDir = () => {
      throw new Error("fsync failed");
    };
    expect(code(() => store.reserve("task-a", 1))).toBe("publish_uncertain");
    fsHooks.fsyncDir = realFsyncDir;
    // The reservation is visible: it holds the slot here exactly as it would after a restart.
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "reservation" });
    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error("reserve");
    const record = recordOf("task-a", 1);
    fsHooks.fsyncDir = () => {
      throw new Error("fsync failed");
    };
    expect(code(() => store.consume("task-a", 1, reserved.reservationId, record))).toBe("publish_uncertain");
    fsHooks.fsyncDir = realFsyncDir;
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(store.consume("task-a", 1, reserved.reservationId, record)).toBe("consumed");
    expect(restart(store).slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
  });

  it("a file fsync that fails publishes nothing and leaves no temporary file", () => {
    const store = open(freshDir());
    const admitted = admit(store, "task-a", 1);
    const before = names(store);
    executionStoreFs.fsyncFile = () => {
      throw Object.assign(new Error("EIO: fsync"), { code: "EIO" });
    };
    expect(() => store.publish({ ...admitted, state: "attached" })).toThrow(/EIO/);
    expect(() => store.publishBundle("task-a", 1, BUNDLE)).toThrow(/EIO/);
    expect(() => store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey("x"), origin: "unowned", entryName: "x", holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs })).toThrow(/EIO/);
    executionStoreFs.fsyncFile = realFs.fsyncFile;
    expect(names(store)).toEqual(before);
    expect(store.read("task-a", 1)).toEqual({ kind: "record", record: admitted, expired: false });
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
  });

  it("a rename that fails publishes nothing, leaves no temporary file, and changes no holder", () => {
    const store = open(freshDir());
    executionStoreFs.rename = () => {
      throw Object.assign(new Error("EXDEV: rename"), { code: "EXDEV" });
    };
    expect(() => store.reserve("task-a", 1)).toThrow(/EXDEV/);
    expect(store.slotHolder()).toBeUndefined();
    expect(names(store)).toEqual(["executor.lock"]);
    executionStoreFs.rename = realFs.rename;
    const reserved = store.reserve("task-a", 1);
    if (!reserved.ok) throw new Error("reserve");
    const record = recordOf("task-a", 1);
    executionStoreFs.rename = () => {
      throw Object.assign(new Error("EXDEV: rename"), { code: "EXDEV" });
    };
    expect(() => store.consume("task-a", 1, reserved.reservationId, record)).toThrow(/EXDEV/);
    expect(() => store.releaseSlot("task-a-1")).toThrow(/EXDEV/);
    executionStoreFs.rename = realFs.rename;
    // Nothing was consumed and nothing released: the reservation is live and still holds the slot.
    expect(names(store)).toEqual(["executor.lock", "task-a-1.reservation.json"]);
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "reservation" });
    expect(store.consume("task-a", 1, reserved.reservationId, record)).toBe("ok");
  });
});

const realFs = { ...executionStoreFs };

describe("WK1 review 1: fail-closed reads, quarantine preservation, the lock's durability, entry names", () => {
  afterEach(() => {
    Object.assign(executionStoreFs, realFs);
  });

  const unconfirmedExpired = (store: ExecutionStore): ExecutionRecord => {
    const admitted = admit(store, "task-a", 1);
    const bundle = store.publishBundle("task-a", 1, BUNDLE);
    const record: ExecutionRecord = { ...admitted, state: "bundle_ready", bundle, statement: STATEMENT, supervisors: [supervisor(1), supervisor(2)], cleanup: "unconfirmed" };
    store.publish(record);
    nowMs = RECORD_RETAIN;
    return record;
  };
  const contents = (store: ExecutionStore) => names(store).filter((name) => name !== "executor.lock").map((name) => [name, lstatSync(path.join(store.dir, name)).isFile() ? readFileSync(path.join(store.dir, name)).toString("hex") : "not a file"]);

  // ---- finding 1 ----
  it("[1] the collector does not touch an execution whose quarantine file is unreadable: nothing is overwritten, nothing deleted", () => {
    for (const damage of ["{ interrupted", JSON.stringify({ version: "subetha-worker-quarantine-v1", key: "task-a-1" }), ""]) {
      nowMs = T0;
      let store = open(freshDir());
      unconfirmedExpired(store);
      writeFileSync(path.join(store.dir, "task-a-1.quarantine.json"), damage);
      const before = contents(store);
      for (let pass = 0; pass < 2; pass += 1) {
        expect(store.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
        expect(contents(store)).toEqual(before);
        store = restart(store);
        nowMs += 86_400_000;
      }
      expect(store.list().unreadable).toEqual(["task-a-1.quarantine.json"]);
      expect(code(() => store.slotHolder())).toBe("inconsistent");
      expect(code(() => store.read("task-a", 1))).toBe("unreadable");
    }
  });

  it("[1] nor a cleaned, expired execution whose bundle entry is not a regular file, nor a reservation beside an unreadable record", () => {
    const store = open(freshDir());
    finish(store, "task-a", 1);
    rmSync(path.join(store.dir, "task-a-1.bundle"));
    symlinkSync("/nonexistent/elsewhere", path.join(store.dir, "task-a-1.bundle"));
    // An interrupted consumption left the reservation file next to task-b's record; the record then became unreadable.
    const reserved = store.reserve("task-b", 1);
    if (!reserved.ok) throw new Error("reserve");
    store.crashAt = (point) => {
      if (point === "published") throw new Crash();
    };
    expect(() => store.consume("task-b", 1, reserved.reservationId, recordOf("task-b", 1))).toThrow(Crash);
    writeFileSync(path.join(store.dir, "task-b-1.json"), "{");
    nowMs = RECORD_RETAIN + BOUNDS.recordRetainAfterDeadlineMs;
    const again = restart(store);
    const before = names(again);
    expect(again.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
    expect(names(again)).toEqual(before);
    expect(before).toEqual(["executor.lock", "task-a-1.bundle", "task-a-1.json", "task-b-1.json", "task-b-1.reservation.json"]);
    expect(again.list().unreadable).toEqual(["task-a-1.bundle", "task-b-1.json"]);
  });

  // ---- finding 2 ----
  it("[2] a dangling symbolic link is an existing entry, not 'absent': nothing is published over it", () => {
    const store = open(freshDir());
    admit(store, "task-a", 1);
    const link = path.join(store.dir, "task-a-1.bundle");
    symlinkSync(path.join(store.dir, "does-not-exist"), link);
    expect(code(() => store.readBundle("task-a", 1))).toBe("unreadable");
    expect(code(() => store.publishBundle("task-a", 1, BUNDLE))).toBe("unreadable");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(path.join(store.dir, "does-not-exist"));
    // The same for a record, a reservation and a quarantine name.
    for (const name of ["task-b-1.json", "task-b-1.reservation.json", "task-b-1.quarantine.json"]) {
      symlinkSync(path.join(store.dir, "does-not-exist"), path.join(store.dir, name));
      if (!name.includes("reservation")) expect(code(() => store.read("task-b", 1)), name).toBe("unreadable");
      expect(code(() => store.reserve("task-b", 1)), name).toBe("unreadable");
      expect(code(() => store.peekReservation("task-b", 1, "0".repeat(32))), name).toBe("unreadable");
      rmSync(path.join(store.dir, name));
    }
    expect(store.read("task-b", 1)).toBeUndefined();
  });

  it("[2] a symbolic link to a readable record elsewhere is not a record of this store", () => {
    const store = open(freshDir());
    const outside = path.join(path.dirname(store.dir), "outside.json");
    writeFileSync(outside, `${JSON.stringify(recordOf("task-a", 1, { cleanup: "done" }))}\n`);
    symlinkSync(outside, path.join(store.dir, "task-a-1.json"));
    expect(code(() => store.read("task-a", 1))).toBe("unreadable");
    expect(code(() => store.reserve("task-a", 1))).toBe("unreadable");
    const again = restart(store);
    expect(again.list()).toMatchObject({ records: [], unreadable: ["task-a-1.json"] });
    expect(code(() => again.slotHolder())).toBe("inconsistent");
    expect(readFileSync(outside, "utf8")).toContain("task-a");
  });

  it("[2] a FIFO, a directory or a huge file under a record's name is refused without being opened for reading — startup does not block", () => {
    const store = open(freshDir());
    expect(spawnSync("mkfifo", [path.join(store.dir, "task-a-1.json")]).status).toBe(0);
    mkdirSync(path.join(store.dir, "task-b-1.json"));
    writeFileSync(path.join(store.dir, "task-c-1.bundle"), "");
    truncateSync(path.join(store.dir, "task-c-1.bundle"), 8 * 1024 * MIB); // sparse: reading it would need 8 GiB
    writeFileSync(path.join(store.dir, "task-d-1.json"), "");
    truncateSync(path.join(store.dir, "task-d-1.json"), 8 * 1024 * MIB);
    for (const task of ["task-a", "task-b", "task-d"]) expect(code(() => store.read(task, 1)), task).toBe("unreadable");
    expect(store.list().unreadable).toEqual(["task-a-1.json", "task-b-1.json", "task-c-1.bundle", "task-d-1.json"]);
    // A bundle over its bound next to a real record is refused by its size, before any read.
    rmSync(path.join(store.dir, "task-d-1.json"));
    writeFileSync(path.join(store.dir, "task-c-1.json"), `${JSON.stringify(recordOf("task-c", 1, { cleanup: "done" }))}\n`);
    expect(code(() => store.readBundle("task-c", 1))).toBe("unreadable");
    // Such a file is also counted at its full size: the next start is refused for storage rather than run over budget.
    writeFileSync(path.join(store.dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
    expect(code(() => new ExecutionStore(store.dir, BOUNDS, clock).lock())).toBe("storage");
    rmSync(path.join(store.dir, "task-c-1.bundle"));
    rmSync(path.join(store.dir, "task-c-1.json"));
    // With the FIFO and the directory still there, construction and lock() scan the directory and return.
    const again = restart(store);
    expect(again.list().unreadable).toEqual(["task-a-1.json", "task-b-1.json"]);
    expect(code(() => again.slotHolder())).toBe("inconsistent");
    expect(again.slotHeld()).toBe(true);
  });

  it("[2] a lock that is not a regular file is never taken over", () => {
    const dir = freshDir();
    new ExecutionStore(dir, BOUNDS, clock);
    const elsewhere = path.join(path.dirname(dir), "stale.lock");
    writeFileSync(elsewhere, JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
    symlinkSync(elsewhere, path.join(dir, "executor.lock"));
    expect(code(() => new ExecutionStore(dir, BOUNDS, clock).lock())).toBe("locked");
    expect(listing(dir)).toEqual(["executor.lock"]);
    expect(baton(dir)).toEqual(["free"]);
    expect(lstatSync(path.join(dir, "executor.lock")).isSymbolicLink()).toBe(true);
  });

  // ---- finding 3 ----
  it("[3] a quarantine for an existing execution must keep its run token, every supervisor identity and its slot ownership", () => {
    const store = open(freshDir());
    const record = unconfirmedExpired(store);
    const faithful: QuarantineRecord = {
      version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, runToken: record.runToken, holdsSlot: true,
      supervisors: record.supervisors, cleanup: "unconfirmed", createdAtMs: nowMs, recordRetainUntilMs: record.recordRetainUntilMs,
    };
    const { runToken: _runToken, ...withoutToken } = faithful;
    const before = contents(store);
    for (const [label, bad] of [
      ["holdsSlot false", { ...faithful, holdsSlot: false }], ["no supervisors", { ...faithful, supervisors: [] }], ["one supervisor dropped", { ...faithful, supervisors: [supervisor(1)] }],
      ["supervisors reordered", { ...faithful, supervisors: [supervisor(2), supervisor(1)] }], ["another supervisor", { ...faithful, supervisors: [supervisor(1), supervisor(3)] }],
      ["an added supervisor", { ...faithful, supervisors: [supervisor(1), supervisor(2), supervisor(3)] }], ["another run token", { ...faithful, runToken: "another-run-token-0001" }],
      ["no run token", withoutToken], ["another retention time", { ...faithful, recordRetainUntilMs: record.recordRetainUntilMs + 1 }],
    ] as [string, QuarantineRecord][]) {
      expect(code(() => store.publishQuarantine(bad)), label).toBe("conflict");
      expect(contents(store), label).toEqual(before);
    }
    expect(store.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(restart(store).slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });

    // The faithful rewrite is accepted; afterwards only `cleanup` can change.
    const owner = restart(store);
    owner.publishQuarantine(faithful);
    expect(owner.slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });
    for (const [label, bad] of [
      ["holdsSlot", { ...faithful, holdsSlot: false }], ["supervisors", { ...faithful, supervisors: [supervisor(1)] }], ["supervisors added", { ...faithful, supervisors: [...faithful.supervisors, supervisor(3)] }],
      ["runToken", { ...faithful, runToken: "another-run-token-0001" }], ["runToken removed", withoutToken], ["createdAtMs", { ...faithful, createdAtMs: faithful.createdAtMs + 1 }],
    ] as [string, QuarantineRecord][]) expect(code(() => owner.publishQuarantine(bad)), label).toBe("conflict");
    owner.publishQuarantine({ ...faithful, cleanup: "pending" });
    expect(owner.readQuarantine("task-a-1")).toEqual({ ...faithful, cleanup: "pending" });
    // The same immutability once the collector finished the rewrite and the execution record is gone.
    owner.collect();
    expect(names(owner)).toEqual(["executor.lock", "task-a-1.quarantine.json"]);
    expect(code(() => owner.publishQuarantine({ ...faithful, holdsSlot: false }))).toBe("conflict");
    expect(code(() => owner.publishQuarantine({ ...faithful, supervisors: [] }))).toBe("conflict");
    expect(restart(owner).slotHolder()).toEqual({ key: "task-a-1", kind: "quarantine" });
  });

  it("[3] an execution whose cleanup is done cannot be turned into a quarantine", () => {
    const store = open(freshDir());
    const done = finish(store, "task-a", 1);
    nowMs = RECORD_RETAIN;
    expect(code(() => store.publishQuarantine({ version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, runToken: done.runToken, holdsSlot: false, supervisors: [], cleanup: "pending", createdAtMs: nowMs }))).toBe("conflict");
  });

  it("[3] a quarantine file that does not preserve the execution (planted) neither frees the slot at restart nor lets the collector remove the execution", () => {
    const store = open(freshDir());
    const record = unconfirmedExpired(store);
    const lossy: QuarantineRecord = { version: "subetha-worker-quarantine-v1", key: "task-a-1", origin: "execution", taskId: "task-a", seq: 1, holdsSlot: false, supervisors: [], cleanup: "pending", createdAtMs: nowMs };
    writeFileSync(path.join(store.dir, "task-a-1.quarantine.json"), `${JSON.stringify(lossy)}\n`);
    let again = restart(store);
    expect(again.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    expect(again.reserve("task-b", 1)).toMatchObject({ ok: false, reason: "no_capacity" });
    const before = contents(again);
    for (let pass = 0; pass < 2; pass += 1) {
      expect(again.collect()).toEqual({ bundles: 0, records: 0, quarantined: 0, reservations: 0 });
      expect(contents(again)).toEqual(before);
      again = restart(again);
      expect(again.slotHolder()).toEqual({ key: "task-a-1", kind: "execution" });
    }
    expect(JSON.parse(readFileSync(path.join(again.dir, "task-a-1.json"), "utf8"))).toMatchObject({ supervisors: record.supervisors, runToken: record.runToken });
  });

  // ---- findings 4 and 5: the lock ----
  const lockNames = (dir: string) => listing(dir).filter((name) => name.startsWith("executor.lock"));
  const wholeLock = (dir: string) => {
    if (!existsSync(path.join(dir, "executor.lock"))) return;
    expect(JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8"))).toMatchObject({ pid: expect.any(Number) as number, host: os.hostname() });
  };

  it("[5] the lock's contents are written and synced before the lock exists: a failed write, file fsync, link or directory fsync leaves no lock and no residue", () => {
    const failures: [string, () => void][] = [
      ["write", () => { fsHooks.write = () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); }; }],
      ["file fsync", () => { executionStoreFs.fsyncFile = () => { throw new Error("EIO fsync"); }; }],
      ["link", () => { executionStoreFs.link = () => { throw Object.assign(new Error("EIO link"), { code: "EIO" }); }; }],
      ["directory fsync", () => { fsHooks.fsyncDir = () => { throw new Error("EIO fsync dir"); }; }],
    ];
    for (const [label, arm] of failures) {
      const dir = freshDir();
      const store = new ExecutionStore(dir, BOUNDS, clock);
      stores.push(store);
      arm();
      expect(() => store.lock(), label).toThrow(/ENOSPC|EIO/);
      fsHooks.write = realWrite;
      fsHooks.fsyncDir = realFsyncDir;
      Object.assign(executionStoreFs, realFs);
      expect(listing(dir), label).toEqual([]);
      expect(baton(dir), label).toEqual(["free"]);
      expect(code(() => store.reserve("task-a", 1)), label).toBe("not_locked");
      store.lock();
      expect(store.reserve("task-a", 1).ok, label).toBe(true);
    }
  });

  it("[5] the file fsync happens before the lock becomes visible, on creation and on takeover", () => {
    for (const stale of [false, true]) {
      const dir = freshDir();
      const store = new ExecutionStore(dir, BOUNDS, clock);
      stores.push(store);
      if (stale) writeFileSync(path.join(dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
      const order: string[] = [];
      executionStoreFs.fsyncFile = (fd) => {
        order.push(`fsync ${readdirSync(dir).some((name) => name === "executor.lock" && !stale) ? "after lock visible" : "before"}`);
        realFs.fsyncFile(fd);
      };
      executionStoreFs.link = (from, to) => (order.push("link"), realFs.link(from, to));
      executionStoreFs.rename = (from, to) => {
        if (to.endsWith("executor.lock")) order.push("rename");
        realFs.rename(from, to);
      };
      store.lock();
      Object.assign(executionStoreFs, realFs);
      expect(order).toEqual(stale ? ["fsync before", "rename"] : ["fsync before", "link"]);
      expect(JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8"))).toMatchObject({ pid: process.pid });
      expect(lockNames(dir)).toEqual(["executor.lock"]);
    }
  });

  it("[5] a takeover that fails (taking the baton, the rename over the lock, the directory fsync, giving the baton back) leaves no lock and no baton naming this process; the next attempt succeeds", () => {
    for (const label of ["baton take", "rename", "directory fsync", "baton return"]) {
      const dir = freshDir();
      const store = new ExecutionStore(dir, BOUNDS, clock);
      stores.push(store);
      writeFileSync(path.join(dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
      if (label === "directory fsync") fsHooks.fsyncDir = () => { throw new Error("EIO fsync dir"); };
      else {
        executionStoreFs.rename = (from, to) => {
          const hit = label === "rename" ? to.endsWith("executor.lock") : label === "baton take" ? from.endsWith("free") : to.endsWith("free");
          if (hit) throw new Error(`EIO ${label}`);
          realFs.rename(from, to);
        };
      }
      expect(() => store.lock(), label).toThrow(/EIO/);
      Object.assign(executionStoreFs, realFs);
      fsHooks.fsyncDir = realFsyncDir;
      expect(baton(dir), label).toEqual(["free"]);
      expect(code(() => store.reserve("task-a", 1)), label).toBe("not_locked");
      // Either the dead owner's lock is still there or there is none; never one naming this (live) process.
      const left = lockNames(dir);
      expect(left.length <= 1 && left.every((name) => name === "executor.lock"), `${label}: ${left.join(",")}`).toBe(true);
      if (left.length === 1) expect(JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8"))).toMatchObject({ pid: DEAD_PID });
      store.lock();
      expect(JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8"))).toMatchObject({ pid: process.pid });
    }
  });

  it("[5] a crash at every boundary of taking the lock — first use, fresh, takeover: the lock is absent or whole, never empty; the next start gets it", () => {
    const cases: [string, readonly string[]][] = [["first", FIRST_LOCK_BOUNDARIES], ["fresh", FRESH_BOUNDARIES], ["takeover", TAKEOVER_BOUNDARIES]];
    for (const [kind, expected] of cases) {
      for (let index = 0; index < expected.length; index += 1) {
        const at = `${kind}: ${expected[index]}`;
        const dir = freshDir();
        if (kind !== "first") {
          const earlier = new ExecutionStore(dir, BOUNDS, clock);
          earlier.lock();
          earlier.close();
        }
        const crashed = new ExecutionStore(dir, BOUNDS, clock);
        if (kind === "takeover") writeFileSync(path.join(dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
        const seen: string[] = [];
        crashed.crashAt = (point, name) => {
          seen.push(`${point} ${name}`);
          if (seen.length - 1 === index) throw new Crash();
        };
        expect(() => crashed.lock(), at).toThrow(Crash);
        expect(seen, at).toEqual(expected.slice(0, index + 1));
        wholeLock(dir);
        // The crashed process is dead: where its lock got as far as naming it, that name is now a dead pid. (Its
        // baton names this test process, which the store treats as its own abandoned attempt; the tests below use
        // real second processes for the different-pid case.)
        if (existsSync(path.join(dir, "executor.lock"))) writeFileSync(path.join(dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname() }));
        const next = new ExecutionStore(dir, BOUNDS, clock);
        stores.push(next);
        if (expected[index] === `published ${ACQUIRE}`) {
          // The one state left to the operator: the first initializer of this data directory died between making the
          // baton's directory and the baton. Nothing names an owner: fail closed, until the operator makes `free`.
          expect(baton(dir), at).toEqual([]);
          expect(code(() => next.lock()), at).toBe("locked");
          expect(code(() => next.lock()), at).toBe("locked");
          mkdirSync(path.join(dir, ACQUIRE, "free"));
        }
        next.lock();
        expect(listing(dir), at).toEqual(["executor.lock"]);
        expect(baton(dir), at).toEqual(["free"]);
        expect(JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8")), at).toMatchObject({ pid: process.pid });
        expect(next.reserve("task-a", 1).ok, at).toBe(true);
      }
    }
  });

  it("[baton] a baton directory that is not this protocol's — two children, an unknown name, another host's owner, a live owner — is never taken", () => {
    const plant: [string, (acquire: string) => void][] = [
      ["two children", (acquire) => mkdirSync(path.join(acquire, `owner.${DEAD_PID}.1.${sha256Hex(os.hostname()).slice(0, 16)}.00000000`))],
      ["an unknown name", (acquire) => { rmSync(path.join(acquire, "free"), { recursive: true }); mkdirSync(path.join(acquire, "something-else")); }],
      ["another host's owner", (acquire) => { rmSync(path.join(acquire, "free"), { recursive: true }); mkdirSync(path.join(acquire, `owner.${DEAD_PID}.1.${"0".repeat(16)}.00000000`)); }],
      ["a live owner (the parent of this process)", (acquire) => { rmSync(path.join(acquire, "free"), { recursive: true }); mkdirSync(path.join(acquire, `owner.${process.ppid}.1.${sha256Hex(os.hostname()).slice(0, 16)}.00000000`)); }],
    ];
    for (const [label, damage] of plant) {
      const dir = freshDir();
      const first = new ExecutionStore(dir, BOUNDS, clock);
      first.lock();
      first.close();
      damage(path.join(dir, ACQUIRE));
      const before = baton(dir).sort();
      const store = new ExecutionStore(dir, BOUNDS, clock);
      expect(code(() => store.lock()), label).toBe("locked");
      expect(baton(dir).sort(), label).toEqual(before);
      expect(listing(dir), label).toEqual([]);
    }
  });

  // ---- finding 6 ----
  it("[6] an unowned entry name is one path component: separators, NUL, '.' and '..' are refused; unusual basenames are kept", () => {
    const store = open(freshDir());
    const unowned = (entryName: string): QuarantineRecord => ({ version: "subetha-worker-quarantine-v1", key: unownedQuarantineKey(entryName), origin: "unowned", entryName, holdsSlot: false, supervisors: [], cleanup: "unconfirmed", createdAtMs: nowMs });
    for (const bad of ["", ".", "..", "../outside", "a/b", "/absolute", "trailing/", "nul\0inside", "n".repeat(256), "あ".repeat(86), "lone\ud800surrogate"]) {
      expect(validEntryName(bad), JSON.stringify(bad)).toBe(false);
      expect(parseQuarantineRecord(unowned(bad)), JSON.stringify(bad)).toBeUndefined();
      expect(code(() => store.publishQuarantine(unowned(bad))), JSON.stringify(bad)).toBe("invalid");
    }
    expect(names(store)).toEqual(["executor.lock"]);
    const good = ["n".repeat(255), "あ".repeat(85), "with space", "quote\"and'apostrophe", "back\\slash", "new\nline\tand\ttab", "\u0001control", "...", ".hidden", "..double-dot-prefix", "日本語のディレクトリ", "emoji-📁", "-rf", "~", "*"];
    for (const name of good) {
      expect(validEntryName(name), JSON.stringify(name)).toBe(true);
      store.publishQuarantine(unowned(name));
    }
    const again = restart(store);
    for (const name of good) expect(again.readQuarantine(unownedQuarantineKey(name)), JSON.stringify(name)).toEqual(unowned(name));
    expect(again.list().quarantine.map((record) => record.entryName).sort()).toEqual([...good].sort());
    expect(again.list().unreadable).toEqual([]);
    // A planted record with a traversal name is unreadable, not a cleanup target.
    const traversal = { ...unowned("x"), key: unownedQuarantineKey("../outside"), entryName: "../outside" };
    writeFileSync(path.join(again.dir, `${traversal.key}.quarantine.json`), JSON.stringify(traversal));
    expect(code(() => again.readQuarantine(traversal.key))).toBe("unreadable");
  });
});

// ---- real second processes: lock acquisition at the budget boundary ---------------------------------------------------

/**
 * A lock contender in its own OS process (a different pid, really alive or really killed). It is driven through
 * EXPLICIT BARRIERS: at each point of interest it writes one JSON line and blocks in a synchronous read of its stdin
 * until the test writes a byte. No sleep, no timer.
 *
 *   mode "step": pauses at every boundary of `lock()` (the store's `crashAt` seam), reporting the usage it sees.
 *   mode "die":  kills itself (SIGKILL) at boundary `index`.
 *   mode "race": pauses once, immediately before the rename that reclaims a dead owner's baton.
 * In every mode it then reports the result of `lock()` and pauses again (still alive, still the owner if it won).
 */
const CONTENDER = `
import { readSync, writeSync } from "node:fs";
const { ExecutionStore, executionStoreFs } = await import(process.env.WK1_STORE_URL);
const config = JSON.parse(process.env.WK1_CONFIG);
const say = (message) => writeSync(1, JSON.stringify(message) + "\\n");
const barrier = () => {
  const one = Buffer.alloc(1);
  for (;;) {
    try { readSync(0, one, 0, 1, null); return; } catch (error) { if (error.code !== "EAGAIN") throw error; }
  }
};
const store = new ExecutionStore(config.dir, config.bounds);
let seen = 0;
store.crashAt = (point, name) => {
  const at = point + " " + name;
  if (config.mode === "die" && seen === config.index) { say({ at, dying: true }); process.kill(process.pid, "SIGKILL"); barrier(); }
  if (config.mode === "step") { say({ at, used: store.usedBytes() }); barrier(); }
  seen += 1;
};
if (config.mode === "race") {
  const rename = executionStoreFs.rename;
  let paused = false;
  executionStoreFs.rename = (from, to) => {
    if (!paused && /owner\\.[^/]*$/.test(from) && /owner\\.[^/]*$/.test(to)) { paused = true; say({ at: "reclaim" }); barrier(); }
    rename(from, to);
  };
}
let result = "ok";
try { store.lock(); } catch (error) { result = error.code ?? String(error); }
say({ result, pid: process.pid, used: store.usedBytes() });
barrier();
process.exit(0);
`;

interface ContenderMessage {
  at?: string;
  used?: number;
  result?: string;
  pid?: number;
  dying?: boolean;
  /** Set by the harness when the process ended instead of speaking. */
  exited?: { code: number | null; signal: string | null };
}
interface Contender {
  readonly child: ChildProcess;
  /** The contender's next line — it is paused at its barrier when this resolves — or its exit. */
  next(): Promise<ContenderMessage>;
  /** Lifts the barrier. */
  go(): void;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

let contenders: ChildProcess[] = [];

function contender(config: { dir: string; bounds: ExecutorBounds; mode: "step" | "die" | "race"; index?: number }): Contender {
  const child = spawn(process.execPath, ["--import", tsxLoaderUrl(), "--input-type=module", "-e", CONTENDER], {
    env: { ...process.env, WK1_STORE_URL: new URL("../../agents/worker-service/src/execution-store.ts", import.meta.url).href, WK1_CONFIG: JSON.stringify(config) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  contenders.push(child);
  const queue: ContenderMessage[] = [];
  const waiting: ((message: ContenderMessage) => void)[] = [];
  const deliver = (message: ContenderMessage) => {
    const waiter = waiting.shift();
    if (waiter !== undefined) waiter(message);
    else queue.push(message);
  };
  let buffered = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      deliver(JSON.parse(buffered.slice(0, end)) as ContenderMessage);
      buffered = buffered.slice(end + 1);
    }
  });
  child.stdin?.on("error", () => undefined); // the contender may be dead when its barrier is lifted
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("close", (exitCode, signal) => {
      const end = { code: exitCode, signal };
      deliver({ exited: end });
      resolve(end);
    });
  });
  return {
    child,
    next: () => new Promise((resolve) => {
      const message = queue.shift();
      if (message !== undefined) resolve(message);
      else waiting.push(resolve);
    }),
    go: () => void child.stdin?.write("\n"),
    exited,
  };
}

describe("WK1 review 2: lock acquisition between real processes, at the budget boundary", () => {
  const TIGHT: ExecutorBounds = { ...BOUNDS, callDataReserveBytes: 4 * BLOCK, execDirBytesMax: 16 * BLOCK };
  const MAX = TIGHT.execDirBytesMax;
  const staleLock = (dir: string) => writeFileSync(path.join(dir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: T0 }));
  const lockPid = (dir: string) => (JSON.parse(readFileSync(path.join(dir, "executor.lock"), "utf8")) as { pid: number }).pid;

  afterEach(() => {
    for (const child of contenders) child.kill("SIGKILL");
    contenders = [];
  });

  /** A data directory as full as ordinary publications can make it, left by a dead instance ("takeover") or closed in order ("fresh"). */
  function brimful(kind: "takeover" | "fresh"): string {
    const store = open(freshDir(), TIGHT);
    fillToTheBrim(store);
    expect(store.usedBytes()).toBe(MAX - LOCK_MAINTENANCE_BYTES);
    if (kind === "takeover") staleLock(store.dir);
    else store.close();
    return store.dir;
  }
  /** This process as the other contender: its attempt, with usage sampled at every boundary it passes. */
  function attempt(dir: string): { result: string; peak: number; store: ExecutionStore } {
    const store = new ExecutionStore(dir, TIGHT, clock);
    stores.push(store);
    let peak = store.usedBytes();
    store.crashAt = () => {
      peak = Math.max(peak, store.usedBytes());
    };
    const result = code(() => store.lock());
    store.crashAt = undefined;
    return { result, peak: Math.max(peak, store.usedBytes()), store };
  }

  it("two contenders for a dead instance's lock, directory at the brim: at no step of either does usage exceed the maximum, and only the baton holder writes", async () => {
    const dir = brimful("takeover");
    const reader = new ExecutionStore(dir, TIGHT, clock);
    const other = contender({ dir, bounds: TIGHT, mode: "step" });
    const boundaries: string[] = [];
    let peak = reader.usedBytes();
    let message = await other.next();
    while (message.at !== undefined) {
      boundaries.push(message.at);
      peak = Math.max(peak, reader.usedBytes(), message.used ?? 0);
      const holdsBaton = boundaries.includes(`renamed ${OWNER}`) && !boundaries.includes(`removed ${OWNER}`);
      if (holdsBaton) {
        // The other process is alone in acquisition and alive. This one passes its own accounting check — and then
        // finds the baton taken: it writes nothing, at every one of the other's steps.
        const before = listing(dir);
        const mine = attempt(dir);
        expect(mine.result, message.at).toBe("locked");
        expect(listing(dir), message.at).toEqual(before);
        expect(baton(dir), message.at).toEqual([expect.stringMatching(new RegExp(`^owner\\.${String(other.child.pid)}\\.`)) as string]);
        peak = Math.max(peak, mine.peak);
      }
      expect(peak, message.at).toBeLessThanOrEqual(MAX);
      other.go();
      message = await other.next();
    }
    expect(boundaries).toEqual(TAKEOVER_BOUNDARIES);
    expect(message).toMatchObject({ result: "ok", pid: other.child.pid, used: MAX - LOCK_MAINTENANCE_BYTES });
    expect(peak).toBe(MAX); // the temp file beside the stale lock: exactly the reserved block, and never more
    // The winner is alive and holds the lock: this process is refused, still without writing.
    const late = attempt(dir);
    expect(late).toMatchObject({ result: "locked", peak: MAX - LOCK_MAINTENANCE_BYTES });
    expect(lockPid(dir)).toBe(other.child.pid);
    expect(baton(dir)).toEqual(["free"]);
    other.go();
    expect(await other.exited).toEqual({ code: 0, signal: null });
  }, 120_000);

  it("a starter killed at each boundary of a takeover or of a fresh lock, directory at the brim: a process with another pid gets the lock with no operator and without exceeding the maximum", async () => {
    const cases = [...TAKEOVER_BOUNDARIES.map((at, index) => ({ kind: "takeover" as const, at, index })), ...FRESH_BOUNDARIES.map((at, index) => ({ kind: "fresh" as const, at, index }))];
    await Promise.all(cases.map(async ({ kind, at, index }) => {
      const label = `${kind}: ${at}`;
      const dir = brimful(kind);
      const starter = contender({ dir, bounds: TIGHT, mode: "die", index });
      expect(await starter.next(), label).toEqual({ at, dying: true });
      expect(await starter.exited, label).toEqual({ code: null, signal: "SIGKILL" });
      expect(starter.child.pid, label).not.toBe(process.pid);
      // What the dead starter left is really there: its baton, its temp file, or its lock.
      const left = { baton: baton(dir), files: listing(dir).filter((name) => name.startsWith("executor.lock")) };
      if (index >= 1 && !at.startsWith(`removed ${OWNER}`) && at !== "published executor.lock") expect(left.baton[0], label).toMatch(new RegExp(`^owner\\.${String(starter.child.pid)}\\.`));
      if (at === "tmp_written executor.lock.tmp") expect(left.files, label).toContain("executor.lock.tmp");
      const recovery = attempt(dir);
      expect(recovery.result, label).toBe("no error");
      expect(recovery.peak, label).toBeLessThanOrEqual(MAX);
      expect(recovery.store.usedBytes(), label).toBe(MAX - LOCK_MAINTENANCE_BYTES);
      expect(listing(dir).filter((name) => name.startsWith("executor.lock")), label).toEqual(["executor.lock"]);
      expect(baton(dir), label).toEqual(["free"]);
      expect(lockPid(dir), label).toBe(process.pid);
      // And the store works: the next ordinary publication is refused for the budget, not for anything left behind.
      expect(recovery.store.slotHolder(), label).toBeUndefined();
    }));
  }, 180_000);

  it("the first use of a data directory, at the brim: a starter killed after the baton exists is recovered; killed between the baton's directory and the baton, it is the operator's one case", async () => {
    const prepare = () => {
      const dir = freshDir();
      new ExecutionStore(dir, TIGHT, clock);
      writeFileSync(path.join(dir, "foreign.bin"), Buffer.alloc(MAX - 4 * BLOCK)); // room for exactly: baton directory, baton, temp file, lock
      return dir;
    };
    await Promise.all([1, 2, 3].map(async (index) => {
      const at = FIRST_LOCK_BOUNDARIES[index] as string;
      const dir = prepare();
      const starter = contender({ dir, bounds: TIGHT, mode: "die", index });
      expect(await starter.next(), at).toEqual({ at, dying: true });
      expect(await starter.exited, at).toEqual({ code: null, signal: "SIGKILL" });
      if (index === 1) {
        expect(baton(dir), at).toEqual([]);
        expect(attempt(dir).result, at).toBe("locked");
        expect(listing(dir), at).toEqual(["foreign.bin"]);
        mkdirSync(path.join(dir, ACQUIRE, "free")); // the documented repair
      }
      const recovery = attempt(dir);
      expect(recovery.result, at).toBe("no error");
      expect(recovery.peak, at).toBe(MAX);
      expect(listing(dir), at).toEqual(["executor.lock", "foreign.bin"]);
      expect(baton(dir), at).toEqual(["free"]);
    }));
  }, 120_000);

  it("the reclaim race: two live processes reclaim the same dead starter's baton at the same moment — exactly one wins", async () => {
    await Promise.all([0, 1, 2].map(async (round) => {
      const dir = brimful("takeover");
      const dead = contender({ dir, bounds: TIGHT, mode: "die", index: 1 });
      expect(await dead.next()).toEqual({ at: `renamed ${OWNER}`, dying: true });
      await dead.exited;
      const deadBaton = baton(dir);
      expect(deadBaton[0]).toMatch(new RegExp(`^owner\\.${String(dead.child.pid)}\\.`));
      // Both have read the dead owner's baton and are about to rename it to their own name.
      const racers = [contender({ dir, bounds: TIGHT, mode: "race" }), contender({ dir, bounds: TIGHT, mode: "race" })] as const;
      expect(await Promise.all(racers.map((racer) => racer.next()))).toEqual([{ at: "reclaim" }, { at: "reclaim" }]);
      expect(baton(dir), `round ${round}`).toEqual(deadBaton);
      for (const racer of racers) racer.go();
      const results = await Promise.all(racers.map((racer) => racer.next()));
      expect(results.map((result) => result.result).sort(), `round ${round}`).toEqual(["locked", "ok"]);
      const winner = results.find((result) => result.result === "ok");
      expect(lockPid(dir), `round ${round}`).toBe(winner?.pid);
      expect(baton(dir), `round ${round}`).toEqual(["free"]);
      expect(listing(dir).filter((name) => name.startsWith("executor.lock")), `round ${round}`).toEqual(["executor.lock"]);
      expect(new ExecutionStore(dir, TIGHT, clock).usedBytes(), `round ${round}`).toBe(MAX - LOCK_MAINTENANCE_BYTES);
      for (const racer of racers) racer.go();
      expect(await Promise.all(racers.map((racer) => racer.exited))).toEqual([{ code: 0, signal: null }, { code: 0, signal: null }]);
    }));
  }, 120_000);
});

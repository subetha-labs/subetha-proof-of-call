/**
 * CR1 — the lock module `packages/runtime/src/owner-lock.ts` (specs/requester-crash-recovery.md, tests L-1…L-12).
 *
 * Two kinds of test, and which is which matters:
 *
 *  - REAL PROCESSES (`owner-lock-daemon.ts`, each its own OS process using the real module and the real lookups of
 *    this machine): every "kill" here is a real SIGKILL to such a process, every "paused owner" a real SIGSTOP. L-1,
 *    the real halves of L-4, L-7, L-9, L-10, L-11 and L-12, all of L-5, and the exiting-owner case of T9.
 *  - INJECTED READERS (`actor`): the module over the real file system in a temporary directory, with the process
 *    lookups and the clocks replaced, so that each row of the decision table can be put in front of it exactly.
 *    Several `actor`s stand for several processes: each has its own pid, identity and record of what it has synced.
 *
 * Every negative case has its positive twin in the same `describe`, so that a build in which nothing is ever taken
 * over fails too. Start values are recorded and compared on every platform (a live owner is `busy`); only the
 * answers that conclude a DEATH from a different start value depend on `START_VALUE_EVIDENCE`, which is `false` for
 * every platform today. The injected tests put the table in front of both settings.
 *
 * NOT here: a step of the system clock (L-9's "clock adjustment" by a real test) — it needs privileges and would
 * disturb everything else on the machine; see `START_VALUE_EVIDENCE` for what stands in its place. And nothing of
 * the four product locks: wiring is task CR2.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import {
  ACQUIRE_BUDGET_MS,
  blockLine,
  createOwnerLocks,
  eligibleLine,
  INIT_SWEEP_LIMIT,
  INSPECT_BUDGET_MS,
  ownerEntryName,
  parseOwnerEntry,
  parseProcStat,
  parsePsLine,
  realOwnerLockFs,
  realOwnerLockSystem,
  START_VALUE_EVIDENCE,
  takeoverLine,
  type BlockedRow,
  type DeadRule,
  type HeldResult,
  type OwnerEntry,
  type OwnerLockDeps,
  type OwnerLockFs,
  type OwnerLockPoint,
  type OwnerLocks,
  type OwnIdentity,
  type ProcessSeen,
  type TableRow,
} from "../../packages/runtime/src/owner-lock.js";
import { daemonArgs, letGo, oldExclusiveCreate, paused, startDaemon, waitFor, type Daemon, type DaemonOptions } from "./owner-lock-daemon.js";

// ---------------------------------------------------------------------------------------------------------------
// Common
// ---------------------------------------------------------------------------------------------------------------

const ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), "poc-owner-lock-")));
let homes = 0;
/** A new, empty directory that stands for a requester home; the lock of a test is `<home>/plan.lock`. */
function newHome(): string {
  homes += 1;
  const home = path.join(ROOT, `home-${homes}`);
  mkdirSync(home, { mode: 0o700 });
  return home;
}
const lockOf = (home: string): string => path.join(home, "plan.lock");
const ls = (dir: string): string[] => readdirSync(dir).sort();

/** The real-process tests need the lookups of a platform the module can read. */
const SUPPORTED = process.platform === "darwin" || process.platform === "linux";
const HAS_EXECVE = typeof (process as { execve?: unknown }).execve === "function";
/**
 * The parts of L-9 that this run does NOT perform. A platform may be enabled in `START_VALUE_EVIDENCE` only when
 * this is empty on it: the qualification test in the L-9 block fails otherwise, so that the constant cannot be
 * turned on over a green suite in which a part was skipped or is still to do.
 */
const L9_NOT_PERFORMED: readonly string[] = [
  ...(SUPPORTED ? [] : ["exec (shell), exec (self), readers with other TZ/LANG/LC_ALL: no reader for this platform"]),
  ...(HAS_EXECVE ? [] : ["exec read by the process itself before and after: this runtime has no process.execve"]),
  "clock adjustment: a real step of the system clock, forward and back, while the process lives (it.todo below)",
];

const daemons: Daemon[] = [];
const strayPids: number[] = [];
function daemon(options: DaemonOptions = {}): Daemon {
  const started = startDaemon(options);
  daemons.push(started);
  return started;
}

afterEach(async () => {
  for (const pid of strayPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const started of daemons.splice(0)) await started.kill();
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Injected readers: a world of several "processes" over the real file system
// ---------------------------------------------------------------------------------------------------------------

const BOOT_A = "11111111-1111-4111-8111-111111111111";
const BOOT_B = "22222222-2222-4222-8222-222222222222";
const MACHINE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MACHINE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN = "0123456789abcdef0123456789abcdef";
/** The identity of an `actor` unless a test says otherwise. */
const HERE: OwnIdentity = { start: "m1000", pidns: "0", bootId: BOOT_A, machineId: MACHINE_A };
const ME = 7001;
/** The pid of the owner a test plants. Not in the process table unless the test puts it there. */
const OWNER = 4242;

interface World {
  readonly home: string;
  readonly lock: string;
  /** The process table the injected lookups answer from. */
  readonly procs: Map<number, ProcessSeen>;
  mono: number;
  wall: number;
}

function newWorld(): World {
  const home = newHome();
  return { home, lock: lockOf(home), procs: new Map(), mono: 50_000, wall: 1_800_000_000_000 };
}

interface ActorOptions {
  readonly identity?: Partial<OwnIdentity>;
  readonly startEvidence?: boolean;
  readonly hook?: NonNullable<OwnerLockDeps["hook"]>;
  /** Replaces the start/state lookup. */
  readonly read?: (pid: number, budgetMs: number) => ProcessSeen | "timeout" | undefined;
  /** Replaces `kill(pid, 0)`. */
  readonly exists?: (pid: number) => boolean;
  /** Replaces single file-system calls. */
  readonly fs?: (real: OwnerLockFs) => Partial<OwnerLockFs>;
  /** Called after each fsync that succeeded. */
  readonly onFsync?: (dir: string) => void;
}

interface Actor {
  readonly pid: number;
  readonly locks: OwnerLocks;
  /** Process lookups made: `exists <pid>`, `read <pid>`. */
  readonly lookups: string[];
  /** Changing file-system calls and hook points, in order, with paths relative to the home and names shortened. */
  readonly events: string[];
  readonly logs: string[];
  readonly sleeps: number[];
}

function shorten(text: string): string {
  return text.replace(/init-[0-9a-f]{32}/g, "init").replace(/owner\.([0-9]+)\.[^\s/]+/g, "owner.$1");
}

/** One "process" of the world: its own pid, identity, lookups and record of what it has synced. */
function actor(world: World, pid: number = ME, options: ActorOptions = {}): Actor {
  const identity: OwnIdentity = { ...HERE, ...options.identity };
  world.procs.set(pid, { zombie: false, start: /^[lm][0-9]+$/.test(identity.start) ? identity.start : "m1000" });
  const lookups: string[] = [];
  const events: string[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const rel = (file: string): string => path.relative(world.home, file) || ".";
  const real = realOwnerLockFs();
  const base: OwnerLockFs = {
    ...real,
    mkdir: (dir) => {
      events.push(shorten(`mkdir ${rel(dir)}`));
      real.mkdir(dir);
    },
    rmdir: (dir) => {
      events.push(shorten(`rmdir ${rel(dir)}`));
      real.rmdir(dir);
    },
    rename: (from, to) => {
      events.push(shorten(`rename ${rel(from)} -> ${rel(to)}`));
      real.rename(from, to);
    },
    fsyncDir: (dir) => {
      events.push(shorten(`fsync ${rel(dir)}`));
      real.fsyncDir(dir);
      options.onFsync?.(dir);
    },
  };
  const fs: OwnerLockFs = { ...base, ...(options.fs?.(base) ?? {}) };
  const locks = createOwnerLocks({
    system: {
      pid,
      identity: () => identity,
      exists: (other) => {
        lookups.push(`exists ${other}`);
        return options.exists === undefined ? world.procs.has(other) : options.exists(other);
      },
      read: (other, budgetMs) => {
        lookups.push(`read ${other}`);
        return options.read === undefined ? world.procs.get(other) : options.read(other, budgetMs);
      },
    },
    fs,
    monotonicMs: () => world.mono,
    wallMs: () => world.wall,
    sleep: (ms) => {
      sleeps.push(ms);
      world.mono += ms;
    },
    startEvidence: options.startEvidence ?? true,
    log: (line) => void logs.push(line),
    hook: (point, info) => {
      events.push(`hook ${point}`);
      options.hook?.(point, info);
    },
  });
  return { pid, locks, lookups, events, logs, sleeps };
}

/** The name of a planted owner entry: by default an owner of this boot, machine and namespace with pid `OWNER`. */
function entryOf(world: World, over: Partial<OwnerEntry> = {}): string {
  return ownerEntryName({ pid: OWNER, start: "m500", pidns: "0", bootId: BOOT_A, machineId: MACHINE_A, atMs: world.wall, token: TOKEN, ...over });
}

/** Makes the lock directory with exactly this entry. */
function plant(world: World, entry: string): void {
  mkdirSync(world.lock);
  mkdirSync(path.join(world.lock, entry));
}

const changes = (who: Actor): string[] => who.events.filter((event) => /^(rename|rmdir|mkdir) /.test(event));

function held(result: unknown): HeldResult {
  expect(result).toMatchObject({ status: "held" });
  return result as HeldResult;
}

// ---------------------------------------------------------------------------------------------------------------
// L-1
// ---------------------------------------------------------------------------------------------------------------

describe("L-1: a live owner's lock is never stolen (real processes)", () => {
  it("an owner stopped with SIGSTOP keeps its lock and its entry; after SIGCONT its release succeeds; the same owner killed with SIGKILL is taken over", { timeout: 60_000 }, async () => {
    const lock = lockOf(newHome());
    const logs: string[] = [];
    const here = createOwnerLocks({ log: (line) => void logs.push(line) });
    const owner = daemon();
    await owner.ready();
    const first = await owner.acquire(lock);
    expect(first).toMatchObject({ status: "held" });
    const entry = (first as { entry: string }).entry;
    expect(ls(lock)).toEqual([entry]);
    expect(parseOwnerEntry(entry)).toMatchObject({ pid: owner.pid });

    // Paused, not killed.
    process.kill(owner.pid, "SIGSTOP");
    await waitFor(() => /^T/.test(spawnSync("/bin/ps", ["-o", "stat=", "-p", String(owner.pid)], { encoding: "utf8" }).stdout.trim()), "the owner to be stopped", 10_000);
    const expected = { status: "busy", table: "T12", pid: owner.pid, entry };
    expect(here.inspect(lock)).toMatchObject(expected);
    expect(here.acquire(lock)).toMatchObject(expected);
    const other = daemon();
    await other.ready();
    expect(await other.acquire(lock)).toMatchObject(expected);
    expect(ls(lock)).toEqual([entry]);
    expect(logs.filter((line) => line.includes("took over"))).toEqual([]);

    process.kill(owner.pid, "SIGCONT");
    expect(await owner.release(lock)).toMatchObject({ result: "released" });
    expect(ls(lock)).toEqual(["free"]);

    // The twin: the same process as owner again, this time really killed.
    const second = await owner.acquire(lock);
    expect(second).toMatchObject({ status: "held" });
    await owner.kill();
    expect((await owner.exited).signal).toBe("SIGKILL");
    expect(here.inspect(lock)).toMatchObject({ status: "eligible", rule: "no such process", table: "T8", pid: owner.pid });
    const taken = held(here.acquire(lock));
    expect(taken.takeover).toMatchObject({ pid: owner.pid, rule: "no such process", table: "T8", entry: (second as { entry: string }).entry });
    expect(ls(lock)).toEqual([taken.lock.entry]);
    expect(logs.filter((line) => line.includes("took over"))).toEqual([takeoverLine(lock, owner.pid, "no such process", taken.takeover?.ageSeconds ?? -1)]);
    expect(taken.lock.release()).toBe("released");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-2
// ---------------------------------------------------------------------------------------------------------------

interface BlockedCase {
  readonly name: string;
  readonly entry: (world: World) => string;
  readonly me?: Partial<OwnIdentity>;
  /** Processes alive besides the judging one. */
  readonly procs?: ReadonlyArray<readonly [number, ProcessSeen]>;
  readonly row: BlockedRow;
  readonly table: TableRow;
  /** Whether the row may look processes up at all (T1…T7 must not: they are decided before any lookup). */
  readonly looksUp: boolean;
}

const BLOCKED: readonly BlockedCase[] = [
  { name: "T1: a name with too few fields", entry: () => "owner.4242.garbage", row: "owner_unreadable", table: "T1", looksUp: false },
  { name: "T1: pid 0", entry: (w) => entryOf(w).replace("owner.4242.", "owner.0."), row: "owner_unreadable", table: "T1", looksUp: false },
  { name: "T1: a token that is not 128 bits of hex", entry: (w) => entryOf(w, { token: "abc" }), row: "owner_unreadable", table: "T1", looksUp: false },
  { name: "T1: a ninth field", entry: (w) => `${entryOf(w)}.extra`, row: "owner_unreadable", table: "T1", looksUp: false },
  { name: "T2: a dead pid but an unknown recorded boot (conflicting fields)", entry: (w) => entryOf(w, { bootId: "u" }), row: "boot_unknown", table: "T2", looksUp: false },
  { name: "T2: a dead pid, the recorded boot is a time and not a boot id", entry: (w) => entryOf(w, { bootId: "1700000000" }), row: "boot_unknown", table: "T2", looksUp: false },
  { name: "T2: a dead pid but this process cannot read the current boot", entry: (w) => entryOf(w), me: { bootId: "u" }, row: "boot_unknown", table: "T2", looksUp: false },
  { name: "T4: another boot but another machine (conflicting fields)", entry: (w) => entryOf(w, { bootId: BOOT_B, machineId: MACHINE_B }), row: "other_machine_or_unknown", table: "T4", looksUp: false },
  { name: "T4: another boot, the recorded machine unknown", entry: (w) => entryOf(w, { bootId: BOOT_B, machineId: "u" }), row: "other_machine_or_unknown", table: "T4", looksUp: false },
  { name: "T4: another boot, this machine's id unreadable", entry: (w) => entryOf(w, { bootId: BOOT_B }), me: { machineId: "u" }, row: "other_machine_or_unknown", table: "T4", looksUp: false },
  { name: "T5: the same boot id from another machine, pid dead", entry: (w) => entryOf(w, { machineId: MACHINE_B }), row: "conflicting_identity", table: "T5", looksUp: false },
  { name: "T6: another pid namespace, pid dead", entry: (w) => entryOf(w, { pidns: "4026531836" }), row: "other_pid_namespace", table: "T6", looksUp: false },
  { name: "T6: the recorded pid namespace unknown, pid dead", entry: (w) => entryOf(w, { pidns: "u" }), row: "other_pid_namespace", table: "T6", looksUp: false },
  { name: "T6: this process's pid namespace unknown, pid dead", entry: (w) => entryOf(w), me: { pidns: "u" }, row: "other_pid_namespace", table: "T6", looksUp: false },
  { name: "T7: this process's own pid, the recorded start unknown", entry: (w) => entryOf(w, { pid: ME, start: "u" }), row: "start_unknown", table: "T7", looksUp: false },
  { name: "T7: this process's own pid, its own start unknown", entry: (w) => entryOf(w, { pid: ME, start: "m1000" }), me: { start: "u" }, row: "start_unknown", table: "T7", looksUp: false },
  { name: "T7: this process's own pid, start values of two methods", entry: (w) => entryOf(w, { pid: ME, start: "l1000" }), row: "start_unknown", table: "T7", looksUp: false },
  { name: "T10: the process exists and its start value cannot be read", entry: (w) => entryOf(w), procs: [[OWNER, { zombie: false, start: "m500" }]], row: "start_unknown", table: "T10", looksUp: true },
  { name: "T11: a live process, the recorded start unknown", entry: (w) => entryOf(w, { start: "u" }), procs: [[OWNER, { zombie: false, start: "m500" }]], row: "start_unknown", table: "T11", looksUp: true },
  { name: "T11: a live process whose start reads as unknown", entry: (w) => entryOf(w), procs: [[OWNER, { zombie: false, start: "u" }]], row: "start_unknown", table: "T11", looksUp: true },
  { name: "T11: a live process, start values of two methods", entry: (w) => entryOf(w, { start: "l500" }), procs: [[OWNER, { zombie: false, start: "m500" }]], row: "start_unknown", table: "T11", looksUp: true },
];

/**
 * The positive twin of one blocked case: the same case with ONE thing changed (the entry, or this process's
 * identity, or the process table — whichever is given replaces the case's), after which the lock is taken over.
 * (The actors of these tables run with the start-value evidence present; the gate has its own tests under L-8.)
 */
interface Twin {
  readonly entry?: (world: World) => string;
  readonly me?: Partial<OwnIdentity>;
  readonly procs?: ReadonlyArray<readonly [number, ProcessSeen]>;
  readonly rule: DeadRule;
  readonly table: TableRow;
}

const GONE = { rule: "no such process", table: "T8" } as const;
const REBOOTED = { rule: "written before the last boot", table: "T3" } as const;
const TWINS: Readonly<Record<string, Twin>> = {
  // T1: the same dead owner under a name that parses.
  "T1: a name with too few fields": { entry: (w) => entryOf(w), ...GONE },
  "T1: pid 0": { entry: (w) => entryOf(w), ...GONE },
  "T1: a token that is not 128 bits of hex": { entry: (w) => entryOf(w), ...GONE },
  "T1: a ninth field": { entry: (w) => entryOf(w), ...GONE },
  // T2: the boot id known.
  "T2: a dead pid but an unknown recorded boot (conflicting fields)": { entry: (w) => entryOf(w, { bootId: BOOT_A }), ...GONE },
  "T2: a dead pid, the recorded boot is a time and not a boot id": { entry: (w) => entryOf(w, { bootId: BOOT_A }), ...GONE },
  "T2: a dead pid but this process cannot read the current boot": { me: { bootId: BOOT_A }, ...GONE },
  // T4: another boot of the SAME, known machine.
  "T4: another boot but another machine (conflicting fields)": { entry: (w) => entryOf(w, { bootId: BOOT_B, machineId: MACHINE_A }), ...REBOOTED },
  "T4: another boot, the recorded machine unknown": { entry: (w) => entryOf(w, { bootId: BOOT_B, machineId: MACHINE_A }), ...REBOOTED },
  "T4: another boot, this machine's id unreadable": { me: { machineId: MACHINE_A }, ...REBOOTED },
  // T5: the same machine.
  "T5: the same boot id from another machine, pid dead": { entry: (w) => entryOf(w, { machineId: MACHINE_A }), ...GONE },
  // T6: the same, known pid namespace.
  "T6: another pid namespace, pid dead": { entry: (w) => entryOf(w, { pidns: "0" }), ...GONE },
  "T6: the recorded pid namespace unknown, pid dead": { entry: (w) => entryOf(w, { pidns: "0" }), ...GONE },
  "T6: this process's pid namespace unknown, pid dead": { me: { pidns: "0" }, ...GONE },
  // T7: both start values known, same method, different.
  "T7: this process's own pid, the recorded start unknown": { entry: (w) => entryOf(w, { pid: ME, start: "m999" }), rule: "pid reused", table: "T7" },
  "T7: this process's own pid, its own start unknown": { me: { start: "m1001" }, rule: "pid reused", table: "T7" },
  "T7: this process's own pid, start values of two methods": { entry: (w) => entryOf(w, { pid: ME, start: "m999" }), rule: "pid reused", table: "T7" },
  // T10: the read fails as before, but the process is gone.
  "T10: the process exists and its start value cannot be read": { procs: [], ...GONE },
  // T11: both start values known, same method, different.
  "T11: a live process, the recorded start unknown": { entry: (w) => entryOf(w, { start: "m499" }), rule: "pid reused", table: "T13" },
  "T11: a live process whose start reads as unknown": { procs: [[OWNER, { zombie: false, start: "m501" }]], rule: "pid reused", table: "T13" },
  "T11: a live process, start values of two methods": { entry: (w) => entryOf(w, { start: "m499" }), rule: "pid reused", table: "T13" },
};

interface DeadCase {
  readonly name: string;
  readonly entry: (world: World) => string;
  readonly procs?: ReadonlyArray<readonly [number, ProcessSeen]>;
  readonly pid: number;
  readonly rule: DeadRule;
  readonly table: TableRow;
  readonly looksUp: boolean;
}

const DEAD: readonly DeadCase[] = [
  { name: "T3: written before the last boot of this machine", entry: (w) => entryOf(w, { bootId: BOOT_B }), pid: OWNER, rule: "written before the last boot", table: "T3", looksUp: false },
  {
    name: "T3 wins over T12: another boot, and a LIVE process with the recorded pid and an equal start value, in another pid namespace",
    entry: (w) => entryOf(w, { bootId: BOOT_B, pidns: "4026531836" }),
    procs: [[OWNER, { zombie: false, start: "m500" }]],
    pid: OWNER,
    rule: "written before the last boot",
    table: "T3",
    looksUp: false,
  },
  { name: "T3 wins over T7: another boot, this process's own pid and start value", entry: (w) => entryOf(w, { bootId: BOOT_B, pid: ME, start: "m1000" }), pid: ME, rule: "written before the last boot", table: "T3", looksUp: false },
  { name: "T7: this process's own pid with another start value (pid reused)", entry: (w) => entryOf(w, { pid: ME, start: "m999" }), pid: ME, rule: "pid reused", table: "T7", looksUp: false },
  { name: "T8: no such process; the start value is not needed and may be `u`", entry: (w) => entryOf(w, { start: "u" }), pid: OWNER, rule: "no such process", table: "T8", looksUp: true },
  { name: "T13: a live process with the recorded pid and another start value (pid reused)", entry: (w) => entryOf(w), procs: [[OWNER, { zombie: false, start: "m501" }]], pid: OWNER, rule: "pid reused", table: "T13", looksUp: true },
];

describe("L-2: the decision table — never a takeover on ambiguous evidence, and the rows that do take over", () => {
  it.each(BLOCKED)("blocked — $name", (c) => {
    for (const mode of ["inspect", "acquire"] as const) {
      const world = newWorld();
      const entry = c.entry(world);
      plant(world, entry);
      for (const [pid, seen] of c.procs ?? []) world.procs.set(pid, seen);
      const me = actor(world, ME, { ...(c.me === undefined ? {} : { identity: c.me }), ...(c.table === "T10" ? { read: () => undefined } : {}) });
      const result = mode === "inspect" ? me.locks.inspect(world.lock) : me.locks.acquire(world.lock);
      expect(result).toMatchObject({ status: "blocked", row: c.row, table: c.table, entry });
      // Nothing was moved, made or removed, and the entry is the one that was there.
      expect(ls(world.lock)).toEqual([entry]);
      expect(ls(world.home)).toEqual(["plan.lock"]);
      expect(changes(me)).toEqual([]);
      if (!c.looksUp) expect(me.lookups).toEqual([]);
      else expect(me.lookups.length).toBeGreaterThan(0);
      expect(me.logs.filter((line) => line.includes("took over"))).toEqual([]);
    }
  });

  it("every blocked case has its own twin", () => {
    expect(Object.keys(TWINS).sort()).toEqual(BLOCKED.map((c) => c.name).sort());
  });

  it.each(BLOCKED)("the twin of — $name: with only the named field changed, the lock is taken over", (c) => {
    const twin = TWINS[c.name] as Twin;
    const world = newWorld();
    const entry = (twin.entry ?? c.entry)(world);
    plant(world, entry);
    for (const [pid, seen] of twin.procs ?? c.procs ?? []) world.procs.set(pid, seen);
    const identity = twin.me ?? c.me;
    const me = actor(world, ME, { ...(identity === undefined ? {} : { identity }), ...(c.table === "T10" ? { read: () => undefined } : {}) });
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "eligible", rule: twin.rule, table: twin.table, entry });
    const result = held(me.locks.acquire(world.lock));
    expect(result.takeover).toMatchObject({ rule: twin.rule, table: twin.table, entry });
    expect(ls(world.lock)).toEqual([result.lock.entry]);
  });

  it("blocked — T9: an exiting (zombie) owner: an inspection answers at once, an acquisition waits for the reaping within its budget and then answers owner_exiting", () => {
    const world = newWorld();
    const entry = entryOf(world);
    plant(world, entry);
    world.procs.set(OWNER, { zombie: true, start: "m500" });
    const me = actor(world);
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "blocked", row: "owner_exiting", table: "T9", pid: OWNER });
    expect(me.sleeps).toEqual([]);
    const began = world.mono;
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "owner_exiting", table: "T9", pid: OWNER });
    expect(me.sleeps.length).toBeGreaterThan(10);
    expect(world.mono - began).toBeLessThanOrEqual(ACQUIRE_BUDGET_MS);
    expect(ls(world.lock)).toEqual([entry]);
    expect(changes(me)).toEqual([]);
  });

  it("T9, then a lookup that times out: first read a zombie, the pid still answers, the next read is cut off — budget_exhausted at once, not owner_exiting; with a reader that answers, the same sequence goes on waiting", () => {
    for (const second of ["timeout", "answers"] as const) {
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      world.procs.set(OWNER, { zombie: true, start: "m500" });
      let reads = 0;
      const me = actor(world, ME, {
        read: () => {
          reads += 1;
          if (reads === 2 && second === "timeout") {
            world.mono += 100;
            return "timeout";
          }
          return world.procs.get(OWNER);
        },
      });
      const began = world.mono;
      const result = me.locks.acquire(world.lock);
      if (second === "timeout") {
        expect(result).toMatchObject({ status: "blocked", row: "budget_exhausted", pid: OWNER, entry });
        expect(result).not.toHaveProperty("table");
        // At once: one wait, the cut-off lookup, and nothing asked after it; most of the budget is unused.
        expect(me.lookups).toEqual([`exists ${OWNER}`, `read ${OWNER}`, `exists ${OWNER}`, `read ${OWNER}`]);
        expect(me.sleeps).toHaveLength(1);
        expect(world.mono - began).toBeLessThan(500);
      } else {
        // The twin: the reader answers "still a zombie" each time; the wait runs on and ends as T9.
        expect(result).toMatchObject({ status: "blocked", row: "owner_exiting", table: "T9", pid: OWNER, entry });
        expect(reads).toBeGreaterThan(10);
      }
      expect(ls(world.lock)).toEqual([entry]);
      expect(changes(me)).toEqual([]);
    }
  });

  it("T9, a late reaping: the zombie is reaped 100 ms before the end of the wait, after the last state lookup — the existence check still sees ESRCH inside the budget and the lock is taken over; never reaped → owner_exiting at the deadline", () => {
    for (const reapedLate of [true, false]) {
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      world.procs.set(OWNER, { zombie: true, start: "m500" });
      const began = world.mono;
      const readsAt: number[] = [];
      const me = actor(world, ME, {
        read: () => {
          readsAt.push(world.mono - began);
          return world.procs.get(OWNER);
        },
        hook: (point) => {
          // Reaped during the wait that ends at 2,650 ms; the acquisition's waits end at 2,750 ms.
          if (point === "zombie_wait" && reapedLate && world.mono - began === 2600) world.procs.delete(OWNER);
        },
      });
      const result = me.locks.acquire(world.lock);
      // No state lookup was started in the last 200 ms of the wait; the existence checks went on.
      expect(Math.max(...readsAt)).toBe(2550);
      expect(me.lookups.filter((lookup) => lookup.startsWith("exists")).length).toBeGreaterThan(readsAt.length);
      if (reapedLate) {
        expect(held(result).takeover).toMatchObject({ pid: OWNER, rule: "no such process", table: "T8", entry });
        expect(world.mono - began).toBe(2650);
      } else {
        expect(result).toMatchObject({ status: "blocked", row: "owner_exiting", table: "T9", pid: OWNER, entry });
        expect(world.mono - began).toBe(2750);
        expect(ls(world.lock)).toEqual([entry]);
        expect(changes(me)).toEqual([]);
      }
    }
  });

  it("the unknown own field matters only to the rows that need it: an unknown machine id leaves a same-boot judgement alone (same process → busy, dead pid → taken over); an unknown own start does not keep another pid from being judged", () => {
    const world = newWorld();
    const noMachine = actor(world, ME, { identity: { machineId: "u" } });
    const mine = held(noMachine.locks.acquire(world.lock));
    expect(noMachine.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T7" });
    expect(mine.lock.release()).toBe("released");
    const dead = newWorld();
    plant(dead, entryOf(dead));
    expect(held(actor(dead, ME, { identity: { machineId: "u" } }).locks.acquire(dead.lock)).takeover).toMatchObject({ rule: "no such process", table: "T8" });
    const noStart = newWorld();
    plant(noStart, entryOf(noStart));
    expect(held(actor(noStart, ME, { identity: { start: "u" } }).locks.acquire(noStart.lock)).takeover).toMatchObject({ rule: "no such process", table: "T8" });
    const live = newWorld();
    plant(live, entryOf(live));
    live.procs.set(OWNER, { zombie: false, start: "m500" });
    expect(actor(live, ME, { identity: { start: "u" } }).locks.acquire(live.lock)).toMatchObject({ status: "busy", table: "T12" });
  });

  it("T9's twin: the exiting owner is reaped while an acquisition waits — taken over through T8 (ESRCH), not through the zombie state", () => {
    const world = newWorld();
    const entry = entryOf(world);
    plant(world, entry);
    world.procs.set(OWNER, { zombie: true, start: "m500" });
    let waits = 0;
    const me = actor(world, ME, {
      hook: (point) => {
        if (point !== "zombie_wait") return;
        waits += 1;
        if (waits === 3) world.procs.delete(OWNER);
      },
    });
    const result = held(me.locks.acquire(world.lock));
    expect(result.takeover).toMatchObject({ pid: OWNER, rule: "no such process", table: "T8", entry });
    expect(waits).toBe(3);
    expect(ls(world.lock)).toEqual([result.lock.entry]);
  });

  it.each(DEAD)("dead — $name", (c) => {
    const world = newWorld();
    const entry = c.entry(world);
    plant(world, entry);
    for (const [pid, seen] of c.procs ?? []) world.procs.set(pid, seen);
    const me = actor(world);
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "eligible", rule: c.rule, table: c.table, pid: c.pid, entry, message: eligibleLine(world.lock, c.pid) });
    // An inspection renames nothing.
    expect(ls(world.lock)).toEqual([entry]);
    expect(changes(me)).toEqual([]);
    if (!c.looksUp) expect(me.lookups).toEqual([]);
    const result = held(me.locks.acquire(world.lock));
    if (!c.looksUp) expect(me.lookups).toEqual([]);
    expect(result.takeover).toMatchObject({ pid: c.pid, rule: c.rule, table: c.table, entry });
    // The takeover is ONE rename, and it names the entry that was judged.
    expect(changes(me)).toEqual([shorten(`rename plan.lock/${entry} -> plan.lock/${result.lock.entry}`)]);
    expect(ls(world.lock)).toEqual([result.lock.entry]);
    expect(me.logs).toEqual([takeoverLine(world.lock, c.pid, c.rule, 0)]);
    expect(result.lock.release()).toBe("released");
    expect(ls(world.lock)).toEqual(["free"]);
  });

  it("busy — T7: the same process asks twice; T12: a live owner with an equal start value", () => {
    const world = newWorld();
    const me = actor(world);
    const mine = held(me.locks.acquire(world.lock));
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T7", pid: ME, entry: mine.lock.entry });
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "busy", table: "T7", pid: ME });
    const other = actor(world, 7002);
    expect(other.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: ME, entry: mine.lock.entry });
    expect(other.locks.inspect(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: ME });
    expect(ls(world.lock)).toEqual([mine.lock.entry]);
    expect(mine.lock.isHeld()).toBe(true);
    expect(mine.lock.release()).toBe("released");
    expect(mine.lock.isHeld()).toBe(false);
    expect(held(other.locks.acquire(world.lock)).takeover).toBeUndefined();
  });

  it("the entry name carries the whole identity and reads back; `u` is written for what is not known", () => {
    const world = newWorld();
    const known = held(actor(world, 7003).locks.acquire(world.lock));
    expect(parseOwnerEntry(known.lock.entry)).toEqual({ pid: 7003, ...HERE, atMs: world.wall, token: known.lock.token });
    expect(known.lock.token).toMatch(/^[0-9a-f]{32}$/);
    expect(known.lock.release()).toBe("released");
    const unknown = held(actor(world, 7004, { identity: { start: "?", pidns: "x", bootId: "nope", machineId: "" } }).locks.acquire(world.lock));
    expect(parseOwnerEntry(unknown.lock.entry)).toMatchObject({ pid: 7004, start: "u", pidns: "u", bootId: "u", machineId: "u" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-3
// ---------------------------------------------------------------------------------------------------------------

describe("L-3: age and clocks are reported, never judged", () => {
  const TEN_YEARS = 10 * 365 * 24 * 3600 * 1000;
  const walls = (world: World): number[] => [world.wall, world.wall + TEN_YEARS, world.wall - TEN_YEARS, 0];

  it("a live owner whose entry and directory are years old stays busy, whatever the wall clock and the monotonic clock say", () => {
    const world = newWorld();
    const entry = entryOf(world, { atMs: 1 });
    plant(world, entry);
    world.procs.set(OWNER, { zombie: false, start: "m500" });
    const past = new Date("2001-01-01T00:00:00Z");
    utimesSync(path.join(world.lock, entry), past, past);
    utimesSync(world.lock, past, past);
    const me = actor(world);
    const ages = new Set<number | undefined>();
    for (const wall of walls(world)) {
      for (const mono of [50_000, 9e12, -9e12]) {
        world.wall = wall;
        world.mono = mono;
        const inspected = me.locks.inspect(world.lock);
        expect(inspected).toMatchObject({ status: "busy", table: "T12", pid: OWNER });
        expect(me.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: OWNER });
        ages.add((inspected as { ageSeconds?: number }).ageSeconds);
      }
    }
    // The age is reported, and it did follow the clock: it is only never an input.
    expect(ages.size).toBeGreaterThan(1);
    expect(ls(world.lock)).toEqual([entry]);
    expect(changes(me)).toEqual([]);
  });

  it("the twin: a dead owner's lock written this instant is taken over under each of the same clocks", () => {
    for (const offset of [0, TEN_YEARS, -TEN_YEARS]) {
      for (const mono of [50_000, 9e12, -9e12]) {
        const world = newWorld();
        world.mono = mono;
        const entry = entryOf(world, { atMs: world.wall });
        plant(world, entry);
        const now = new Date();
        utimesSync(world.lock, now, now);
        world.wall += offset;
        const me = actor(world);
        expect(me.locks.inspect(world.lock)).toMatchObject({ status: "eligible", rule: "no such process" });
        expect(held(me.locks.acquire(world.lock)).takeover).toMatchObject({ pid: OWNER, rule: "no such process", entry });
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-4
// ---------------------------------------------------------------------------------------------------------------

describe("L-4: a replacement owner's lock is never moved", () => {
  it("B judged dead X and is held before its rename; A takes over; B's rename finds nothing and B ends busy; X's late release is lock_lost; owner.A is untouched throughout", () => {
    const world = newWorld();
    const X = actor(world, 99);
    const x = held(X.locks.acquire(world.lock));
    // X is gone as far as everybody else can tell.
    world.procs.delete(99);
    const A = actor(world, 30);
    let a: HeldResult | undefined;
    const B = actor(world, 20, {
      hook: (point, info) => {
        if (point !== "before_takeover_rename") return;
        expect(info.entry).toBe(x.lock.entry);
        a = held(A.locks.acquire(world.lock));
      },
    });
    const b = B.locks.acquire(world.lock);
    expect(a?.takeover).toMatchObject({ pid: 99, entry: x.lock.entry, rule: "no such process" });
    const ownerA = (a as HeldResult).lock.entry;
    // B: its one rename named the entry it had judged (X's) and found nothing; it never named owner.A.
    expect(b).toMatchObject({ status: "busy", table: "T12", pid: 30, entry: ownerA });
    expect(changes(B)).toEqual([shorten(`rename plan.lock/${x.lock.entry} -> plan.lock/owner.20.x`)]);
    expect(B.logs).toEqual([]);
    expect(A.logs).toEqual([takeoverLine(world.lock, 99, "no such process", 0)]);
    expect(ls(world.lock)).toEqual([ownerA]);

    // X was not dead after all, or comes back: its release finds its entry gone.
    expect(x.lock.isHeld()).toBe(false);
    expect(x.lock.release()).toBe("lock_lost");
    expect(x.lock.release()).toBe("lock_lost");
    expect(X.logs.filter((line) => line.includes("lock_lost"))).toHaveLength(1);
    expect(ls(world.lock)).toEqual([ownerA]);
    expect((a as HeldResult).lock.isHeld()).toBe(true);

    // The twin: the owner that does hold it releases it.
    expect((a as HeldResult).lock.release()).toBe("released");
    expect(ls(world.lock)).toEqual(["free"]);
  });

  it("the same with real processes: X killed (SIGKILL), B stopped before its takeover rename, A takes over, B goes on", { timeout: 60_000 }, async () => {
    const home = newHome();
    const lock = lockOf(home);
    const dir = path.join(home, "pause");
    mkdirSync(dir);
    const X = daemon();
    const A = daemon();
    const B = daemon({ holdAt: "before_takeover_rename", dir });
    await Promise.all([X.ready(), A.ready(), B.ready()]);
    const x = await X.acquire(lock);
    expect(x).toMatchObject({ status: "held" });
    await X.kill();
    const pendingB = B.acquire(lock);
    await paused(B, dir, "before_takeover_rename");
    expect(ls(lock)).toEqual([(x as { entry: string }).entry]);
    const a = await A.acquire(lock);
    expect(a).toMatchObject({ status: "held", takeover: { pid: X.pid, rule: "no such process" } });
    const ownerA = (a as { entry: string }).entry;
    letGo(dir, "before_takeover_rename");
    const b = await pendingB;
    expect(b.status).not.toBe("held");
    expect(b).toMatchObject({ status: "busy", table: "T12", pid: A.pid, entry: ownerA });
    expect(ls(lock)).toEqual([ownerA]);
    expect(await A.release(lock)).toMatchObject({ result: "released" });
    // The twin: with nothing in its way the same B does take the lock.
    expect(await B.acquire(lock)).toMatchObject({ status: "held" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-5
// ---------------------------------------------------------------------------------------------------------------

describe("L-5: exactly one holder (real processes at once)", () => {
  it("N processes on a free lock, and N on one owner killed with SIGKILL: exactly one holds it each time", { timeout: 120_000 }, async () => {
    const N = 6;
    const lock = lockOf(newHome());
    const contenders = Array.from({ length: N }, () => daemon());
    await Promise.all(contenders.map((each) => each.ready()));

    const round = async (expectTakeoverFrom: number | undefined): Promise<void> => {
      const answers = await Promise.all(contenders.map((each) => each.acquire(lock)));
      const winners = answers.map((answer, index) => ({ answer, index })).filter((each) => each.answer.status === "held");
      expect(winners).toHaveLength(1);
      const winner = winners[0] as (typeof winners)[number];
      const entry = (winner.answer as { entry: string }).entry;
      expect(ls(lock)).toEqual([entry]);
      expect(parseOwnerEntry(entry)).toMatchObject({ pid: (contenders[winner.index] as Daemon).pid });
      if (expectTakeoverFrom === undefined) expect(winner.answer).not.toHaveProperty("takeover");
      else expect(winner.answer).toMatchObject({ takeover: { pid: expectTakeoverFrom, rule: "no such process" } });
      // A loser is busy. One refusal is also acknowledged by the specification (3.2, step 2): a directory listing
      // taken while another process renames the baton may show no entry or two, which is answered
      // `not_a_lock_directory` — blocked, nothing taken over. Nothing else is acceptable.
      for (const answer of answers.filter((each) => each.status !== "held")) {
        expect(answer.status === "busy" || (answer.status === "blocked" && answer.row === "not_a_lock_directory"), JSON.stringify(answer)).toBe(true);
      }
      // Exactly one takeover line among all of them.
      const lines = answers.flatMap((answer) => (answer as unknown as { logs: string[] }).logs).filter((line) => line.includes("took over"));
      expect(lines).toHaveLength(expectTakeoverFrom === undefined ? 0 : 1);
      expect(await (contenders[winner.index] as Daemon).release(lock)).toMatchObject({ result: "released" });
      expect(ls(lock)).toEqual(["free"]);
    };

    for (let i = 0; i < 8; i += 1) await round(undefined);
    for (let i = 0; i < 4; i += 1) {
      const owner = daemon();
      await owner.ready();
      expect(await owner.acquire(lock)).toMatchObject({ status: "held" });
      await owner.kill();
      await round(owner.pid);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-6
// ---------------------------------------------------------------------------------------------------------------

describe("L-6: a directory that is not a lock directory is left exactly as it is", () => {
  const dead = (world: World): string => entryOf(world);
  const cases: ReadonlyArray<{ name: string; entries: (world: World) => string[] }> = [
    { name: "empty", entries: () => [] },
    { name: "free and a dead owner", entries: (w) => ["free", dead(w)] },
    { name: "two dead owners", entries: (w) => [dead(w), entryOf(w, { pid: 4243 })] },
    { name: "a foreign name", entries: () => ["lockfile"] },
    { name: "a name that only begins like the baton", entries: () => ["free.bak"] },
    { name: "free and a foreign name", entries: () => ["free", "notes"] },
  ];
  it.each(cases)("$name: blocked, nothing renamed, made or removed", (c) => {
    for (const mode of ["inspect", "acquire"] as const) {
      const world = newWorld();
      mkdirSync(world.lock);
      const entries = c.entries(world).sort();
      for (const entry of entries) mkdirSync(path.join(world.lock, entry));
      const me = actor(world);
      const result = mode === "inspect" ? me.locks.inspect(world.lock) : me.locks.acquire(world.lock);
      expect(result).toMatchObject({ status: "blocked", row: "not_a_lock_directory" });
      expect(ls(world.lock)).toEqual(entries);
      expect(ls(world.home)).toEqual(["plan.lock"]);
      expect(changes(me)).toEqual([]);
      expect(me.lookups).toEqual([]);
    }
  });

  it("the twin: the same directory with exactly the baton `free` is acquired, and one with exactly a dead owner is taken over", () => {
    const world = newWorld();
    plant(world, "free");
    const me = actor(world);
    const first = held(me.locks.acquire(world.lock));
    expect(first.takeover).toBeUndefined();
    expect(ls(world.lock)).toEqual([first.lock.entry]);
    const second = newWorld();
    plant(second, dead(second));
    expect(held(actor(second).locks.acquire(second.lock)).takeover).toMatchObject({ rule: "no such process" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-7
// ---------------------------------------------------------------------------------------------------------------

describe("L-7: the owner exits between the existence check and the start read", () => {
  it("injected: the read fails and ESRCH follows — dead through T8; the read fails and the process is still there — blocked; a failed read alone is never a death", () => {
    // (a) It ended in between: the second `kill(pid, 0)` says so.
    const ended = newWorld();
    const entry = entryOf(ended);
    plant(ended, entry);
    ended.procs.set(OWNER, { zombie: false, start: "m500" });
    const a = actor(ended, ME, {
      read: () => {
        ended.procs.delete(OWNER);
        return undefined;
      },
    });
    const taken = held(a.locks.acquire(ended.lock));
    expect(taken.takeover).toMatchObject({ pid: OWNER, rule: "no such process", table: "T8" });
    expect(a.lookups).toEqual([`exists ${OWNER}`, `read ${OWNER}`, `exists ${OWNER}`]);

    // (b) The read fails for any other reason while the process lives: blocked, by inspect and by acquire.
    for (const mode of ["inspect", "acquire"] as const) {
      const alive = newWorld();
      const other = entryOf(alive);
      plant(alive, other);
      alive.procs.set(OWNER, { zombie: false, start: "m500" });
      const b = actor(alive, ME, { read: () => undefined });
      const result = mode === "inspect" ? b.locks.inspect(alive.lock) : b.locks.acquire(alive.lock);
      expect(result).toMatchObject({ status: "blocked", row: "start_unknown", table: "T10" });
      expect(b.lookups).toEqual([`exists ${OWNER}`, `read ${OWNER}`, `exists ${OWNER}`]);
      expect(ls(alive.lock)).toEqual([other]);
      expect(changes(b)).toEqual([]);
    }
  });

  it("real: an owner process is killed (SIGKILL) exactly between another process's existence check and its start read", { timeout: 60_000 }, async () => {
    const home = newHome();
    const lock = lockOf(home);
    const dir = path.join(home, "pause");
    mkdirSync(dir);
    const owner = daemon();
    const judge = daemon({ holdAt: "after_probe", dir });
    await Promise.all([owner.ready(), judge.ready()]);
    const owned = await owner.acquire(lock);
    expect(owned).toMatchObject({ status: "held" });
    const pending = judge.acquire(lock);
    // The judge has asked `kill(pid, 0)` and was told the owner exists.
    await paused(judge, dir, "after_probe");
    await owner.kill();
    expect(gone(owner.pid)).toBe(true);
    letGo(dir, "after_probe");
    const result = await pending;
    expect(result).toMatchObject({ status: "held", takeover: { pid: owner.pid, rule: "no such process", table: "T8", entry: (owned as { entry: string }).entry } });
    expect(ls(lock)).toEqual([(result as { entry: string }).entry]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-8 and the gate inside the table
// ---------------------------------------------------------------------------------------------------------------

describe("L-8: start-value collisions, and the platform gate of T7/T13", () => {
  it("another process with the recorded pid and an EQUAL start value is busy (T12): an availability limit, never a theft", () => {
    const world = newWorld();
    const entry = entryOf(world);
    plant(world, entry);
    // Not the owner that wrote the entry (it never had this token), but indistinguishable from it.
    world.procs.set(OWNER, { zombie: false, start: "m500" });
    const me = actor(world);
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: OWNER });
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: OWNER });
    expect(ls(world.lock)).toEqual([entry]);
    expect(changes(me)).toEqual([]);
  });

  it("where the start value's stability is not shown, a different start value proves nothing: T13 and T7 are blocked; with the evidence the same entries are taken over", () => {
    for (const [name, over, procs] of [
      ["T13", {}, [[OWNER, { zombie: false, start: "m501" }]]],
      ["T7", { pid: ME, start: "m999" }, []],
    ] as ReadonlyArray<readonly [TableRow, Partial<OwnerEntry>, ReadonlyArray<readonly [number, ProcessSeen]>]>) {
      for (const mode of ["inspect", "acquire"] as const) {
        const world = newWorld();
        const entry = entryOf(world, over);
        plant(world, entry);
        for (const [pid, seen] of procs) world.procs.set(pid, seen);
        const off = actor(world, ME, { startEvidence: false });
        const result = mode === "inspect" ? off.locks.inspect(world.lock) : off.locks.acquire(world.lock);
        expect(result).toMatchObject({ status: "blocked", row: "start_unknown", table: name });
        expect(ls(world.lock)).toEqual([entry]);
        expect(changes(off)).toEqual([]);
        // The twin, same entry, same processes, evidence present.
        const on = actor(world, ME, { startEvidence: true });
        expect(held(on.locks.acquire(world.lock)).takeover).toMatchObject({ rule: "pid reused", table: name, entry });
      }
    }
  });

  it("without the evidence the start value is still recorded and compared: the same process asking twice and a live owner with an equal value are busy", () => {
    const world = newWorld();
    const off = actor(world, ME, { startEvidence: false });
    const mine = held(off.locks.acquire(world.lock));
    expect(parseOwnerEntry(mine.lock.entry)).toMatchObject({ pid: ME, start: "m1000", bootId: BOOT_A });
    expect(off.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T7", pid: ME });
    const other = actor(world, 7002, { startEvidence: false });
    expect(other.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: ME });
    expect(other.locks.inspect(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: ME });
    // T3 and T8 do not depend on the gate: the owner gone, the lock is taken over.
    world.procs.delete(ME);
    expect(held(other.locks.acquire(world.lock)).takeover).toMatchObject({ pid: ME, rule: "no such process", table: "T8" });
    const rebooted = newWorld();
    plant(rebooted, entryOf(rebooted, { bootId: BOOT_B }));
    expect(held(actor(rebooted, ME, { startEvidence: false }).locks.acquire(rebooted.lock)).takeover).toMatchObject({ rule: "written before the last boot", table: "T3" });
  });

  it("an entry written with `u` (an older build of this module, or an unreadable start) stays blocked while its pid exists, with or without the evidence", () => {
    for (const startEvidence of [false, true]) {
      const world = newWorld();
      const entry = entryOf(world, { start: "u" });
      plant(world, entry);
      world.procs.set(OWNER, { zombie: false, start: "m500" });
      const me = actor(world, ME, { startEvidence });
      expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "start_unknown", table: "T11" });
      expect(ls(world.lock)).toEqual([entry]);
      // The twin: the pid gone.
      world.procs.delete(OWNER);
      expect(held(me.locks.acquire(world.lock)).takeover).toMatchObject({ rule: "no such process", entry });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-9
// ---------------------------------------------------------------------------------------------------------------

describe("L-9: start-value stability, the gate for T7/T13 on this platform (real processes)", () => {
  /** The value as the platform gives it. */
  const raw = realOwnerLockSystem();
  const rawStart = (pid: number): string | undefined => {
    const seen = raw.read(pid, 1000);
    return seen === undefined || seen === "timeout" ? undefined : seen.start;
  };
  const supported = SUPPORTED;
  /** Long enough for the start second (macOS) to be over before the process calls exec. */
  const pastTheStartSecond = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1500));

  it("platform qualification: a platform is enabled for start-based death answers only if no part of L-9 was skipped or is still to do in this run", () => {
    // The constant is not evidence; this only refuses a constant that the run does not back.
    if (START_VALUE_EVIDENCE[process.platform] === true) expect(L9_NOT_PERFORMED).toEqual([]);
    // And the list is what this file really does: the clock step is a todo, so it is always in it for now.
    expect(L9_NOT_PERFORMED.some((part) => part.startsWith("clock adjustment"))).toBe(true);
  });

  it.runIf(supported)("this platform reads and records its identity, start value included, whatever the gate says", () => {
    const own = realOwnerLockSystem().identity(1000);
    expect(own.start).toMatch(/^[lm][0-9]+$/);
    expect(own.start).toBe(rawStart(process.pid));
    expect(own.bootId).toMatch(/^[0-9a-f-]{36}$/);
    expect(own.machineId).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(own.pidns).toMatch(/^[0-9]+$/);
    // What the module's own lock records is that identity.
    const lock = lockOf(newHome());
    const result = held(createOwnerLocks({ log: () => undefined }).acquire(lock));
    expect(parseOwnerEntry(result.lock.entry)).toMatchObject({ pid: process.pid, ...own });
  });

  it.runIf(supported)("one live process keeps its value across exec: a shell that execs node, read by this process and by another before, and by all three after", { timeout: 60_000 }, async () => {
    const reader = daemon();
    await reader.ready();
    const target = daemon({ command: { file: "/bin/sh", args: ["-c", 'echo "shpid $$"; read line; exec "$0" "$@"', process.execPath, ...daemonArgs()] } });
    await waitFor(() => target.lines("shpid ").length === 1, "the shell to print its pid", 30_000);
    const pid = Number(target.lines("shpid ")[0]);
    expect(pid).toBe(target.pid);
    const before = { here: rawStart(pid), other: (await reader.call<{ start: string | null }>("readStart", { pid })).start };
    expect(before.here).toMatch(/^[lm][0-9]+$/);
    expect(before.other).toBe(before.here);
    await pastTheStartSecond();
    target.send("go");
    const image = await target.ready();
    // The same process, now another program.
    expect(image.pid).toBe(pid);
    expect(image.rawStart).toBe(before.here);
    expect(rawStart(pid)).toBe(before.here);
    expect((await reader.call<{ start: string | null }>("readStart", { pid })).start).toBe(before.here);
    expect(image.identity.start).toBe(before.here);
  });

  // Not run where the runtime has no `process.execve`; `L9_NOT_PERFORMED` says so and blocks the qualification.
  it.runIf(supported && HAS_EXECVE)("one live node process keeps its value across exec, read by ITSELF before and after", { timeout: 60_000 }, async () => {
    const target = daemon();
    const first = await target.ready(1);
    expect(first.rawStart).toMatch(/^[lm][0-9]+$/);
    expect(rawStart(target.pid)).toBe(first.rawStart);
    await pastTheStartSecond();
    expect(await target.call("execSelf")).toMatchObject({ exec: "now" });
    const second = await target.ready(2);
    expect(second.pid).toBe(first.pid);
    expect(second.rawStart).toBe(first.rawStart);
    expect(rawStart(target.pid)).toBe(first.rawStart);
    expect(second.identity).toEqual(first.identity);
  });

  const ENVIRONMENTS: ReadonlyArray<Readonly<Record<string, string>>> = [
    { TZ: "UTC", LANG: "C", LC_ALL: "C" },
    { TZ: "Asia/Tokyo", LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8" },
    { TZ: "America/New_York", LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8" },
    { TZ: "Pacific/Kiritimati", LANG: "fr_FR.UTF-8", LC_ALL: "fr_FR.UTF-8" },
  ];

  it.runIf(supported)("readers started with other TZ, LANG and LC_ALL read the same value of the same live process, and so does the process itself", { timeout: 60_000 }, async () => {
    const target = daemon();
    const self = (await target.ready()).rawStart;
    expect(self).toMatch(/^[lm][0-9]+$/);
    expect(rawStart(target.pid)).toBe(self);
    const readers = ENVIRONMENTS.map((env) => daemon({ env }));
    await Promise.all(readers.map((each) => each.ready()));
    for (const reader of readers) {
      expect((await reader.call<{ start: string | null }>("readStart", { pid: target.pid })).start).toBe(self);
      // And each reader's own value is what this process reads of it.
      expect((await reader.ready()).rawStart).toBe(rawStart(reader.pid));
    }
  });

  it.runIf(process.platform === "darwin")("macOS: without the module's fixed environment the same `ps` field does change with the reader's TZ — the fixed environment is what the test above shows", () => {
    const print = (env: Record<string, string>): string => spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" }).stdout.trim();
    const utc = print({ TZ: "UTC", LC_ALL: "C" });
    const kiritimati = print({ TZ: "Pacific/Kiritimati", LC_ALL: "C" });
    expect(utc).not.toBe("");
    expect(kiritimati).not.toBe(utc);
    expect(parsePsLine(`S    ${utc}`)).toEqual({ zombie: false, start: rawStart(process.pid) });
  });

  it("the two readers' parsers", () => {
    expect(parsePsLine("S    Sat Dec  5 19:09:59 2026    \n")).toEqual({ zombie: false, start: `m${Date.UTC(2026, 11, 5, 19, 9, 59) / 1000}` });
    expect(parsePsLine("Z    Thu Jan  1 00:00:01 1970\n")).toEqual({ zombie: true, start: "m1" });
    for (const bad of ["", "S\n", "S    日 12/ 6 04:09:40 2026\n", "S    Sat Dec  5 19:09:59 2026\nS    Sat Dec  5 19:09:59 2026\n", "S    Sat Foo  5 19:09:59 2026\n"]) expect(parsePsLine(bad)).toBeUndefined();
    const tail = (state: string, start: string): string => `${state} 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 ${start} 20 21`;
    expect(parseProcStat(`4242 (node) ${tail("S", "8812345")}`)).toEqual({ zombie: false, start: "l8812345" });
    // The command may itself contain `)` and spaces: the fields are read after the LAST `)`.
    expect(parseProcStat(`4242 (a) b) Z 9 (x) ${tail("Z", "77")}`)).toEqual({ zombie: true, start: "l77" });
    for (const bad of ["", "4242 node S 1", `4242 (node) ${tail("S", "-1")}`, "4242 (node) S 1 2"]) expect(parseProcStat(bad)).toBeUndefined();
  });

  it.todo("a real step of the system clock, forward and back, while the process lives (needs a runner that permits it; not run here)");
});

// ---------------------------------------------------------------------------------------------------------------
// L-10
// ---------------------------------------------------------------------------------------------------------------

/**
 * What a power loss would leave: a directory's entries are durable as of that directory's last fsync, and nothing
 * else is. `image(parent, name)` is what the lock path holds afterwards: `undefined` (the name is not there), or the
 * names inside it (none, if the directory itself was never synced).
 */
class DurableModel {
  readonly #listing = new Map<string, Map<string, string>>();
  static #ino(file: string): string {
    return lstatSync(file, { bigint: true }).ino.toString();
  }
  synced(dir: string): void {
    const entries = new Map<string, string>();
    for (const name of readdirSync(dir)) entries.set(name, DurableModel.#ino(path.join(dir, name)));
    this.#listing.set(DurableModel.#ino(dir), entries);
  }
  image(parent: string, name: string): string[] | undefined {
    const child = this.#listing.get(DurableModel.#ino(parent))?.get(name);
    if (child === undefined) return undefined;
    return [...(this.#listing.get(child)?.keys() ?? [])];
  }
}

describe("L-10: first use, durability and crashes", () => {
  it("the sync order of a first use: the new directory before its rename; then lock directory and parent before held; nothing more by the same process later", () => {
    const world = newWorld();
    const A = actor(world, 31);
    const first = held(A.locks.acquire(world.lock));
    expect(A.events).toEqual([
      "mkdir plan.lock.init",
      "hook init_dir_made",
      "mkdir plan.lock.init/free",
      "hook init_free_made",
      "fsync plan.lock.init",
      "hook init_synced",
      "rename plan.lock.init -> plan.lock",
      "hook init_renamed",
      "hook before_free_rename",
      "rename plan.lock/free -> plan.lock/owner.31",
      "hook acquire_renamed",
      "fsync plan.lock",
      "hook lock_dir_synced",
      "fsync .",
      "hook held",
    ]);
    expect(ls(world.home)).toEqual(["plan.lock"]);
    expect(first.lock.release()).toBe("released");
    // The same process, the same lock directory: it has synced both, nothing is synced again.
    A.events.length = 0;
    const again = held(A.locks.acquire(world.lock));
    expect(A.events.filter((event) => event.startsWith("fsync"))).toEqual([]);
    expect(again.lock.release()).toBe("released");
    // ANOTHER process syncs both itself before its first held, whatever A did.
    const B = actor(world, 32);
    const b = held(B.locks.acquire(world.lock));
    expect(B.events).toEqual(["hook before_free_rename", "rename plan.lock/free -> plan.lock/owner.32", "hook acquire_renamed", "fsync plan.lock", "hook lock_dir_synced", "fsync .", "hook held"]);
    expect(b.lock.release()).toBe("released");
    // The same process A on ANOTHER lock directory syncs that one.
    const elsewhere = path.join(world.home, "verify.lock");
    A.events.length = 0;
    held(A.locks.acquire(elsewhere));
    expect(A.events.filter((event) => event.startsWith("fsync"))).toEqual(["fsync verify.lock.init", "fsync verify.lock", "fsync ."]);
  });

  it("a takeover is made durable by the taker too before it is reported", () => {
    const world = newWorld();
    plant(world, entryOf(world));
    const me = actor(world, 33);
    held(me.locks.acquire(world.lock));
    expect(me.events).toEqual(["hook before_takeover_rename", "rename plan.lock/owner.4242 -> plan.lock/owner.33", "hook acquire_renamed", "fsync plan.lock", "hook lock_dir_synced", "fsync .", "hook held"]);
  });

  it("concurrent initializers: A is stopped right after its rename, B acquires — B has synced both itself before its held; then A", () => {
    const world = newWorld();
    const B = actor(world, 42);
    let b: HeldResult | undefined;
    const A = actor(world, 41, {
      hook: (point) => {
        if (point !== "init_renamed") return;
        // A has synced nothing but its temporary directory.
        expect(A.events.filter((event) => event.startsWith("fsync"))).toEqual(["fsync plan.lock.init"]);
        b = held(B.locks.acquire(world.lock));
        expect(B.events).toEqual(["hook before_free_rename", "rename plan.lock/free -> plan.lock/owner.42", "hook acquire_renamed", "fsync plan.lock", "hook lock_dir_synced", "fsync .", "hook held"]);
      },
    });
    // A goes on while B holds: busy.
    expect(A.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: 42 });
    expect((b as HeldResult).lock.release()).toBe("released");
    // Then A: it syncs both itself before its own held.
    A.events.length = 0;
    held(A.locks.acquire(world.lock));
    expect(A.events).toEqual(["hook before_free_rename", "rename plan.lock/free -> plan.lock/owner.41", "hook acquire_renamed", "fsync plan.lock", "hook lock_dir_synced", "fsync .", "hook held"]);
  });

  it.each([
    { name: "the parent directory", fails: (world: World, dir: string) => dir === world.home },
    { name: "the lock directory", fails: (world: World, dir: string) => dir === world.lock },
  ])("a failed sync of $name — for the initializer and for a later acquirer: lock_io_error, the baton back to free, and the next acquisition syncs again", (c) => {
    for (const who of ["initializer", "later acquirer"] as const) {
      const world = newWorld();
      if (who === "later acquirer") expect(held(actor(world, 50).locks.acquire(world.lock)).lock.release()).toBe("released");
      let failing = true;
      const me = actor(world, 51, {
        fs: (real) => ({
          fsyncDir: (dir) => {
            if (failing && c.fails(world, dir)) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
            real.fsyncDir(dir);
          },
        }),
      });
      const failed = me.locks.acquire(world.lock);
      expect(failed).toMatchObject({ status: "blocked", row: "lock_io_error" });
      expect(me.events).not.toContain("hook held");
      expect(ls(world.lock)).toEqual(["free"]);
      // Not exempt: nothing was recorded as synced, so the next acquisition does both again.
      failing = false;
      me.events.length = 0;
      const next = held(me.locks.acquire(world.lock));
      expect(me.events.filter((event) => event.startsWith("fsync"))).toEqual(["fsync plan.lock", "fsync ."]);
      expect(ls(world.lock)).toEqual([next.lock.entry]);
    }
  });

  it("a failed sync of the new directory in a first use: lock_io_error, the temporary directory removed, no lock directory; the next first use succeeds", () => {
    const world = newWorld();
    let failing = true;
    const me = actor(world, 52, {
      fs: (real) => ({
        fsyncDir: (dir) => {
          if (failing) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
          real.fsyncDir(dir);
        },
      }),
    });
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "lock_io_error" });
    expect(ls(world.home)).toEqual([]);
    expect(changes(me)).toEqual(["mkdir plan.lock.init", "mkdir plan.lock.init/free", "rmdir plan.lock.init/free", "rmdir plan.lock.init"]);
    failing = false;
    held(me.locks.acquire(world.lock));
    expect(ls(world.home)).toEqual(["plan.lock"]);
  });

  it("a simulated loss of everything not synced, at every point at which some process had reported held, leaves a lock directory with one baton", () => {
    const world = newWorld();
    const model = new DurableModel();
    const onFsync = (dir: string): void => model.synced(dir);
    const oneBaton = (expected?: string): void => {
      const image = model.image(world.home, "plan.lock");
      expect(image).toHaveLength(1);
      expect((image as string[])[0]).toMatch(/^(free$|owner\.)/);
      if (expected !== undefined) expect(image).toEqual([expected]);
    };
    // Nobody has reported held: nothing needs to be there.
    expect(model.image(world.home, "plan.lock")).toBeUndefined();

    // A's first use, with a second initializer B getting in right after A's rename.
    const B = actor(world, 62, { onFsync });
    let b: HeldResult | undefined;
    const A = actor(world, 61, {
      onFsync,
      hook: (point) => {
        if (point === "init_renamed") {
          // A has reported nothing; the parent does not durably name the lock yet.
          expect(model.image(world.home, "plan.lock")).toBeUndefined();
          b = held(B.locks.acquire(world.lock));
          oneBaton(b.lock.entry);
        }
        if (point === "held") oneBaton();
      },
    });
    expect(A.locks.acquire(world.lock)).toMatchObject({ status: "busy" });
    expect((b as HeldResult).lock.release()).toBe("released");
    const a = held(A.locks.acquire(world.lock));
    oneBaton(a.lock.entry);
    expect(a.lock.release()).toBe("released");
    // A again: exempt, nothing synced — what a power loss brings back is still one baton (A's earlier owner entry).
    const again = held(A.locks.acquire(world.lock));
    oneBaton(a.lock.entry);
    // A dies holding it; C takes over and reports held.
    world.procs.delete(61);
    const C = actor(world, 63, { onFsync });
    const c = held(C.locks.acquire(world.lock));
    expect(c.takeover).toMatchObject({ pid: 61, entry: again.lock.entry });
    oneBaton(c.lock.entry);

    // The model can see the failure it guards against: the parent synced with the lock directory in it, the baton made after.
    const bad = newHome();
    mkdirSync(path.join(bad, "plan.lock"));
    model.synced(bad);
    mkdirSync(path.join(bad, "plan.lock", "free"));
    expect(model.image(bad, "plan.lock")).toEqual([]);
  });

  it("a first use whose lock name becomes durable through somebody else's sync of the parent, before anyone acquired: the directory already holds its baton durably", () => {
    const world = newWorld();
    const model = new DurableModel();
    let seen: string[] | undefined;
    const A = actor(world, 64, {
      onFsync: (dir) => model.synced(dir),
      hook: (point) => {
        if (point !== "init_renamed") return;
        // Another writer of the home (any durable write there syncs the home directory) right after A's rename.
        model.synced(world.home);
        seen = model.image(world.home, "plan.lock");
      },
    });
    held(A.locks.acquire(world.lock));
    expect(seen).toEqual(["free"]);
  });

  it("leftover *.init-* directories: a holder removes those of this lock that are empty or hold only `free`; nothing else, and nothing recursively", () => {
    const world = newWorld();
    const leftover = (name: string, ...inside: string[]): void => {
      mkdirSync(path.join(world.home, name));
      let dir = path.join(world.home, name);
      for (const part of inside) {
        dir = path.join(dir, part);
        mkdirSync(dir);
      }
    };
    leftover(`plan.lock.init-${"1".repeat(32)}`);
    leftover(`plan.lock.init-${"2".repeat(32)}`, "free");
    leftover(`plan.lock.init-${"3".repeat(32)}`, "free", "something");
    leftover(`plan.lock.init-${"4".repeat(32)}`, "other");
    leftover("plan.lock.init-notatoken");
    leftover(`verify.lock.init-${"5".repeat(32)}`, "free");
    writeFileSync(path.join(world.home, `plan.lock.init-${"6".repeat(32)}`), "a file");
    // A candidate name that is a SYMBOLIC LINK to another lock directory holding its baton `free`.
    const verifyLock = path.join(world.home, "verify.lock");
    leftover("verify.lock", "free");
    symlinkSync(verifyLock, path.join(world.home, `plan.lock.init-${"7".repeat(32)}`));
    // A malformed initializer: `free` and a foreign entry side by side.
    leftover(`plan.lock.init-${"8".repeat(32)}`, "free");
    mkdirSync(path.join(world.home, `plan.lock.init-${"8".repeat(32)}`, "foreign"));
    // `free` that is not a directory.
    leftover(`plan.lock.init-${"9".repeat(32)}`);
    writeFileSync(path.join(world.home, `plan.lock.init-${"9".repeat(32)}`, "free"), "");
    const me = actor(world, 71);
    // Inspecting removes nothing.
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "free", absent: true });
    const before = ls(world.home);
    expect(before).toHaveLength(11);
    held(me.locks.acquire(world.lock));
    // The twin: the two that are exactly what a first use makes are gone …
    const removed = [`plan.lock.init-${"1".repeat(32)}`, `plan.lock.init-${"2".repeat(32)}`];
    expect(ls(world.home)).toEqual([...before.filter((name) => !removed.includes(name)), "plan.lock"].sort());
    // … by exactly these removals: no removal was even attempted on anything else.
    expect(me.events.filter((event) => event.startsWith("rmdir"))).toEqual(["rmdir plan.lock.init", "rmdir plan.lock.init/free", "rmdir plan.lock.init"]);
    expect(ls(path.join(world.home, `plan.lock.init-${"3".repeat(32)}`, "free"))).toEqual(["something"]);
    expect(ls(path.join(world.home, `plan.lock.init-${"4".repeat(32)}`))).toEqual(["other"]);
    expect(readFileSync(path.join(world.home, `plan.lock.init-${"6".repeat(32)}`), "utf8")).toBe("a file");
    // The other lock behind the link still holds its baton, and the link is still a link.
    expect(ls(verifyLock)).toEqual(["free"]);
    expect(lstatSync(path.join(world.home, `plan.lock.init-${"7".repeat(32)}`)).isSymbolicLink()).toBe(true);
    expect(held(actor(world, 72).locks.acquire(verifyLock)).takeover).toBeUndefined();
    expect(ls(path.join(world.home, `plan.lock.init-${"8".repeat(32)}`))).toEqual(["foreign", "free"]);
    expect(lstatSync(path.join(world.home, `plan.lock.init-${"9".repeat(32)}`, "free")).isFile()).toBe(true);
  });

  it("the sweep is bounded: one acquisition looks at INIT_SWEEP_LIMIT candidates, later acquisitions of the same holder go on, and candidates left alone do not stand in the way", () => {
    const world = newWorld();
    const name = (index: number, lead: string): string => `plan.lock.init-${lead}${String(index).padStart(31, "0")}`;
    // Eight that must be left alone (not empty), sorting first; then twenty ordinary leftovers.
    for (let i = 0; i < INIT_SWEEP_LIMIT; i += 1) {
      mkdirSync(path.join(world.home, name(i, "0"), "free", "kept"), { recursive: true });
    }
    for (let i = 0; i < 20; i += 1) mkdirSync(path.join(world.home, name(i, "f"), "free"), { recursive: true });
    const me = actor(world, 73);
    const ordinaryLeft = (): number => ls(world.home).filter((entry) => entry.startsWith("plan.lock.init-f")).length;
    const removalsOf = (): number => {
      const count = me.events.filter((event) => event.startsWith("rmdir")).length;
      me.events.length = 0;
      return count;
    };
    for (const expected of [20, 12, 4, 0, 0]) {
      const mine = held(me.locks.acquire(world.lock));
      expect(ordinaryLeft()).toBe(expected);
      // Never more than the limit's worth of removals (two per directory) before one `held`.
      expect(removalsOf()).toBeLessThanOrEqual(2 * INIT_SWEEP_LIMIT);
      expect(mine.lock.release()).toBe("released");
    }
    expect(ls(world.home).filter((entry) => entry.startsWith("plan.lock.init-0"))).toHaveLength(INIT_SWEEP_LIMIT);
  });

  it.each(["init_dir_made", "init_synced"] as const)("a LIVE initializer whose temporary directory a holder cleared away at %s neither becomes a second holder nor fails: it finds the lock and is busy", (point) => {
    const world = newWorld();
    const B = actor(world, 82);
    let b: HeldResult | undefined;
    const A = actor(world, 81, {
      hook: (at) => {
        if (at !== point) return;
        b = held(B.locks.acquire(world.lock));
        expect(ls(world.home)).toEqual(["plan.lock"]);
      },
    });
    expect(A.locks.acquire(world.lock)).toMatchObject({ status: "busy", table: "T12", pid: 82 });
    expect(ls(world.lock)).toEqual([(b as HeldResult).lock.entry]);
    expect(ls(world.home)).toEqual(["plan.lock"]);
    expect(A.events).not.toContain("hook held");
  });

  const KILL_POINTS: ReadonlyArray<{ point: OwnerLockPoint; leaves: "init" | "free" | "owner"; releases?: true }> = [
    { point: "init_dir_made", leaves: "init" },
    { point: "init_free_made", leaves: "init" },
    { point: "init_synced", leaves: "init" },
    { point: "init_renamed", leaves: "free" },
    { point: "acquire_renamed", leaves: "owner" },
    { point: "lock_dir_synced", leaves: "owner" },
    { point: "held", leaves: "owner" },
    { point: "before_release_rename", leaves: "owner", releases: true },
    { point: "released", leaves: "free", releases: true },
  ];

  it.each(KILL_POINTS)("a process killed (SIGKILL) at $point: the next process acquires without a person", { timeout: 60_000 }, async (c) => {
    const home = newHome();
    const lock = lockOf(home);
    const dir = path.join(ROOT, `pause-${path.basename(home)}`);
    mkdirSync(dir);
    const victim = daemon({ pauseAt: c.point, dir });
    await victim.ready();
    if (c.releases === true) {
      expect(await victim.acquire(lock)).toMatchObject({ status: "held" });
      victim.send(JSON.stringify({ id: 1000, op: "release", path: lock }));
    } else {
      victim.send(JSON.stringify({ id: 1000, op: "acquire", path: lock }));
    }
    await paused(victim, dir, c.point);
    // What it looks like while the process is stopped there (it has reported nothing yet).
    if (c.leaves === "init") {
      expect(existsSync(lock)).toBe(false);
      expect(ls(home)).toHaveLength(1);
      expect(ls(home)[0]).toMatch(/^plan\.lock\.init-[0-9a-f]{32}$/);
    } else if (c.leaves === "free") {
      expect(ls(lock)).toEqual(["free"]);
    } else {
      expect(ls(lock)).toHaveLength(1);
      expect(parseOwnerEntry(ls(lock)[0] as string)).toMatchObject({ pid: victim.pid });
    }
    const before = c.leaves === "owner" ? (ls(lock)[0] as string) : undefined;
    await victim.kill();
    expect((await victim.exited).signal).toBe("SIGKILL");

    // The next process. The test removes nothing.
    const next = daemon();
    await next.ready();
    const inspected = await next.inspect(lock);
    if (c.leaves === "owner") expect(inspected).toMatchObject({ status: "eligible", pid: victim.pid, rule: "no such process", entry: before });
    else expect(inspected).toMatchObject({ status: "free", absent: c.leaves === "init" });
    const result = await next.acquire(lock);
    expect(result).toMatchObject({ status: "held" });
    if (c.leaves === "owner") expect(result).toMatchObject({ takeover: { pid: victim.pid, rule: "no such process", table: "T8", entry: before } });
    else expect(result).not.toHaveProperty("takeover");
    expect(ls(lock)).toEqual([(result as { entry: string }).entry]);
    // The dead initializer's temporary directory is gone too.
    expect(ls(home)).toEqual(["plan.lock"]);
    expect(await next.release(lock)).toMatchObject({ result: "released" });
    expect(ls(lock)).toEqual(["free"]);
  });

  it("real: an owner killed (SIGKILL) whose parent never collects it is EXITING (T9): blocked while it is a zombie, taken over once it is reaped", { timeout: 90_000 }, async () => {
    const home = newHome();
    const lock = lockOf(home);
    const dir = path.join(home, "pause");
    mkdirSync(dir);
    const parent = daemon();
    await parent.ready();
    const { child } = await parent.call<{ child: { pid: number; status: string; entry: string } }>("ownerChildThenBlock", { path: lock });
    strayPids.push(child.pid);
    expect(child.status).toBe("held");
    expect(ls(lock)).toEqual([child.entry]);
    process.kill(child.pid, "SIGKILL");
    const raw = realOwnerLockSystem();
    await waitFor(() => {
      const seen = raw.read(child.pid, 1000);
      return seen !== undefined && seen !== "timeout" && seen.zombie;
    }, "the killed owner to be a zombie", 15_000);
    // The kernel still answers for the pid.
    expect(gone(child.pid)).toBe(false);

    const here = createOwnerLocks({ log: () => undefined });
    expect(here.inspect(lock)).toMatchObject({ status: "blocked", row: "owner_exiting", table: "T9", pid: child.pid });
    const began = performance.now();
    // An acquisition waits and then answers owner_exiting — or budget_exhausted, if one of its real `ps` lookups
    // did not answer in its time on this machine (the specification's answer to a timed-out owner lookup). Blocked
    // either way; which of the two is exact in the injected T9 tests.
    const waitedFor = here.acquire(lock);
    expect(waitedFor).toMatchObject({ status: "blocked", pid: child.pid });
    expect(["owner_exiting", "budget_exhausted"]).toContain((waitedFor as { row: string }).row);
    // It did wait for the reaping (most of its budget), and not beyond the budget.
    const waited = performance.now() - began;
    expect(waited).toBeGreaterThan(1000);
    expect(waited).toBeLessThanOrEqual(ACQUIRE_BUDGET_MS);
    expect(ls(lock)).toEqual([child.entry]);

    // The twin: another process is waiting for the reaping when the zombie's parent is killed.
    const waiter = daemon({ holdAt: "zombie_wait", dir });
    await waiter.ready();
    const pending = waiter.acquire(lock);
    await paused(waiter, dir, "zombie_wait");
    await parent.kill();
    await waitFor(() => gone(child.pid), "the zombie to be reaped", 15_000);
    letGo(dir, "zombie_wait");
    expect(await pending).toMatchObject({ status: "held", takeover: { pid: child.pid, rule: "no such process", table: "T8", entry: child.entry } });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-11 and section 3.5
// ---------------------------------------------------------------------------------------------------------------

describe("L-11: an old build's lock file against the new lock, in every order", () => {
  const snapshot = (file: string): { bytes: string; mtimeNs: bigint; ino: bigint; mode: bigint } => {
    const stat = lstatSync(file, { bigint: true });
    return { bytes: readFileSync(file).toString("hex"), mtimeNs: stat.mtimeNs, ino: stat.ino, mode: stat.mode };
  };

  it("file first: the new build answers old_format with the path's size, age and the old owner's pid, and the file is byte-identical; after a person removed it the next acquisition initializes", () => {
    for (const content of ["owner", "empty"] as const) {
      const world = newWorld();
      expect(oldExclusiveCreate(world.lock, content)).toEqual({ ok: true });
      const before = snapshot(world.lock);
      const me = actor(world);
      for (const result of [me.locks.inspect(world.lock), me.locks.acquire(world.lock), me.locks.acquire(world.lock)]) {
        expect(result).toMatchObject({ status: "blocked", row: "old_format", sizeBytes: content === "owner" ? before.bytes.length / 2 : 0 });
        expect(result).toHaveProperty("ageSeconds");
        if (content === "owner") expect(result).toMatchObject({ pid: process.pid });
        else expect(result).not.toHaveProperty("pid");
      }
      expect(snapshot(world.lock)).toEqual(before);
      expect(ls(world.home)).toEqual(["plan.lock"]);
      expect(changes(me)).toEqual([]);
      expect(me.lookups).toEqual([]);
      // Logged once for this path, with the pid if the file names one; a polled lock is not logged again.
      expect(me.logs).toEqual([blockLine(world.lock, "old_format", content === "owner" ? process.pid : undefined, (me.locks.inspect(world.lock) as { ageSeconds: number }).ageSeconds)]);
      // The old build still sees its lock.
      expect(oldExclusiveCreate(world.lock, content)).toEqual({ ok: false, code: "EEXIST" });

      // A person removes the file while no requester runs.
      rmSync(world.lock);
      expect(held(me.locks.acquire(world.lock)).takeover).toBeUndefined();
      expect(lstatSync(world.lock).isDirectory()).toBe(true);
    }
  });

  it("anything else that is not a directory (a symbolic link, even to a lock directory) is old_format too and is not followed", () => {
    const world = newWorld();
    const real = path.join(world.home, "elsewhere.lock");
    mkdirSync(real);
    mkdirSync(path.join(real, "free"));
    symlinkSync(real, world.lock);
    const me = actor(world);
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "old_format" });
    expect(lstatSync(world.lock).isSymbolicLink()).toBe(true);
    expect(ls(real)).toEqual(["free"]);
    expect(changes(me)).toEqual([]);
  });

  it("directory first: the old build's exclusive creation fails with EEXIST while the new lock is held and after it was released, forever", () => {
    const world = newWorld();
    const me = actor(world);
    const mine = held(me.locks.acquire(world.lock));
    expect(oldExclusiveCreate(world.lock, "owner")).toEqual({ ok: false, code: "EEXIST" });
    expect(ls(world.lock)).toEqual([mine.lock.entry]);
    expect(mine.lock.release()).toBe("released");
    expect(oldExclusiveCreate(world.lock, "empty")).toEqual({ ok: false, code: "EEXIST" });
    expect(ls(world.lock)).toEqual(["free"]);
    expect(lstatSync(world.lock).isDirectory()).toBe(true);
  });

  it("the old build's file appears between the new build's look and its rename: the rename fails on the file, the path is read again, old_format; the file is byte-identical and no temporary directory stays", () => {
    const world = newWorld();
    let before: ReturnType<typeof snapshot> | undefined;
    const me = actor(world, ME, {
      hook: (point) => {
        if (point !== "init_synced") return;
        expect(oldExclusiveCreate(world.lock, "owner")).toEqual({ ok: true });
        before = snapshot(world.lock);
      },
    });
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "old_format", pid: process.pid });
    expect(snapshot(world.lock)).toEqual(before);
    expect(ls(world.home)).toEqual(["plan.lock"]);
    expect(changes(me)).toEqual(["mkdir plan.lock.init", "mkdir plan.lock.init/free", "rename plan.lock.init -> plan.lock", "rmdir plan.lock.init/free", "rmdir plan.lock.init"]);
  });

  it("both at once (two real processes, repeated): exactly one of them owns the path each time", { timeout: 60_000 }, async () => {
    const oldBuild = daemon();
    const newBuild = daemon();
    await Promise.all([oldBuild.ready(), newBuild.ready()]);
    for (let round = 0; round < 12; round += 1) {
      const lock = path.join(newHome(), "owner.lock");
      const asOld = (): Promise<{ ok: boolean; code?: string }> => oldBuild.call("oldAcquire", { path: lock });
      const asNew = (): ReturnType<Daemon["acquire"]> => newBuild.acquire(lock);
      // Both requests are written before either answer is awaited; which is written first alternates.
      const pendingFirst = round % 2 === 0 ? asOld() : asNew();
      const pendingSecond = round % 2 === 0 ? asNew() : asOld();
      const [o, n] = (round % 2 === 0 ? [await pendingFirst, await pendingSecond] : [await pendingSecond, await pendingFirst]) as [Awaited<ReturnType<typeof asOld>>, Awaited<ReturnType<typeof asNew>>];
      const owners = (o.ok ? 1 : 0) + (n.status === "held" ? 1 : 0);
      expect(owners).toBe(1);
      if (o.ok) {
        expect(n).toMatchObject({ status: "blocked", row: "old_format" });
        expect(lstatSync(lock).isFile()).toBe(true);
        expect(readFileSync(lock, "utf8")).toMatch(new RegExp(`^${oldBuild.pid} [0-9a-f]{24}\\n$`));
      } else {
        expect(o.code).toBe("EEXIST");
        expect(ls(lock)).toEqual([(n as { entry: string }).entry]);
      }
      expect(ls(path.dirname(lock))).toEqual(["owner.lock"]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// L-12
// ---------------------------------------------------------------------------------------------------------------

describe("L-12: budgets (CR-13) — when the budget ends the answer is blocked, never dead", () => {
  it("the budgets are the specification's", () => {
    expect(ACQUIRE_BUDGET_MS).toBe(3000);
    expect(INSPECT_BUDGET_MS).toBe(1000);
  });

  it("injected clock: a start read that hangs is cut off — budget_exhausted within 3 s (acquire) and 1 s (inspect), although the process is gone by then; the same entry with a reader that answers is taken over", () => {
    for (const mode of ["inspect", "acquire"] as const) {
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      world.procs.set(OWNER, { zombie: false, start: "m500" });
      const budgets: number[] = [];
      const me = actor(world, ME, {
        read: (_pid, budgetMs) => {
          budgets.push(budgetMs);
          // The lookup uses all the time it was given, and the owner is gone when it is cut off.
          world.mono += budgetMs;
          world.procs.delete(OWNER);
          return "timeout";
        },
      });
      const began = world.mono;
      const result = mode === "inspect" ? me.locks.inspect(world.lock) : me.locks.acquire(world.lock);
      expect(result).toMatchObject({ status: "blocked", row: "budget_exhausted", pid: OWNER, entry });
      expect(world.mono - began).toBeLessThanOrEqual(mode === "inspect" ? INSPECT_BUDGET_MS : ACQUIRE_BUDGET_MS);
      // No single lookup is given more than 1 s, nor more than what is left.
      expect(budgets).toEqual([mode === "inspect" ? 750 : 1000]);
      // Nothing more was asked after the cut-off: no `kill(pid, 0)` that could have said ESRCH.
      expect(me.lookups).toEqual([`exists ${OWNER}`, `read ${OWNER}`]);
      expect(ls(world.lock)).toEqual([entry]);
      expect(changes(me)).toEqual([]);

      // The twin: the reader answers (the process is gone): taken over.
      const twin = actor(world, 7005);
      expect(held(twin.locks.acquire(world.lock)).takeover).toMatchObject({ pid: OWNER, rule: "no such process" });
    }
  });

  it("injected clock: a death that is established only after the budget ended is not acted on (existence check, failed read, and T3 alike)", () => {
    // The existence check itself takes the whole budget and then says ESRCH.
    for (const mode of ["inspect", "acquire"] as const) {
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      const me = actor(world, ME, {
        exists: () => {
          world.mono += 5000;
          return false;
        },
      });
      const result = mode === "inspect" ? me.locks.inspect(world.lock) : me.locks.acquire(world.lock);
      expect(result).toMatchObject({ status: "blocked", row: "budget_exhausted", entry });
      expect(ls(world.lock)).toEqual([entry]);
      expect(changes(me)).toEqual([]);
      expect(me.logs.filter((line) => line.includes("took over"))).toEqual([]);
    }
    // A read that fails after the budget ended: no second existence check, no death.
    const late = newWorld();
    const entry = entryOf(late);
    plant(late, entry);
    late.procs.set(OWNER, { zombie: false, start: "m500" });
    const slow = actor(late, ME, {
      read: () => {
        late.mono += 5000;
        late.procs.delete(OWNER);
        return undefined;
      },
    });
    expect(slow.locks.acquire(late.lock)).toMatchObject({ status: "blocked", row: "budget_exhausted" });
    expect(slow.lookups).toEqual([`exists ${OWNER}`, `read ${OWNER}`]);
    expect(ls(late.lock)).toEqual([entry]);
    // T3 needs no lookup, but the identity read took the budget: still blocked. The twin with time left is the L-2 row.
    const rebooted = newWorld();
    const old = entryOf(rebooted, { bootId: BOOT_B });
    plant(rebooted, old);
    const real = realOwnerLockFs();
    const tired = actor(rebooted, ME, {
      fs: () => ({
        readdir: (dir) => {
          rebooted.mono += 5000;
          return real.readdir(dir);
        },
      }),
    });
    expect(tired.locks.acquire(rebooted.lock)).toMatchObject({ status: "blocked", row: "budget_exhausted", entry: old });
    expect(tired.locks.inspect(rebooted.lock)).toMatchObject({ status: "blocked", row: "budget_exhausted", entry: old });
    expect(ls(rebooted.lock)).toEqual([old]);
  });

  it("injected clock: losing every race until the budget ends — busy if the entry seen last was free, budget_exhausted if it was a dead owner; never held, nothing left behind", () => {
    const enoent = (): never => {
      throw Object.assign(new Error("ENOENT: no such file or directory, rename"), { code: "ENOENT" });
    };
    for (const [first, expected] of [
      ["free", { status: "busy" }],
      ["dead", { status: "blocked", row: "budget_exhausted" }],
    ] as const) {
      const world = newWorld();
      const entry = first === "free" ? "free" : entryOf(world);
      plant(world, entry);
      let attempts = 0;
      const me = actor(world, ME, {
        fs: () => ({
          rename: () => {
            attempts += 1;
            world.mono += 400;
            return enoent();
          },
        }),
      });
      const began = world.mono;
      const result = me.locks.acquire(world.lock);
      expect(result).toMatchObject(expected);
      if (first === "free") expect(result).not.toHaveProperty("pid");
      expect(attempts).toBeGreaterThan(1);
      expect(world.mono - began).toBeLessThanOrEqual(ACQUIRE_BUDGET_MS);
      expect(ls(world.lock)).toEqual([entry]);
    }
  });

  it.runIf(process.platform === "darwin")("real: a `ps` that hangs is killed at its time limit — budget_exhausted within 3 s (acquire) and 1 s (inspect) of real time; with the real `ps` the same entry is taken over", { timeout: 60_000 }, () => {
    const home = newHome();
    const lock = lockOf(home);
    const hanging = path.join(home, "hanging-ps");
    // A duration no other process on this machine sleeps for, so that a lookup left running would be found below.
    const duration = `20.00${process.pid}`;
    writeFileSync(hanging, `#!/bin/sh\nexec /bin/sleep ${duration}\n`);
    chmodSync(hanging, 0o755);
    const own = realOwnerLockSystem().identity(1000);
    // An owner of this boot, machine and namespace: a live process (this one's parent) with a start value that is not its own.
    const entry = ownerEntryName({ pid: process.ppid, start: "m1", pidns: own.pidns, bootId: own.bootId, machineId: own.machineId, atMs: Date.now(), token: TOKEN });
    mkdirSync(lock);
    mkdirSync(path.join(lock, entry));
    const stuck = createOwnerLocks({ system: realOwnerLockSystem({ psFile: hanging }), log: () => undefined });
    let began = performance.now();
    expect(stuck.inspect(lock)).toMatchObject({ status: "blocked", row: "budget_exhausted", pid: process.ppid });
    expect(performance.now() - began).toBeLessThanOrEqual(INSPECT_BUDGET_MS);
    began = performance.now();
    expect(stuck.acquire(lock)).toMatchObject({ status: "blocked", row: "budget_exhausted", pid: process.ppid });
    expect(performance.now() - began).toBeLessThanOrEqual(ACQUIRE_BUDGET_MS);
    expect(ls(lock)).toEqual([entry]);
    // Nothing of the cut-off lookups is left running.
    const left = spawnSync("/bin/ps", ["-ww", "-A", "-o", "pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(hanging) || line.includes(`sleep ${duration}`));
    expect(left).toEqual([]);
    // With the real `ps` the lookup answers: another start value for that pid. This platform has no evidence that a
    // different start value proves a death, so the process's own lock functions block (T13 disabled) …
    const working = createOwnerLocks({ log: () => undefined });
    expect(START_VALUE_EVIDENCE[process.platform]).toBe(false);
    expect(working.inspect(lock)).toMatchObject({ status: "blocked", row: "start_unknown", table: "T13", pid: process.ppid });
    expect(working.acquire(lock)).toMatchObject({ status: "blocked", row: "start_unknown", table: "T13", pid: process.ppid });
    expect(ls(lock)).toEqual([entry]);
    // … and the twin: the same real lookups with the evidence switched on for this test take it over.
    const qualified = createOwnerLocks({ startEvidence: true, log: () => undefined });
    expect(held(qualified.acquire(lock)).takeover).toMatchObject({ pid: process.ppid, rule: "pid reused", table: "T13", entry });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The caller's cap on one call's budget (`LockCallOptions.budgetMs`, added for task CR2)
// ---------------------------------------------------------------------------------------------------------------

describe("budgetMs: a caller may shorten one call's budget; it changes no answer of the table and never lengthens anything", () => {
  it("an exiting owner is waited for only as long as the caller's budget allows; absent, the module's budget, exactly as before", () => {
    const waited = (budgetMs: number | undefined): { result: unknown; elapsed: number; logs: string[]; entry: string; world: World } => {
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      world.procs.set(OWNER, { zombie: true, start: "m500" });
      const me = actor(world);
      const began = world.mono;
      const result = me.locks.acquire(world.lock, budgetMs === undefined ? {} : { budgetMs });
      expect(ls(world.lock)).toEqual([entry]);
      expect(changes(me)).toEqual([]);
      return { result, elapsed: world.mono - began, logs: me.logs, entry, world };
    };
    // Without the option: the wait runs to the module's budget less its reserve.
    const whole = waited(undefined);
    expect(whole.result).toMatchObject({ status: "blocked", row: "owner_exiting" });
    expect(whole.elapsed).toBe(ACQUIRE_BUDGET_MS - 250);
    // A cap larger than the module's budget changes nothing.
    expect(waited(60_000).elapsed).toBe(whole.elapsed);
    // A smaller cap: the same answer, sooner — the whole call inside the cap.
    for (const cap of [1_000, 400]) {
      const capped = waited(cap);
      expect(capped.result).toMatchObject({ status: "blocked", row: "owner_exiting" });
      expect(capped.elapsed).toBe(cap - 250);
      expect(capped.elapsed).toBeLessThanOrEqual(cap);
    }
  });

  it("a budget that has run out answers blocked (budget_exhausted) without looking — never dead, never held: a dead owner is not taken over and a free baton is not taken; the twins with time do both", () => {
    for (const cap of [0, 250, -5, Number.NaN, Number.POSITIVE_INFINITY * 0]) {
      // A dead owner (its pid is not in the process table).
      const world = newWorld();
      const entry = entryOf(world);
      plant(world, entry);
      const me = actor(world);
      expect(me.locks.acquire(world.lock, { budgetMs: cap })).toMatchObject({ status: "blocked", row: "budget_exhausted" });
      expect(me.locks.inspect(world.lock, { budgetMs: cap })).toMatchObject({ status: "blocked", row: "budget_exhausted" });
      expect(me.lookups).toEqual([]);
      expect(ls(world.lock)).toEqual([entry]);
      expect(changes(me)).toEqual([]);
      expect(me.logs.filter((line) => line.includes("took over"))).toEqual([]);
      // Twin: with time, the same actor inspects it as eligible and takes it over.
      expect(me.locks.inspect(world.lock, { budgetMs: 800 })).toMatchObject({ status: "eligible", pid: OWNER });
      expect(held(me.locks.acquire(world.lock, { budgetMs: 800 })).takeover).toMatchObject({ pid: OWNER, rule: "no such process" });

      // A free baton.
      const free = newWorld();
      mkdirSync(free.lock);
      mkdirSync(path.join(free.lock, "free"));
      const other = actor(free);
      expect(other.locks.acquire(free.lock, { budgetMs: cap })).toMatchObject({ status: "blocked", row: "budget_exhausted" });
      expect(ls(free.lock)).toEqual(["free"]);
      expect(held(other.locks.acquire(free.lock, { budgetMs: 800 })).takeover).toBeUndefined();
    }
  });

  it("a live owner is busy within a small budget, and a lookup is never given more time than the cap leaves", () => {
    const world = newWorld();
    const entry = entryOf(world);
    plant(world, entry);
    world.procs.set(OWNER, { zombie: false, start: "m500" });
    const budgets: number[] = [];
    const me = actor(world, ME, {
      read: (pid, budgetMs) => {
        budgets.push(budgetMs);
        return world.procs.get(pid);
      },
    });
    expect(me.locks.acquire(world.lock, { budgetMs: 600 })).toMatchObject({ status: "busy", pid: OWNER });
    expect(me.locks.inspect(world.lock, { budgetMs: 600 })).toMatchObject({ status: "busy", pid: OWNER });
    expect(budgets).toEqual([350, 350]);
    // Without the option the lookups get the module's own limits, as before.
    budgets.length = 0;
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "busy" });
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "busy" });
    expect(budgets).toEqual([1000, 750]);
    expect(ls(world.lock)).toEqual([entry]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// CR-12 and the texts of 3.7
// ---------------------------------------------------------------------------------------------------------------

describe("CR-12: reported once, not silently", () => {
  it("a block is logged once per process for each distinct lock entry, however often the lock is polled; another entry or another process logs again", () => {
    const world = newWorld();
    const entry = entryOf(world, { bootId: "u", atMs: world.wall - 90_000 });
    plant(world, entry);
    const me = actor(world);
    for (let i = 0; i < 5; i += 1) expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "boot_unknown" });
    expect(me.logs).toEqual([`requester: ${world.lock} is held and its owner cannot be confirmed gone (boot_unknown; process ${OWNER}; lock age 90 s). Nothing was taken over. If no requester is running, remove it by hand.`]);
    expect(me.logs[0]).toBe(blockLine(world.lock, "boot_unknown", OWNER, 90));
    const other = actor(world, 7002);
    expect(other.locks.acquire(world.lock)).toMatchObject({ status: "blocked" });
    expect(other.logs).toHaveLength(1);
    // Another entry at the same path.
    rmSync(path.join(world.lock, entry), { recursive: true });
    mkdirSync(path.join(world.lock, entryOf(world, { machineId: MACHINE_B })));
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "conflicting_identity" });
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked", row: "conflicting_identity" });
    expect(me.logs).toHaveLength(2);
  });

  it("log-once has no limit after which it forgets: after far more than 4,096 other blocked entries, the first one, still there, is not logged again", () => {
    const world = newWorld();
    mkdirSync(world.lock);
    // The listing of the lock directory is injected here (thousands of entries, one after the other): this test is
    // about the module's memory of what it logged, not about the file system.
    let current = "";
    const me = actor(world, ME, { fs: () => ({ readdir: () => [current] }) });
    const entryNumber = (n: number): string => entryOf(world, { bootId: "u", token: n.toString(16).padStart(32, "0") });
    const meet = (n: number): void => {
      current = entryNumber(n);
      expect(me.locks.inspect(world.lock, { log: (line) => void me.logs.push(line) })).toMatchObject({ status: "blocked", row: "boot_unknown", entry: current });
    };
    const DISTINCT = 4096 + 300;
    for (let n = 0; n < DISTINCT; n += 1) meet(n);
    expect(me.logs).toHaveLength(DISTINCT);
    // The first, the 4,096th and the 4,097th entries again, and the last: nothing new is logged.
    for (const n of [0, 4095, 4096, DISTINCT - 1]) meet(n);
    expect(me.logs).toHaveLength(DISTINCT);
    // The twin: an entry never met is logged.
    meet(DISTINCT);
    expect(me.logs).toHaveLength(DISTINCT + 1);
  });

  it("an inspection logs only where its caller asks for it, and what it logged an acquisition does not log again; a live owner is not logged at all", () => {
    const world = newWorld();
    plant(world, entryOf(world, { pidns: "u" }));
    const me = actor(world);
    expect(me.locks.inspect(world.lock)).toMatchObject({ status: "blocked", row: "other_pid_namespace" });
    expect(me.logs).toEqual([]);
    const lines: string[] = [];
    const blocked = me.locks.inspect(world.lock, { log: (line) => void lines.push(line) });
    expect(lines).toEqual([(blocked as { message: string }).message]);
    expect(me.locks.acquire(world.lock)).toMatchObject({ status: "blocked" });
    expect(me.logs).toEqual([]);

    const busy = newWorld();
    plant(busy, entryOf(busy));
    busy.procs.set(OWNER, { zombie: false, start: "m500" });
    const watcher = actor(busy);
    expect(watcher.locks.acquire(busy.lock, { log: (line) => void lines.push(line) })).toMatchObject({ status: "busy" });
    expect(watcher.logs).toEqual([]);
    expect(lines).toHaveLength(1);
  });

  it("a takeover is logged once, by the process whose rename succeeded, with the dead owner's pid, the rule and the lock's age", () => {
    const world = newWorld();
    plant(world, entryOf(world, { atMs: world.wall - 12_500 }));
    const winner = actor(world, 7002);
    const loser = actor(world, ME, {
      hook: (point) => {
        if (point === "before_takeover_rename") held(winner.locks.acquire(world.lock));
      },
    });
    expect(loser.locks.acquire(world.lock)).toMatchObject({ status: "busy" });
    expect(winner.logs).toEqual([`requester: took over ${world.lock} from process ${OWNER}, which is gone (no such process; lock age 12 s)`]);
    expect(loser.logs).toEqual([]);
  });
});

/**
 * The recovery check's bounded re-list (`confirmGroupGone`): a member of the recorded group listed WITHOUT the token
 * (on macOS, a process caught while it exits is listed as `(node)` with no arguments) is never signalled; the list
 * is read again a fixed number of times, and only a later COMPLETE listing with no member and no token bearer is
 * `empty`. Listings are injected; the processes that could be signalled are this test's own.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { confirmGroupGone, GATED_CLEANUP_LIMIT_MS, listProcesses, newSupervisorToken, readBootId, UNIDENTIFIED_PAUSE_MS, UNIDENTIFIED_RELISTS, type ListedProcess, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";

type Listing = { pid: number; pgid: number; command: string }[];

const INIT: ListedProcess = { pid: 1, pgid: 1, command: "/sbin/init" };
const cleanupPids: number[] = [];
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-relist-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of cleanupPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A process confirmed gone is no longer this test's to signal: its number may be reused. */
const forget = (pid: number): void => {
  const at = cleanupPids.indexOf(pid);
  if (at >= 0) cleanupPids.splice(at, 1);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(condition: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= until) return false;
    await sleep(25);
  }
}
/** A process of this test in a group of its own (it leads it), alive for a minute unless killed. */
function plant(args: readonly string[] = []): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ...args], { detached: true, stdio: "ignore" });
  child.unref();
  cleanupPids.push(child.pid!);
  return child.pid!;
}
/** A lister that answers from a script of listings (the last one repeats) and counts its calls. */
function scripted(listings: readonly (Listing | Error)[]): { list: () => Promise<Listing>; calls: () => number } {
  let calls = 0;
  return {
    list: async () => {
      const next = listings[Math.min(calls, listings.length - 1)]!;
      calls += 1;
      if (next instanceof Error) throw next;
      return next.map((entry) => ({ ...entry }));
    },
    calls: () => calls,
  };
}
/** Records every signal; with `passThrough` false nothing reaches the system. */
function watchSignals(passThrough: boolean): { pid: number; signal: unknown }[] {
  const seen: { pid: number; signal: unknown }[] = [];
  const original = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    // `signal` 0 (an existence probe of this test) is not a signal.
    if (signal !== 0) seen.push({ pid, signal });
    return passThrough || signal === 0 ? original(pid, signal) : true;
  });
  return seen;
}

describe("recovery check: a member without the token is listed again, never signalled", () => {
  it("a tokenless member in the first listing, gone in the second: empty, and nothing was signalled", async () => {
    const group = plant();
    const identity: SupervisorIdentity = { pgid: group, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: group + 1, pgid: group, command: "(node)" }], [INIT]]);
    expect(await confirmGroupGone(identity, lister)).toBe("empty");
    expect(lister.calls()).toBe(2);
    expect(signals).toEqual([]);
  });

  it("a tokenless member in every listing: ambiguous after the fixed number of listings, and nothing was signalled", async () => {
    const group = plant();
    const member = plant();
    const identity: SupervisorIdentity = { pgid: group, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: member, pgid: group, command: "(node)" }]]);
    expect(await confirmGroupGone(identity, lister)).toBe("ambiguous");
    expect(lister.calls()).toBe(1 + UNIDENTIFIED_RELISTS);
    expect(signals).toEqual([]);
    expect(alive(member)).toBe(true);
    expect(alive(group)).toBe(true);
  });

  it("leader absent, a tokenless member next to token bearers, in every listing: ambiguous, and neither of them was signalled", async () => {
    const group = plant();
    const bearer = plant();
    const member = plant();
    const token = newSupervisorToken();
    const identity: SupervisorIdentity = { pgid: group, token, bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: bearer, pgid: group, command: `node tool ${token}` }, { pid: member, pgid: group, command: "(node)" }]]);
    expect(await confirmGroupGone(identity, lister)).toBe("ambiguous");
    expect(lister.calls()).toBe(1 + UNIDENTIFIED_RELISTS);
    expect(signals).toEqual([]);
  });

  it("a tokenless LEADER with a token-bearing member, in every listing: nothing signalled, re-listed, ambiguous", async () => {
    const group = plant();
    const bearer = plant();
    const token = newSupervisorToken();
    const identity: SupervisorIdentity = { pgid: group, token, bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: group, pgid: group, command: "(node)" }, { pid: bearer, pgid: group, command: `node tool ${token}` }]]);
    expect(await confirmGroupGone(identity, lister)).toBe("ambiguous");
    expect(lister.calls()).toBe(1 + UNIDENTIFIED_RELISTS);
    expect(signals).toEqual([]);
  });

  it("unchanged rule: a token-bearing LEADER with a tokenless member: the whole group is signalled at once, no re-list pause", async () => {
    const group = plant();
    const token = newSupervisorToken();
    const identity: SupervisorIdentity = { pgid: group, token, bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: group, pgid: group, command: `node gated-supervise.mjs --id ${token}` }, { pid: group + 1, pgid: group, command: "(node)" }], [INIT]]);
    expect(await confirmGroupGone(identity, lister)).toBe("empty");
    expect(lister.calls()).toBe(2);
    // The group by its leader's token (design 5.3), as before this change; never the tokenless member on its own.
    expect(signals).toEqual([{ pid: -group, signal: "SIGKILL" }]);
  });

  it("a pause timer that resumes after the limit: ambiguous, and no further listing starts", async () => {
    const group = plant();
    const identity: SupervisorIdentity = { pgid: group, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    // A second listing would show nothing (and so be `empty`) if it were taken.
    const lister = scripted([[INIT, { pid: group + 1, pgid: group, command: "(node)" }], [INIT]]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const answer = confirmGroupGone(identity, { ...lister, limitMs: 250 });
      // Let the first listing be judged and the pause be scheduled (it fits: 100 ms < 250 ms).
      await vi.advanceTimersByTimeAsync(0);
      expect(lister.calls()).toBe(1);
      // The clock runs on to 300 ms while the timer has not yet fired (a loaded machine), then the timer fires.
      vi.setSystemTime(Date.now() + 300);
      await vi.advanceTimersByTimeAsync(UNIDENTIFIED_PAUSE_MS);
      expect(await answer).toBe("ambiguous");
    } finally {
      vi.useRealTimers();
    }
    expect(lister.calls()).toBe(1);
    expect(signals).toEqual([]);
  });

  it("a member listed without the token, then with it: handled as a token bearer (killed), then empty", async () => {
    const group = plant();
    const token = newSupervisorToken();
    const member = plant([token]);
    const identity: SupervisorIdentity = { pgid: group, token, bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(true);
    let calls = 0;
    const list = async (): Promise<Listing> => {
      calls += 1;
      if (calls === 1) return [INIT, { pid: member, pgid: group, command: "(node)" }];
      return alive(member) ? [INIT, { pid: member, pgid: group, command: `node -e x ${token}` }] : [INIT];
    };
    expect(await confirmGroupGone(identity, { list })).toBe("empty");
    // Only the member that carried the token, and only once it did; never the group by its number.
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((entry) => entry.pid === member && entry.signal === "SIGKILL")).toBe(true);
    expect(alive(member)).toBe(false);
    forget(member);
    expect(alive(group)).toBe(true);
  });

  it("a listing that fails during the re-list: ambiguous, nothing signalled, no further listing", async () => {
    const group = plant();
    const identity: SupervisorIdentity = { pgid: group, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: group + 1, pgid: group, command: "(node)" }], new Error("ps failed"), [INIT]]);
    expect(await confirmGroupGone(identity, lister)).toBe("ambiguous");
    expect(lister.calls()).toBe(2);
    expect(signals).toEqual([]);
  });

  it("a token bearer outside the group, seen during the re-list: ambiguous at once", async () => {
    const group = plant();
    const token = newSupervisorToken();
    const identity: SupervisorIdentity = { pgid: group, token, bootId: await readBootId(), startedAtMs: Date.now() };
    const signals = watchSignals(false);
    const lister = scripted([[INIT, { pid: group + 1, pgid: group, command: "(node)" }], [INIT, { pid: group + 2, pgid: group + 2, command: `node ${token}` }], [INIT]]);
    expect(await confirmGroupGone(identity, lister)).toBe("ambiguous");
    expect(lister.calls()).toBe(2);
    expect(signals).toEqual([]);
  });

  it("the time bound: the pauses are fixed, the whole check stays inside its limit, and no re-list starts past it", async () => {
    const group = plant();
    const identity: SupervisorIdentity = { pgid: group, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    watchSignals(false);
    const persistent: Listing = [INIT, { pid: group + 1, pgid: group, command: "(node)" }];
    const started = Date.now();
    const full = scripted([persistent]);
    expect(await confirmGroupGone(identity, full)).toBe("ambiguous");
    const elapsed = Date.now() - started;
    // Timers may fire a millisecond early; the upper end is the function's own limit, not a tighter margin.
    expect(elapsed).toBeGreaterThanOrEqual(UNIDENTIFIED_RELISTS * (UNIDENTIFIED_PAUSE_MS - 5));
    expect(elapsed).toBeLessThan(GATED_CLEANUP_LIMIT_MS);
    // A limit shorter than one pause: no re-list at all.
    const short = scripted([persistent]);
    expect(await confirmGroupGone(identity, { ...short, limitMs: UNIDENTIFIED_PAUSE_MS })).toBe("ambiguous");
    expect(short.calls()).toBe(1);
    // A limit that fits fewer pauses than the count: it is the limit that ends the re-list.
    const two = scripted([persistent]);
    expect(await confirmGroupGone(identity, { ...two, limitMs: Math.floor(2.5 * UNIDENTIFIED_PAUSE_MS) })).toBe("ambiguous");
    expect(two.calls()).toBeLessThanOrEqual(3);
    expect(two.calls()).toBeLessThan(1 + UNIDENTIFIED_RELISTS);
  });
});

describe("recovery check, real processes: a tokenless member that exits by itself while it is checked", () => {
  /**
   * The leader (`node -e LEADER <release file> <token>`) starts one child in its own group WITHOUT the token, prints
   * the child's pid and exits. The child exits by itself once the release file exists.
   */
  const LEADER = `
const cp = require("node:child_process");
const [release] = process.argv.slice(1);
const child = cp.spawn(process.execPath, ["-e", 'const fs = require("node:fs"); const f = process.argv[1]; setInterval(() => { if (fs.existsSync(f)) process.exit(0); }, 10); setTimeout(() => process.exit(0), 30000);', release], { stdio: "ignore" });
child.unref();
process.stdout.write(String(child.pid) + "\\n");
process.exit(0);
`;

  it("listed in the first (real) listing, gone before the next: empty, and it was never signalled", async () => {
    const token = newSupervisorToken();
    const release = path.join(dir, "release");
    const leader = spawn(process.execPath, ["-e", LEADER, release, token], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    cleanupPids.push(leader.pid!);
    let out = "";
    leader.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
    expect(await waitFor(() => out.includes("\n"))).toBe(true);
    const child = Number(out.trim());
    cleanupPids.push(child);
    const identity: SupervisorIdentity = { pgid: leader.pid!, token, bootId: await readBootId(), startedAtMs: Date.now() };
    // The leader has gone; its tokenless child is the group's only member.
    expect(await waitFor(() => !alive(identity.pgid))).toBe(true);
    forget(identity.pgid);
    expect((await listProcesses()).filter((entry) => entry.pgid === identity.pgid).map((entry) => entry.pid)).toEqual([child]);
    const signals = watchSignals(false);
    let calls = 0;
    const list = async (): Promise<Listing> => {
      calls += 1;
      const listing = await listProcesses();
      if (calls === 1) {
        // Taken while the child lives; it exits by itself before this listing is answered.
        expect(listing.some((entry) => entry.pid === child && entry.pgid === identity.pgid && !entry.command.includes(token))).toBe(true);
        writeFileSync(release, "");
        expect(await waitFor(() => !alive(child), 3000)).toBe(true);
        forget(child);
      }
      return listing;
    };
    expect(await confirmGroupGone(identity, { list })).toBe("empty");
    expect(calls).toBe(2);
    expect(signals).toEqual([]);
    expect(existsSync(release)).toBe(true);
  });
});

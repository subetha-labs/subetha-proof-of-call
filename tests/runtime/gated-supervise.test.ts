/**
 * The gated supervisor and the recovery check (requester-executor design 5.3), with real processes: RT-8a's
 * supervisor cases and RT-30's environment, output and core-dump cases at the level of the supervisor itself.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { confirmGroupGone, listProcesses, newSupervisorToken, readBootId, startGated, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";

const SUPERVISOR = fileURLToPath(new URL("../../packages/runtime/src/gated-supervise.mjs", import.meta.url));
const OUT_MARK = "STDOUT-MARKER-7c1f";
const ERR_MARK = "STDERR-MARKER-9e2a";

/**
 * The supervised tool: `node -e TOOL <exit code> <sleep ms> <mode> <token>`. It appends one JSON line (its pid, its
 * environment, its core-dump limit) to the file DELIVERY_SRS_DAT names, writes markers to stdout and stderr, and in
 * mode `child` / `stubborn-child` leaves a descendant WITHOUT the token in its arguments.
 */
const TOOL = `
const fs = require("node:fs");
const cp = require("node:child_process");
const [exit, sleepMs, mode] = process.argv.slice(1);
const finish = (childPid) => {
  let core = "unreadable";
  try { core = cp.execFileSync("/bin/sh", ["-c", "ulimit -c"], { encoding: "utf8" }).trim(); } catch {}
  fs.appendFileSync(process.env.DELIVERY_SRS_DAT, JSON.stringify({ pid: process.pid, childPid, env: process.env, core }) + "\\n");
  process.stdout.write("${OUT_MARK}\\n");
  process.stderr.write("${ERR_MARK}\\n");
  setTimeout(() => process.exit(Number(exit)), Number(sleepMs));
};
if (mode === "child" || mode === "stubborn-child") {
  // The descendant says when it is set up (its SIGTERM handler installed), so no signal can arrive before that.
  const script = (mode === "stubborn-child" ? 'process.on("SIGTERM", () => {}); ' : "") + 'process.stdout.write("ready"); setTimeout(() => {}, 60000)';
  const child = cp.spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  child.stdout.once("data", () => {
    child.stdout.destroy();
    child.unref();
    finish(child.pid);
  });
} else {
  finish(undefined);
}
`;

let dir: string;
let dump: string;
const cleanupPids: number[] = [];
const cleanupChildren: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-gated-"));
  dump = path.join(dir, "tool.jsonl");
});
afterEach(() => {
  for (const pid of cleanupPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const child of cleanupChildren.splice(0)) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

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
const dumped = (): { pid: number; childPid?: number; env: Record<string, string>; core: string }[] =>
  existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as { pid: number; childPid?: number; env: Record<string, string>; core: string }) : [];
const toolArgs = (exit: number, sleepMs: number, mode: string, token: string): string[] => ["-e", TOOL, String(exit), String(sleepMs), mode, token];
const start = (token: string, exit: number, sleepMs: number, mode = "plain", timeoutMs = 60_000, env: Record<string, string> = { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump }) =>
  startGated(process.execPath, toolArgs(exit, sleepMs, mode, token), { cwd: dir, env, timeoutMs, killGraceMs: 300, token });
const bearers = async (token: string): Promise<number> => (await listProcesses()).filter((entry) => entry.command.includes(token)).length;
/** An unrelated process group (a detached process is its own leader). */
function plant(args: readonly string[] = []): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", ...args], { detached: true, stdio: "ignore" });
  child.unref();
  cleanupPids.push(child.pid!);
  return child.pid!;
}

describe("gated supervisor: the gate", () => {
  it("says ready with its own group and token, and without `go` the tool never starts", async () => {
    const token = newSupervisorToken();
    const run = await start(token, 0, 0);
    expect(run.identity.token).toBe(token);
    expect(run.identity.pgid).toBeGreaterThan(1);
    expect(run.identity.bootId).toBe(await readBootId());
    // The supervisor leads its own group and carries the token in its arguments.
    const leader = (await listProcesses()).find((entry) => entry.pid === run.identity.pgid);
    expect(leader?.pgid).toBe(run.identity.pgid);
    expect(leader?.command).toContain(token);
    await sleep(300);
    expect(dumped()).toEqual([]);
    await run.stop();
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(dumped()).toEqual([]);
    expect(alive(run.identity.pgid)).toBe(false);
  });

  it("starts the tool once on `go`, reports its exit code and that the group is empty", async () => {
    const run = await start(newSupervisorToken(), 0, 50);
    run.openGate();
    run.openGate();
    expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    expect(dumped()).toHaveLength(1);
    expect(await confirmGroupGone(run.identity)).toBe("empty");
  });

  it("reports a non-zero exit code, and 124 when the tool outlives its timeout", async () => {
    const failing = await start(newSupervisorToken(), 9, 0);
    failing.openGate();
    expect(await failing.done).toEqual({ code: 9, groupConfirmedEmpty: true });
    const slow = await start(newSupervisorToken(), 0, 30_000, "plain", 400);
    slow.openGate();
    expect(await slow.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(await bearers(slow.identity.token)).toBe(0);
  });

  it("an absolute deadline ends the tool, however long its relative timeout is", async () => {
    const token = newSupervisorToken();
    const run = await startGated(process.execPath, toolArgs(0, 30_000, "plain", token), { cwd: dir, env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump }, timeoutMs: 60_000, deadlineAtMs: Date.now() + 1_000, killGraceMs: 300, token });
    const opened = Date.now();
    run.openGate();
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(dumped()).toHaveLength(1);
    expect(Date.now() - opened).toBeLessThan(5_000);
    expect(await bearers(token)).toBe(0);
  });

  it("a gate opened at or after the absolute deadline starts nothing", async () => {
    const token = newSupervisorToken();
    const run = await startGated(process.execPath, toolArgs(0, 0, "plain", token), { cwd: dir, env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump }, timeoutMs: 60_000, deadlineAtMs: Date.now() + 150, killGraceMs: 300, token });
    await sleep(300);
    run.openGate();
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(dumped()).toEqual([]);
  });

  /** The supervisor's wall clock, moved through its test seam (the system clock is never touched). */
  const withClock = (): { env: Record<string, string>; shift: (ms: number) => void } => {
    const clockFile = path.join(dir, "clock-offset");
    writeFileSync(clockFile, "0");
    return { env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump, NODE_ENV: "test", GATED_SUPERVISE_TEST_CLOCK_FILE: clockFile }, shift: (ms) => writeFileSync(clockFile, String(ms)) };
  };

  it("a wall clock set FORWARD past the absolute deadline while the tool runs stops it at once", async () => {
    const clock = withClock();
    const token = newSupervisorToken();
    // A minute to the deadline, a minute of relative timeout, a tool that would run for 30 s.
    const run = await startGated(process.execPath, toolArgs(0, 30_000, "plain", token), { cwd: dir, env: clock.env, timeoutMs: 60_000, deadlineAtMs: Date.now() + 60_000, killGraceMs: 300, token });
    run.openGate();
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    const moved = Date.now();
    clock.shift(120_000);
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(Date.now() - moved).toBeLessThan(4_000);
    expect(await bearers(token)).toBe(0);
    // The seam reaches the supervisor only: the tool's environment is still the allow-list.
    expect(Object.keys(dumped()[0]!.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort()).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
  });

  it("a wall clock set BACK while the tool runs does not extend the run: the duration fixed at the gate still ends it", async () => {
    const clock = withClock();
    const token = newSupervisorToken();
    const run = await startGated(process.execPath, toolArgs(0, 30_000, "plain", token), { cwd: dir, env: clock.env, timeoutMs: 60_000, deadlineAtMs: Date.now() + 1_500, killGraceMs: 300, token });
    const opened = Date.now();
    run.openGate();
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    // Ten minutes back: by the wall clock the deadline is now far away.
    clock.shift(-600_000);
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(Date.now() - opened).toBeLessThan(5_000);
    expect(await bearers(token)).toBe(0);
  });

  it("a tool that ends by itself only after the absolute deadline is not reported as a success", async () => {
    const clock = withClock();
    const token = newSupervisorToken();
    // The tool exits 0 after 600 ms; the clock is moved past the deadline before the next look can stop it.
    const run = await startGated(process.execPath, toolArgs(0, 600, "plain", token), { cwd: dir, env: clock.env, timeoutMs: 60_000, deadlineAtMs: Date.now() + 60_000, killGraceMs: 300, token });
    run.openGate();
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    clock.shift(120_000);
    expect((await run.done).code).toBe(124);
  });

  it("refuses a tool file name that `env` would read as an assignment, and a malformed token", async () => {
    await expect(startGated("/tmp/a=b", [], { cwd: dir, env: {}, timeoutMs: 1000 })).rejects.toThrow();
    await expect(startGated(process.execPath, [], { cwd: dir, env: {}, timeoutMs: 1000, token: "not-a-token" })).rejects.toThrow();
  });
});

describe("gated supervisor: environment, output and core dumps of the tool (RT-30)", () => {
  it("gives the tool exactly PATH and DELIVERY_SRS_DAT, discards its output, and sets the core-dump limit to 0", async () => {
    const secrets = { POC_FUNDING_PRIVATE_KEY: "0xFAKE-FUNDING-KEY", SUBETHA_ROUTER_TOKEN: "fake-token", HOME: "/fake/home", HTTPS_PROXY: "http://proxy.invalid:1" };
    // Even a caller that passed more than the allow-list to the supervisor: the tool still gets the two names only.
    const run = await start(newSupervisorToken(), 0, 0, "plain", 60_000, { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump, ...secrets });
    run.openGate();
    expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    const [seen] = dumped();
    // macOS adds this one variable inside every process that loads CoreFoundation; it is not passed by the supervisor.
    const names = Object.keys(seen!.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort();
    expect(names).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
    expect(seen!.env["PATH"]).toBe("/usr/bin:/bin");
    expect(JSON.stringify(seen!.env)).not.toContain("FAKE");
    expect(seen!.core).toBe("0");
    // stdout and stderr went nowhere: no file in the working directory holds a marker.
    for (const entry of readdirSync(dir)) {
      const text = readFileSync(path.join(dir, entry), "utf8");
      expect(text).not.toContain(OUT_MARK);
      expect(text).not.toContain(ERR_MARK);
    }
  });
});

describe("gated supervisor: the requester goes away (control pipe closed)", () => {
  /** A stand-in for the requester process: it starts the supervisor exactly as `startGated` does and is then killed. */
  const PARENT = `
const { spawn } = require("node:child_process");
const [supervisor, gate, ...rest] = process.argv.slice(1);
const child = spawn(process.execPath, [supervisor, ...rest], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true });
child.stdio[3].on("data", (chunk) => { process.stdout.write(chunk); if (gate === "open") child.stdio[4].write("go\\n"); });
setInterval(() => {}, 1000);
`;
  const startParent = async (token: string, gate: "open" | "closed"): Promise<{ parent: ChildProcess; pgid: number }> => {
    const parent = spawn(process.execPath, ["-e", PARENT, SUPERVISOR, gate, "--id", token, "60000", "300", process.execPath, ...toolArgs(0, 60_000, "plain", token)], { stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump } });
    cleanupChildren.push(parent);
    let out = "";
    parent.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
    expect(await waitFor(() => out.includes("\n"))).toBe(true);
    const ready = (JSON.parse(out.split("\n")[0]!) as { ready: { pgid: number; token: string } }).ready;
    expect(ready.token).toBe(token);
    cleanupPids.push(ready.pgid);
    return { parent, pgid: ready.pgid };
  };

  it("before the gate: the supervisor exits and the tool was never started", async () => {
    const token = newSupervisorToken();
    const { parent, pgid } = await startParent(token, "closed");
    expect(alive(pgid)).toBe(true);
    parent.kill("SIGKILL");
    expect(await waitFor(() => !alive(pgid))).toBe(true);
    expect(dumped()).toEqual([]);
    expect(await bearers(token)).toBe(0);
  });

  it("after the gate: the supervisor stops the running tool and leaves nothing of its group", async () => {
    const token = newSupervisorToken();
    const { parent, pgid } = await startParent(token, "open");
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    const tool = dumped()[0]!.pid;
    expect(alive(tool)).toBe(true);
    parent.kill("SIGKILL");
    expect(await waitFor(async () => !alive(tool) && !alive(pgid) && (await bearers(token)) === 0)).toBe(true);
    expect(dumped()).toHaveLength(1);
  });

  it("`stop()` after the gate stops the running tool too", async () => {
    const run = await start(newSupervisorToken(), 0, 60_000);
    run.openGate();
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    const tool = dumped()[0]!.pid;
    await run.stop();
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    expect(alive(tool)).toBe(false);
  });
});

describe("gated supervisor: a tool that leaves a descendant", () => {
  it("the descendant is stopped before the group is reported empty", async () => {
    const run = await start(newSupervisorToken(), 0, 0, "child");
    run.openGate();
    expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    const child = dumped()[0]!.childPid!;
    cleanupPids.push(child);
    expect(alive(child)).toBe(false);
  });

  it("a descendant that ignores SIGTERM is killed with the whole group, which is NOT reported as confirmed empty", async () => {
    const run = await start(newSupervisorToken(), 0, 0, "stubborn-child");
    run.openGate();
    const done = await run.done;
    expect(done).toEqual({ code: 0, groupConfirmedEmpty: false });
    const child = dumped()[0]!.childPid!;
    cleanupPids.push(child);
    expect(await waitFor(() => !alive(child))).toBe(true);
    // The recovery check then establishes it.
    expect(await confirmGroupGone(run.identity)).toBe("empty");
  });
});

describe("recovery check (confirmGroupGone)", () => {
  const runningTool = async (mode: string): Promise<{ identity: SupervisorIdentity; tool: number; child?: number; done: Promise<unknown> }> => {
    const run = await start(newSupervisorToken(), 0, 60_000, mode);
    run.openGate();
    expect(await waitFor(() => dumped().length === 1)).toBe(true);
    const seen = dumped()[0]!;
    cleanupPids.push(seen.pid, run.identity.pgid);
    if (seen.childPid !== undefined) cleanupPids.push(seen.childPid);
    return { identity: run.identity, tool: seen.pid, ...(seen.childPid === undefined ? {} : { child: seen.childPid }), done: run.done };
  };

  it("supervisor killed with the token-bearing tool alive: the tool is killed and the group confirmed empty", async () => {
    const { identity, tool, done } = await runningTool("plain");
    process.kill(identity.pgid, "SIGKILL");
    // A supervisor that just disappears has confirmed nothing.
    expect(await done).toEqual({ code: 1, groupConfirmedEmpty: false });
    expect(alive(tool)).toBe(true);
    expect(await confirmGroupGone(identity)).toBe("empty");
    expect(alive(tool)).toBe(false);
  });

  it("the leader alive with the token: the whole group is killed, a tokenless descendant included", async () => {
    const { identity, tool, child } = await runningTool("child");
    expect(await confirmGroupGone(identity)).toBe("empty");
    expect(alive(identity.pgid)).toBe(false);
    expect(alive(tool)).toBe(false);
    expect(await waitFor(() => !alive(child!))).toBe(true);
  });

  it("an unrelated group on the recorded number is not signalled: ambiguous", async () => {
    const planted = plant();
    const identity: SupervisorIdentity = { pgid: planted, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() + 60_000 };
    expect(await confirmGroupGone(identity, { limitMs: 500 })).toBe("ambiguous");
    expect(alive(planted)).toBe(true);
  });

  it("a member of the group without the token (leader gone): nothing is signalled, ambiguous", async () => {
    const { identity, tool, child, done } = await runningTool("child");
    process.kill(identity.pgid, "SIGKILL");
    await done;
    expect(await confirmGroupGone(identity, { limitMs: 500 })).toBe("ambiguous");
    expect(alive(tool)).toBe(true);
    expect(alive(child!)).toBe(true);
  });

  it("a token-bearing process in another group: ambiguous, not signalled", async () => {
    const token = newSupervisorToken();
    const elsewhere = plant([token]);
    const identity: SupervisorIdentity = { pgid: plant(), token, bootId: await readBootId(), startedAtMs: Date.now() };
    process.kill(identity.pgid, "SIGKILL");
    expect(await waitFor(() => !alive(identity.pgid))).toBe(true);
    expect(await confirmGroupGone(identity, { limitMs: 500 })).toBe("ambiguous");
    expect(alive(elsewhere)).toBe(true);
  });

  it("a listing failure: ambiguous", async () => {
    const identity: SupervisorIdentity = { pgid: 999_999, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    expect(
      await confirmGroupGone(identity, {
        list: async () => {
          throw new Error("ps failed");
        },
      }),
    ).toBe("ambiguous");
  });

  it("no process in the group and none with the token: empty", async () => {
    const identity: SupervisorIdentity = { pgid: 999_999, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: Date.now() };
    expect(await confirmGroupGone(identity, { list: async () => [{ pid: 1, pgid: 1, command: "/sbin/init" }] })).toBe("empty");
  });

  it("recorded under another boot: empty, and the group that now has the number is not signalled", async () => {
    const boot = await readBootId();
    // A kernel-issued id of this boot (Linux boot_id, macOS kern.bootsessionuuid): the same on every read, not a time.
    expect(boot).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await readBootId()).toBe(boot);
    const planted = plant();
    const identity: SupervisorIdentity = { pgid: planted, token: newSupervisorToken(), bootId: "00000000-0000-4000-8000-000000000000", startedAtMs: 1 };
    expect(await confirmGroupGone(identity)).toBe("empty");
    expect(alive(planted)).toBe(true);
  });

  it.each(["boottime-1000", "boottime-9999999999", "unknown", ""])("an uncertain boot id (%j) never makes a group with a surviving tokenless descendant empty", async (recorded) => {
    // What a large same-boot clock correction did to a boot-time id: the recorded and the current value differ, yet
    // it is the same boot. The supervisor and the token-bearing tool are dead; a tokenless descendant lives on.
    const { identity, tool, child, done } = await runningTool("child");
    process.kill(identity.pgid, "SIGKILL");
    await done;
    process.kill(tool, "SIGKILL");
    expect(await waitFor(() => !alive(tool))).toBe(true);
    expect(await bearers(identity.token)).toBe(0);
    expect(await confirmGroupGone({ ...identity, bootId: recorded }, { limitMs: 500 })).toBe("ambiguous");
    expect(alive(child!)).toBe(true);
    // The same with the id of this very boot.
    expect(await confirmGroupGone(identity, { limitMs: 500 })).toBe("ambiguous");
    expect(alive(child!)).toBe(true);
  });

  it("an uncertain boot id with nothing left of the run is empty by the listing, not by the id", async () => {
    const identity: SupervisorIdentity = { pgid: 2_000_000_000, token: newSupervisorToken(), bootId: "boottime-1000", startedAtMs: 1 };
    expect(await confirmGroupGone(identity)).toBe("empty");
    expect(
      await confirmGroupGone(identity, {
        list: async () => {
          throw new Error("ps failed");
        },
      }),
    ).toBe("ambiguous");
  });

  it("an identity that is not one is ambiguous (nothing is signalled for pid 0 or 1)", async () => {
    const boot = await readBootId();
    expect(await confirmGroupGone({ pgid: 1, token: newSupervisorToken(), bootId: boot, startedAtMs: 1 })).toBe("ambiguous");
    expect(await confirmGroupGone({ pgid: 0, token: newSupervisorToken(), bootId: boot, startedAtMs: 1 })).toBe("ambiguous");
    expect(await confirmGroupGone({ pgid: 4242, token: "short", bootId: boot, startedAtMs: 1 })).toBe("ambiguous");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The one additive option: `--fsize-kib <n>` / `fileSizeLimitKiB` (worker-executor design 7.1, mechanism 2; task WK3).
// Every test above runs WITHOUT it and is unchanged: that is the proof that the option's absence changes nothing.
// ---------------------------------------------------------------------------------------------------------------

// (An addition, kept with the block it serves: the lines above this block are C1's and are not edited.)
import { spawnSync } from "node:child_process";

describe("gated supervisor: the per-file size limit (additive option)", () => {
  /**
   * `node -e WRITER <out file> <bytes>`: appends one JSON line (its `ulimit -f` and `ulimit -c` as a child sees them,
   * its environment's names) to the file DELIVERY_SRS_DAT names, then writes <bytes> bytes to <out file> in 64 KiB
   * pieces. Exits 0 when all were written, 9 when a write failed.
   */
  const WRITER = `
const fs = require("node:fs");
const cp = require("node:child_process");
const [out, bytes] = process.argv.slice(1);
const limit = (flag) => { try { return cp.execFileSync("/bin/sh", ["-c", "ulimit " + flag], { encoding: "utf8" }).trim(); } catch { return "unreadable"; } };
fs.appendFileSync(process.env.DELIVERY_SRS_DAT, JSON.stringify({ fsize: limit("-f"), core: limit("-c"), names: Object.keys(process.env).sort() }) + "\\n");
const piece = Buffer.alloc(64 * 1024, 0x61);
let fd;
try {
  fd = fs.openSync(out, "w");
  for (let written = 0; written < Number(bytes); written += piece.length) fs.writeSync(fd, piece);
  process.exit(0);
} catch {
  process.exit(9);
}
`;
  const KIB = 1024;
  const seen = (): { fsize: string; core: string; names: string[] }[] =>
    existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as { fsize: string; core: string; names: string[] }) : [];
  const write = (token: string, out: string, bytes: number, fileSizeLimitKiB?: number) =>
    startGated(process.execPath, ["-e", WRITER, out, String(bytes), token], { cwd: dir, env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump }, timeoutMs: 60_000, killGraceMs: 300, token, ...(fileSizeLimitKiB === undefined ? {} : { fileSizeLimitKiB }) });
  const leaderCommand = async (pgid: number): Promise<string> => (await listProcesses()).find((entry) => entry.pid === pgid)?.command ?? "";
  const fileSize = (file: string): number => readFileSync(file).length;

  it("WITHOUT the option: the supervisor's command line is C1's, the tool has no file-size limit of the supervisor's making, and the wrapper is the committed literal", async () => {
    const token = newSupervisorToken();
    const out = path.join(dir, "large.bin");
    const run = await write(token, out, 2048 * KIB);
    // The supervisor's own argument list: `--id <token> <timeoutMs> <graceMs> <file> [args...]`, nothing before `--id`.
    const command = await leaderCommand(run.identity.pgid);
    expect(command).toContain(`${SUPERVISOR} --id ${token} 60000 300 ${process.execPath} -e`);
    expect(command).not.toContain("--fsize-kib");
    run.openGate();
    expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    expect(fileSize(out)).toBe(2048 * KIB);
    const [tool] = seen();
    // Whatever this test process itself runs under is inherited unchanged (normally `unlimited`).
    expect(tool!.fsize).toBe(spawnShell("ulimit -f"));
    expect(tool!.core).toBe("0");
    expect(tool!.names.filter((name) => name !== "__CF_USER_TEXT_ENCODING")).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
    // The two fixed wrapper literals, and which one is used when: C1's, exactly, unless the option was given.
    const source = readFileSync(SUPERVISOR, "utf8");
    expect(source).toContain(`const WRAPPER = 'ulimit -c 0 && exec "$@"';`);
    expect(source).toContain(`const WRAPPER_FSIZE = 'ulimit -c 0 && ulimit -f "$1" && shift && exec "$@"';`);
    expect(source).toContain(`...(hasFsize ? ["-c", WRAPPER_FSIZE, "sh", String(fsizeKiB)] : ["-c", WRAPPER, "sh"]), "/usr/bin/env", "-i",`);
  });

  it("WITH the option: a tool writing one large file is stopped at the limit — never more than <n> KiB — and core dumps stay off, the environment stays the allow-list", async () => {
    const token = newSupervisorToken();
    const out = path.join(dir, "large.bin");
    const run = await write(token, out, 2048 * KIB, 256);
    expect(await leaderCommand(run.identity.pgid)).toContain(`${SUPERVISOR} --fsize-kib 256 --id ${token} 60000 300 ${process.execPath} -e`);
    run.openGate();
    const done = await run.done;
    expect(done.code).not.toBe(0);
    expect(done.groupConfirmedEmpty).toBe(true);
    // 256 KiB where the shell's `ulimit -f` counts 1024-byte blocks (macOS), 128 KiB where it counts 512 (dash).
    const size = fileSize(out);
    expect(size).toBeLessThanOrEqual(256 * KIB);
    expect([128 * KIB, 256 * KIB]).toContain(size);
    const [tool] = seen();
    expect(tool!.fsize).toBe("256");
    expect(tool!.core).toBe("0");
    expect(tool!.names.filter((name) => name !== "__CF_USER_TEXT_ENCODING")).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
    expect(await confirmGroupGone(run.identity)).toBe("empty");
  });

  it("WITH the option a file within the limit is written whole, and the tool's exit code is its own", async () => {
    const out = path.join(dir, "small.bin");
    const run = await write(newSupervisorToken(), out, 64 * KIB, 256);
    run.openGate();
    expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    expect(fileSize(out)).toBe(64 * KIB);
  });

  it("the option composes with the absolute deadline, and a value that is not a positive integer starts nothing", async () => {
    const token = newSupervisorToken();
    const run = await startGated(process.execPath, toolArgs(0, 30_000, "plain", token), { cwd: dir, env: { PATH: "/usr/bin:/bin", DELIVERY_SRS_DAT: dump }, timeoutMs: 60_000, deadlineAtMs: Date.now() + 1_000, killGraceMs: 300, token, fileSizeLimitKiB: 1024 });
    expect(await leaderCommand(run.identity.pgid)).toContain(`--fsize-kib 1024 --id ${token} --until `);
    run.openGate();
    expect(await run.done).toEqual({ code: 124, groupConfirmedEmpty: true });
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 31]) {
      await expect(startGated(process.execPath, [], { cwd: dir, env: {}, timeoutMs: 1000, fileSizeLimitKiB: bad })).rejects.toThrow();
    }
    // The supervisor itself refuses a malformed value (code 2) and starts nothing.
    for (const bad of ["0", "abc", "1.5", "-4", "99999999999", ""]) {
      const refused = spawn(process.execPath, [SUPERVISOR, "--fsize-kib", bad, "--id", newSupervisorToken(), "60000", "300", process.execPath, "-e", "0"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], detached: true });
      cleanupChildren.push(refused);
      let status = "";
      (refused.stdio[3] as NodeJS.ReadableStream).on("data", (chunk: Buffer) => void (status += chunk.toString("utf8")));
      const code = await new Promise<number | null>((resolve) => refused.once("exit", (exit) => resolve(exit)));
      expect(code).toBe(2);
      expect(status).toContain('{"code":2}');
      expect(status).not.toContain("ready");
    }
    // Only the first tool of this test (the one stopped at its deadline) ever ran.
    expect(dumped()).toHaveLength(1);
  });
});

/** The output of a shell builtin in a plain `/bin/sh` of this test process (what a child inherits from it). */
function spawnShell(script: string): string {
  return spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" }).stdout.trim();
}

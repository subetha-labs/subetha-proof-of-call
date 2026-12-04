/**
 * Containment check of design 5.3 step 1 (and 4.6, 4.7): before any recovery action, the gateway confirms that no
 * process of a previous instance is alive by reading its own control group (`/proc/self/cgroup`, cgroup v2) and that
 * group's `cgroup.procs`, which must list only the current process and its own descendants (read from
 * `/proc/<pid>/stat`). Anything else, or a group that cannot be read, fails: the gateway then stays in admission-off
 * mode and does no recovery and no cleanup.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export type ContainmentResult = { readonly ok: true } | { readonly ok: false; readonly reason: "cgroup_unreadable" | "cgroup_not_alone" };
export type ContainmentCheck = () => ContainmentResult;

export interface CgroupFs {
  readonly readFile: (file: string) => string;
  readonly pid: number;
  readonly cgroupRoot: string;
}

/** The unit-level check. `fs` is a seam for tests (on non-Linux hosts the real check always fails closed). */
export function cgroupContainment(fs: CgroupFs = { readFile: (file) => readFileSync(file, "utf8"), pid: process.pid, cgroupRoot: "/sys/fs/cgroup" }): ContainmentCheck {
  return () => {
    let own: string;
    let procs: string;
    try {
      // cgroup v2: a single line "0::/system.slice/proof-of-call-live.service".
      const line = fs.readFile("/proc/self/cgroup").split("\n").find((entry) => entry.startsWith("0::"));
      if (line === undefined) return { ok: false, reason: "cgroup_unreadable" };
      own = line.slice(3).trim();
      if (!own.startsWith("/") || own.includes("..")) return { ok: false, reason: "cgroup_unreadable" };
      procs = fs.readFile(path.join(fs.cgroupRoot, own, "cgroup.procs"));
    } catch {
      return { ok: false, reason: "cgroup_unreadable" };
    }
    const pids = procs.split("\n").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (pids.length === 0 || pids.some((entry) => !/^[0-9]+$/.test(entry))) return { ok: false, reason: "cgroup_unreadable" };
    if (!pids.some((entry) => Number(entry) === fs.pid)) return { ok: false, reason: "cgroup_not_alone" };
    // Besides this process, only its own descendants may be there (e.g. the persistent esbuild service process that
    // `node --import tsx` starts while loading the code). A process of a PREVIOUS instance can never be one: its
    // parent chain led to the previous main process, which is gone, so it has been re-parented away from this one.
    // Anything whose ancestry cannot be read, or does not reach this process, fails the check.
    return pids.every((entry) => Number(entry) === fs.pid || descendsFrom(fs, Number(entry), fs.pid)) ? { ok: true } : { ok: false, reason: "cgroup_not_alone" };
  };
}

/** The parent pid from `/proc/<pid>/stat` (the field after the parenthesized command name), or undefined. */
function parentOf(fs: CgroupFs, pid: number): number | undefined {
  try {
    const stat = fs.readFile(`/proc/${pid}/stat`);
    const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

function descendsFrom(fs: CgroupFs, pid: number, ancestor: number): boolean {
  let current = pid;
  for (let depth = 0; depth < 16; depth += 1) {
    const parent = parentOf(fs, current);
    if (parent === undefined || parent <= 1) return false;
    if (parent === ancestor) return true;
    current = parent;
  }
  return false;
}

/** The boot id (Linux); a lock written under another boot cannot name a live process. */
export function currentBootId(readFile: (file: string) => string = (file) => readFileSync(file, "utf8")): string {
  try {
    const id = readFile("/proc/sys/kernel/random/boot_id").trim();
    return /^[0-9a-f-]{1,64}$/.test(id) ? id : "unknown";
  } catch {
    return "unknown";
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The requester's side of the gated supervisor (requester-executor design 5.3): starting it, opening its gate,
 * stopping it, and the recovery check that establishes that nothing of a recorded run is alive.
 *
 * `gated-supervise.mjs` documents the process itself. What this module adds:
 * - `startGated` returns once the supervisor said `ready`. Nothing of the tool has run then; the caller records the
 *   identity durably and only then calls `openGate()`.
 * - If this process dies, the control pipe closes and the supervisor stops everything it started.
 * - `confirmGroupGone` signals a process only when its identity is unambiguous, and answers `ambiguous` otherwise.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

export interface SupervisorIdentity {
  /** The supervisor's process group (it leads it, so this is also its pid). */
  readonly pgid: number;
  /** 128 random bits, in the supervisor's argument list and in the name of the run directory. */
  readonly token: string;
  readonly bootId: string;
  readonly startedAtMs: number;
}

export interface GatedOptions {
  readonly cwd: string;
  /** Passed to the supervisor as its whole environment; the tool gets `PATH` and `DELIVERY_SRS_DAT` of it and nothing else. */
  readonly env: Record<string, string>;
  /** How long the tool may run once the gate is open, ms. */
  readonly timeoutMs: number;
  /**
   * An absolute end for the tool, ms since epoch on this machine's clock (`Date.now()`), enforced by the supervisor
   * itself: a gate opened at or after it starts nothing (code 124); a running tool is stopped at it.
   */
  readonly deadlineAtMs?: number;
  /** After SIGTERM, how long the group gets before SIGKILL, ms. */
  readonly killGraceMs?: number;
  /** The identity token; default: drawn here. The caller chooses it when a directory name must carry it too. */
  readonly token?: string;
  /** Test seam: another supervisor script. */
  readonly supervisorFile?: string;
  /**
   * Additive (worker-executor design 7.1, mechanism 2): a per-file size limit for everything the tool writes, set by
   * the supervisor's wrapper (`ulimit -f`). A positive integer; the limit enforced is this many KiB, or half of it
   * where the system's `sh` counts 512-byte blocks — never more. Absent: the supervisor's command line and behaviour
   * are exactly what they are without this member.
   */
  readonly fileSizeLimitKiB?: number;
}

export interface GatedRun {
  readonly identity: SupervisorIdentity;
  /** Starts the tool. Idempotent; without it the tool never runs. */
  openGate(): void;
  /** Closes the control pipe (the supervisor stops everything) and resolves when the supervisor has ended. */
  stop(): Promise<void>;
  /**
   * Resolves when the supervisor has ended. `groupConfirmedEmpty` is true only if it said `{"group":"empty"}` before
   * it ended; a supervisor that was killed, or that had to kill its whole group, has not confirmed it.
   */
  readonly done: Promise<{ readonly code: number; readonly groupConfirmedEmpty: boolean }>;
}

const TOKEN = /^[0-9a-f]{32}$/;
/** After SIGTERM, how long the process group gets before SIGKILL. */
export const GATED_KILL_GRACE_MS = 3000;
/** How long the supervisor may take to say `ready`, and to end once it should have. */
export const GATED_CLEANUP_LIMIT_MS = 5000;
const SUPERVISOR = fileURLToPath(new URL("./gated-supervise.mjs", import.meta.url));

export function newSupervisorToken(): string {
  return randomBytes(16).toString("hex");
}

/** A boot identity the kernel issues once per boot (a UUID). Nothing derived from the clock qualifies. */
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The id of the current boot: `/proc/sys/kernel/random/boot_id` on Linux, `kern.bootsessionuuid` on macOS (both are
 * random per boot and do not move with the clock); `unknown` when neither can be read. Call `readBootId` first off Linux.
 */
export function currentBootId(): string {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase();
    if (BOOT_ID.test(id)) return id;
  } catch {
    // Not Linux.
  }
  return sysctlBootId ?? "unknown";
}
let sysctlBootId: string | undefined;
async function loadBootId(): Promise<void> {
  if (sysctlBootId !== undefined || process.platform === "linux") return;
  sysctlBootId = await new Promise<string>((resolve) => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 2000, env: { PATH: "/usr/sbin:/usr/bin:/bin" } }, (error, stdout) => {
      const id = error === null ? String(stdout).trim().toLowerCase() : "";
      resolve(BOOT_ID.test(id) ? id : "unknown");
    });
  });
}

/** `currentBootId`, once the id has been read where reading it is asynchronous. */
export async function readBootId(): Promise<string> {
  await loadBootId();
  return currentBootId();
}

/**
 * Whether a record was certainly written under another boot. Rule: only two well-formed boot ids that differ say so.
 * An id that is missing, `unknown` or of any other form (a boot time, say) proves nothing: the listing decides then,
 * and a recorded group that still has a member is never read as empty for that reason.
 */
function otherBoot(recorded: string, current: string): boolean {
  return BOOT_ID.test(recorded) && BOOT_ID.test(current) && recorded !== current;
}

/**
 * Starts the gated supervisor of one tool run and resolves once it said `ready` (nothing of the tool has run).
 * Rejects when the supervisor cannot be started or does not say `ready` in time; nothing is left running then.
 */
export async function startGated(file: string, args: readonly string[], options: GatedOptions): Promise<GatedRun> {
  const token = options.token ?? newSupervisorToken();
  if (!TOKEN.test(token)) throw new Error("supervisor token must be 32 lowercase hex characters");
  if (file.length === 0 || file.includes("=")) throw new Error("the tool's file name must not be empty or contain '='");
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new Error("timeoutMs must be positive");
  if (options.deadlineAtMs !== undefined && !Number.isFinite(options.deadlineAtMs)) throw new Error("deadlineAtMs must be a time");
  const fsize = options.fileSizeLimitKiB;
  if (fsize !== undefined && (!Number.isSafeInteger(fsize) || fsize < 1 || fsize > 2_147_483_647)) throw new Error("fileSizeLimitKiB must be a positive integer");
  await loadBootId();
  const grace = options.killGraceMs ?? GATED_KILL_GRACE_MS;
  const startedAtMs = Date.now();
  // fd 3: status (read here), fd 4: control (written here). The tool gets neither.
  const supervisor: ChildProcess = spawn(process.execPath, [options.supervisorFile ?? SUPERVISOR, ...(fsize === undefined ? [] : ["--fsize-kib", String(fsize)]), "--id", token, ...(options.deadlineAtMs === undefined ? [] : ["--until", String(Math.max(1, Math.floor(options.deadlineAtMs)))]), String(options.timeoutMs), String(grace), file, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    detached: true,
  });
  const pid = supervisor.pid;
  const control = supervisor.stdio[4] as Writable | null | undefined;
  const statusPipe = supervisor.stdio[3] as NodeJS.ReadableStream | null | undefined;
  let status = "";
  let reaped = false;
  let gateOpen = false;
  let stopping = false;
  let onReady: ((ok: boolean) => void) | undefined;
  const readyLine = (): { pgid?: unknown; token?: unknown } | undefined => {
    const first = status.split("\n")[0] ?? "";
    if (!status.includes("\n")) return undefined;
    try {
      const parsed = JSON.parse(first) as { ready?: { pgid?: unknown; token?: unknown } };
      return typeof parsed.ready === "object" && parsed.ready !== null ? parsed.ready : {};
    } catch {
      return {};
    }
  };
  statusPipe?.on("data", (chunk: Buffer) => {
    if (status.length < 1024) status += chunk.toString("utf8");
    if (onReady !== undefined && readyLine() !== undefined) onReady(true);
  });
  statusPipe?.on("error", () => undefined);
  control?.on("error", () => undefined);

  /** Only while the supervisor has not been reaped does the group id certainly still belong to it. */
  const killGroupWhileOurs = (): void => {
    if (reaped || pid === undefined) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  };
  const closeControl = (): void => {
    try {
      control?.end();
    } catch {
      // Already closed.
    }
  };

  let backstop: NodeJS.Timeout | undefined;
  const done = new Promise<{ code: number; groupConfirmedEmpty: boolean }>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (backstop !== undefined) clearTimeout(backstop);
      let code = 1;
      for (const line of status.split("\n")) {
        try {
          const reportedCode = (JSON.parse(line) as { code?: unknown }).code;
          if (typeof reportedCode === "number" && Number.isInteger(reportedCode)) {
            code = reportedCode;
            break;
          }
        } catch {
          // Not a status line.
        }
      }
      resolve({ code, groupConfirmedEmpty: /^\{"group":"empty"\}$/m.test(status) });
    };
    supervisor.on("error", () => {
      reaped = true;
      onReady?.(false);
      finish();
    });
    supervisor.on("exit", () => {
      // From here on nothing is signalled: the supervisor's id may be reused by the system.
      reaped = true;
      onReady?.(false);
      // `close` (all status read) follows at once; do not wait long for a stray holder of the pipes.
      const drain = setTimeout(finish, 1000);
      supervisor.once("close", () => {
        clearTimeout(drain);
        finish();
      });
    });
  });
  /** If the supervisor has not ended some time after it should have, the group is killed from here. */
  const armBackstop = (afterMs: number): void => {
    if (backstop !== undefined) clearTimeout(backstop);
    backstop = setTimeout(killGroupWhileOurs, afterMs);
    backstop.unref();
  };

  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), GATED_CLEANUP_LIMIT_MS);
    onReady = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    if (pid === undefined) resolve(false);
    else if (readyLine() !== undefined) onReady(true);
  });
  onReady = undefined;
  const said = readyLine();
  if (!ready || pid === undefined || said === undefined || said.pgid !== pid || said.token !== token) {
    closeControl();
    killGroupWhileOurs();
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, GATED_CLEANUP_LIMIT_MS))]);
    throw new Error("the gated supervisor did not start");
  }

  return {
    identity: { pgid: pid, token, bootId: currentBootId(), startedAtMs },
    openGate(): void {
      if (gateOpen || stopping || reaped) return;
      gateOpen = true;
      armBackstop(options.timeoutMs + grace + GATED_CLEANUP_LIMIT_MS);
      try {
        control?.write("go\n");
      } catch {
        // The supervisor is gone; `done` says so.
      }
    },
    async stop(): Promise<void> {
      if (!stopping) {
        stopping = true;
        closeControl();
        armBackstop(grace + GATED_CLEANUP_LIMIT_MS);
      }
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, grace + 2 * GATED_CLEANUP_LIMIT_MS).unref())]);
    },
    done,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Recovery check (design 5.3)
// ---------------------------------------------------------------------------------------------------------------

export interface ListedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly command: string;
}

/** Every live process with its group and full command line. Zombies are left out: nothing of them can run or hold a file. */
export function listProcesses(): Promise<ListedProcess[]> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-ww", "-A", "-o", "pid=,pgid=,stat=,command="], { timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } }, (error, stdout) => {
      if (error !== null) return reject(new Error("the process list could not be read"));
      const out: ListedProcess[] = [];
      for (const line of String(stdout).split("\n")) {
        const match = /^\s*([0-9]+)\s+([0-9]+)\s+(\S+)\s?(.*)$/.exec(line);
        if (match === null) continue;
        if (match[3]!.startsWith("Z")) continue;
        out.push({ pid: Number(match[1]), pgid: Number(match[2]), command: match[4]! });
      }
      if (out.length === 0) return reject(new Error("the process list is empty"));
      resolve(out);
    });
  });
}

/** How often `confirmGroupGone` lists again when only members without the token stand in the way, and how far apart. */
export const UNIDENTIFIED_RELISTS = 3;
export const UNIDENTIFIED_PAUSE_MS = 100;

/**
 * Establishes that nothing of a recorded supervisor run is alive (design 5.3, the recovery check). Rules, from the
 * process list, for the recorded identity:
 *  - recorded under another boot (two well-formed, different boot ids) -> `empty`; an uncertain boot id decides nothing;
 *  - no process in the group and none whose arguments contain the token -> `empty`;
 *  - a process carrying the token outside the group -> `ambiguous`;
 *  - the group's leader alive with the token in its arguments -> SIGKILL to the group, list again until empty;
 *  - no such leader, and every member of the group carries the token -> SIGKILL to those processes, list again;
 *  - anything else (a member without the token, a failed listing, not empty within the limit) -> `ambiguous`.
 * A group is never signalled because of its number alone.
 *
 * No member without the token is signalled UNLESS the group's leader carries the token, in which case the whole
 * group is the run's (the leader is the gated supervisor that created it; design 5.3) and is signalled as before.
 *
 * A member without the token may be a process caught while it exits (macOS lists it as `(node)`, no arguments).
 * When such members are the ONLY reason for `ambiguous` (no token-bearing leader, no token bearer outside the
 * group, the listing succeeded), nothing is signalled and the list is read again, at most `UNIDENTIFIED_RELISTS`
 * times, `UNIDENTIFIED_PAUSE_MS` apart, and only while the pause ends before the limit; after each pause the clock
 * is read again and, past the limit, the answer is `ambiguous` without another listing. Each new listing is judged
 * by the same rules above. Added time: at most 3 x 100 ms of pause plus those listings. A listing already started
 * may finish beyond the limit, because its own timeout (`ps`, 5 s) is independent of it (as before this re-list).
 * `empty` still needs one complete listing with no member of the group and no token bearer; a failed listing is
 * still `ambiguous`. In the requester this check runs before a proof starts, so a transient member without the
 * token can take up to ~300 ms plus listings of a call's remaining time; no deadline is extended by it.
 */
export async function confirmGroupGone(identity: SupervisorIdentity, options: { readonly limitMs?: number; readonly list?: () => Promise<{ pid: number; pgid: number; command: string }[]> } = {}): Promise<"empty" | "ambiguous"> {
  const list = options.list ?? listProcesses;
  const limitMs = options.limitMs ?? GATED_CLEANUP_LIMIT_MS;
  if (!Number.isSafeInteger(identity.pgid) || identity.pgid <= 1 || !TOKEN.test(identity.token)) return "ambiguous";
  await loadBootId();
  if (otherBoot(identity.bootId, currentBootId())) return "empty";
  const deadline = Date.now() + limitMs;
  let relists = 0;
  for (;;) {
    let processes: { pid: number; pgid: number; command: string }[];
    try {
      processes = await list();
    } catch {
      return "ambiguous";
    }
    const bearers = processes.filter((entry) => entry.command.includes(identity.token));
    const members = processes.filter((entry) => entry.pgid === identity.pgid);
    if (members.length === 0 && bearers.length === 0) return "empty";
    if (bearers.some((entry) => entry.pgid !== identity.pgid)) return "ambiguous";
    const leader = members.find((entry) => entry.pid === identity.pgid);
    if (leader !== undefined && leader.command.includes(identity.token)) {
      try {
        process.kill(-identity.pgid, "SIGKILL");
      } catch {
        // Gone in the meantime; the next listing says so.
      }
    } else if (members.every((entry) => entry.command.includes(identity.token))) {
      for (const entry of members) {
        try {
          process.kill(entry.pid, "SIGKILL");
        } catch {
          // Gone in the meantime.
        }
      }
    } else if (relists < UNIDENTIFIED_RELISTS && Date.now() + UNIDENTIFIED_PAUSE_MS < deadline) {
      // Only members without the token stand in the way: nothing is signalled, the next listing decides.
      relists += 1;
      await new Promise((resolve) => setTimeout(resolve, UNIDENTIFIED_PAUSE_MS));
      // A timer may resume late: no listing starts past the limit.
      if (Date.now() >= deadline) return "ambiguous";
      continue;
    } else {
      return "ambiguous";
    }
    if (Date.now() >= deadline) return "ambiguous";
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

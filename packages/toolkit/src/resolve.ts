/**
 * `poc quarantine-resolve <taskId> [--child <childId>]` (specs/requester-quarantine-resolve.md).
 *
 * A requester home is quarantined when a process started by an earlier run there could not be confirmed stopped
 * (requirements E-5): no new paid call starts in it, and no session or proof of a call already paid for is run.
 * Nothing in the requester lifts that. This command does, for the operator, and only on evidence:
 *
 * - THE REQUESTER MUST BE STOPPED. The command tries each lock once and never waits: the data directory's
 *   `owner.lock` (taken through the lock module directly, never through the budget, so no budget file is made), the
 *   home's `hire.lock` and `plan.lock`, then per call its `verify.lock` and the transport's `session.lock`. Any one
 *   not held: exit 3. The locks are held until the result is printed.
 * - It then checks, for the WHOLE home, that nothing of any recorded run is alive (the recovery check of design 5.3
 *   for every recorded process identity, the run a dead prove-lock owner named, and the process list). Only after
 *   that does it change anything: it closes the calls that ended `failed:cleanup_unconfirmed`, removes the session
 *   output the retention rules no longer allow, and removes the home marker last.
 * - It starts nothing, sends nothing, reads no key and no access token, and has no option that skips the check. It
 *   never touches the ledger, a verdict, a call record, a purchase or hand-over artifact, a published bundle, a
 *   counter or a deadline.
 *
 * Output: fixed lines (no path, no token). Before the outcome, one line per lock of the lock module taken over from a
 * dead owner (`took over the planner lock from process <pid>, which is gone`; `takeoverLine`). Exit codes, one meaning
 * each:
 *   0  resolved: the block is lifted and durable;
 *   1  not resolved, and NO protected record was changed in this run (`unconfirmed`, or `blocked`);
 *   2  usage: a bad task or sub-worker id, a data directory or home that does not exist (nothing is created);
 *   3  a lock is held: stop the requester first;
 *   4  nothing to resolve (the quarantined homes of the data directory are listed);
 *   5  incomplete: at least one protected record was changed and the run did not finish; what was changed is listed.
 * Running it again is always safe.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { LOCK_FILE } from "../../../agents/requester-mcp/src/budget.js";
import { readHomeMode } from "../../../agents/requester-mcp/src/core.js";
import { CHILDREN_DIR } from "../../../agents/requester/src/budget-tree.js";
import { DECISION_LOCK_FILE } from "../../../agents/requester/src/plan-call.js";
import { homeQuarantined, RequesterExecutorTransport, type QuarantineResolution, type RequesterExecutorOptions } from "../../../agents/requester/src/transport-requester-executor.js";
import { acquire, type HeldLock } from "../../runtime/src/owner-lock.js";
import { tasksDir } from "./config.js";
import { requesterExecutorTraces } from "./mode.js";

/** The origin the resolver's transport is built with: never contacted, never compared with a record's. */
export const OFFLINE_ORIGIN = "https://quarantine-resolve.invalid";
const TASK_ID = /^task-[a-z0-9-]{1,64}$/;
const CHILD_ID = /^c-[0-9a-f]{32}$/;

export const RESOLVE_USAGE = "usage: poc quarantine-resolve <taskId> [--child <childId>] [--data-dir <dir>]   (the requester stopped)";

/**
 * The fixed takeover line of 3.8 (amended 2026-12-06, coordinator decision, accepted in the CR5 review): one per lock
 * of the lock module this run took over from a dead owner, printed before the outcome lines. `lock` is `the <kind>
 * lock[ of call <n>]` with <kind> one of `data directory`, `hire`, `planner`, `decision`; no path is printed.
 */
export function takeoverLine(lock: string, pid: number): string {
  return `took over ${lock} from process ${pid}, which is gone`;
}

/** The fixed texts of 3.8 for an answer of the transport, and the exit code that answer has. */
export function resolutionOutput(result: QuarantineResolution): { readonly exit: 0 | 1 | 3 | 4 | 5; readonly lines: readonly string[] } {
  switch (result.outcome) {
    case "resolved":
      return {
        exit: 0,
        lines: [
          "resolved — nothing of any recorded run of this home is alive; the block is lifted",
          ...result.calls.map((call) =>
            call.kind === "closed"
              ? `call ${call.callNumber}: closed (${call.state})`
              : call.kind === "removed"
                ? `call ${call.callNumber}: output no longer allowed was removed (${call.state})`
                : call.kind === "ended"
                  ? `call ${call.callNumber}: ended (${call.state}); it had no output to remove`
                  : `call ${call.callNumber}: left as it was (${call.state}); it resumes by the usual rules`,
          ),
        ],
      };
    case "unconfirmed":
      return { exit: 1, lines: [`unconfirmed — process group ${result.pgid} could not be confirmed gone; no protected record was changed`] };
    case "blocked":
      return { exit: 1, lines: [`blocked — ${result.reason}; no protected record was changed`] };
    case "locked":
      return { exit: 3, lines: ["a lock is held: stop the requester first"] };
    case "nothing":
      return { exit: 4, lines: ["nothing to resolve"] };
    case "incomplete":
      return {
        exit: 5,
        lines: [
          "incomplete — records were changed and the command did not finish; run it again",
          ...result.changes,
          result.marker === "exists"
            ? "the block stands (the marker exists)"
            : result.marker === "removed_unconfirmed"
              ? "the marker was removed; its removal is not confirmed durable"
              : result.marker === "absent"
                ? "the marker does not exist"
                : "whether the marker exists could not be confirmed",
        ],
      };
  }
}

/** Read-only: the quarantined homes of a data directory, as the arguments that name them. */
export function quarantinedHomes(dataDir: string): string[] {
  const out: string[] = [];
  let tasks: string[];
  try {
    tasks = readdirSync(tasksDir(dataDir)).filter((name) => TASK_ID.test(name)).sort();
  } catch {
    return out;
  }
  for (const taskId of tasks) {
    const home = path.join(tasksDir(dataDir), taskId, "requester-home");
    if (!existsSync(home)) continue;
    if (homeQuarantined(home)) out.push(taskId);
    let children: string[] = [];
    try {
      children = readdirSync(path.join(home, CHILDREN_DIR)).filter((name) => CHILD_ID.test(name)).sort();
    } catch {
      children = [];
    }
    for (const child of children) if (homeQuarantined(path.join(home, CHILDREN_DIR, child))) out.push(`${taskId} --child ${child}`);
  }
  return out;
}

export interface ResolveDeps {
  /** Tests: members of the transport's options (the recovery check, the process list, the clock). */
  readonly transport?: Partial<RequesterExecutorOptions>;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Runs the command; returns its exit code. */
export async function runQuarantineResolve(dataDir: string, taskId: string | undefined, childId: string | undefined, print: (line: string) => void, deps: ResolveDeps = {}): Promise<number> {
  const listQuarantined = (): void => {
    for (const entry of quarantinedHomes(dataDir)) print(`quarantined: ${entry}`);
  };
  if (taskId === undefined || !TASK_ID.test(taskId) || (childId !== undefined && !CHILD_ID.test(childId))) {
    print(RESOLVE_USAGE);
    if (isDirectory(dataDir)) listQuarantined();
    return 2;
  }
  // Nothing is created: a data directory or a home that does not exist is a usage error.
  if (!isDirectory(dataDir)) {
    print("poc quarantine-resolve: the data directory does not exist");
    return 2;
  }
  // No configuration is read: the command is offline and does not depend on which witness, Router, key or binary
  // the data directory is set up for (or whether it still is).
  const root = path.join(tasksDir(dataDir), taskId, "requester-home");
  const home = childId === undefined ? root : path.join(root, CHILDREN_DIR, childId);
  if (!isDirectory(home)) {
    print(childId === undefined ? `poc quarantine-resolve: no task ${taskId} in the data directory` : `poc quarantine-resolve: no sub-worker ${childId} in task ${taskId}`);
    return 2;
  }
  const answer = (result: QuarantineResolution): number => {
    const output = resolutionOutput(result);
    for (const line of output.lines) print(line);
    if (output.exit === 4) listQuarantined();
    return output.exit;
  };
  // The locks (3.1): each tried once, in this order, held until the answer is printed, released in reverse order.
  // The lock module's lines name paths; this command prints fixed lines only. A takeover is still reported (CR-12):
  // one fixed line per lock taken over, with the kind of the lock this command asked for and the dead owner's pid
  // from the module's result object (3.8, amended in the CR5 review).
  const quiet = { log: (): void => undefined };
  const reportTakeover = (taken: ReturnType<typeof acquire>, kind: string): void => {
    if (taken.status === "held" && taken.takeover !== undefined) print(takeoverLine(kind, taken.takeover.pid));
  };
  const held: HeldLock[] = [];
  const release = (): void => {
    for (const lock of held.reverse()) {
      try {
        lock.release();
      } catch {
        // One lock that cannot be given back does not keep the others.
      }
    }
  };
  try {
    for (const [lockPath, kind] of [
      [path.join(dataDir, LOCK_FILE), "data directory"],
      [path.join(home, "hire.lock"), "hire"],
      [path.join(home, "plan.lock"), "planner"],
    ] as const) {
      let taken: ReturnType<typeof acquire> | undefined;
      try {
        taken = acquire(lockPath, quiet);
      } catch {
        taken = undefined;
      }
      if (taken === undefined || taken.status !== "held") return answer({ outcome: "locked" });
      // Registered for release BEFORE the takeover is reported: a failing print leaves no lock of this process held
      // (the `finally` below releases everything registered).
      held.push(taken.lock);
      reportTakeover(taken, `the ${kind} lock`);
    }
    // The mode, read under the three home-level locks and BEFORE any per-call lock (a session lock in a call
    // directory is itself a trace of this mode, so none is made in a home of another mode). The mode record never
    // overrides quarantine evidence:
    //  - a requester-executor home (recorded so; or its record unreadable; or no record and traces of this mode)
    //    goes on: the transport takes the per-call locks and reads everything again under them;
    //  - a home of another mode with NO marker and NO unconfirmed session: nothing to resolve;
    //  - a home of another mode that nevertheless holds a marker or an unconfirmed session contradicts itself:
    //    blocked, nothing changed. (Evidence that cannot be read counts as evidence.)
    // This read is not made under the per-call locks; it does not need them: neither answer it can give changes
    // anything, and the only writer of quarantine evidence is this mode's transport, which the product never builds
    // for a home of another mode.
    const mode = readHomeMode(home);
    const ours = mode.state === "unreadable" || (mode.state === "recorded" ? mode.mode === "requester-executor" : requesterExecutorTraces(home));
    if (!ours) return answer(homeQuarantined(home) ? { outcome: "blocked", reason: "this home is recorded in another execution mode and yet holds a quarantine marker or a call that ended unconfirmed" } : { outcome: "nothing" });
    // A transport that can start nothing, sign nothing and reach nobody: the command only reads, checks and cleans.
    // Its origin is a placeholder that names no host (`.invalid` never resolves): the resolver's path compares no
    // record's origin with it and sends nothing, and every member that could reach out refuses.
    const transport = new RequesterExecutorTransport({
      home,
      witnessOrigin: OFFLINE_ORIGIN,
      access: { principalId: "", token: "" },
      signText: async () => {
        throw new Error("quarantine-resolve signs nothing");
      },
      delivery: { file: "", srsFile: "" },
      preflight: async () => ({ ok: false, reason: "quarantine_resolve" }),
      supervisor: async () => {
        throw new Error("quarantine-resolve starts nothing");
      },
      request: () => {
        throw new Error("quarantine-resolve sends nothing");
      },
      ...deps.transport,
    });
    let exit: number | undefined;
    const result = await transport.resolveQuarantine({
      lockCall: (callNumber, callDir) => {
        // As `tryDecisionLock` takes it (one acquisition, no waiting; any failure is not a held lock), with the
        // module's result kept so that a takeover can be reported.
        let taken: ReturnType<typeof acquire>;
        try {
          taken = acquire(path.join(callDir, DECISION_LOCK_FILE), quiet);
        } catch {
          return undefined;
        }
        if (taken.status !== "held") return undefined;
        const lock = taken.lock;
        try {
          reportTakeover(taken, `the decision lock of call ${callNumber}`);
        } catch (error) {
          // The lock is held but its release was not handed back yet: give it back before the failure goes on.
          lock.release();
          throw error;
        }
        return (): void => void lock.release();
      },
      // Printed while every lock is still held.
      report: (reported) => {
        exit = answer(reported);
      },
    });
    return exit ?? resolutionOutput(result).exit;
  } finally {
    release();
  }
}

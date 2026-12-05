/**
 * E1 — RT-8 with REAL process kills (specs/requester-executor-tasks.md, section 5, E1; design 10 RT-8, 5.5).
 *
 * The requester is `requester-executor-kill-daemon.ts`, its own OS process: the real planning, resume and verification
 * with the real transport, forwarder and gated supervisor and the fake executor. The witness (the real gateway with
 * its Verifier front behind a counting relay, and the Verifier double), the Router double and the clock live in THIS
 * process, so what they saw survives the kill. The requester is stopped either at a frozen pause point of
 * `tests/requester-remote/fake-executor.mjs` (after an explicit readiness and liveness check where a binary must be
 * running), or — for the states a pause point does not reach — after planning has left that state durable
 * (`plan_hold`); then it gets SIGKILL and the test waits for the process to be gone. Then the requester is started
 * again, as a restarted requester would be (resume, then verify).
 *
 * Every row of design 5.5's resume table is reached from a real kill (the mapping is in the report and in each test's
 * name). Asserted after each restart: the row's outcome; on the wire, every attach carries the call's nonce, and every
 * attach after the first directly follows a view read the witness answered `404 session_not_found`; the binary's
 * session started at most once; no process of the dead instance alive; retention, right after the recovery and again
 * at the end — no run directory and the plaintext marker (text or hex) in no file under the world's root (the
 * requester's homes, the hand-off directory, the witness's data and run directories) and in none of the requester
 * processes' captured output, except where 5.5 retains it, which is asserted file by file with its digest; spending
 * preserved (one quote, one inbound payment signed, one purchase, one reservation, at most one verdict line).
 *
 * Recovery that needs a person is shown as such, never as automatic: a real kill inside planning leaves the planner
 * lock (`plan.lock`: the restart answers `another_call_is_being_planned` and sends nothing until it is removed by hand,
 * DS-5); a real kill inside verification leaves `verify.lock` (C2's record: no stale-owner detection; verification
 * answers `verification_in_progress` until it is removed by hand). Both are asserted first, then removed, then the
 * recovery is asserted. A run that cannot be confirmed gone quarantines the home (E-5): asserted, including the
 * plaintext the quarantine retains.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, SESSION_PAUSE_POINTS, type SessionPausePoint } from "../../agents/requester/src/transport-requester-executor.js";
import { sha256Hex } from "../../packages/protocol/src/index.js";
import type { TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { attachDiscipline, FAKE_EXECUTOR, groupMembers, holdsMarker, MARKER, plaintextFiles, processesUnder, REPO, startRpc, startWorld, waitFor, type E1World } from "./requester-executor-harness.js";

const DAEMON = path.join(REPO, "tests/integration/requester-executor-kill-daemon.ts");
/** A requester process that has not ended by itself by then is killed (each test's own bound is larger). */
const DAEMON_DEADLINE_MS = 100_000;
const CASE_TIMEOUT_MS = 180_000;

let w: E1World;
let rpc: { readonly origin: string; close(): Promise<void> } | undefined;
let pauseDir: string;
const daemons: Daemon[] = [];

interface Daemon {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** `result <json>` of a requester that ended by itself (rejects otherwise). */
  readonly result: Promise<Record<string, unknown>>;
  /** `planned <json>` of a `plan_hold` requester (rejects if it ended first). */
  readonly planned: Promise<Record<string, unknown>>;
  output(): string;
}

beforeEach(async () => {
  w = await startWorld();
  rpc = await startRpc(w);
  pauseDir = path.join(w.root, "pause");
  mkdirSync(pauseDir);
});

afterEach(async () => {
  const steps: (() => Promise<void>)[] = [
    async () => {
      for (const daemon of daemons.splice(0)) {
        daemon.child.kill("SIGKILL");
        await daemon.exited;
      }
    },
    async () => rpc?.close(),
    async () => w.close(),
  ];
  // In order, each one whatever the earlier ones did; the first failure is reported after all ran.
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  rpc = undefined;
  if (failures.length > 0) throw failures[0];
});

function startDaemon(action: "plan" | "plan_hold" | "resume" | "verify", options: { readonly pauseAt?: SessionPausePoint | TestPausePoint; readonly verdictLine?: boolean } = {}): Daemon {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "test",
    KILL_HOME: w.home,
    KILL_HANDOFF: w.r.handoff,
    KILL_RPC: rpc!.origin,
    KILL_ORIGIN: w.origin,
    KILL_FUNDING_KEY: w.r.fundingKey,
    KILL_CONTROL: w.controlFile,
    KILL_FAKE: FAKE_EXECUTOR,
    KILL_ACTION: action,
    KILL_CALL: "1",
    KILL_GROUPS: w.groupsFile,
  };
  delete env["POC_TEST_PAUSE_AT"];
  delete env["POC_TEST_PAUSE_DIR"];
  delete env["KILL_PAUSE_VERDICT_LINE"];
  if (options.pauseAt !== undefined) {
    env["POC_TEST_PAUSE_AT"] = options.pauseAt;
    env["POC_TEST_PAUSE_DIR"] = pauseDir;
  }
  if (options.verdictLine === true) env["KILL_PAUSE_VERDICT_LINE"] = pauseDir;
  const child = spawn(process.execPath, ["--import", "tsx", DAEMON], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), DAEMON_DEADLINE_MS);
  let out = "";
  let err = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  // Settles on `exit`, and also when the process could not be spawned at all (no `exit` follows an `error` then).
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", () => done({ code: null, signal: null }));
  }).finally(() => clearTimeout(deadline));
  const line = (prefix: string): Record<string, unknown> | undefined => {
    const found = out.split("\n").find((candidate) => candidate.startsWith(prefix));
    return found === undefined ? undefined : (JSON.parse(found.slice(prefix.length)) as Record<string, unknown>);
  };
  const result = exited.then((end) => {
    const value = line("result ");
    if (end.code !== 0 || value === undefined) throw new Error(`the requester ended without a result (${String(end.code)}/${String(end.signal)}): ${err.slice(-3000)}`);
    return value;
  });
  result.catch(() => undefined);
  const planned = (async () => {
    let ended = false;
    void exited.then(() => (ended = true));
    await waitFor(() => {
      if (line("planned ") !== undefined) return true;
      if (ended) throw new Error(`the requester ended before planning was done: ${err.slice(-3000)}`);
      return false;
    }, "the end of planning", 60_000);
    return line("planned ")!;
  })();
  planned.catch(() => undefined);
  const daemon: Daemon = { child, exited, result, planned, output: () => `${out}\n${err}` };
  daemons.push(daemon);
  return daemon;
}

/** Waits until the requester has reached its pause point (the file the pause writes), failing if it ended first. */
async function paused(daemon: Daemon, name: string): Promise<void> {
  let ended = false;
  void daemon.exited.then(() => (ended = true));
  await waitFor(() => {
    if (ended) throw new Error(`the requester ended before ${name}: ${daemon.output().slice(-3000)}`);
    return existsSync(path.join(pauseDir, `${name}.paused`));
  }, `the pause point ${name}`, 60_000);
}

/** SIGKILL, and the process is gone. */
async function kill(daemon: Daemon): Promise<void> {
  daemon.child.kill("SIGKILL");
  const end = await daemon.exited;
  expect(end.signal).toBe("SIGKILL");
}

/** A binary of this world with `command` in its arguments is alive right now (checked immediately before a kill). */
async function binaryAlive(command: "executor-session" | "executor-prove"): Promise<boolean> {
  return (await processesUnder(w.root)).some((entry) => entry.command.includes(` ${command} `));
}

const dir = (n = 1): string => callDirOf(w.home, n);
const verdictLines = () => w.ledger().filter((line) => line.type === "call_verdict");
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const runSecret = (runDir: string): string => path.join(dir(), runDir, "executor", "private", "secret.json");

/** Spending after any kill and restart: one quote, one inbound payment signed, one purchase, one reservation, at most one verdict. */
function spendingPreserved(): void {
  expect(w.purchased).toEqual(["pay-1"]);
  expect(w.r.router.counts.sign).toBe(1);
  expect(w.r.router.counts.quote).toBe(1);
  expect(w.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
  expect(verdictLines().length).toBeLessThanOrEqual(1);
  expect(w.starts("executor-session").length).toBeLessThanOrEqual(1);
  expect(w.verifier.accepts).toBeLessThanOrEqual(1);
}

/** The plaintext marker is in none of the requester processes' captured output (stdout and stderr), as text or hex. */
function outputsClean(): void {
  for (const daemon of daemons) expect(holdsMarker(daemon.output(), [MARKER])).toBe(false);
  expect(w.logs.filter((line) => holdsMarker(line, [MARKER]))).toEqual([]);
}

/** Retention after the call is decided: no run directory, no plaintext anywhere; no process of the dead instance. */
async function nothingRetained(deadPids: readonly number[]): Promise<void> {
  expect(w.runDirs()).toEqual([]);
  expect(plaintextFiles(w)).toEqual([]);
  outputsClean();
  // The supervisors and binaries the dead requester started are gone (by the restarted requester's recovery check, or
  // by their own supervisor on the end of its control pipe).
  await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
  for (const pid of deadPids) expect(alive(pid)).toBe(false);
}

/** What the restarted requester's planning-lock refusal looks like (DS-5): nothing is sent, nothing decided. */
async function planLockRefusesRestart(): Promise<void> {
  const before = { requests: w.relay.requests.length, status: w.r.router.counts.status, purchased: w.purchased.length };
  const refused = await startDaemon("resume").result;
  expect(refused).toEqual({ resume: { action: "error", reason: "another_call_is_being_planned" } });
  expect({ requests: w.relay.requests.length, status: w.r.router.counts.status, purchased: w.purchased.length }).toEqual(before);
  expect(verdictLines()).toEqual([]);
}

/** The operator's step for a requester killed while planning: the stale planner lock is removed by hand. */
function removePlanLock(): void {
  expect(existsSync(path.join(w.home, "plan.lock"))).toBe(true);
  rmSync(path.join(w.home, "plan.lock"));
}

/** C2's record, shown with a real kill: the stale `verify.lock` blocks verification until it is removed by hand. */
function verifyLockBlocks(daemonResult: Record<string, unknown>): void {
  expect(daemonResult["verify"]).toEqual({ ok: false, reason: "verification_in_progress" });
  expect(existsSync(path.join(dir(), "verify.lock"))).toBe(true);
  expect(verdictLines()).toEqual([]);
}

/** Restarted once more after the verdict (5.5's last row): decided, nothing asked of anyone. */
async function decidedOnRestart(): Promise<void> {
  const asked = w.relay.requests.length;
  expect((await startDaemon("resume").result)["resume"]).toEqual({ action: "decided" });
  expect(w.relay.requests).toHaveLength(asked);
}

// ---------------------------------------------------------------------------------------------------------------
// Kills at the frozen points of the session (inside planning)
// ---------------------------------------------------------------------------------------------------------------

interface SessionCase {
  readonly point: SessionPausePoint;
  /** Design 5.5's row the restart resumes from. */
  readonly row: string;
  /** Before the kill: what the records and the witness show (the kill landed where it should). */
  readonly atKill: () => Promise<void> | void;
  readonly verified: boolean;
  readonly reason?: string;
  readonly attaches: number;
  readonly views: number;
  readonly accepts: number;
  readonly sessionStarts: number;
  readonly proveStarts: number;
  readonly control?: () => void;
  /** A readiness signal to wait for after the pause (a binary that must have run when the requester dies). */
  readonly ready?: () => boolean;
  /** Checked immediately before the SIGKILL (a binary that must still be running then). */
  readonly liveAtKill?: () => Promise<boolean>;
}

const SESSION_CASES: readonly SessionCase[] = [
  {
    point: "re_after_prepared",
    row: "prepared",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "prepared", attachAttempts: 0 });
      expect(w.runDirs()).toEqual([]);
      expect(w.relay.count("attach")).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_supervisor_spawned",
    row: "prepared (supervisor spawned, identity not recorded)",
    atKill: async () => {
      expect(w.session()).toMatchObject({ state: "prepared" });
      expect(w.session()?.supervisor).toBeUndefined();
      expect(w.runDirs()).toHaveLength(1);
      expect((await processesUnder(w.root)).length).toBeGreaterThan(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_supervised",
    row: "supervised",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "supervised", attachAttempts: 0 });
      expect(w.session()?.supervisor?.pgid).toBeGreaterThan(1);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_before_attach_sent",
    row: "supervised (signed, latch not written)",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "supervised", attachAttempts: 0 });
      expect(w.relay.count("attach")).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_attach_sent",
    row: "attach_sent, view 404",
    atKill: () => {
      // The latch is durable; the request has not left (the witness saw nothing).
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      expect(w.relay.requests).toEqual([]);
      expect(w.verifier.accepts).toBe(0);
    },
    verified: true,
    attaches: 1,
    views: 1,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_attached",
    row: "attached",
    atKill: () => {
      // The witness claimed and accepted; the gate is closed: the binary never ran.
      expect(w.session()).toMatchObject({ state: "attached", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(1);
      expect(w.record("pay-1")?.state).toBe("attached");
      expect(w.starts()).toEqual([]);
    },
    verified: false,
    reason: "execution_failed:session_interrupted",
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 0,
    proveStarts: 0,
  },
  {
    point: "re_after_gate_opened",
    row: "gate_opened (binary running)",
    // The binary started, and it is still running at the kill (it waits for a WELCOME the dead requester cannot relay).
    ready: () => w.starts("executor-session").length === 1,
    liveAtKill: () => binaryAlive("executor-session"),
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "gate_opened", attachAttempts: 1 });
      expect(w.starts("executor-session")).toHaveLength(1);
    },
    verified: false,
    reason: "execution_failed:session_interrupted",
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 0,
  },
  {
    point: "re_after_session_done",
    row: "session_done, output present with the recorded digest",
    atKill: () => {
      const session = w.session()!;
      expect(session.state).toBe("session_done");
      // 5.5's one retained state: the committed session output, with its digest recorded. The plaintext is there.
      expect(w.runDirs()).toHaveLength(1);
      const secret = runSecret(w.runDirs()[0]!);
      expect(sha256Hex(readFileSync(secret))).toBe(session.secretSha256);
      expect(plaintextFiles(w)).toEqual([secret]);
    },
    verified: true,
    attaches: 1,
    views: 0,
    accepts: 1,
    sessionStarts: 1,
    proveStarts: 1,
  },
];

describe("RT-8: the requester killed (SIGKILL) at each frozen point of the session, then restarted", () => {
  it("every frozen pause point of the transport is covered by a case of this file", () => {
    const covered = [...SESSION_CASES.map((c) => c.point), ...PROVE_CASES.map((c) => c.point)];
    expect([...covered].sort()).toEqual([...SESSION_PAUSE_POINTS].sort());
  });

  for (const c of SESSION_CASES) {
    it(
      `${c.point} (5.5 row: ${c.row}): ${c.verified ? "resumed and verified" : `not verified (${c.reason})`}, nothing bought or attached again`,
      async () => {
        c.control?.();
        const first = startDaemon("plan", { pauseAt: c.point });
        await paused(first, c.point);
        if (c.ready !== undefined) await waitFor(c.ready, `readiness at ${c.point}`, 30_000);
        await c.atKill();
        const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
        if (c.liveAtKill !== undefined) expect(await c.liveAtKill()).toBe(true);
        await kill(first);
        expect(w.purchased).toEqual(["pay-1"]);

        // The planner lock of the dead process: the restart refuses until a person removes it (shown once here).
        if (c.point === "re_after_attach_sent") await planLockRefusesRestart();
        removePlanLock();
        const second = await startDaemon("resume").result;
        if (c.verified) {
          expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
          expect(second["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, unverifiedReason: null } });
        } else {
          expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
          expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: c.reason } });
        }
        expect(verdictLines()).toHaveLength(1);
        expect(w.relay.count("attach")).toBe(c.attaches);
        expect(w.relay.count("view")).toBe(c.views);
        expect(w.verifier.accepts).toBe(c.accepts);
        expect(w.starts("executor-session")).toHaveLength(c.sessionStarts);
        expect(w.starts("executor-prove")).toHaveLength(c.proveStarts);
        if (c.point === "re_after_attach_sent") {
          expect(w.relay.kinds().filter((kind) => kind === "attach" || kind === "view")).toEqual(["view", "attach"]);
          expect(w.relay.requests.find((request) => request.kind === "view")?.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
          expect(w.session()?.attachAttempts).toBe(2);
        }
        if (c.verified) {
          expect(w.session()).toMatchObject({ state: "bundle_ready" });
          expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
        } else {
          expect(w.session()?.state).toBe("failed:session_interrupted");
          expect(w.r.router.counts.attest).toBe(0);
        }
        expect(w.record("pay-1")?.state).toBe("closed");
        attachDiscipline(w);
        spendingPreserved();
        await nothingRetained(atKill);
        await decidedOnRestart();
        spendingPreserved();
      },
      CASE_TIMEOUT_MS,
    );
  }

  it(
    "gate_opened with plaintext already written by the binary (5.5 row: gate_opened): the uncommitted plaintext is deleted on recovery",
    async () => {
      // The binary writes its session output at once and ends (it does not connect): plaintext exists, uncommitted.
      w.control({ session: { connect: false } });
      const first = startDaemon("plan", { pauseAt: "re_after_gate_opened" });
      await paused(first, "re_after_gate_opened");
      await waitFor(() => w.runDirs().length === 1 && existsSync(runSecret(w.runDirs()[0]!)), "the binary's plaintext", 30_000);
      const secret = runSecret(w.runDirs()[0]!);
      await waitFor(() => plaintextFiles(w).includes(secret), "the complete plaintext file", 30_000);
      expect(plaintextFiles(w)).toEqual([secret]);
      expect(w.session()).toMatchObject({ state: "gate_opened" });
      expect(w.session()?.secretSha256).toBeUndefined();
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      removePlanLock();
      w.control();
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      // Right after the recovery: the plaintext is gone.
      expect(existsSync(secret)).toBe(false);
      expect(w.runDirs()).toEqual([]);
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.starts("executor-session")).toHaveLength(1);
      expect(w.relay.count("attach")).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "after attach_sent, the witness HAS claimed (5.5 row: attach_sent, a view found): never attached again, not verified",
    async () => {
      // The dial is held: the claim is published and the Verifier connected before the requester dies.
      let release!: () => void;
      w.dialHold = new Promise<void>((resolve) => (release = resolve));
      const first = startDaemon("plan");
      await waitFor(() => w.dials.length === 1, "the witness's claim and dial", 60_000);
      expect(w.record("pay-1")?.state).toBe("attaching");
      expect(w.session()).toMatchObject({ state: "attach_sent", attachAttempts: 1 });
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      release();
      await waitFor(() => w.record("pay-1")?.state === "closed" || w.record("pay-1")?.state === "failed", "the witness's session end", 30_000);
      expect(w.verifier.accepts).toBe(1);

      removePlanLock();
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds().filter((kind) => kind === "attach" || kind === "view")).toEqual(["attach", "view"]);
      expect(w.relay.requests[1]!.view).toMatchObject({ status: 200, body: { paymentId: "pay-1" } });
      expect(w.session()).toMatchObject({ state: "failed:session_interrupted", attachAttempts: 1, lastView: { paymentId: "pay-1" } });
      expect(w.starts()).toEqual([]);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
      await decidedOnRestart();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// The other rows of the resume table, each reached from a real kill
// ---------------------------------------------------------------------------------------------------------------

/** Plans with `plan_hold` (the state is durable, no verdict), checks the planning result, then SIGKILL. */
async function planThenKill(expected: Record<string, unknown>): Promise<number[]> {
  const first = startDaemon("plan_hold");
  expect(await first.planned).toMatchObject(expected);
  // The planner lock was released when planning ended; no verdict exists.
  expect(existsSync(path.join(w.home, "plan.lock"))).toBe(false);
  expect(verdictLines()).toEqual([]);
  const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
  await kill(first);
  return atKill;
}

describe("RT-8 / design 5.5: every other row of the resume table, from a real kill", () => {
  it(
    "none (no execution record: killed after the purchase, before the order was final): finalized and started on restart, verified",
    async () => {
      const first = startDaemon("plan", { pauseAt: "after_purchase" });
      await paused(first, "after_purchase");
      expect(w.purchased).toEqual(["pay-1"]);
      expect(existsSync(path.join(dir(), "execution.json"))).toBe(false);
      expect(w.relay.requests).toEqual([]);
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      removePlanLock();
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toMatchObject({ action: "verify" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach"]);
      expect(w.verifier.accepts).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "prepared, but the margins no longer hold at the restart: not verified (credential_lifetime_too_short), nothing sent",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_prepared" });
      await paused(first, "re_after_prepared");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      removePlanLock();
      // 15 s pass: less than 30 s of the credential is left when the session could start again.
      w.r.clock += 15_000;
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:credential_lifetime_too_short" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:credential_lifetime_too_short" } });
      expect(w.relay.requests).toEqual([]);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "attach_sent, and the witness gives no usable view answer at the restart: never attached again, not verified",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_attach_sent" });
      await paused(first, "re_after_attach_sent");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      removePlanLock();
      w.relay.viewPlans.push("drop_answer");
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds()).toEqual(["view"]);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "unknown (the attach lost before it arrived, the view read unusable), then the view says 404 at the restart: attached again with the same nonce, verified",
    async () => {
      w.relay.plans.push({ kind: "drop_request" });
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "unknown", attachAttempts: 1 });
      expect(w.runDirs()).toEqual([]);
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view", "attach"]);
      expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 2 });
      expect(w.verifier.accepts).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "unknown (the 101 lost, the view read unusable), and the witness holds the claim at the restart: never attached again, not verified",
    async () => {
      w.relay.plans.push({ kind: "drop_answer" });
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "unknown", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(1);
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_interrupted" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_interrupted" } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view"]);
      expect(w.relay.requests[2]!.view).toMatchObject({ status: 200, body: { paymentId: "pay-1" } });
      expect(w.starts()).toEqual([]);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "refused:mode_off (attempt-neutral; the view read unusable), then the view says 404 at the restart: attached again, verified",
    async () => {
      w.setStage("off");
      w.relay.viewPlans.push("drop_answer");
      const atKill = await planThenKill({ ok: true, execution: "unknown" });
      expect(w.session()).toMatchObject({ state: "refused:mode_off", attachAttempts: 1 });
      expect(w.verifier.accepts).toBe(0);
      w.setStage("on");
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.relay.kinds()).toEqual(["attach", "view", "view", "attach"]);
      expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 2 });
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "refused:<terminal code> (purchase_not_executable), undecided at the kill: terminal on restart, nothing sent, not verified",
    async () => {
      w.factsPatch = { status: "attesting" };
      const atKill = await planThenKill({ ok: false, stage: "execution", reason: "execution_refused:purchase_not_executable", signed: true });
      expect(w.session()).toMatchObject({ state: "refused:purchase_not_executable", attachAttempts: 1 });
      w.factsPatch = undefined;
      const sent = w.relay.requests.length;
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:purchase_not_executable" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:purchase_not_executable" } });
      expect(w.relay.requests).toHaveLength(sent);
      expect(w.verifier.accepts).toBe(0);
      expect(w.starts()).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "failed:* (the session lost mid-stream: executor_session_failed), undecided at the kill: terminal on restart, nothing sent, never run again",
    async () => {
      w.verifier.dropAfterHello = 1;
      const atKill = await planThenKill({ ok: false, stage: "execution", reason: "execution_refused:executor_session_failed", signed: true });
      expect(w.session()).toMatchObject({ state: "failed:executor_session_failed", attachAttempts: 1 });
      // Right after the failure: the uncommitted run directory is already gone.
      expect(w.runDirs()).toEqual([]);
      const sent = w.relay.requests.length;
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:executor_session_failed" });
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:executor_session_failed" } });
      expect(w.relay.requests).toHaveLength(sent);
      expect(w.verifier.accepts).toBe(1);
      expect(w.starts("executor-session")).toHaveLength(1);
      expect(w.starts("executor-prove")).toEqual([]);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "session_done whose output differs from the recorded digest: removed on restart, not verified (session_output_missing), nothing proved",
    async () => {
      const first = startDaemon("plan", { pauseAt: "re_after_session_done" });
      await paused(first, "re_after_session_done");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      const secret = runSecret(w.runDirs()[0]!);
      writeFileSync(secret, "{\"payload_hex\":\"00\"}");
      removePlanLock();
      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:session_output_missing" });
      expect(w.runDirs()).toEqual([]);
      expect(second["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_output_missing" } });
      expect(w.starts("executor-prove")).toEqual([]);
      expect(w.r.router.counts.attest).toBe(0);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Kills while the bundle is proved (inside verification)
// ---------------------------------------------------------------------------------------------------------------

interface ProveCase {
  readonly point: SessionPausePoint;
  readonly row: string;
  readonly atKill: () => void;
  /** After the restart's resume (verification still locked): the committed output retained, or the bundle published. */
  readonly retainedAfterResume: "output" | "bundle";
  /** Prove attempts recorded and prover starts, after recovery. */
  readonly attempts: number;
  readonly proveStarts: number;
  readonly control?: () => void;
  readonly ready?: () => boolean;
  readonly liveAtKill?: () => Promise<boolean>;
}

const PROVE_CASES: readonly ProveCase[] = [
  {
    point: "re_after_prove_supervisor_spawned",
    row: "session_done, output retained",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "session_done" });
      expect(w.session()?.prove).toBeUndefined();
      expect(w.starts("executor-prove")).toEqual([]);
    },
    retainedAfterResume: "output",
    attempts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_prove_identity",
    row: "session_done, output retained",
    atKill: () => {
      const session = w.session()!;
      expect(session).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      // The directory still carries the session's token: not renamed, the gate never opened.
      expect(w.runDirs()).toEqual([`executor-run-${session.runDirToken!}`]);
      expect(session.prove?.supervisor?.token).not.toBe(session.runDirToken);
      expect(JSON.parse(readFileSync(path.join(w.home, PROVE_LOCK_FILE), "utf8"))).toMatchObject({ run: { token: session.prove!.supervisor!.token } });
      expect(w.starts("executor-prove")).toEqual([]);
    },
    retainedAfterResume: "output",
    attempts: 2,
    proveStarts: 1,
  },
  {
    point: "re_during_prove",
    row: "session_done, output retained",
    // The prover is held (it sleeps before writing the bundle); its start is the readiness signal, and it is checked
    // alive immediately before the kill. The supervisor ends it when the requester dies.
    control: () => w.control({ prove: { sleepMs: 60_000 } }),
    ready: () => w.starts("executor-prove").length === 1,
    liveAtKill: () => binaryAlive("executor-prove"),
    atKill: () => {
      const session = w.session()!;
      expect(session).toMatchObject({ state: "session_done", prove: { attempts: 1 } });
      expect(w.runDirs()).toEqual([`executor-run-${session.prove!.supervisor!.token}`]);
    },
    retainedAfterResume: "output",
    attempts: 2,
    proveStarts: 2,
  },
  {
    point: "re_after_bundle_rename",
    row: "bundle.local.json present, no digest recorded",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "session_done" });
      expect(w.session()?.bundleSha256).toBeUndefined();
      expect(existsSync(path.join(dir(), LOCAL_BUNDLE_FILE))).toBe(true);
    },
    retainedAfterResume: "bundle",
    attempts: 1,
    proveStarts: 1,
  },
  {
    point: "re_after_bundle_ready",
    row: "bundle_ready",
    atKill: () => {
      expect(w.session()).toMatchObject({ state: "bundle_ready" });
      expect(w.session()?.bundleSha256).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
      // Killed before its removal: the run directory (with the plaintext) is still there.
      expect(w.runDirs()).toHaveLength(1);
    },
    retainedAfterResume: "bundle",
    attempts: 1,
    proveStarts: 1,
  },
];

describe("RT-8: the requester killed (SIGKILL) while it proves, then restarted", () => {
  for (const c of PROVE_CASES) {
    it(
      `${c.point} (5.5 row: ${c.row}): retention right after recovery; verification held by the dead process's verify.lock until it is removed by hand; then verified`,
      async () => {
        c.control?.();
        const first = startDaemon("plan", { pauseAt: c.point });
        await paused(first, c.point);
        if (c.ready !== undefined) await waitFor(c.ready, `readiness at ${c.point}`, 30_000);
        c.atKill();
        const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
        if (c.liveAtKill !== undefined) expect(await c.liveAtKill()).toBe(true);
        await kill(first);
        expect(existsSync(path.join(w.home, "plan.lock"))).toBe(false);
        w.control();

        // Restart: the session's records are recovered, but verification is refused while the dead process's
        // verify.lock is there. Nothing is proved, attested or decided.
        const second = await startDaemon("resume").result;
        expect(second["resume"]).toEqual({ action: "verify", execution: "exists" });
        verifyLockBlocks(second);
        expect(existsSync(path.join(dir(), "verdict.json"))).toBe(false);
        expect(w.r.router.counts.attest).toBe(0);

        // Retention, right after the recovery and before any later verification could hide a failure.
        await waitFor(async () => (await processesUnder(w.root)).length === 0, "no process of the dead requester", 30_000);
        const session = w.session()!;
        if (c.retainedAfterResume === "output") {
          // The committed session output stays (it is still to be proved): one run directory, the recorded digest.
          expect(session.state).toBe("session_done");
          expect(w.runDirs()).toHaveLength(1);
          const secret = runSecret(w.runDirs()[0]!);
          expect(sha256Hex(readFileSync(secret))).toBe(session.secretSha256);
          expect(plaintextFiles(w)).toEqual([secret]);
        } else {
          // Published: the run directory is removed and the bundle's digest is the recorded one.
          expect(session.state).toBe("bundle_ready");
          expect(w.runDirs()).toEqual([]);
          expect(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE)))).toBe(session.bundleSha256);
          expect(plaintextFiles(w)).toEqual([]);
        }

        // The person removes the lock; the next verification proves (if needed) and verifies.
        rmSync(path.join(dir(), "verify.lock"));
        const third = await startDaemon("verify").result;
        expect(third["verify"]).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, unverifiedReason: null } });
        expect(w.session()).toMatchObject({ state: "bundle_ready" });
        expect(w.session()?.prove?.attempts ?? 0).toBe(c.attempts);
        expect(w.starts("executor-prove")).toHaveLength(c.proveStarts);
        expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(readFileSync(path.join(dir(), LOCAL_BUNDLE_FILE))));
        expect(w.relay.count("attach")).toBe(1);
        expect(w.verifier.accepts).toBe(1);
        expect(w.starts("executor-session")).toHaveLength(1);
        expect(verdictLines()).toHaveLength(1);
        attachDiscipline(w);
        spendingPreserved();
        await nothingRetained(atKill);
      },
      CASE_TIMEOUT_MS,
    );
  }

  it(
    "the prove bound across a restart: the first attempt killed before its prover ran, the second fails: not verified, the output removed",
    async () => {
      w.control({ prove: { exits: [1] } });
      const first = startDaemon("plan", { pauseAt: "re_after_prove_identity" });
      await paused(first, "re_after_prove_identity");
      expect(w.session()).toMatchObject({ prove: { attempts: 1 } });
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      verifyLockBlocks(await startDaemon("resume").result);
      rmSync(path.join(dir(), "verify.lock"));
      const third = await startDaemon("verify").result;
      expect(third["verify"]).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:prove_failed" } });
      expect(w.session()).toMatchObject({ state: "failed:prove_failed", prove: { attempts: 2 } });
      expect(w.starts("executor-prove")).toHaveLength(1);
      expect(w.r.router.counts.attest).toBe(0);
      spendingPreserved();
      await nothingRetained(atKill);
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// The verdict file written, its ledger line not (C2's record: assisted recovery)
// ---------------------------------------------------------------------------------------------------------------

describe("RT-8: the requester killed between the verdict file and its ledger line", () => {
  it(
    "verification answers verification_in_progress while the dead process's verify.lock stays; removed by hand, the line is completed from the saved evidence and nothing is decided anew",
    async () => {
      const first = startDaemon("plan", { verdictLine: true });
      await paused(first, "verdict_line");
      const atKill = (await processesUnder(w.root)).map((entry) => entry.pid);
      await kill(first);
      const verdictFile = path.join(dir(), "verdict.json");
      const saved = readFileSync(verdictFile);
      expect(JSON.parse(saved.toString("utf8"))).toMatchObject({ verified: true, unverifiedReason: null });
      expect(verdictLines()).toEqual([]);
      expect(w.r.router.counts.attest).toBe(1);

      // Stuck: not recovered automatically. A restarted process, and a verification in this process, both refuse.
      verifyLockBlocks(await startDaemon("verify").result);
      expect(await w.verify(w.transport())).toEqual({ ok: false, reason: "verification_in_progress" });
      expect(readFileSync(verdictFile).equals(saved)).toBe(true);
      expect(verdictLines()).toEqual([]);

      // Assisted: a person removes the lock. Only then does the orphan recovery run.
      rmSync(path.join(dir(), "verify.lock"));
      const recovered = await startDaemon("verify").result;
      expect(recovered["verify"]).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true, unverifiedReason: null } });
      expect(verdictLines()).toEqual([expect.objectContaining({ verified: true })]);
      expect(readFileSync(verdictFile).equals(saved)).toBe(true);
      expect(w.r.router.counts.attest).toBe(1);
      expect(w.starts("executor-prove")).toHaveLength(1);
      expect(w.relay.count("attach")).toBe(1);
      attachDiscipline(w);
      spendingPreserved();
      await nothingRetained(atKill);
      await decidedOnRestart();
    },
    CASE_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// A run that cannot be confirmed gone after a kill: the quarantine (E-5), and the plaintext it retains
// ---------------------------------------------------------------------------------------------------------------

describe("RT-8 / E-5: the requester and its prove supervisor killed, a member without the token left in the group", () => {
  it(
    "the restart cannot confirm the group gone: nothing is signalled or deleted, the plaintext stays in the run directory only, no new paid call; removing the marker alone lifts nothing",
    async () => {
      w.control({ prove: { sleepMs: 60_000, childSleepMs: 60_000 } });
      const first = startDaemon("plan", { pauseAt: "re_during_prove" });
      await paused(first, "re_during_prove");
      const identity = w.session()!.prove!.supervisor!;
      // Whatever happens below, the world's cleanup ends this group (its descendant names nothing under the root).
      w.groups.push(identity.pgid);
      await waitFor(async () => (await groupMembers(identity.pgid)).some((entry) => !entry.command.includes(identity.token)), "the prover's descendant", 30_000);
      // As an out-of-memory kill of the requester's whole tree might: the supervisor first, then the requester.
      process.kill(identity.pgid, "SIGKILL");
      await waitFor(async () => !(await groupMembers(identity.pgid)).some((entry) => entry.pid === identity.pgid), "the supervisor's end", 30_000);
      const left = await groupMembers(identity.pgid);
      expect(left.some((entry) => entry.command.includes(identity.token))).toBe(true);
      expect(left.some((entry) => !entry.command.includes(identity.token))).toBe(true);
      for (const entry of left) expect(alive(entry.pid)).toBe(true);
      await kill(first);
      w.control();

      const second = await startDaemon("resume").result;
      expect(second["resume"]).toEqual({ action: "verify", execution: "refused", reason: "execution_refused:cleanup_unconfirmed" });
      expect(w.session()?.state).toBe("failed:cleanup_unconfirmed");
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      for (const entry of left) expect(alive(entry.pid)).toBe(true);
      // The quarantine's one exception to the retention rule, asserted: the plaintext stays, in the run directory only.
      expect(w.runDirs()).toEqual([`executor-run-${identity.token}`]);
      const secret = runSecret(`executor-run-${identity.token}`);
      expect(plaintextFiles(w)).toEqual([secret]);
      outputsClean();

      const quotes = w.r.router.counts.quote;
      expect(await w.plan(w.transport())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
      expect(w.r.router.counts.quote).toBe(quotes);
      expect(w.purchased).toEqual(["pay-1"]);

      // The person ends the leftover processes; removing the marker file alone lifts nothing.
      for (const entry of left) process.kill(entry.pid, "SIGKILL");
      await waitFor(async () => (await groupMembers(identity.pgid)).length === 0, "the leftover group's end", 30_000);
      rmSync(path.join(w.home, CLEANUP_MARKER_FILE));
      expect(await w.plan(w.transport())).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
      expect(existsSync(path.join(w.home, CLEANUP_MARKER_FILE))).toBe(true);
      expect(plaintextFiles(w)).toEqual([secret]);
      expect(w.r.router.counts.quote).toBe(quotes);
      spendingPreserved();
    },
    CASE_TIMEOUT_MS,
  );
});

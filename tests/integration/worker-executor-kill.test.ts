/**
 * WE1 — WET-12 with REAL process kills of the requester (specs/worker-executor-tasks.md, WE1; design 13 WET-12,
 * section 10; WR3's hand-over: "real kills at the two ledger points").
 *
 * The requester is `worker-executor-kill-daemon.ts`, its own OS process: the real hire of this mode (`hireEns`,
 * `hireWorker`, `planCall`, `resumeCall`, `verifyCall`, WR3's factory and adapter, `WorkerExecutorTransport`). The
 * witness (the real gateway with both fronts and the grant routes), the worker (the real worker service, executor and
 * runner, with the stand-in `delivery`), the Verifier double, the Router double and the clock live in THIS process, so
 * what they saw survives the kill. The requester is stopped at a named pause point BETWEEN TWO DURABLE STEPS (the
 * daemon's header lists them), checked alive right before the SIGKILL, and is gone when the test goes on. Then the
 * requester is started again exactly as a restarted requester would be (the same hire, resumed from its files).
 *
 * Locks: a real kill leaves the requester's lock entries behind (`hire.lock`, `plan.lock`, `verify.lock`). WE1 does NOT
 * assert that a stale lock blocks or that it is taken over — that behaviour is covered by the crash-recovery tasks (E1
 * today; CR2 replaces the lock files by directories with takeover, CR4 tests it). Before every restart the harness's
 * `removeLeftoverLocks` removes whatever is left, file or directory. Everything else after the restart is asserted.
 *
 * Asserted after every kill and restart (counters outside the code under test):
 *  - money: at most one quote, one inbound signature, one purchase (`r.router.counts`, the purchase list); at most one
 *    grant created at the witness (registrations answered 201) and every registration of the call carries the same
 *    grant; at most one grantee attach at the witness and one attach by the worker's runner; no payer attach and no
 *    witness execution; at most one session at the Verifier; at most one admission at the worker (one execution record);
 *    at most one verdict line;
 *  - attribution: a call that is not verified is never attributed; a verified call with complete evidence is;
 *  - plaintext: the stand-in's marker (its session plaintext; also hex) in no file under the world's root but the
 *    stand-in's own control file — the requester's home, the hand-off directory, the witness's directories, the
 *    worker's directories — and in no captured output of the requester processes or log; the payment header only in
 *    the requester's own call files that hold it in every mode (`order_final.json`, `payment_header.json`); the
 *    response only as the requester's verified result (`response.bin`) and the lab double's decryption output in the
 *    call's `keys/`; on the worker, by its own rules (design 7.1, 7.4): at most one execution record, `cleanup: "done"`,
 *    its retention times, no quarantine, the slot free, nothing under the run root, no plaintext-named file, neither
 *    the response nor the payment header in any of its files;
 *  - no process of the dead requester or of the call alive.
 *
 * Pause points and what each case asserts are in `CASES` (the report has the table). "The worker" runs in this
 * process: only the requester is killed here (the worker's own kills are WK3's `executor-kill.test.ts`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readJson } from "../../packages/runtime/src/fsutil.js";
import type { TestPausePoint } from "../../packages/runtime/src/test-pause.js";
import { CREDENTIAL, holdsMarker, markerFiles, namedPlaintextFiles, plaintextViolations, processesUnder, removeLeftoverLocks, REPO, RESPONSE, startRpc, startWeWorld, waitFor, alive, type WeWorld } from "./worker-executor-harness.js";

const DAEMON = path.join(REPO, "tests/integration/worker-executor-kill-daemon.ts");
/** A requester process that has not ended by itself by then is killed (each test's own bound is larger). */
const DAEMON_DEADLINE_MS = 110_000;
const CASE_TIMEOUT_MS = 240_000;

let w: WeWorld;
let rpc: { readonly origin: string; close(): Promise<void> } | undefined;
let pauseDir: string;
const daemons: Daemon[] = [];

interface Daemon {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly result: Promise<Record<string, unknown>>;
  output(): string;
}

/** When set, the requester's `sleep` (an RPC to this process) waits for it: the requester is held between two polls. */
let sleepGate: { readonly wait: Promise<void>; open(): void } | undefined;
/** Sleeps that reached the gate (a requester waiting between two polls right now). */
let sleepsHeld = 0;
function newGate(): { readonly wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

beforeEach(async () => {
  w = await startWeWorld();
  sleepGate = undefined;
  sleepsHeld = 0;
  rpc = await startRpc(w, {
    onSleep: async () => {
      const gate = sleepGate;
      if (gate === undefined) return;
      sleepsHeld += 1;
      await gate.wait;
    },
  });
  pauseDir = path.join(w.root, "pause");
  mkdirSync(pauseDir);
});

afterEach(async () => {
  const steps: (() => Promise<void>)[] = [
    async () => {
      sleepGate?.open();
      for (const daemon of daemons.splice(0)) {
        daemon.child.kill("SIGKILL");
        await daemon.exited;
      }
    },
    async () => rpc?.close(),
    async () => w.close(),
  ];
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

type DurablePoint = "grant_saved" | "registration_sent" | "registered" | "handover_latched" | "collecting" | "bundle_saved" | "verdict_line";

function startDaemon(options: { readonly planPause?: TestPausePoint; readonly pause?: DurablePoint } = {}): Daemon {
  const caFile = path.join(w.root, "worker-ca.pem");
  if (!existsSync(caFile)) writeFileSync(caFile, w.worker!.cert);
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "test",
    KILL_HOME: w.home,
    KILL_HANDOFF: w.r.handoff,
    KILL_RPC: rpc!.origin,
    KILL_ORIGIN: w.origin,
    KILL_FUNDING_KEY: w.r.fundingKey,
    KILL_WORKER_ADDRESS: w.worker!.address,
    KILL_WORKER_PORT: String(w.worker!.port),
    KILL_WORKER_CA: caFile,
    KILL_PINS: w.pins.join(","),
  };
  for (const name of ["POC_TEST_PAUSE_AT", "POC_TEST_PAUSE_DIR", "KILL_PAUSE", "KILL_PAUSE_DIR"]) delete env[name];
  if (options.planPause !== undefined) {
    env["POC_TEST_PAUSE_AT"] = options.planPause;
    env["POC_TEST_PAUSE_DIR"] = pauseDir;
  }
  if (options.pause !== undefined) {
    env["KILL_PAUSE"] = options.pause;
    env["KILL_PAUSE_DIR"] = pauseDir;
  }
  const child = spawn(process.execPath, ["--import", "tsx", DAEMON], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), DAEMON_DEADLINE_MS);
  let out = "";
  let err = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", () => done({ code: null, signal: null }));
  }).finally(() => clearTimeout(deadline));
  const result = exited.then((end) => {
    const found = out.split("\n").find((line) => line.startsWith("result "));
    if (end.code !== 0 || found === undefined) throw new Error(`the requester ended without a result (${String(end.code)}/${String(end.signal)}): ${err.slice(-3000)}`);
    return JSON.parse(found.slice("result ".length)) as Record<string, unknown>;
  });
  result.catch(() => undefined);
  const daemon: Daemon = { child, exited, result, output: () => `${out}\n${err}` };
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
  }, `the pause point ${name}`, 90_000);
}

/** The liveness check right before the SIGKILL, the kill, and the process gone. */
async function kill(daemon: Daemon): Promise<void> {
  expect(daemon.child.pid).toBeDefined();
  expect(alive(daemon.child.pid!)).toBe(true);
  daemon.child.kill("SIGKILL");
  const end = await daemon.exited;
  expect(end.signal).toBe("SIGKILL");
  expect(alive(daemon.child.pid!)).toBe(false);
}

const callDir = (n = 1): string => path.join(w.home, "calls", String(n));
const execution = (): Record<string, unknown> | undefined => readJson(path.join(callDir(), "execution.json")) as Record<string, unknown> | undefined;
const verdict = (): Record<string, unknown> | undefined => readJson(path.join(callDir(), "verdict.json")) as Record<string, unknown> | undefined;
const verdictLines = () => w.ledger().filter((line) => line.type === "call_verdict");

/** Money after any kill and restart (see the header). */
function moneyPreserved(expected: { purchases: number }): void {
  expect(w.purchased).toHaveLength(expected.purchases);
  expect(w.r.router.counts.purchase).toBe(expected.purchases);
  expect(w.r.router.counts.sign).toBeLessThanOrEqual(1);
  expect(w.r.router.counts.quote).toBeLessThanOrEqual(1);
  expect(w.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
  expect(verdictLines().length).toBeLessThanOrEqual(1);
  // The witness: one grant at most (every registration of the purchase carries the same grant), one grantee attach.
  expect(w.registrations.filter((entry) => entry.status === 201).length).toBeLessThanOrEqual(1);
  expect(new Set(w.registrations.map((entry) => entry.grantSha256)).size).toBeLessThanOrEqual(1);
  expect(w.granteeAttaches.length).toBeLessThanOrEqual(1);
  expect(w.counts.grantee_attach).toBeLessThanOrEqual(1);
  expect(w.payerAttaches).toEqual([]);
  expect({ session_attach: w.counts.session_attach, execution: w.counts.execution, slot: w.counts.slot }).toEqual({ session_attach: 0, execution: 0, slot: 0 });
  expect(w.verifier.accepts).toBeLessThanOrEqual(1);
  // The worker: one attach by its runner at most, one admission at most, the binary's session at most once.
  expect(w.worker!.attaches.length).toBeLessThanOrEqual(1);
  expect(w.worker!.executionStore.list().records.length).toBeLessThanOrEqual(1);
  expect(w.worker!.standIn.starts("executor-session").length).toBeLessThanOrEqual(1);
  expect(w.worker!.standIn.starts("executor-prove").length).toBeLessThanOrEqual(1);
}

/** Plaintext after recovery (see the header); `deadPids` are the killed requesters. */
async function plaintextAndProcesses(deadPids: readonly number[]): Promise<void> {
  const marker = w.worker!.standIn.marker;
  // The whole world's root, every application-controlled directory, the fixtures excluded by exact path: the marker
  // nowhere; the payment header and the response only in the requester's own call files (the harness's rule).
  expect(plaintextViolations(w)).toEqual([]);
  // The credential and the response, if present, are in THIS call's directory.
  for (const file of markerFiles([w.root], [CREDENTIAL, RESPONSE]).filter((entry) => entry !== w.worker!.standIn.controlFile)) expect(file.startsWith(`${callDir()}${path.sep}`)).toBe(true);
  // The worker, by its own rules: at most one execution record, terminal and cleaned up (`cleanup: "done"`, the slot
  // free), no quarantine; nothing under the run root; no plaintext-named file anywhere in its directories. What is
  // asserted of retention is the immediate cleanup and the deadlines STORED in the record (ten minutes / one day after
  // the task's deadline) — not the deletion at those deadlines, which WK1 / WK3 test with a fake clock.
  const listing = w.worker!.executionStore.list();
  expect(listing.quarantine).toEqual([]);
  for (const record of listing.records) expect(record).toMatchObject({ cleanup: "done", bundleRetainUntilMs: record.taskDeadlineAtMs + 600_000, recordRetainUntilMs: record.taskDeadlineAtMs + 86_400_000 });
  expect(w.worker!.executionStore.slotHolder()).toBeUndefined();
  expect(readdirSync(w.worker!.runDir)).toEqual([]);
  expect(namedPlaintextFiles([w.worker!.runDir, w.worker!.executionDir, w.worker!.dataDir])).toEqual([]);
  expect(markerFiles([w.worker!.executionDir, w.worker!.runDir, w.worker!.dataDir], [RESPONSE, CREDENTIAL])).toEqual([]);
  expect(markerFiles([w.dataDir, w.runDir], [RESPONSE, marker, CREDENTIAL])).toEqual([]);
  // Outputs and logs.
  for (const daemon of daemons) expect(holdsMarker(daemon.output(), [marker, CREDENTIAL, RESPONSE])).toBe(false);
  expect(w.logs.filter((line) => holdsMarker(line, [marker, CREDENTIAL, RESPONSE]))).toEqual([]);
  expect(w.worker!.logs.filter((line) => holdsMarker(line, [marker, CREDENTIAL, RESPONSE]))).toEqual([]);
  // No process of the dead requesters, and none of the call (supervisors, binaries) under the root.
  for (const pid of deadPids) expect(alive(pid)).toBe(false);
  await waitFor(() => processesUnder(w.root).length === 0, "no process under the world's root", 30_000);
}

/** The restart: leftover lock entries removed (see the header), the worker's call finished, the hire run again. */
async function restart(): Promise<Record<string, unknown>> {
  removeLeftoverLocks(w.home);
  await w.worker!.executor.idle();
  return startDaemon().result;
}

/** The tools the worker service received, by name. */
const workerTools = (tool: string): number => w.worker!.calls.filter((call) => call.tool === tool).length;

/** After a restart that ended the call verified: attributed, with all three pieces of evidence, and the ledger agrees. */
function verifiedAndAttributed(): void {
  expect(verdict()).toMatchObject({ verified: true, unverifiedReason: null, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
  expect(verdictLines()).toHaveLength(1);
  expect(verdictLines()[0]).toMatchObject({ verified: true, attributed: true });
  // The whole call ran once: one admission, one grantee attach (accepted), one session at the Verifier, one proof.
  expect(workerTools("execute_call")).toBe(1);
  expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
  expect(w.worker!.attaches).toEqual([{ paymentId: "pay-1", result: "ok" }]);
  expect(w.verifier.accepts).toBe(1);
  expect(w.worker!.standIn.starts("executor-session")).toHaveLength(1);
  expect(w.worker!.standIn.starts("executor-prove")).toHaveLength(1);
  expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
}

/** After a restart that ended the call before anything reached the witness or the worker's executor. */
function endedBeforeTheWitness(reason: string, signed: number): void {
  expect(verdict()).toMatchObject({ verified: false, unverifiedReason: reason, attribution: { attributed: false } });
  expect(verdictLines()).toHaveLength(1);
  expect(verdictLines()[0]).toMatchObject({ verified: false, attributed: false });
  expect(w.r.router.counts).toMatchObject({ quote: 1, sign: signed, purchase: 0 });
  expect(w.registrations).toEqual([]);
  expect(w.granteeAttaches).toEqual([]);
  expect(workerTools("execute_call")).toBe(0);
  expect(w.verifier.accepts).toBe(0);
  expect(w.worker!.executionStore.list().records).toEqual([]);
}

interface KillCase {
  readonly name: string;
  /** Design 10's row (and WET-12's boundary) the restart resumes from. */
  readonly row: string;
  readonly planPause?: TestPausePoint;
  readonly pause?: DurablePoint;
  /** Instead of a pause point: the kill lands while a request is in flight (its answer held at the other side). */
  readonly inFlight?: "registration" | "handover";
  /** Before the kill: the records show the kill landed where it should. */
  readonly atKill: () => void;
  readonly purchases: number;
  /** The statuses of the registrations the witness answered, in order. */
  readonly registrations: readonly number[];
  readonly after: () => void;
}

const CASES: readonly KillCase[] = [
  {
    name: "after_call_reserved",
    row: "the first ledger point: the call's reservation line is durable, nothing is signed (before the grant)",
    planPause: "after_call_reserved",
    atKill: () => {
      expect(w.ledger().map((line) => line.type)).toEqual(["call_reserved"]);
      expect(w.r.router.counts).toMatchObject({ sign: 0, purchase: 0 });
      // The worker's reservation exists (it comes before the quote); nothing was handed over.
      expect(workerTools("reserve_execution")).toBe(1);
    },
    purchases: 0,
    registrations: [],
    // Resumed: the call was never signed; it ends not verified, charged nothing, and the hire goes on to its end.
    after: () => endedBeforeTheWitness("not_signed", 0),
  },
  {
    name: "after_call_signed",
    row: "the inbound signature is durable; the purchase was not sent",
    planPause: "after_call_signed",
    atKill: () => {
      expect(w.r.router.counts).toMatchObject({ sign: 1, purchase: 0 });
    },
    purchases: 0,
    registrations: [],
    // Resumed: the payment may or may not have been made (it was not); never signed again, never bought again.
    after: () => endedBeforeTheWitness("payment_uncertain", 1),
  },
  {
    name: "after_purchase",
    row: "paid and its hand-over on disk; no grant yet (R crashes before registering: section 10 row 3-4)",
    planPause: "after_purchase",
    atKill: () => {
      expect(w.purchased).toEqual(["pay-1"]);
      expect(execution()?.["grant"]).toBeUndefined();
      expect(w.registrations).toEqual([]);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "grant_saved",
    row: "the grant is durable; nothing registered (after the grant)",
    pause: "grant_saved",
    atKill: () => {
      expect(execution()).toMatchObject({ grant: { grantee: w.worker!.address } });
      expect(execution()?.["grantRegistration"]).toBeUndefined();
      expect(w.registrations).toEqual([]);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "registration_sent",
    row: "the registration's latch is durable; the request has not left",
    pause: "registration_sent",
    atKill: () => {
      expect(execution()).toMatchObject({ grantRegistration: { lastState: "sent" } });
      expect(w.registrations).toEqual([]);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "registration_answer_lost",
    row: "the registration was made and its answer lost with the requester (section 10: replays the identical registration)",
    inFlight: "registration",
    atKill: () => {
      expect(execution()).toMatchObject({ grantRegistration: { lastState: "sent" } });
      expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    },
    purchases: 1,
    // The replay is a retrieval of the same registration: nothing is created a second time.
    registrations: [201, 200],
    after: verifiedAndAttributed,
  },
  {
    name: "registered",
    row: "the registration's answer is durable; no hand-over latch (after registration)",
    pause: "registered",
    atKill: () => {
      expect(execution()).toMatchObject({ grantRegistration: { lastState: "registered" } });
      expect(execution()?.["handover"]).toBeUndefined();
      expect(workerTools("execute_call")).toBe(0);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "handover_latched",
    row: "the hand-over latch is durable; execute_call has not left (after the hand-over latch)",
    pause: "handover_latched",
    atKill: () => {
      expect(execution()).toMatchObject({ handover: { lastState: "sent" } });
      expect(workerTools("execute_call")).toBe(0);
    },
    purchases: 1,
    registrations: [201],
    after: () => {
      verifiedAndAttributed();
      // Replay rule (WR1): after the restart R asks `execution_state` first, and sends the identical hand-over only
      // because the worker answered that no execution exists.
      const tools = w.worker!.calls.map((call) => call.tool);
      expect(tools.slice(0, 3)).toEqual(["reserve_execution", "execution_state", "execute_call"]);
    },
  },
  {
    name: "handover_answer_lost",
    row: "execute_call was admitted and its answer lost with the requester (section 10 row 5: execution_state, no second hand-over)",
    inFlight: "handover",
    atKill: () => {
      expect(execution()).toMatchObject({ handover: { lastState: "sent" } });
      expect(workerTools("execute_call")).toBe(1);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "collecting",
    row: "the first worker state of the call is durable (while collecting)",
    pause: "collecting",
    atKill: () => {
      expect(execution()?.["workerState"]).toBeDefined();
      expect(workerTools("execute_call")).toBe(1);
      expect(existsSync(path.join(callDir(), "bundle.json"))).toBe(false);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "bundle_saved",
    row: "the bundle is durable; nothing of verification has run (before verify: section 10 rows 10-11)",
    pause: "bundle_saved",
    atKill: () => {
      expect(existsSync(path.join(callDir(), "bundle.json"))).toBe(true);
      expect(verdict()).toBeUndefined();
      expect(verdictLines()).toEqual([]);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
  {
    name: "verdict_line",
    row: "the second ledger point: verdict.json is durable, its ledger line is not",
    pause: "verdict_line",
    atKill: () => {
      expect(verdict()).toMatchObject({ verified: true });
      expect(verdictLines()).toEqual([]);
    },
    purchases: 1,
    registrations: [201],
    after: verifiedAndAttributed,
  },
];

describe("WET-12: the requester killed at each boundary of a worker-executor call, then restarted", () => {
  for (const c of CASES) {
    it(`${c.name}: ${c.row}`, async () => {
      let release: (() => void) | undefined;
      if (c.inFlight !== undefined) {
        const held = new Promise<void>((resolve) => (release = resolve));
        if (c.inFlight === "registration") w.registrationHold = held;
        else w.worker!.executeHold = held;
      }
      const first = startDaemon({ ...(c.planPause === undefined ? {} : { planPause: c.planPause }), ...(c.pause === undefined ? {} : { pause: c.pause }) });
      if (c.inFlight === undefined) await paused(first, c.name);
      else {
        // Readiness: the other side has computed its answer (and holds it) — the requester is waiting for it now.
        await waitFor(() => (c.inFlight === "registration" ? w.registrations.length === 1 : workerTools("execute_call") === 1), `the ${c.inFlight} in flight`, 90_000);
        // `execute_call` admitted: the run starts after the answer is computed; the call is let finish at the worker.
        if (c.inFlight === "handover") await w.worker!.executor.idle();
      }
      c.atKill();
      await kill(first);
      w.registrationHold = undefined;
      w.worker!.executeHold = undefined;
      release?.();
      const verdictAtKill = existsSync(path.join(callDir(), "verdict.json")) ? readJson(path.join(callDir(), "verdict.json")) : undefined;

      const result = await restart();
      expect(result).toEqual({ ok: true, ended: "done" });
      expect(w.registrations.map((entry) => entry.status)).toEqual(c.registrations);
      moneyPreserved({ purchases: c.purchases });
      c.after();
      // A verdict already durable at the kill is the one kept (taken over, never rewritten).
      if (verdictAtKill !== undefined) expect(verdict()).toEqual(verdictAtKill);
      await plaintextAndProcesses([first.child.pid!]);
    }, CASE_TIMEOUT_MS);
  }
});

describe("WET-12: an unknown attach outcome survives the requester's death and is resolved only by the witness's view", () => {
  it("the worker's session fails and the authenticated view cannot be read: attach_outcome_unknown, undecided across a real kill and a restart while the view stays unavailable; once it can be read the call is decided — with no second purchase, registration or attach", async () => {
    // The worker attaches (the claim is consumed) and its session fails; every grant view read loses its connection.
    w.worker!.standIn.control({ responseHex: Buffer.from(RESPONSE, "utf8").toString("hex"), session: { exit: 1 } });
    w.grantViewFailing = true;
    const unknown = (): boolean => execution()?.["lastState"] === "not_verified:attach_outcome_unknown";
    const first = startDaemon();
    await waitFor(unknown, "the call recorded attach_outcome_unknown", 90_000);
    // The requester is between two polls of its undecided call: held there, alive, then killed.
    sleepGate = newGate();
    await waitFor(() => sleepsHeld > 0, "the requester waiting between two polls", 90_000);
    expect(unknown()).toBe(true);
    expect(verdict()).toBeUndefined();
    expect(verdictLines()).toEqual([]);
    const viewsAtKill = w.counts.grant_view;
    expect(viewsAtKill).toBeGreaterThanOrEqual(1);
    await kill(first);
    sleepGate.open();

    // Restarted while the view is still unavailable: asked again, still undecided, nothing new sent anywhere.
    removeLeftoverLocks(w.home);
    await w.worker!.executor.idle();
    sleepGate = newGate();
    sleepsHeld = 0;
    const second = startDaemon();
    await waitFor(() => w.counts.grant_view > viewsAtKill && sleepsHeld > 0, "the restarted requester asking the view again", 90_000);
    expect(unknown()).toBe(true);
    expect(verdict()).toBeUndefined();
    expect(verdictLines()).toEqual([]);
    const money = (): unknown => ({ purchases: w.purchased.length, router: { ...w.r.router.counts, status: 0, attest: 0, record: 0 }, registrations: w.registrations.map((entry) => entry.status), granteeAttaches: w.granteeAttaches.length, runnerAttaches: w.worker!.attaches.length, executes: workerTools("execute_call"), accepts: w.verifier.accepts });
    const before = money();
    expect(before).toEqual({ purchases: 1, router: { quote: 1, sign: 1, purchase: 1, status: 0, attest: 0, record: 0 }, registrations: [201], granteeAttaches: 1, runnerAttaches: 1, executes: 1, accepts: 1 });

    // The view becomes readable: the next poll decides the call from it.
    w.grantViewFailing = false;
    const gate = sleepGate;
    sleepGate = undefined;
    gate.open();
    expect(await second.result).toEqual({ ok: true, ended: "done" });
    expect(verdict()).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(String(verdict()?.["unverifiedReason"])).not.toContain("attach_outcome_unknown");
    // Decided from the view: the session failed after the claim (or the worker's own failure, which the view allows).
    expect(String(verdict()?.["unverifiedReason"])).toMatch(/session_interrupted|worker_failed:session/);
    expect(execution()?.["lastState"]).not.toBe("not_verified:attach_outcome_unknown");
    expect(verdictLines()).toHaveLength(1);
    expect(money()).toEqual(before);
    // The view that decided it: the grantee's claim, consumed and ended.
    expect(readJson(path.join(callDir(), "grant-view.json"))).toMatchObject({ status: "claimed", claim: { path: "grantee", attachedBy: w.worker!.address } });
    await plaintextAndProcesses([first.child.pid!]);
  }, CASE_TIMEOUT_MS);
});

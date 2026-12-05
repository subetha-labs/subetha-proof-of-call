/**
 * WK3 — WET-9 and the kill part of WET-10: the worker service killed with a REAL SIGKILL at each state of design 7.4,
 * then restarted.
 *
 * The service is `executor-kill-daemon.ts` in its own OS process: the real execution store, the real executor and the
 * real runner over the committed gated supervisor, forwarder and attach client, with the delivery stand-in and the
 * witness double (which lives in THIS process, so what it saw survives the kill). Each kill point is its own case and
 * lies between two named durable steps (the daemon's pause points) or inside a step the stand-in is held in.
 *
 * Every kill point runs on the required size-capped run root where this host can make one (a 16 MiB disk image on
 * macOS, a tmpfs on Linux as root) with the real filesystem checks passing, and is restarted twice over: with the
 * executor on — the restart must clean the residue AND reach readiness, a new reservation granted — and with
 * `WORKER_EXECUTOR=0` (the hard switch): the residue is cleaned all the same and the executor stays off. Where no capped
 * filesystem can be made, the same cases run on a plain directory with the local-development override, and say so in
 * their name.
 *
 * After each restart: the outcome of 7.4's table; no second attach and no second session; NO PROOF STARTED AFTER THE
 * RESTART (the prover's start counter); no process of the dead instance alive; the run root empty; no order file and no
 * session plaintext under the worker's directories — by name (`secret.json`, `oracle.json`, `session.json`,
 * `order_final.json`) and by marker, plain and hex-encoded; only record, statement and bundle retained.
 *
 * Then: an ambiguous identity and an unowned entry after a real kill (nothing deleted, `executor_off`), resolved with
 * the REAL operator command (`main.ts executor-resolve <key>`, as a process); a second instance does not start.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { unownedQuarantineKey, type ExecutionRecord } from "../../agents/worker-service/src/execution-store.js";
import type { StoredTaskView } from "../../agents/worker-service/src/executor.js";
import { signerFromPrivateKey } from "../../packages/identity/src/sign.js";
import { grantSha256, grantTextOf, type ExecuteCallInput } from "../../packages/protocol/src/execution-grant.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import { listProcesses } from "../../packages/runtime/src/gated-exec.js";
import { handOver, removeTempDirs, secretOf, tempDir, viewOf, type Keys } from "./executor-fakes.js";
import {
  alive,
  attachCappedMount,
  CAN_MOUNT,
  detachCappedMount,
  emptyRunRoot,
  isMounted,
  makeStandIn,
  plaintextLeft,
  REPO,
  spawnSleeper,
  startDaemon,
  startWitnessDouble,
  waitFor,
  type CappedMount,
  type Daemon,
  type DaemonEnv,
  type PausePoint,
  type StandIn,
  type WitnessDouble,
} from "./executor-kill-daemon.js";

const MAIN = path.join(REPO, "agents", "worker-service", "src", "main.ts");
const STORAGE: "capped" | "unbounded-local" = CAN_MOUNT ? "capped" : "unbounded-local";
const ROOT_LABEL = CAN_MOUNT ? "on the size-capped run root" : "on a plain directory with the local-development override (no capped filesystem can be made on this host)";

let capped: CappedMount | undefined;
let runDir = "";
let witness: WitnessDouble;
const workerKey = generatePrivateKey();
const keys: Keys = { worker: signerFromPrivateKey(workerKey), requester: privateKeyToAccount(generatePrivateKey()) };
const daemons: Daemon[] = [];
const sleepers: { kill(): Promise<void> }[] = [];
let caseNumber = 0;

beforeAll(async () => {
  if (CAN_MOUNT) {
    capped = attachCappedMount();
    runDir = capped.mount;
  } else {
    runDir = path.join(tempDir("poc-wk3-kill-run-"), "run");
    mkdirSync(runDir, { mode: 0o700 });
  }
  witness = await startWitnessDouble();
}, 120_000);

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.kill();
  for (const sleeper of sleepers.splice(0)) await sleeper.kill();
  if (runDir !== "" && (!CAN_MOUNT || isMounted(runDir))) emptyRunRoot(runDir);
});

afterAll(async () => {
  try {
    for (const daemon of daemons.splice(0)) await daemon.kill();
    await witness?.close();
  } finally {
    // Whatever failed above, the image does not outlive the suite.
    if (capped !== undefined) detachCappedMount(capped);
    capped = undefined;
    removeTempDirs();
  }
}, 120_000);

/** One case's own directories, stand-in and task. The run root is the suite's. */
interface World {
  readonly taskId: string;
  readonly execDir: string;
  readonly pauseDir: string;
  readonly viewsFile: string;
  readonly standIn: StandIn;
  readonly credentialMarker: string;
  readonly markers: string[];
  env(over?: Partial<DaemonEnv>): DaemonEnv;
  setView(taskId: string): void;
}

function newWorld(): World {
  caseNumber += 1;
  const base = tempDir("poc-wk3-kill-");
  const taskId = `k-${caseNumber}`;
  const execDir = path.join(base, "executions");
  const pauseDir = path.join(base, "pause");
  mkdirSync(pauseDir);
  const standInDir = path.join(base, "delivery");
  mkdirSync(standInDir);
  const standIn = makeStandIn(standInDir);
  const viewsFile = path.join(base, "views.json");
  const views: Record<string, StoredTaskView> = {};
  const setView = (id: string): void => {
    views[id] = viewOf({ taskId: id, requester: keys.requester.address, seq: 1, deadlineAtMs: Date.now() + 3_600_000, witnessOrigin: witness.origin, deliverySha256: standIn.sha256 });
    writeFileSync(viewsFile, JSON.stringify(views));
  };
  setView(taskId);
  const credentialMarker = `CREDENTIAL-MARKER-${standIn.marker}`;
  return {
    taskId, execDir, pauseDir, viewsFile, standIn, credentialMarker, markers: [standIn.marker, credentialMarker], setView,
    env: (over = {}) => ({ execDir, runDir, bin: standIn.file, srs: standIn.controlFile, pin: standIn.sha256, origin: witness.origin, key: workerKey, viewsFile, storage: STORAGE, ...over }),
  };
}

function launch(env: DaemonEnv): Daemon {
  const daemon = startDaemon(env);
  daemons.push(daemon);
  return daemon;
}

/** Reserves the task's seq and hands a valid call over; the answer of `execute_call`. */
async function admit(daemon: Daemon, world: World): Promise<{ input: ExecuteCallInput; answer: unknown }> {
  const reserved = (await daemon.request("reserve", { input: { taskId: world.taskId, taskSecret: secretOf(world.taskId), seq: 1 } })) as { ok: boolean; reservationId: string };
  expect(reserved).toMatchObject({ ok: true });
  const nowMs = Date.now();
  // Wide margins on the real clock: T_admit (27 s) and T_gate (23 s) hold on a loaded machine too.
  const input = await handOver({
    keys, taskId: world.taskId, seq: 1, reservationId: reserved.reservationId, nowMs, grantOrigin: witness.origin, header: world.credentialMarker,
    grantOverride: { expiresAtMs: nowMs + 115_000 }, deadlines: { credentialExpiresAt: nowMs + 115_000, sessionBy: nowMs + 170_000 },
  });
  witness.register(input.grant.paymentId, { grantee: keys.worker.address, grantSha256: grantSha256(grantTextOf(input.grant, witness.origin)) });
  return { input, answer: await daemon.request("execute", { input }) };
}

const recordOf = (world: World): ExecutionRecord => JSON.parse(readFileSync(path.join(world.execDir, `${world.taskId}-1.json`), "utf8")) as ExecutionRecord;
const attachesOf = (input: ExecuteCallInput): number => witness.seen().filter((entry) => entry.paymentId === input.grant.paymentId).length;
const stateOf = (daemon: Daemon, world: World): Promise<unknown> => daemon.request("state", { input: { taskId: world.taskId, taskSecret: secretOf(world.taskId), seq: 1 } });
async function tokensAlive(record: ExecutionRecord): Promise<number> {
  const tokens = record.supervisors.map((identity) => identity.token);
  return (await listProcesses()).filter((entry) => tokens.some((token) => entry.command.includes(token))).length;
}
/** The execution directory's files that are not the single-instance lock's. */
const retained = (world: World): string[] => readdirSync(world.execDir).filter((name) => !name.startsWith("executor.lock")).sort();

interface KillCase {
  readonly point: PausePoint | "during_session" | "during_proof";
  readonly between: string;
  /** The stand-in's behaviour (held open where the kill is inside a step). */
  readonly control?: Record<string, unknown>;
  /** What is durable at the moment of the kill. */
  /** Around the rename: the index of the recorded supervisor whose token the directory under the run directory carries at the kill. */
  readonly innerToken?: number;
  readonly atKill: { state: string; attachSent: boolean; supervisors: number; attaches: number; sessions: number; proofs: number; runDir: boolean; bundleFile: boolean; cleanup: string };
  /** Design 7.4's table. */
  readonly after: { state: "failed" | "bundle_ready"; failure?: { stage: string; reason: string } };
}

const CASES: readonly KillCase[] = [
  { point: "after_admitted", between: "the record `admitted` and the run directory",
    atKill: { state: "admitted", attachSent: false, supervisors: 0, attaches: 0, sessions: 0, proofs: 0, runDir: false, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "not_started" } } },
  { point: "after_attach_sent", between: "`attach_sent` and the attach request",
    atKill: { state: "admitted", attachSent: true, supervisors: 1, attaches: 0, sessions: 0, proofs: 0, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "session_interrupted" } } },
  { point: "during_session", between: "the open gate and the session's end (the binary is running)", control: { session: { holdMs: 120_000 } },
    atKill: { state: "attached", attachSent: true, supervisors: 1, attaches: 1, sessions: 1, proofs: 0, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "session_interrupted" } } },
  { point: "after_session_done", between: "`session_done` and the prover's start",
    atKill: { state: "session_done", attachSent: true, supervisors: 1, attaches: 1, sessions: 1, proofs: 0, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "prove_interrupted" } } },
  { point: "after_prover_started", between: "the prover's durable identity and the directory's rename to the prover's token", innerToken: 0,
    atKill: { state: "proving", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 0, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "prove_interrupted" } } },
  { point: "before_prover_gate", between: "the directory's rename to the prover's token and the prover's gate", innerToken: 1,
    atKill: { state: "proving", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 0, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "prove_interrupted" } } },
  { point: "during_proof", between: "the prover's open gate and its end (the prover is running)", control: { prove: { sleepMs: 120_000 } },
    atKill: { state: "proving", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 1, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "restart", reason: "prove_interrupted" } } },
  { point: "after_bundle_rename", between: "the bundle's rename and `bundle_ready`",
    atKill: { state: "proving", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 1, runDir: true, bundleFile: true, cleanup: "pending" },
    after: { state: "bundle_ready" } },
  { point: "after_bundle_ready", between: "`bundle_ready` and the run directory's removal",
    atKill: { state: "bundle_ready", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 1, runDir: true, bundleFile: true, cleanup: "pending" },
    after: { state: "bundle_ready" } },
  { point: "after_failed", between: "a `failed` record and the run directory's removal", control: { prove: { exit: 1 } },
    atKill: { state: "failed", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 1, runDir: true, bundleFile: false, cleanup: "pending" },
    after: { state: "failed", failure: { stage: "prove", reason: "prove_failed" } } },
  { point: "after_removal", between: "the run directory's removal and `cleanup: \"done\"`",
    atKill: { state: "bundle_ready", attachSent: true, supervisors: 2, attaches: 1, sessions: 1, proofs: 1, runDir: false, bundleFile: true, cleanup: "pending" },
    after: { state: "bundle_ready" } },
];

/** Runs one call up to the kill point, checks what is durable there, and SIGKILLs the service. */
async function runToKill(world: World, kill: KillCase): Promise<{ input: ExecuteCallInput; atKill: ExecutionRecord }> {
  if (kill.control !== undefined) world.standIn.control(kill.control);
  const paused = kill.point !== "during_session" && kill.point !== "during_proof";
  const daemon = launch(world.env(paused ? { pauseAt: kill.point as PausePoint, pauseDir: world.pauseDir } : {}));
  const ready = await daemon.ready;
  expect(ready.report).toEqual({ enabled: true, reasons: [] });
  const reserved = (await daemon.request("reserve", { input: { taskId: world.taskId, taskSecret: secretOf(world.taskId), seq: 1 } })) as { ok: boolean; reservationId: string };
  expect(reserved).toMatchObject({ ok: true });
  const nowMs = Date.now();
  const input = await handOver({
    keys, taskId: world.taskId, seq: 1, reservationId: reserved.reservationId, nowMs, grantOrigin: witness.origin, header: world.credentialMarker,
    grantOverride: { expiresAtMs: nowMs + 115_000 }, deadlines: { credentialExpiresAt: nowMs + 115_000, sessionBy: nowMs + 170_000 },
  });
  witness.register(input.grant.paymentId, { grantee: keys.worker.address, grantSha256: grantSha256(grantTextOf(input.grant, witness.origin)) });
  // The answer may never come (the process blocks at its pause point): the condition below is what is waited for.
  void daemon.request("execute", { input });
  if (paused) await waitFor(() => existsSync(path.join(world.pauseDir, `${kill.point}.paused`)), `the pause point ${kill.point}`, 60_000);
  else if (kill.point === "during_session") await waitFor(() => world.standIn.starts("executor-session").length === 1 && attachesOf(input) === 1 && recordOf(world).gateOpenedAtMs !== undefined, "the session's binary", 60_000);
  else await waitFor(() => world.standIn.starts("executor-prove").length === 1 && recordOf(world).state === "proving", "the prover", 60_000);

  // What is durable at this point — the kill really is between the two named steps.
  const atKill = recordOf(world);
  expect({
    state: atKill.state, attachSent: atKill.attachSentAtMs !== undefined, supervisors: atKill.supervisors.length, attaches: attachesOf(input), sessions: world.standIn.starts("executor-session").length,
    proofs: world.standIn.starts("executor-prove").length, runDir: existsSync(path.join(runDir, atKill.runToken)), bundleFile: existsSync(path.join(world.execDir, `${world.taskId}-1.bundle`)), cleanup: atKill.cleanup,
  }).toEqual(kill.atKill);
  if (kill.innerToken !== undefined) {
    // Which side of the rename the kill is on; and the session's whole plaintext is there, `oracle.json` included.
    expect(readdirSync(path.join(runDir, atKill.runToken))).toEqual([`t-${atKill.supervisors[kill.innerToken]!.token}`]);
    expect(plaintextLeft([runDir], world.markers).named.map((file) => path.basename(file)).sort()).toEqual(["oracle.json", "order_final.json", "secret.json", "session.json"]);
  }
  if (kill.atKill.runDir) {
    // The residue is really there, and the search really finds it: the order (the payment header) at least.
    const left = plaintextLeft([runDir], world.markers);
    expect(left.named.some((file) => file.endsWith("order_final.json"))).toBe(true);
    expect(left.marked.length).toBeGreaterThan(0);
    expect(statSync(path.join(runDir, atKill.runToken)).mode & 0o777).toBe(0o700);
  }
  if (kill.point === "during_session" || kill.point === "during_proof") expect(await tokensAlive(atKill)).toBeGreaterThan(0);
  await daemon.kill();
  daemons.splice(daemons.indexOf(daemon), 1);
  expect((await daemon.exited).signal).toBe("SIGKILL");
  // Nothing the service wrote to its output carries the credential or the payload.
  for (const marker of world.markers) expect(daemon.stdout()).not.toContain(marker);
  return { input, atKill };
}

/** Everything that must hold after ANY restart, whatever the switch says. */
async function expectRecovered(world: World, kill: KillCase, input: ExecuteCallInput, atKill: ExecutionRecord, restarted: Daemon): Promise<void> {
  const record = recordOf(world);
  expect(record.state).toBe(kill.after.state);
  expect(record.cleanup).toBe("done");
  if (kill.after.failure !== undefined) expect(record.failure).toEqual(kill.after.failure);
  expect(record.statement?.signer).toBe(keys.worker.address);
  // Never run again: no second attach, no second session, and NO PROOF STARTED AFTER THE RESTART.
  expect(attachesOf(input)).toBe(kill.atKill.attaches);
  expect(world.standIn.starts("executor-session")).toHaveLength(kill.atKill.sessions);
  expect(world.standIn.starts("executor-prove")).toHaveLength(kill.atKill.proofs);
  // No process of the dead instance.
  expect(await tokensAlive(atKill)).toBe(0);
  for (const identity of atKill.supervisors) expect(alive(identity.pgid)).toBe(false);
  // The run root is empty; no order file and no session plaintext anywhere under the worker's directories.
  expect(readdirSync(runDir)).toEqual([]);
  expect(plaintextLeft([runDir, world.execDir], world.markers)).toEqual({ named: [], marked: [] });
  // Only the record (with its statement) and, for a completed proof, the bundle are retained.
  const expected = [`${world.taskId}-1.json`, ...(kill.after.state === "bundle_ready" ? [`${world.taskId}-1.bundle`] : [])].sort();
  expect(retained(world).filter((name) => name.startsWith(`${world.taskId}-`))).toEqual(expected);
  expect(retained(world).filter((name) => name.includes(".tmp"))).toEqual([]);
  // The retained result is answered, and the identical hand-over replayed launches nothing.
  const state = (await stateOf(restarted, world)) as { ok: boolean; state: string; bundle?: { sha256: string }; statement?: { text: string }; failure?: unknown };
  expect(state).toMatchObject({ ok: true, state: kill.after.state });
  if (kill.after.state === "bundle_ready") expect(state.statement?.text).toContain(state.bundle!.sha256);
  else expect(state.statement?.text).toContain(`reason: ${kill.after.failure!.stage}:${kill.after.failure!.reason}`);
  expect(await restarted.request("execute", { input })).toMatchObject({ ok: true, state: kill.after.state });
  expect(world.standIn.starts("executor-session")).toHaveLength(kill.atKill.sessions);
  expect(world.standIn.starts("executor-prove")).toHaveLength(kill.atKill.proofs);
  expect(attachesOf(input)).toBe(kill.atKill.attaches);
  // The restarted service's output: its answers carry digests, states and the bundle — never the order or the response.
  for (const marker of world.markers) expect(restarted.stdout()).not.toContain(marker);
}

describe(`WET-9: the worker service SIGKILLed at each state of design 7.4, ${ROOT_LABEL}`, () => {
  describe.each(CASES)("killed between $between [$point]", (kill) => {
    it("restart with the executor ON: the table's outcome, the residue cleaned, readiness reached — a new reservation is granted", async () => {
      const world = newWorld();
      const { input, atKill } = await runToKill(world, kill);
      const restarted = launch(world.env());
      const ready = await restarted.ready;
      expect(ready.report).toEqual({ enabled: true, reasons: [] });
      await expectRecovered(world, kill, input, atKill, restarted);
      world.setView("k-next");
      expect(await restarted.request("reserve", { input: { taskId: "k-next", taskSecret: secretOf("k-next"), seq: 1 } })).toMatchObject({ ok: true });
    }, 120_000);

    it("restart with WORKER_EXECUTOR=0 (the hard switch during an execution): the residue is cleaned all the same, the executor stays off", async () => {
      const world = newWorld();
      const { input, atKill } = await runToKill(world, kill);
      const restarted = launch(world.env({ on: false }));
      const ready = await restarted.ready;
      // Off for the switch's reason only: nothing is left unconfirmed, outstanding or in the run root.
      expect(ready.report).toEqual({ enabled: false, reasons: ["executor_switched_off"] });
      await expectRecovered(world, kill, input, atKill, restarted);
      world.setView("k-next");
      expect(await restarted.request("reserve", { input: { taskId: "k-next", taskSecret: secretOf("k-next"), seq: 1 } })).toEqual({ ok: false, reason: "executor_off" });
    }, 120_000);
  });
});

describe(`WET-9: what cannot be confirmed is never deleted, and the operator command resolves it — ${ROOT_LABEL}`, () => {
  /** The environment of `main.ts` for one world: the service's own variable names (no forbidden name among them). */
  function serviceEnv(world: World): Record<string, string> {
    const data = path.join(path.dirname(world.execDir), "data");
    const keyFile = path.join(path.dirname(world.execDir), "identity.json");
    if (!existsSync(keyFile)) writeFileSync(keyFile, JSON.stringify({ private_key: workerKey }), { mode: 0o600 });
    return {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? "/", NODE_ENV: "test",
      WORKER_DATA_DIR: data, WORKER_SIGNER_KEY_FILE: keyFile, WORKER_ENDPOINT: "https://worker.example.org/mcp", WORKER_ENS_NAMES: "worker.example.eth", WORKER_BRAIN: "scripted",
      WORKER_EXECUTOR: "1", WORKER_EXECUTION_DIR: world.execDir, WORKER_RUN_DIR: runDir, WORKER_WITNESS_ORIGINS: witness.origin, SUBETHA_ZKTLS_DELIVERY_BIN: world.standIn.file,
      SUBETHA_ZKTLS_SRS_DAT: world.standIn.controlFile, WORKER_DELIVERY_SHA256: world.standIn.sha256, ...(STORAGE === "capped" ? {} : { WORKER_EXECUTOR_STORAGE: "unbounded-local" }),
    };
  }
  /**
   * `main.ts executor-resolve [key]`, as the operator runs it. `preload`: a module imported first (after tsx), in the
   * command's own process — the fault-injection seam for a store write that fails after part of a resolution is done.
   */
  function resolveCommand(world: World, key?: string, preload?: string): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, ["--import", "tsx", ...(preload === undefined ? [] : ["--import", preload]), MAIN, "executor-resolve", ...(key === undefined ? [] : [key])], { cwd: REPO, env: serviceEnv(world), encoding: "utf8", timeout: 60_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }
  /** The command's exact lines for exit 1 `unconfirmed` (runbook, "Quarantine and executor-resolve", the exit table). */
  const unconfirmedLines = (key: string): string[] => [
    `executor-resolve: ${key}: unconfirmed — the completion of this obligation could not be confirmed (for example: a recorded process group could not be confirmed gone, the entry could not be removed or its removal synced, a store write or the slot release failed, or the store could not be read)`,
    `executor-resolve: ${key}: cleanup or record resolution may already have occurred, and this command's startup reconciliation may have changed other obligations; do not assume the key remains outstanding: the next start's report shows what is`,
  ];
  /** The command's exact line for exit 4 `unknown`. */
  const unknownLine = (key: string): string =>
    `executor-resolve: ${key}: unknown — no outstanding cleanup has this key; this resolution did nothing for it, but this command's startup reconciliation and collection may have changed obligations`;
  /** A line claiming that nothing was changed or deleted — never true of exit 1 or 4 as a whole. */
  const NOTHING_CHANGED = /nothing (was|has been|is) (changed|deleted)|nothing changed|changes nothing|no change/i;
  const commandLines = (stdout: string): string[] => stdout.split("\n").filter((line) => line.startsWith("executor-resolve: "));
  /** A preload that replaces `ExecutionStore.prototype[method]` in the command's process with `body`. */
  const patchStore = (method: string, body: string): string =>
    `data:text/javascript,${encodeURIComponent(
      `import { ExecutionStore } from ${JSON.stringify(pathToFileURL(path.join(REPO, "agents", "worker-service", "src", "execution-store.ts")).href)};\n` +
        `const original = ExecutionStore.prototype.${method};\n` +
        `ExecutionStore.prototype.${method} = function (...args) { ${body} };\n`,
    )}`;
  /** Every later `resolveQuarantine` in the command's process throws, as a failed store write does. */
  const FAIL_RESOLVE_QUARANTINE = patchStore("resolveQuarantine", `throw new Error("injected store write failure");`);
  /** `readQuarantine` of the key `t-readfail-1` throws, as an unreadable store does; any other key reads as usual. */
  const FAIL_READ_QUARANTINE = patchStore("readQuarantine", `if (args[0] === "t-readfail-1") throw new Error("injected store read failure"); return original.apply(this, args);`);
  /** The exact line printed before an execution key's resolution. */
  const recheckLine = (key: string): string =>
    `executor-resolve: ${key}: the recorded process groups are checked again; nothing of this obligation is removed unless every one is confirmed gone.`;
  const stop = async (daemon: Daemon): Promise<void> => {
    await daemon.kill();
    daemons.splice(daemons.indexOf(daemon), 1);
  };

  it("the supervisor AND the service die while the binary runs: the surviving binary carries the supervisor's token in its own arguments, so the restart's recovery kills it, cleans up and reaches readiness", async () => {
    const world = newWorld();
    // The binary finishes its stream and then keeps running for two minutes: it depends on no connection any more,
    // so nothing but a signal ends it.
    world.standIn.control({ session: { sleepMs: 120_000 } });
    const service = launch(world.env());
    await service.ready;
    const { input } = await admit(service, world);
    await waitFor(() => witness.seen().some((entry) => entry.paymentId === input.grant.paymentId && entry.transcript.includes("HELLO")), "the session's stream", 60_000);
    const atKill = recordOf(world);
    const supervisor = atKill.supervisors[0]!;
    const binary = (await listProcesses()).find((entry) => entry.pgid === supervisor.pgid && entry.pid !== supervisor.pgid && entry.command.includes(supervisor.token));
    expect(binary).toBeDefined();
    // The service is frozen (it can react to nothing), its supervisor is killed, then the service itself: nobody is
    // left to stop the binary, which goes on running in the dead supervisor's group.
    service.child.kill("SIGSTOP");
    process.kill(supervisor.pgid, "SIGKILL");
    // (Its frozen parent cannot reap it, so it lingers as a zombie: the process listing, which leaves zombies out, is asked.)
    await waitFor(async () => !(await listProcesses()).some((entry) => entry.pid === supervisor.pgid), "the supervisor's end");
    await stop(service);
    // With the service gone too, the binary's forwarder is closed — and the binary is still there.
    await waitFor(async () => !(await listProcesses()).some((entry) => entry.pid === service.child.pid), "the service's end");
    expect((await listProcesses()).some((entry) => entry.pid === binary!.pid && entry.command.includes(supervisor.token))).toBe(true);
    expect(plaintextLeft([runDir], world.markers).named.length).toBeGreaterThan(0);

    const restarted = launch(world.env());
    expect((await restarted.ready).report).toEqual({ enabled: true, reasons: [] });
    expect(alive(binary!.pid)).toBe(false);
    expect(recordOf(world)).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" }, cleanup: "done" });
    expect(readdirSync(runDir)).toEqual([]);
    expect(plaintextLeft([runDir, world.execDir], world.markers)).toEqual({ named: [], marked: [] });
    expect(world.standIn.starts("executor-session")).toHaveLength(1);
    expect(world.standIn.starts("executor-prove")).toEqual([]);
    expect(attachesOf(input)).toBe(1);
  }, 120_000);

  it("the same during the PROOF: the prover's supervisor and the service die while the prover runs; the surviving prover carries its own supervisor's token (the renamed directory), is killed by the restart's recovery, and no second proof is started", async () => {
    const world = newWorld();
    world.standIn.control({ prove: { sleepMs: 120_000 } });
    const service = launch(world.env());
    await service.ready;
    const { input } = await admit(service, world);
    await waitFor(() => world.standIn.starts("executor-prove").length === 1 && recordOf(world).state === "proving", "the prover", 60_000);
    const atKill = recordOf(world);
    expect(atKill.supervisors).toHaveLength(2);
    const supervisor = atKill.supervisors[1]!;
    const prover = (await listProcesses()).find((entry) => entry.pgid === supervisor.pgid && entry.pid !== supervisor.pgid && entry.command.includes(supervisor.token) && entry.command.includes("executor-prove"));
    expect(prover).toBeDefined();
    service.child.kill("SIGSTOP");
    process.kill(supervisor.pgid, "SIGKILL");
    await waitFor(async () => !(await listProcesses()).some((entry) => entry.pid === supervisor.pgid), "the prover supervisor's end");
    await stop(service);
    await waitFor(async () => !(await listProcesses()).some((entry) => entry.pid === service.child.pid), "the service's end");
    expect((await listProcesses()).some((entry) => entry.pid === prover!.pid && entry.command.includes(supervisor.token))).toBe(true);
    expect(plaintextLeft([runDir], world.markers).named.map((file) => path.basename(file)).sort()).toEqual(["oracle.json", "order_final.json", "secret.json", "session.json"]);

    const restarted = launch(world.env());
    expect((await restarted.ready).report).toEqual({ enabled: true, reasons: [] });
    expect(alive(prover!.pid)).toBe(false);
    expect(recordOf(world)).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "prove_interrupted" }, cleanup: "done" });
    expect(readdirSync(runDir)).toEqual([]);
    expect(plaintextLeft([runDir, world.execDir], world.markers)).toEqual({ named: [], marked: [] });
    expect(world.standIn.starts("executor-session")).toHaveLength(1);
    expect(world.standIn.starts("executor-prove")).toHaveLength(1);
    expect(attachesOf(input)).toBe(1);
  }, 120_000);

  it("an AMBIGUOUS identity after a kill: cleanup unconfirmed, nothing signalled or deleted, executor_off, the result still answered; `executor-resolve` changes nothing while the doubt lasts, refuses while the service runs, and completes cleanup once the process is really gone", async () => {
    const world = newWorld();
    const kill = CASES.find((entry) => entry.point === "after_bundle_ready")!;
    const { atKill } = await runToKill(world, kill);
    // A process in ANOTHER group carries the session supervisor's token: whose it is cannot be told.
    const stranger = await spawnSleeper([atKill.supervisors[0]!.token]);
    sleepers.push(stranger);
    const key = `${world.taskId}-1`;

    let service = launch(world.env());
    const report = (await service.ready).report;
    expect(report.enabled).toBe(false);
    expect(report.reasons).toContain("cleanup_unconfirmed");
    expect(recordOf(world)).toMatchObject({ state: "bundle_ready", cleanup: "unconfirmed" });
    // Nothing was signalled and nothing deleted: the directory, its plaintext and the recorded identities are all there.
    expect(alive(stranger.pid)).toBe(true);
    expect(statSync(path.join(runDir, atKill.runToken)).mode & 0o777).toBe(0o700);
    expect(plaintextLeft([runDir], world.markers).named.map((file) => path.basename(file)).sort()).toEqual(["oracle.json", "order_final.json", "secret.json", "session.json"]);
    expect(recordOf(world).supervisors).toEqual(atKill.supervisors);
    // The retained result is still returned; new work is refused.
    expect(await stateOf(service, world)).toMatchObject({ ok: true, state: "bundle_ready", bundle: { sha256: expect.any(String) } });
    world.setView("k-other");
    expect(await service.request("reserve", { input: { taskId: "k-other", taskSecret: secretOf("k-other"), seq: 1 } })).toEqual({ ok: false, reason: "executor_off" });

    // The operator command refuses while the service runs: the store admits one process.
    const whileRunning = resolveCommand(world, key);
    expect(whileRunning.status).toBe(3);
    expect(whileRunning.stderr).toContain("stop the worker service first");
    await stop(service);

    // With the process still alive: unconfirmed, nothing changed.
    const doubtful = resolveCommand(world, key);
    expect(doubtful.status).toBe(1);
    expect(commandLines(doubtful.stdout).slice(-3)).toEqual([recheckLine(key), ...unconfirmedLines(key)]);
    for (const line of commandLines(doubtful.stdout)) expect(line).not.toMatch(NOTHING_CHANGED);
    expect(alive(stranger.pid)).toBe(true);
    expect(existsSync(path.join(runDir, atKill.runToken))).toBe(true);
    expect(recordOf(world).cleanup).toBe("unconfirmed");
    // Without a key it lists what is outstanding; a wrong key is `unknown`.
    const listing = resolveCommand(world);
    expect(listing.status).toBe(2);
    expect(listing.stdout).toContain(`outstanding: ${key} (execution, cleanup unconfirmed`);
    const wrong = resolveCommand(world, "no-such-9");
    expect(wrong.status).toBe(4);
    expect(commandLines(wrong.stdout)).toContain(unknownLine("no-such-9"));
    expect(commandLines(wrong.stdout)).toContain(`executor-resolve: outstanding: ${key} (execution, cleanup unconfirmed, run-root entry ${JSON.stringify(atKill.runToken)})`);
    for (const line of commandLines(wrong.stdout)) expect(line).not.toMatch(NOTHING_CHANGED);
    expect(existsSync(path.join(runDir, atKill.runToken))).toBe(true);

    // The process is really gone: the command completes the cleanup.
    await stranger.kill();
    const resolved = resolveCommand(world, key);
    expect(resolved.stdout).toContain(`executor-resolve: ${key}: resolved`);
    expect(resolved.status).toBe(0);
    expect(recordOf(world)).toMatchObject({ state: "bundle_ready", cleanup: "done" });
    expect(readdirSync(runDir)).toEqual([]);
    expect(plaintextLeft([runDir, world.execDir], world.markers)).toEqual({ named: [], marked: [] });
    // Neither the command nor the service printed a marker.
    for (const output of [whileRunning, doubtful, listing, wrong, resolved]) for (const marker of world.markers) expect(output.stdout + output.stderr).not.toContain(marker);

    service = launch(world.env());
    expect((await service.ready).report).toEqual({ enabled: true, reasons: [] });
    expect(await service.request("reserve", { input: { taskId: "k-other", taskSecret: secretOf("k-other"), seq: 1 } })).toMatchObject({ ok: true });
  }, 180_000);

  it("an UNOWNED run-root entry: quarantined at every start, never deleted automatically; `executor-resolve` prints its name and says that it removes it, then does", async () => {
    const world = newWorld();
    mkdirSync(path.join(runDir, "left by someone"));
    writeFileSync(path.join(runDir, "left by someone", "secret.json"), "whatever this is");
    const key = unownedQuarantineKey("left by someone");
    for (let starts = 0; starts < 2; starts += 1) {
      const service = launch(world.env());
      const report = (await service.ready).report;
      expect(report.enabled).toBe(false);
      expect(report.reasons).toContain("cleanup_unconfirmed");
      expect(readFileSync(path.join(runDir, "left by someone", "secret.json"), "utf8")).toBe("whatever this is");
      world.setView(world.taskId);
      expect(await service.request("reserve", { input: { taskId: world.taskId, taskSecret: secretOf(world.taskId), seq: 1 } })).toEqual({ ok: false, reason: "executor_off" });
      await stop(service);
    }
    const resolved = resolveCommand(world, key);
    expect(resolved.status).toBe(0);
    const lines = resolved.stdout.split("\n");
    const named = lines.findIndex((line) => line.includes(`${key} is the run-root entry "left by someone"`));
    const says = lines.findIndex((line) => line.includes("the operator's statement that nothing of that entry is running. The entry is removed now."));
    const done = lines.findIndex((line) => line.includes(`${key}: resolved`));
    expect(named).toBeGreaterThanOrEqual(0);
    expect(says).toBeGreaterThan(named);
    expect(done).toBeGreaterThan(says);
    expect(resolved.stdout).not.toContain("whatever this is");
    expect(readdirSync(runDir)).toEqual([]);
    const service = launch(world.env());
    expect((await service.ready).report).toEqual({ enabled: true, reasons: [] });
  }, 180_000);

  it("`executor-resolve` exit 1 after part of the resolution is done (the unowned entry removed, then the store write that resolves its quarantine fails): the entry IS gone, the exact `unconfirmed` lines are printed and no line claims that nothing was changed; the key is still listed, and a run without the fault resolves it", () => {
    const world = newWorld();
    mkdirSync(path.join(runDir, "half resolved"));
    writeFileSync(path.join(runDir, "half resolved", "note"), "x");
    const key = unownedQuarantineKey("half resolved");
    const failed = resolveCommand(world, key, FAIL_RESOLVE_QUARANTINE);
    expect(failed.stderr).not.toContain("failed to start");
    expect(failed.status).toBe(1);
    // Something WAS changed: the run-root entry is gone, the quarantine record remains.
    expect(readdirSync(runDir)).toEqual([]);
    const lines = commandLines(failed.stdout);
    expect(lines).toContain(`executor-resolve: ${key} is the run-root entry "half resolved". No execution record owns it, so nothing can be checked about it.`);
    expect(lines.slice(-2)).toEqual(unconfirmedLines(key));
    for (const line of lines) expect(line).not.toMatch(NOTHING_CHANGED);
    // The obligation itself is still recorded (the quarantine): a run without the fault closes it.
    const listing = resolveCommand(world);
    expect(listing.status).toBe(2);
    expect(listing.stdout).toContain(`executor-resolve: outstanding: ${key} (quarantine, no record owns it, run-root entry "half resolved")`);
    const resolved = resolveCommand(world, key);
    expect(resolved.status).toBe(0);
    expect(resolved.stdout).toContain(`executor-resolve: ${key}: resolved`);
  }, 180_000);

  it("`executor-resolve` exit 1 when the quarantine record cannot be read: exactly the two `unconfirmed` lines of that path, and no line claims that nothing was changed", () => {
    const world = newWorld();
    const key = "t-readfail-1";
    const failed = resolveCommand(world, key, FAIL_READ_QUARANTINE);
    expect(failed.stderr).not.toContain("failed to start");
    expect(failed.status).toBe(1);
    const lines = commandLines(failed.stdout);
    expect(lines).toEqual([
      `executor-resolve: ${key}: unconfirmed — the quarantine record cannot be read, so the completion of this obligation could not be confirmed`,
      unconfirmedLines(key)[1],
    ]);
    for (const line of lines) expect(line).not.toMatch(NOTHING_CHANGED);
  }, 120_000);

  it("a second instance does not start while the first holds the execution directory", async () => {
    const world = newWorld();
    const first = launch(world.env());
    expect((await first.ready).report).toEqual({ enabled: true, reasons: [] });
    const second = launch(world.env());
    await expect(second.ready).rejects.toThrow(/locked/);
    expect((await second.exited).code).toBe(3);
    // The first is untouched and serves.
    expect(await first.request("health")).toMatchObject({ enabled: true, health: "ready" });
    const { answer } = await admit(first, world);
    expect(answer).toMatchObject({ ok: true });
    expect(await first.request("idle")).toBe("idle");
    expect(recordOf(world)).toMatchObject({ state: "bundle_ready", cleanup: "done" });
    expect(sha256Hex(readFileSync(path.join(world.execDir, `${world.taskId}-1.bundle`)))).toBe(recordOf(world).bundle?.sha256);
  }, 120_000);
});

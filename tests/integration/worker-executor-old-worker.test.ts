/**
 * WE1 — WET-13 with the REAL old worker (specs/worker-executor-tasks.md, WE1; design 12 "Old workers", 13 WET-13; WR3's
 * hand-over: the old worker gives `mode_unavailable` through a throw or a v1 signature).
 *
 * The old worker is the worker service of commit `deac26f` — its whole tree extracted with `git archive` (read-only on
 * the repository; the harness's `oldWorkerBuild`) — run as its own listening process (`agents/worker-service/src/main.ts`
 * of that tree, `WORKER_BRAIN=scripted`) behind a TLS terminator on loopback. It does not know worker-executor mode.
 * The requester is the real hire of this tree (`hireEns`, WR3's factory) against the harness's real witness gateway
 * and the Router and lab doubles. The world runs on the real clock (the worker process reads `Date.now`).
 *
 * Asserted: a hire in this mode ends `mode_unavailable` before anything is quoted, signed, bought, reserved,
 * registered or handed over (counters outside the code under test: the Router double's, the witness listener's, the
 * requester's ledger and call directory); nothing ran in another mode; the same old worker then completes a hire in an
 * existing mode (witness-executor, through the real gateway's witness executor), verified. The same refusal from a
 * worker of THIS tree whose executor is switched off (`WORKER_EXECUTOR=0`).
 *
 * When the old commit is not in the checkout (a shallow clone), the old-worker cases are SKIPPED and must be reported
 * as skipped, never as passed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { hireEns } from "../../agents/requester/src/hire-ens.js";
import { readHire } from "../../agents/requester/src/hire.js";
import { workerExecutorHireDeps } from "../../agents/requester/src/hire-transport.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { ACCESS, API, CREDENTIAL, holdsMarker, INSTRUCTION, NAME, OLD_WORKER_COMMIT, oldWorkerBuild, pause, plaintextViolations, processWorkerSeam, refusingTransport, REPO, RESPONSE, spawnWorkerMain, startWeWorld, useRealClock, writeMandate, type WeWorld, type WorkerProcess } from "./worker-executor-harness.js";

let old: ReturnType<typeof oldWorkerBuild>;
// Extracting a whole tree is slow on a loaded machine: a bound well above it, not a tight one.
beforeAll(() => {
  old = oldWorkerBuild();
}, 180_000);
afterAll(() => old?.cleanup());

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
});

async function realClockWorld(): Promise<WeWorld> {
  const w = await startWeWorld({ worker: false });
  cleanups.push(() => w.close());
  useRealClock(w);
  return w;
}

async function workerOf(w: WeWorld, tree: string, env: Record<string, string> = {}): Promise<WorkerProcess> {
  const worker = await spawnWorkerMain(tree, path.join(w.root, `worker-${path.basename(tree)}-${Date.now()}`), env);
  cleanups.push(() => worker.stop());
  return worker;
}

/** A pin no worker here commits to (the requester's published set in this test). */
const PIN = "de".repeat(32);

/** The hire of worker-executor mode against `worker`, run in this process. */
function hireInThisMode(w: WeWorld, worker: WorkerProcess, home = w.home) {
  const seam = processWorkerSeam(worker);
  const mode = workerExecutorHireDeps({ witness: w.witnessAccess(), signText: (text) => signPersonalWithKey(w.r.fundingKey, text), payerAddress: w.r.payer, deliveryPins: [PIN], now: w.r.now, sleep: (ms) => pause(Math.min(ms, 100)) });
  return hireEns(
    { router: w.r.router, lab: w.r.lab, transport: refusingTransport([]), resolve: seam.resolve, connection: seam.connection, ...mode, now: w.r.now, sleep: (ms) => pause(Math.min(ms, 50)) },
    { home, handoffDir: w.r.handoff, trust: "lab-fixture-ca", requester: w.r.payer, instruction: INSTRUCTION, apis: [API], idleTimeoutMs: 600_000, name: NAME },
  );
}

/** Nothing was quoted, signed, bought, reserved, registered, attached or executed; no call exists. */
function nothingSpent(w: WeWorld, home = w.home): void {
  expect(w.r.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  expect(w.purchased).toEqual([]);
  expect(w.registrations).toEqual([]);
  expect(w.counts).toMatchObject({ register: 0, grant_view: 0, grantee_attach: 0, session_attach: 0, execution: 0, slot: 0 });
  expect(w.verifier.accepts).toBe(0);
  expect(existsSync(path.join(home, "ledger.jsonl")) ? readFileSync(path.join(home, "ledger.jsonl"), "utf8") : "").toBe("");
  expect(existsSync(path.join(home, "calls"))).toBe(false);
}

describe(`WET-13: an old worker (built from ${OLD_WORKER_COMMIT}) and a worker with the executor off`, () => {
  it("the old build is in the checkout (otherwise this and the old-worker cases below are skipped, and reported as skipped)", (context) => {
    if (old === undefined) return context.skip();
    // It is really the old tree: its worker service knows nothing of this mode.
    const service = readFileSync(path.join(old!.dir, "agents/worker-service/src/service.ts"), "utf8");
    expect(service.includes("executor")).toBe(false);
    expect(existsSync(path.join(old!.dir, "agents/worker-service/src/executor.ts"))).toBe(false);
  });

  it("the old worker in a worker-executor hire: mode_unavailable before anything is spent; nothing runs in another mode", async (context) => {
    if (old === undefined) return context.skip();
    const w = await realClockWorld();
    const worker = await workerOf(w, old.dir);
    const result = await hireInThisMode(w, worker);
    expect(result).toMatchObject({ ok: true, ended: "mode_unavailable" });
    // The requester sent the v2 task with the executor member, and no valid v2 acceptance came back.
    const input = readJson(path.join(w.home, "hire-input.json")) as Record<string, unknown>;
    expect(input["executor"]).toEqual({ mode: "worker-executor", witnessOrigin: w.origin });
    expect(readHire(w.home)?.acceptance?.valid).not.toBe(true);
    nothingSpent(w);
    // What the old worker did with the input: it did not take the task (its own store holds none; design 12: "a schema
    // error, or a v1 acceptance" — here the input was not accepted, so no signature came back at all), and the
    // requester answered no request of it.
    expect(storedTasks(worker)).toEqual([]);
    expect(readHire(w.home)?.acceptance?.signature).toBe("");
    expect(readHire(w.home)?.seqs ?? []).toEqual([]);
    noPlaintextLeft(w, worker);
  }, 180_000);

  it("the same old worker then completes a hire in an existing mode (witness-executor through the real gateway): verified", async (context) => {
    if (old === undefined) return context.skip();
    const w = await realClockWorld();
    const worker = await workerOf(w, old.dir);
    const refused = await hireInThisMode(w, worker);
    expect(refused).toMatchObject({ ok: true, ended: "mode_unavailable" });
    // A new task in another mode, chosen explicitly: a witness-executor hire.
    const home = path.join(w.root, "requester-witness-mode");
    writeMandate(home, "task-2");
    const seam = processWorkerSeam(worker);
    const transport = new WitnessTransport({ home, witnessOrigin: w.origin, access: ACCESS, signText: (text) => signPersonalWithKey(w.r.fundingKey, text), now: w.r.now, sleep: (ms) => pause(Math.min(ms, 100)), pollMs: 100 });
    const result = await hireEns(
      { router: w.r.router, lab: w.r.lab, transport, resolve: seam.resolve, connection: seam.connection, now: w.r.now, sleep: (ms) => pause(Math.min(ms, 50)) },
      { home, handoffDir: w.r.handoff, trust: "lab-fixture-ca", requester: w.r.payer, instruction: INSTRUCTION, apis: [API], idleTimeoutMs: 600_000, name: NAME },
    );
    expect(result).toMatchObject({ ok: true, ended: "done" });
    // The old worker took exactly this (v1) task.
    expect(storedTasks(worker)).toHaveLength(1);
    expect(readJson(path.join(home, "calls", "1", "verdict.json"))).toMatchObject({ verified: true });
    expect((readJson(path.join(home, "calls", "1", "verdict.json")) as Record<string, unknown>)["attribution"]).toBeUndefined();
    expect(readHire(home)?.acceptance?.valid).toBe(true);
    // Witness-executor: the witness executed; nothing of worker-executor mode happened.
    expect(w.counts.execution).toBeGreaterThanOrEqual(1);
    expect(w.registrations).toEqual([]);
    expect(w.counts.grantee_attach).toBe(0);
    expect(w.r.router.counts).toMatchObject({ purchase: 1 });
    // The witness-executor worker is supplied the response (that mode's design): only its task store may keep it.
    noPlaintextLeft(w, worker, { responseAllowedUnder: [path.join(worker.dataDir, "tasks")] });
  }, 180_000);

  it("a worker of this tree with WORKER_EXECUTOR=0: the same mode_unavailable before anything is spent", async () => {
    const w = await realClockWorld();
    const worker = await workerOf(w, REPO, { WORKER_EXECUTOR: "0" });
    expect(worker.output()).not.toContain("worker executor:");
    const result = await hireInThisMode(w, worker);
    expect(result).toMatchObject({ ok: true, ended: "mode_unavailable" });
    expect(readHire(w.home)?.acceptance?.valid).not.toBe(true);
    expect(readHire(w.home)?.acceptance?.signature).toBe("");
    expect(storedTasks(worker)).toEqual([]);
    nothingSpent(w);
    noPlaintextLeft(w, worker);
  }, 180_000);
});

/** The plaintext of the witness's own executor (its fake binary's marker), in the witness-executor case. */
const WITNESS_EXECUTOR_MARKER = "WITNESS-EXECUTOR-MARKER";

/**
 * Plaintext after a case: the world's whole root (the requester, the witness, the worker process's data directory, home
 * and key file), the fixtures excluded by exact path; the worker process's captured output; and the worker's working
 * tree — what it wrote into the extracted old tree (dependencies excluded), which must be nothing. `responseAllowedUnder`:
 * a worker of the witness-executor mode is supplied the response by design (its task store keeps the supplied text).
 */
function noPlaintextLeft(w: WeWorld, worker: WorkerProcess, options: { readonly responseAllowedUnder?: readonly string[] } = {}): void {
  expect(plaintextViolations(w, { markers: [WITNESS_EXECUTOR_MARKER], ...(options.responseAllowedUnder === undefined ? {} : { responseAllowedUnder: options.responseAllowedUnder }) })).toEqual([]);
  expect(holdsMarker(worker.output(), [CREDENTIAL, RESPONSE, WITNESS_EXECUTOR_MARKER])).toBe(false);
  expect(w.logs.filter((line) => holdsMarker(line, [CREDENTIAL, RESPONSE, WITNESS_EXECUTOR_MARKER]))).toEqual([]);
  if (old !== undefined) expect(old.changedFiles()).toEqual([]);
}

/** The task files a worker process's own store holds (`<data>/tasks/*.json`, in both trees). */
function storedTasks(worker: WorkerProcess): string[] {
  const dir = path.join(worker.dataDir, "tasks");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

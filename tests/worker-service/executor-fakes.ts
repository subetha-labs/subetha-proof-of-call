/**
 * WK2: doubles for the worker-side executor (specs/worker-executor-tasks.md 4A "WK2 ↔ WK3") and the reusable runner
 * contract suite `runnerContract(makeRunner)`.
 *
 * THE FAKE RUNNER'S BEHAVIOURS — FROZEN for WK3 (whose real runner must pass part 1 of the suite) and WE1:
 *
 *  - It owns a REAL run root directory (`runDir`), and nothing else on disk. It never touches the execution store.
 *  - Process groups are simulated: an identity `{ pgid, token, bootId: "fake-boot", startedAtMs }` is alive until it
 *    is ended. `liveGroup()` / `goneGroup()` make one alive / already gone; `endGroup()` ends one.
 *  - `run(call, on)`, steps in this order, each `on(update)` AWAITED before the action it guards (an `on` that rejects
 *    ends the call `failed{storage: record_write_failed}` and no further guarded action is taken):
 *      past `deadlineAtMs` already → `failed{timeout: execution_max}`, nothing created;
 *      make `<runDir>/<runToken>/` (0700) with `order.json` (0600, the final order's bytes)      action "run_dir";
 *      start the session group                                                                  action "supervisor";
 *      on(supervisor_started) → on(attach_sent) → the attach request                             action "attach_request";
 *      a scripted attach failure ends here (`failed{attach: <reason>}`);
 *      on(attached) → on(gate_opened) → the gate opens                                          action "gate_open";
 *      writes `executor/private/secret.json` ({ payload_hex: hex of the response }), `executor/private/oracle.json`,
 *      `executor/session.json`; a scripted session failure ends here (`failed{session: <reason>}`);
 *      on(session_done); the session group ends (unless held); the prover group starts            action "prover";
 *      on(prover_started) → the prover's gate opens                                              action "prover_gate_open";
 *      a scripted proof failure ends here (`failed{prove: <reason>}`); else `executor/bundle.bin` is written and the
 *      result is `{ outcome: "bundle", bundle, responseText: suppliedTextOf(response), responseSha256: sha256(response) }`;
 *      the groups end — unless `holdRunGroups()` was called, then they stay alive until `releaseRunGroups()`.
 *    The default script is a bundle of `DEFAULT_BUNDLE` with `DEFAULT_RESPONSE`; `nextRun(script)` sets the next one.
 *  - `cleanup(record)`: any recorded identity alive → "unconfirmed", nothing removed; else the run directory is removed
 *    (action "removed") → "done".
 *  - `recover(input)`: an `execution` record or an `execution`-origin quarantine → every recorded identity gone (none
 *    recorded counts as gone) → the named run directory removed if present → `cleaned`; otherwise `unconfirmed`.
 *    `unexpected_entry` and an `unowned` quarantine → ALWAYS `unconfirmed`, nothing removed.
 *  - `resolveByOperator(input)`: `execution` origin → the same containment check as `recover`; `unowned` → the named
 *    entry removed → `cleaned` (`unconfirmed` if it cannot be removed).
 *  - `listRunRoot()`: the real listing of `runDir` (`undefined` when it cannot be listed).
 *  - `binarySha256()`: `deliverySha256` (or what `setBinarySha256` set); `runs()` counts `run` calls (binary starts).
 *
 * The INVALID fake (`invalidRunner`) differs in one way only: automatic `recover` answers `cleaned` for an
 * `unexpected_entry` and for an `unowned` quarantine (and deletes nothing) — what no conforming runner may do.
 *
 * Throwaway keys only; the clock is injected; barriers, not sleeps.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import {
  GRANT_VERSION,
  grantText,
  type ExecuteCallInput,
  type ExecutionGrant,
  type TaskBodyV2,
} from "../../packages/protocol/src/execution-grant.js";
import { finalOrderBytes, FRAMING_GET_PUBLIC, sha256Hex, suppliedTextOf } from "../../packages/protocol/src/witness.js";
import { ExecutionStore, unownedQuarantineKey, type ExecutionRecord, type ExecutorBounds, type QuarantineRecord, type SupervisorIdentityRef } from "../../agents/worker-service/src/execution-store.js";
import { listRunRoot } from "../../agents/worker-service/src/storage-check.js";
import { executorBoundsV1, WorkerExecutor, type CallRunner, type ExecutorConfig, type RecoveryInput, type RecoveryOutput, type RunResult, type RunUpdate, type StoredTaskView } from "../../agents/worker-service/src/executor.js";

// ---------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------

export const WITNESS_ORIGIN = "https://witness.example.org";
export const T0 = 1_800_000_000_000;
export const TASK_WALL_MS = 3_600_000;
export const DELIVERY_SHA256 = sha256Hex("the pinned delivery binary");
export const DEFAULT_RESPONSE = Buffer.from('{"price":"3120.55"}', "utf8");
export const DEFAULT_BUNDLE = Buffer.from("fake-bundle-bytes-".repeat(64), "utf8");
/** The pid of a process that has exited: what a killed instance's lock names. */
export const DEAD_PID = spawnSync(process.execPath, ["-e", "0"]).pid;

export interface Keys {
  readonly worker: IdentitySigner;
  readonly requester: PrivateKeyAccount;
}
/** Fresh throwaway keys. */
export function makeKeys(): Keys {
  return { worker: signerFromPrivateKey(generatePrivateKey()), requester: privateKeyToAccount(generatePrivateKey()) };
}

export interface ApiSpec {
  readonly id: string;
  readonly host: string;
  readonly path: string;
}
export const ETH_API: ApiSpec = { id: "eth-price", host: "api.example.com", path: "/v1/eth" };
export const BTC_API: ApiSpec = { id: "btc-price", host: "api.example.com", path: "/v1/btc" };

export function taskBodyV2(taskId: string, apis: readonly ApiSpec[] = [ETH_API], maxCalls = 2): TaskBodyV2 {
  return {
    version: "subetha-task-body-v2",
    taskId,
    instruction: "Report the price.",
    apis: apis.map((api) => ({ id: api.id, description: `${api.id} API`, target: { scheme: "https", host: api.host, port: 443, path: api.path, method: "GET" } })),
    maxCalls,
  };
}

export const secretOf = (taskId: string): string => sha256Hex(`secret-${taskId}`);
export const orderIdOf = (n: number): string => `${"0".repeat(32)}${sha256Hex(`order-${n}`).slice(0, 32)}`;

/** Canonical final-order bytes for a target, with a payment header value that can carry a marker. */
export function finalOrderFor(target: { host: string; path: string }, options: { orderId?: string; header?: string } = {}): Buffer {
  return finalOrderBytes({
    order_id: options.orderId ?? orderIdOf(1),
    payer_pk: { x: "1".repeat(64), y: "2".repeat(64) },
    curve: "grumpkin",
    target: { host: target.host, port: 443, path: target.path },
    request: {
      framing: FRAMING_GET_PUBLIC,
      method: "GET",
      content_type: "",
      body_len: 0,
      body_commitment_hex: "",
      executor_header: "",
      max_executor_value_len: 0,
      payment_header: { name: "PAYMENT-SIGNATURE", value: options.header ?? "credential-for-one-call" },
    },
  });
}

export async function signedGrant(requester: PrivateKeyAccount, fields: Omit<ExecutionGrant, "version" | "payerSignature">, witnessOrigin = WITNESS_ORIGIN): Promise<ExecutionGrant> {
  const text = grantText({ witnessOrigin, ...fields });
  return { version: GRANT_VERSION, ...fields, payerSignature: await requester.signMessage({ message: text }) };
}

/** A valid hand-over for (task, seq) under a reservation, with every part overridable. */
export async function handOver(options: {
  keys: Keys;
  taskId: string;
  seq: number;
  reservationId: string;
  nowMs: number;
  api?: ApiSpec;
  order?: Buffer;
  orderId?: string;
  header?: string;
  grantOverride?: Partial<Omit<ExecutionGrant, "version" | "payerSignature">>;
  grantSigner?: PrivateKeyAccount;
  grantOrigin?: string;
  target?: { host: string; path: string };
  deadlines?: { credentialExpiresAt: number; sessionBy: number };
  paymentId?: string;
}): Promise<ExecuteCallInput> {
  const api = options.api ?? ETH_API;
  const orderId = options.orderId ?? orderIdOf(options.seq);
  const order = options.order ?? finalOrderFor(api, { orderId, ...(options.header === undefined ? {} : { header: options.header }) });
  const grant = await signedGrant(
    options.grantSigner ?? options.keys.requester,
    {
      paymentId: options.paymentId ?? `pay-${options.taskId}-${options.seq}`,
      orderId,
      intentSha256: sha256Hex(`intent-${options.taskId}-${options.seq}`),
      finalOrderSha256: sha256Hex(order),
      grantee: options.keys.worker.address,
      nonce: sha256Hex(`nonce-${options.taskId}-${options.seq}`).slice(0, 32),
      expiresAtMs: options.nowMs + 60_000,
      ...options.grantOverride,
    },
    options.grantOrigin ?? WITNESS_ORIGIN,
  );
  const target = options.target ?? api;
  return {
    taskId: options.taskId,
    taskSecret: secretOf(options.taskId),
    seq: options.seq,
    reservationId: options.reservationId,
    grant,
    finalOrderB64: order.toString("base64"),
    target: { host: target.host, port: 443, path: target.path, method: "GET" },
    deadlines: options.deadlines ?? { credentialExpiresAt: options.nowMs + 60_000, sessionBy: options.nowMs + 170_000 },
  };
}

/** The executor's view of a worker-executor task. */
export function viewOf(options: { taskId: string; requester: string; task?: TaskBodyV2; seq?: number; apiId?: string; live?: boolean; deadlineAtMs?: number; witnessOrigin?: string; deliverySha256?: string }): StoredTaskView {
  const task = options.task ?? taskBodyV2(options.taskId);
  return {
    taskId: options.taskId,
    taskSecretSha256: sha256Hex(secretOf(options.taskId)),
    deadlineAtMs: options.deadlineAtMs ?? T0 + TASK_WALL_MS,
    live: options.live ?? true,
    requester: options.requester,
    executor: { witnessOrigin: options.witnessOrigin ?? WITNESS_ORIGIN, acceptanceSha256: sha256Hex(`acceptance-${options.taskId}`), task, deliverySha256: options.deliverySha256 ?? DELIVERY_SHA256 },
    ...(options.seq === undefined ? {} : { currentRequest: { seq: options.seq, apiId: options.apiId ?? task.apis[0]!.id } }),
  };
}

/** A promise with its resolver outside: an explicit barrier. */
export interface Barrier<T = void> {
  readonly promise: Promise<T>;
  open(value: T): void;
}
export function barrier<T = void>(): Barrier<T> {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

// ---------------------------------------------------------------------------------------------------------------
// The harness every runner under test provides, and the fake
// ---------------------------------------------------------------------------------------------------------------

export type RunScript = { kind: "bundle"; bundle: Buffer; response: Buffer } | { kind: "failed"; stage: "attach" | "session" | "prove"; reason: string };

/** What the contract suite needs from a runner under test (the fake here; WK3's real runner with its doubles). */
export interface RunnerHarness {
  readonly runner: CallRunner;
  /** The run root the runner owns. */
  readonly runDir: string;
  /** What `runner.binarySha256()` answers. */
  readonly deliverySha256: string;
  /** The witness origin the runner can attach to. */
  readonly witnessOrigin: string;
  /** An identity whose group is alive until `endGroup`. */
  liveGroup(): Promise<SupervisorIdentityRef>;
  /** An identity whose group is already gone. */
  goneGroup(): Promise<SupervisorIdentityRef>;
  endGroup(identity: SupervisorIdentityRef): Promise<void>;
  /** The runner's own actions so far, in order (see the header). */
  actions(): readonly string[];
  /** The script of the next `run`. */
  nextRun(script: RunScript): void;
  /** The groups of later runs outlive their terminal result until `releaseRunGroups()`. */
  holdRunGroups(): void;
  releaseRunGroups(): Promise<void>;
  /** The `run` argument for a record (grant, order, target, deadlines the runner under test can work with). */
  prepareCall(record: ExecutionRecord, nowMs: number): Promise<Parameters<CallRunner["run"]>[0]>;
  /** The v2 body a worker-executor task accepted for this harness (its first API is the one the brain asks for). */
  acceptedTask(taskId: string): TaskBodyV2;
  /**
   * A VALID hand-over for an admission through `WorkerExecutor.execute`: the grant signed by `keys.requester` for this
   * harness's witness origin and naming `keys.worker`, the canonical order for the accepted target of `apiId`, deadlines
   * the runner under test can meet (a real harness also registers the grant with its witness double here).
   */
  handOver(context: { keys: Keys; taskId: string; seq: number; reservationId: string; nowMs: number; task: TaskBodyV2; apiId: string }): Promise<ExecuteCallInput>;
  close(): Promise<void>;
}
export type MakeRunner = (env: { clock: () => number }) => Promise<RunnerHarness>;

export class FakeRunner implements CallRunner {
  readonly runDir: string;
  readonly log: string[] = [];
  #alive = new Map<number, boolean>();
  #nextPgid = 50_000;
  #script: RunScript | undefined;
  #hold = false;
  #held: SupervisorIdentityRef[] = [];
  #binary: string;
  #runs = 0;
  readonly #clock: () => number;

  constructor(runDir: string, clock: () => number, binarySha256: string = DELIVERY_SHA256) {
    this.runDir = runDir;
    this.#clock = clock;
    this.#binary = binarySha256;
  }

  group(alive: boolean): SupervisorIdentityRef {
    const pgid = this.#nextPgid;
    this.#nextPgid += 1;
    this.#alive.set(pgid, alive);
    return { pgid, token: `group${pgid}`, bootId: "fake-boot", startedAtMs: this.#clock() };
  }
  end(identity: SupervisorIdentityRef): void {
    this.#alive.set(identity.pgid, false);
  }
  isAlive(identity: SupervisorIdentityRef): boolean {
    return this.#alive.get(identity.pgid) === true;
  }
  nextRun(script: RunScript): void {
    this.#script = script;
  }
  hold(): void {
    this.#hold = true;
  }
  releaseHeld(): void {
    this.#hold = false;
    for (const identity of this.#held.splice(0)) this.end(identity);
  }
  setBinarySha256(sha256: string): void {
    this.#binary = sha256;
  }
  runs(): number {
    return this.#runs;
  }

  #finish(identity: SupervisorIdentityRef): void {
    if (this.#hold) this.#held.push(identity);
    else this.end(identity);
  }

  async run(call: Parameters<CallRunner["run"]>[0], on: (update: RunUpdate) => Promise<void>): Promise<RunResult> {
    this.#runs += 1;
    const script = this.#script ?? { kind: "bundle", bundle: DEFAULT_BUNDLE, response: DEFAULT_RESPONSE };
    this.#script = undefined;
    if (this.#clock() >= call.deadlineAtMs) return { outcome: "failed", failure: { stage: "timeout", reason: "execution_max" } };
    const dir = path.join(this.runDir, call.record.runToken);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(path.join(dir, "order.json"), call.finalOrder, { mode: 0o600 });
    this.log.push("run_dir");
    const session = this.group(true);
    this.log.push("supervisor");
    const step = async (update: RunUpdate): Promise<boolean> => {
      try {
        await on(update);
        return true;
      } catch {
        return false;
      }
    };
    const stopped = (identity: SupervisorIdentityRef): RunResult => {
      this.#finish(identity);
      return { outcome: "failed", failure: { stage: "storage", reason: "record_write_failed" } };
    };
    if (!(await step({ at: "supervisor_started", supervisor: session }))) return stopped(session);
    if (!(await step({ at: "attach_sent" }))) return stopped(session);
    this.log.push("attach_request");
    if (script.kind === "failed" && script.stage === "attach") {
      this.#finish(session);
      return { outcome: "failed", failure: { stage: "attach", reason: script.reason } };
    }
    if (!(await step({ at: "attached" }))) return stopped(session);
    if (!(await step({ at: "gate_opened" }))) return stopped(session);
    this.log.push("gate_open");
    const response = script.kind === "bundle" ? script.response : Buffer.from("no response", "utf8");
    mkdirSync(path.join(dir, "executor", "private"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, "executor", "private", "secret.json"), JSON.stringify({ payload_hex: response.toString("hex") }), { mode: 0o600 });
    writeFileSync(path.join(dir, "executor", "private", "oracle.json"), "{}", { mode: 0o600 });
    writeFileSync(path.join(dir, "executor", "session.json"), "{}", { mode: 0o600 });
    if (script.kind === "failed" && script.stage === "session") {
      this.#finish(session);
      return { outcome: "failed", failure: { stage: "session", reason: script.reason } };
    }
    if (!(await step({ at: "session_done" }))) return stopped(session);
    this.#finish(session);
    const prover = this.group(true);
    this.log.push("prover");
    if (!(await step({ at: "prover_started", supervisor: prover }))) return stopped(prover);
    this.log.push("prover_gate_open");
    if (script.kind === "failed") {
      this.#finish(prover);
      return { outcome: "failed", failure: { stage: "prove", reason: script.reason } };
    }
    writeFileSync(path.join(dir, "executor", "bundle.bin"), script.bundle, { mode: 0o600 });
    this.#finish(prover);
    return { outcome: "bundle", bundle: script.bundle, responseText: suppliedTextOf(response), responseSha256: sha256Hex(response) };
  }

  async cleanup(record: ExecutionRecord): Promise<"done" | "unconfirmed"> {
    if (record.supervisors.some((identity) => this.isAlive(identity))) return "unconfirmed";
    this.#remove(record.runToken);
    return "done";
  }

  #remove(name: string): boolean {
    const target = path.join(this.runDir, name);
    if (!existsSync(target)) return true;
    try {
      rmSync(target, { recursive: true, force: true });
      this.log.push(`removed:${name}`);
      return true;
    } catch {
      return false;
    }
  }

  async recover(input: RecoveryInput): Promise<RecoveryOutput> {
    if (input.kind === "unexpected_entry") return { kind: "unconfirmed" };
    if (input.kind === "quarantine" && input.record.origin === "unowned") return { kind: "unconfirmed" };
    const record = input.record;
    if (record.supervisors.some((identity) => this.isAlive(identity))) return { kind: "unconfirmed" };
    if (record.runToken !== undefined && !this.#remove(record.runToken)) return { kind: "unconfirmed" };
    return { kind: "cleaned" };
  }

  async resolveByOperator(input: { record: QuarantineRecord; entryPresent: boolean; operatorConfirmed: true }): Promise<RecoveryOutput> {
    const record = input.record;
    if (record.origin === "execution") return this.recover({ kind: "quarantine", record, entryPresent: input.entryPresent });
    if (record.entryName === undefined || !this.#remove(record.entryName)) return { kind: "unconfirmed" };
    return { kind: "cleaned" };
  }

  listRunRoot(): { name: string; isDirectory: boolean }[] | undefined {
    try {
      return listRunRoot(this.runDir);
    } catch {
      return undefined;
    }
  }

  async binarySha256(): Promise<string> {
    return this.#binary;
  }
}

/** The DELIBERATELY INVALID fake of part 2: automatic recovery answers `cleaned` where it never may (nothing is deleted). */
export function invalidRunner(fake: FakeRunner): CallRunner {
  return {
    run: (call, on) => fake.run(call, on),
    cleanup: (record) => fake.cleanup(record),
    recover: async (input) => (input.kind === "unexpected_entry" || (input.kind === "quarantine" && input.record.origin === "unowned") ? { kind: "cleaned" } : fake.recover(input)),
    resolveByOperator: (input) => fake.resolveByOperator(input),
    listRunRoot: () => fake.listRunRoot(),
    binarySha256: () => fake.binarySha256(),
  };
}

const tempRoots: string[] = [];
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}
export function removeTempDirs(): void {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface FakeHarness extends RunnerHarness {
  readonly fake: FakeRunner;
}

/** The fake's harness. `options` give another witness origin and binary digest (the contract's portability check). */
export const makeFakeRunner = async (env: { clock: () => number }, options: { witnessOrigin?: string; deliverySha256?: string; apis?: readonly ApiSpec[] } = {}): Promise<FakeHarness> => {
  const runDir = path.join(tempDir("poc-exec-run-"), "run");
  mkdirSync(runDir, { mode: 0o700 });
  const witnessOrigin = options.witnessOrigin ?? WITNESS_ORIGIN;
  const deliverySha256 = options.deliverySha256 ?? DELIVERY_SHA256;
  const apis = options.apis ?? [ETH_API, BTC_API];
  const fake = new FakeRunner(runDir, env.clock, deliverySha256);
  return {
    fake,
    runner: fake,
    runDir,
    deliverySha256,
    witnessOrigin,
    acceptedTask: (taskId) => taskBodyV2(taskId, apis),
    handOver: async (context) => {
      const target = context.task.apis.find((api) => api.id === context.apiId)!.target;
      return handOver({ keys: context.keys, taskId: context.taskId, seq: context.seq, reservationId: context.reservationId, nowMs: context.nowMs, api: { id: context.apiId, host: target.host, path: target.path }, grantOrigin: witnessOrigin });
    },
    liveGroup: async () => fake.group(true),
    goneGroup: async () => fake.group(false),
    endGroup: async (identity) => fake.end(identity),
    actions: () => [...fake.log],
    nextRun: (script) => fake.nextRun(script),
    holdRunGroups: () => fake.hold(),
    releaseRunGroups: async () => fake.releaseHeld(),
    prepareCall: async (record, nowMs) => ({
      record,
      grant: { version: GRANT_VERSION, paymentId: record.paymentId, orderId: orderIdOf(record.seq), intentSha256: "1".repeat(64), finalOrderSha256: "2".repeat(64), grantee: `0x${"Ab".repeat(20)}`, nonce: "3".repeat(32), expiresAtMs: nowMs + 60_000, payerSignature: `0x${"1b".repeat(65)}` },
      finalOrder: finalOrderFor(ETH_API),
      target: { scheme: "https", host: ETH_API.host, port: 443, path: ETH_API.path, method: "GET" },
      deadlines: { credentialExpiresAt: nowMs + 60_000, sessionBy: nowMs + 170_000 },
      witnessOrigin,
      deadlineAtMs: record.admittedAtMs + executorBoundsV1().executionMaxMs,
    }),
    close: async () => undefined,
  };
};

// ---------------------------------------------------------------------------------------------------------------
// A bed: a store, an executor over a runner, a clock, the task views, and restarts
// ---------------------------------------------------------------------------------------------------------------

export interface Bed {
  readonly harness: RunnerHarness;
  readonly keys: Keys;
  readonly execDir: string;
  readonly store: ExecutionStore;
  readonly executor: WorkerExecutor;
  readonly runner: CallRunner;
  readonly views: Map<string, StoredTaskView>;
  readonly logs: string[];
  readonly signed: string[];
  readonly report: { enabled: boolean; reasons: string[] };
}

export interface BedOptions {
  readonly on?: boolean;
  readonly pauseFile?: string;
  readonly witnessOrigins?: readonly string[];
  readonly wrap?: (runner: CallRunner) => CallRunner;
  readonly storageOk?: boolean;
  /** Store bounds other than the published ones (to reach a limit in a test). */
  readonly bounds?: Partial<ExecutorBounds>;
  /** Runs on the new store before `startup()` (a fault-injection seam: `store.crashAt`). */
  readonly beforeStartup?: (store: ExecutionStore) => void;
}

export class Clock {
  nowMs = T0;
  readonly now = (): number => this.nowMs;
}

/** Builds (or, with `previous`, rebuilds after a "crash": the old lock names a dead process) an executor and runs its startup. */
export async function makeBed(harness: RunnerHarness, clock: Clock, options: BedOptions = {}, previous?: { keys: Keys; execDir: string; views: Map<string, StoredTaskView>; executor: WorkerExecutor; store: ExecutionStore; logs: string[] }): Promise<Bed> {
  const keys = previous?.keys ?? makeKeys();
  const execDir = previous?.execDir ?? path.join(tempDir("poc-exec-dir-"), "executions");
  const views = previous?.views ?? new Map<string, StoredTaskView>();
  if (previous !== undefined) {
    previous.executor.stop();
    // Gone as after SIGKILL: nothing flushed or released; the lock names a dead process.
    writeFileSync(path.join(previous.execDir, "executor.lock"), JSON.stringify({ pid: DEAD_PID, host: os.hostname(), atMs: clock.nowMs }));
  }
  const store = new ExecutionStore(execDir, { ...executorBoundsV1(), ...options.bounds }, clock.now);
  const runner = options.wrap?.(harness.runner) ?? harness.runner;
  const logs: string[] = previous?.logs ?? [];
  const signed: string[] = [];
  const config: ExecutorConfig = {
    on: options.on ?? true,
    ...(options.pauseFile === undefined ? {} : { pauseFile: options.pauseFile }),
    witnessOrigins: options.witnessOrigins ?? [harness.witnessOrigin],
    deliveryBin: "/opt/delivery/bin/delivery",
    srsDat: "/opt/delivery/srs.dat",
    deliverySha256: harness.deliverySha256,
    runDir: harness.runDir,
    executionDir: execDir,
    storage: "capped",
  };
  const executor = new WorkerExecutor({
    store,
    runner,
    sign: async (text) => {
      signed.push(text);
      return keys.worker.signText(text);
    },
    address: keys.worker.address,
    config,
    now: clock.now,
    taskOf: (taskId) => views.get(taskId),
    storageCheck: () => (options.storageOk === false ? { ok: false, reason: "run_root_not_capped" } : { ok: true, totalBytes: 32 * 1024 * 1024 }),
    log: (line) => logs.push(line),
    collectEveryMs: 0,
  });
  options.beforeStartup?.(store);
  const report = await executor.startup();
  return { harness, keys, execDir, store, executor, runner, views, logs, signed, report };
}

/** The executor's view of a task accepted under this bed's harness (its witness origin, its pin, its accepted body). */
export function bedView(bed: Bed, taskId: string, options: { seq?: number; apiId?: string; task?: TaskBodyV2; live?: boolean; deadlineAtMs?: number } = {}): StoredTaskView {
  const task = options.task ?? bed.harness.acceptedTask(taskId);
  return viewOf({
    taskId, requester: bed.keys.requester.address, task, witnessOrigin: bed.harness.witnessOrigin, deliverySha256: bed.harness.deliverySha256,
    ...(options.seq === undefined ? {} : { seq: options.seq }),
    ...(options.apiId === undefined ? {} : { apiId: options.apiId }),
    ...(options.live === undefined ? {} : { live: options.live }),
    ...(options.deadlineAtMs === undefined ? {} : { deadlineAtMs: options.deadlineAtMs }),
  });
}

export function restart(harness: RunnerHarness, clock: Clock, bed: Bed, options: BedOptions = {}): Promise<Bed> {
  return makeBed(harness, clock, options, bed);
}

/** Registers a live worker-executor task (the harness's accepted body) asking for `seq` and reserves it. */
export function reserveFor(bed: Bed, taskId: string, seq = 1, api?: ApiSpec, task?: TaskBodyV2): { reservationId: string; expiresAtMs: number } {
  const body = task ?? bed.harness.acceptedTask(taskId);
  bed.views.set(taskId, bedView(bed, taskId, { task: body, seq, apiId: api?.id ?? body.apis[0]!.id }));
  const reserved = bed.executor.reserve({ taskId, taskSecret: secretOf(taskId), seq }, bed.views.get(taskId));
  if (!("ok" in reserved) || !reserved.ok) throw new Error(`reserve refused: ${JSON.stringify(reserved)}`);
  return reserved;
}

/** Admits one call through `execute` with the HARNESS's valid hand-over; returns the input. */
export async function admitCall(bed: Bed, clock: Clock, taskId: string, seq = 1, api?: ApiSpec): Promise<ExecuteCallInput> {
  const { reservationId } = reserveFor(bed, taskId, seq, api);
  const view = bed.views.get(taskId)!;
  const input = await bed.harness.handOver({ keys: bed.keys, taskId, seq, reservationId, nowMs: clock.nowMs, task: view.executor!.task, apiId: view.currentRequest!.apiId });
  const answer = await bed.executor.execute(input, view);
  if (!("ok" in answer) || !answer.ok) throw new Error(`execute refused: ${JSON.stringify(answer)}`);
  return input;
}

/** An admitted execution record published straight into the store (a call a crashed instance left), with its run directory. */
export function plantExecution(bed: Bed, harness: RunnerHarness, clock: Clock, taskId: string, over: Partial<ExecutionRecord> = {}, makeDir = true): ExecutionRecord {
  const seq = 1;
  bed.views.set(taskId, bedView(bed, taskId, { seq }));
  const reserved = bed.store.reserve(taskId, seq);
  if (!reserved.ok) throw new Error(`store reserve refused: ${reserved.reason}`);
  const deadline = T0 + TASK_WALL_MS;
  const bounds = executorBoundsV1();
  const admitted: ExecutionRecord = {
    version: "subetha-worker-execution-v1", taskId, seq, taskSecretSha256: sha256Hex(secretOf(taskId)), taskDeadlineAtMs: deadline, handoverSha256: over.handoverSha256 ?? sha256Hex(`handover-${taskId}`),
    paymentId: `pay-${taskId}`, grantSha256: sha256Hex(`grant-${taskId}`), state: "admitted", runToken: over.runToken ?? `run${sha256Hex(taskId).slice(0, 20)}`, supervisors: [],
    bundleRetainUntilMs: deadline + bounds.bundleRetainAfterDeadlineMs, recordRetainUntilMs: deadline + bounds.recordRetainAfterDeadlineMs, cleanup: "pending", admittedAtMs: clock.nowMs, updatedAtMs: clock.nowMs,
  };
  if (bed.store.consume(taskId, seq, reserved.reservationId, admitted) !== "ok") throw new Error("consume");
  const record = { ...admitted, ...over };
  if (Object.keys(over).length > 0) bed.store.publish(record);
  if (makeDir) {
    mkdirSync(path.join(harness.runDir, record.runToken), { mode: 0o700 });
    writeFileSync(path.join(harness.runDir, record.runToken, "order.json"), "order", { mode: 0o600 });
  }
  return record;
}

export const entries = (harness: RunnerHarness): string[] => readdirSync(harness.runDir).sort();

// ---------------------------------------------------------------------------------------------------------------
// The reusable contract suite
// ---------------------------------------------------------------------------------------------------------------

/**
 * `runnerContract(makeRunner)`, in two parts.
 *
 * Part 1 — what any conforming runner does, through a real `WorkerExecutor` and `ExecutionStore`: each permitted row of
 * the handling table of tasks 4A; unexpected entries never cleaned automatically, however many restarts; the operator's
 * resolution; expiry → quarantine → resolution → a new reservation; `run` awaiting `on` before each guarded action; the
 * slot released only after confirmed cleanup. Run here against the fake, and by WK3 against the real runner.
 *
 * Part 2 — what the executor refuses, against the deliberately INVALID fake only (a real runner is never required, or
 * able, to produce it): `cleaned` from automatic recovery for an unexpected entry or an unowned quarantine changes
 * nothing, deletes no record, releases nothing, and the executor stays off.
 */
export function runnerContract(makeRunner: MakeRunner, options: { label?: string; part2?: boolean } = {}): void {
  const label = options.label === undefined ? "" : ` [${options.label}]`;
  describe(`runner contract, part 1: what any conforming runner does${label}`, () => {
    let clock: Clock;
    let harness: RunnerHarness;
    const beds: Bed[] = [];
    const open = async (options: BedOptions = {}, previous?: Bed): Promise<Bed> => {
      const bed = previous === undefined ? await makeBed(harness, clock, options) : await restart(harness, clock, previous, options);
      beds.push(bed);
      return bed;
    };
    const setup = async (): Promise<void> => {
      clock = new Clock();
      harness = await makeRunner({ clock: clock.now });
    };
    afterEach(async () => {
      for (const bed of beds.splice(0)) {
        await bed.executor.idle();
        bed.executor.stop();
        bed.store.close();
      }
      await harness?.close();
      removeTempDirs();
    });

    it("execution row, groups gone → cleaned: the recovered state is published with cleanup done, the directory removed, the slot released", async () => {
      await setup();
      let bed = await open();
      const gone = await harness.goneGroup();
      const record = plantExecution(bed, harness, clock, "c-gone", { supervisors: [gone], attachSentAtMs: clock.nowMs, state: "attached" });
      bed = await open({}, bed);
      const found = bed.store.read("c-gone", 1);
      expect(found?.kind).toBe("record");
      if (found?.kind !== "record") return;
      expect(found.record).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "session_interrupted" }, cleanup: "done" });
      expect(found.record.statement?.text).toContain("reason: restart:session_interrupted");
      expect(entries(harness)).not.toContain(record.runToken);
      expect(bed.store.slotHolder()).toBeUndefined();
      expect(bed.report.enabled).toBe(true);
    });

    it("execution row with NO identity (a crash after admitted, before any supervisor) → cleaned, failed{restart: not_started}, its directory removed", async () => {
      await setup();
      let bed = await open();
      const record = plantExecution(bed, harness, clock, "c-none");
      bed = await open({}, bed);
      const found = bed.store.read("c-none", 1);
      if (found?.kind !== "record") throw new Error("record");
      expect(found.record).toMatchObject({ state: "failed", failure: { stage: "restart", reason: "not_started" }, cleanup: "done" });
      expect(entries(harness)).not.toContain(record.runToken);
      expect(bed.executor.enabled()).toBe(true);
    });

    it("execution row, a group alive → unconfirmed: cleanup unconfirmed, nothing removed, the slot held, the executor off", async () => {
      await setup();
      let bed = await open();
      const alive = await harness.liveGroup();
      const record = plantExecution(bed, harness, clock, "c-alive", { supervisors: [alive], attachSentAtMs: clock.nowMs });
      bed = await open({}, bed);
      const found = bed.store.read("c-alive", 1);
      if (found?.kind !== "record") throw new Error("record");
      expect(found.record.cleanup).toBe("unconfirmed");
      expect(entries(harness)).toContain(record.runToken);
      expect(bed.store.slotHolder()).toEqual({ key: "c-alive-1", kind: "execution" });
      expect(bed.report.enabled).toBe(false);
      expect(bed.report.reasons).toContain("cleanup_unconfirmed");
      bed.views.set("other", bedView(bed, "other", { seq: 1 }));
      expect(bed.executor.reserve({ taskId: "other", taskSecret: secretOf("other"), seq: 1 }, bed.views.get("other"))).toEqual({ ok: false, reason: "executor_off" });
    });

    it("an unexpected entry → unconfirmed → an unowned quarantine; three further restarts each unconfirmed with the entry untouched; the operator's resolution removes it and the executor is ready", async () => {
      await setup();
      mkdirSync(path.join(harness.runDir, "stray dir"), { mode: 0o700 });
      writeFileSync(path.join(harness.runDir, "stray dir", "left.txt"), "left");
      let bed = await open();
      const key = unownedQuarantineKey("stray dir");
      expect(bed.store.readQuarantine(key)).toMatchObject({ origin: "unowned", entryName: "stray dir", holdsSlot: false, cleanup: "unconfirmed" });
      expect(bed.report.enabled).toBe(false);
      for (let n = 0; n < 3; n += 1) {
        bed = await open({}, bed);
        expect(bed.report.enabled).toBe(false);
        expect(existsSync(path.join(harness.runDir, "stray dir", "left.txt"))).toBe(true);
        expect(bed.store.readQuarantine(key)).toBeDefined();
      }
      expect(await bed.executor.resolve(key)).toBe("resolved");
      expect(existsSync(path.join(harness.runDir, "stray dir"))).toBe(false);
      expect(bed.store.readQuarantine(key)).toBeUndefined();
      expect(bed.executor.enabled()).toBe(true);
      // Durably: a restart finds nothing to quarantine.
      bed = await open({}, bed);
      expect(bed.report.enabled).toBe(true);
    });

    it("resolveByOperator for an execution-origin quarantine whose group is still alive → unconfirmed, nothing changed", async () => {
      await setup();
      let bed = await open();
      const alive = await harness.liveGroup();
      const record = plantExecution(bed, harness, clock, "c-q-alive", { supervisors: [alive], cleanup: "unconfirmed" });
      clock.nowMs = record.recordRetainUntilMs + 1;
      bed.executor.collect();
      expect(bed.store.readQuarantine("c-q-alive-1")).toMatchObject({ origin: "execution", holdsSlot: true });
      expect(await bed.executor.resolve("c-q-alive-1")).toBe("unconfirmed");
      expect(bed.store.readQuarantine("c-q-alive-1")).toBeDefined();
      expect(entries(harness)).toContain(record.runToken);
      expect(bed.store.slotHolder()).toEqual({ key: "c-q-alive-1", kind: "quarantine" });
      bed = await open({}, bed);
      expect(bed.report.enabled).toBe(false);
    });

    it("expiry → quarantine → resolution → a new reservation succeeds (the slot held on disk across the rewrite and a restart)", async () => {
      await setup();
      let bed = await open();
      harness.holdRunGroups();
      const input = await admitCall(bed, clock, "c-exp");
      await bed.executor.idle();
      const admitted = bed.store.read("c-exp", 1);
      if (admitted?.kind !== "record") throw new Error("record");
      expect(admitted.record.cleanup).toBe("unconfirmed");
      expect(admitted.record.state).toBe("bundle_ready");
      expect(input.taskId).toBe("c-exp");
      // Taken past recordRetainUntilMs: the collector rewrites it as a quarantine that holds the slot.
      clock.nowMs = admitted.record.recordRetainUntilMs + 1;
      bed.executor.collect();
      expect(bed.store.readQuarantine("c-exp-1")).toMatchObject({ origin: "execution", holdsSlot: true });
      // A restart in between: the slot is still held, the executor off.
      bed = await open({}, bed);
      expect(bed.store.slotHolder()).toEqual({ key: "c-exp-1", kind: "quarantine" });
      const nextTask = "c-next";
      bed.views.set(nextTask, bedView(bed, nextTask, { seq: 1, deadlineAtMs: clock.nowMs + TASK_WALL_MS }));
      expect(bed.executor.reserve({ taskId: nextTask, taskSecret: secretOf(nextTask), seq: 1 }, bed.views.get(nextTask))).toEqual({ ok: false, reason: "executor_off" });
      // Cleanup confirmed (the groups really gone), the quarantine resolved, the slot released.
      await harness.releaseRunGroups();
      expect(await bed.executor.resolve("c-exp-1")).toBe("resolved");
      expect(bed.store.readQuarantine("c-exp-1")).toBeUndefined();
      expect(bed.store.slotHolder()).toBeUndefined();
      const granted = bed.executor.reserve({ taskId: nextTask, taskSecret: secretOf(nextTask), seq: 1 }, bed.views.get(nextTask));
      expect(granted).toMatchObject({ ok: true });
    });

    it("an execution-origin quarantine whose groups are gone is cleaned by the restart's recovery: resolved, then released, then ready", async () => {
      await setup();
      let bed = await open();
      const alive = await harness.liveGroup();
      const record = plantExecution(bed, harness, clock, "c-q-gone", { supervisors: [alive], cleanup: "unconfirmed" });
      clock.nowMs = record.recordRetainUntilMs + 1;
      bed.executor.collect();
      await harness.endGroup(alive);
      bed = await open({}, bed);
      expect(bed.store.readQuarantine("c-q-gone-1")).toBeUndefined();
      expect(bed.store.slotHolder()).toBeUndefined();
      expect(entries(harness)).not.toContain(record.runToken);
      expect(bed.report.enabled).toBe(true);
    });

    it("a rejected `on` (the durable write failed) stops the runner before the action it guards and every later one", async () => {
      await setup();
      const bed = await open();
      const record = plantExecution(bed, harness, clock, "c-rej", {}, false);
      const call = await harness.prepareCall(record, clock.nowMs);
      const seen: string[] = [];
      const result = await harness.runner.run(call, async (update) => {
        seen.push(update.at);
        if (update.at === "attach_sent") throw new Error("write failed");
      });
      expect(result).toMatchObject({ outcome: "failed", failure: { stage: "storage" } });
      expect(seen).toEqual(["supervisor_started", "attach_sent"]);
      for (const action of ["attach_request", "gate_open", "prover", "prover_gate_open"]) expect(harness.actions()).not.toContain(action);
    });

    it("a present FILE or SYMLINK named by an unfinished execution's or a quarantine's token is never offered to an owned removal: it stays, becomes an unowned quarantine, the executor is off", async () => {
      await setup();
      let bed = await open();
      const gone = await harness.goneGroup();
      const fileRecord = plantExecution(bed, harness, clock, "c-file", { supervisors: [gone] }, false);
      writeFileSync(path.join(harness.runDir, fileRecord.runToken), "not a run directory");
      bed = await open({}, bed);
      expect(readFileSync(path.join(harness.runDir, fileRecord.runToken), "utf8")).toBe("not a run directory");
      const found = bed.store.read("c-file", 1);
      expect(found?.kind === "record" && found.record.cleanup).toBe("unconfirmed");
      expect(bed.store.readQuarantine(unownedQuarantineKey(fileRecord.runToken))).toMatchObject({ origin: "unowned", entryName: fileRecord.runToken });
      expect(bed.report.enabled).toBe(false);

      // An execution-origin quarantine whose token names a symbolic link: the link and its target stay.
      clock.nowMs = fileRecord.recordRetainUntilMs + 1;
      bed.executor.collect();
      expect(bed.store.readQuarantine("c-file-1")).toMatchObject({ origin: "execution" });
      const outside = path.join(tempDir("poc-exec-outside-"), "precious");
      writeFileSync(outside, "keep");
      rmSync(path.join(harness.runDir, fileRecord.runToken));
      symlinkSync(outside, path.join(harness.runDir, fileRecord.runToken));
      for (let n = 0; n < 2; n += 1) {
        bed = await open({}, bed);
        expect(readFileSync(outside, "utf8")).toBe("keep");
        expect(lstatSync(path.join(harness.runDir, fileRecord.runToken)).isSymbolicLink()).toBe(true);
        expect(bed.store.readQuarantine("c-file-1")).toBeDefined();
        expect(bed.report.enabled).toBe(false);
      }
      // The operator's resolution of the execution-origin quarantine refuses while a non-directory stands in its place.
      expect(await bed.executor.resolve("c-file-1")).toBe("unconfirmed");
      expect(lstatSync(path.join(harness.runDir, fileRecord.runToken)).isSymbolicLink()).toBe(true);
    });

    it("run awaits `on` before each guarded action", async () => {
      await setup();
      const bed = await open();
      const record = plantExecution(bed, harness, clock, "c-on", {}, false);
      const call = await harness.prepareCall(record, clock.nowMs);
      const seen: { at: string; gate: Barrier }[] = [];
      let arrived = barrier<string>();
      const run = harness.runner.run(call, async (update) => {
        const gate = barrier();
        seen.push({ at: update.at, gate });
        arrived.open(update.at);
        await gate.promise;
      });
      const guarded: Record<string, readonly string[]> = {
        supervisor_started: ["attach_request", "gate_open"],
        attach_sent: ["attach_request", "gate_open"],
        attached: ["gate_open"],
        gate_opened: ["gate_open"],
        session_done: ["prover_gate_open"],
        prover_started: ["prover_gate_open"],
      };
      const order: string[] = [];
      for (let n = 0; n < 6; n += 1) {
        const at = await arrived.promise;
        arrived = barrier<string>();
        order.push(at);
        for (const action of guarded[at] ?? []) expect(harness.actions()).not.toContain(action);
        seen[seen.length - 1]!.gate.open();
      }
      expect(order).toEqual(["supervisor_started", "attach_sent", "attached", "gate_opened", "session_done", "prover_started"]);
      const result = await run;
      expect(result.outcome).toBe("bundle");
      expect(harness.actions()).toEqual(expect.arrayContaining(["attach_request", "gate_open", "prover_gate_open"]));
      expect(await harness.runner.cleanup({ ...record, supervisors: [] })).toBe("done");
    });

    it("the slot is released only after confirmed cleanup: cleanup → done in a normal execution; with groups outliving the result, only after they are confirmed gone", async () => {
      await setup();
      const cleanupGate = barrier();
      let cleanupAsked = barrier();
      let bed = await open({
        wrap: (runner) => ({
          ...runner,
          run: (call, on) => runner.run(call, on),
          cleanup: async (record) => {
            cleanupAsked.open();
            await cleanupGate.promise;
            return runner.cleanup(record);
          },
          recover: (input) => runner.recover(input),
          resolveByOperator: (input) => runner.resolveByOperator(input),
          listRunRoot: () => runner.listRunRoot(),
          binarySha256: () => runner.binarySha256(),
        }),
      });
      await admitCall(bed, clock, "c-slot");
      await cleanupAsked.promise;
      // The terminal state is answered, yet the slot is held until cleanup is confirmed.
      const state = bed.executor.state({ taskId: "c-slot", taskSecret: secretOf("c-slot"), seq: 1 }, bed.views.get("c-slot"));
      expect(state).toMatchObject({ ok: true, state: "bundle_ready" });
      bed.views.set("c-other", bedView(bed, "c-other", { seq: 1 }));
      expect(bed.executor.reserve({ taskId: "c-other", taskSecret: secretOf("c-other"), seq: 1 }, bed.views.get("c-other"))).toMatchObject({ ok: false, reason: "no_capacity" });
      cleanupGate.open();
      await bed.executor.idle();
      const done = bed.store.read("c-slot", 1);
      expect(done?.kind === "record" && done.record.cleanup).toBe("done");
      expect(bed.executor.reserve({ taskId: "c-other", taskSecret: secretOf("c-other"), seq: 1 }, bed.views.get("c-other"))).toMatchObject({ ok: true });

      // Groups that outlive the terminal publication: cleanup is unconfirmed, the executor off, until they are gone.
      bed = await open({}, bed);
      cleanupAsked = barrier();
      harness.holdRunGroups();
      // c-other's task ends: its unconsumed reservation is released.
      bed.executor.taskEnded("c-other");
      bed.views.delete("c-other");
      await admitCall(bed, clock, "c-held");
      await bed.executor.idle();
      expect(bed.executor.state({ taskId: "c-held", taskSecret: secretOf("c-held"), seq: 1 }, bed.views.get("c-held"))).toMatchObject({ ok: true, state: "bundle_ready" });
      bed.views.set("c-third", bedView(bed, "c-third", { seq: 1 }));
      expect(bed.executor.reserve({ taskId: "c-third", taskSecret: secretOf("c-third"), seq: 1 }, bed.views.get("c-third"))).toEqual({ ok: false, reason: "executor_off" });
      expect(await bed.executor.resolve("c-held-1")).toBe("unconfirmed");
      await harness.releaseRunGroups();
      expect(await bed.executor.resolve("c-held-1")).toBe("resolved");
      expect(bed.executor.reserve({ taskId: "c-third", taskSecret: secretOf("c-third"), seq: 1 }, bed.views.get("c-third"))).toMatchObject({ ok: true });
    });
  });

  if (options.part2 === false) return;
  describe("runner contract, part 2: what the executor refuses (deliberately invalid fake only)", () => {
    const beds: Bed[] = [];
    afterEach(async () => {
      for (const bed of beds.splice(0)) {
        bed.executor.stop();
        bed.store.close();
      }
      removeTempDirs();
    });

    it("unexpected_entry → cleaned from automatic recover: nothing changes, no record, nothing deleted, the executor stays off", async () => {
      const clock = new Clock();
      const harness = await makeFakeRunner({ clock: clock.now });
      mkdirSync(path.join(harness.runDir, "stray"), { mode: 0o700 });
      const bed = await makeBed(harness, clock, { wrap: () => invalidRunner(harness.fake) });
      beds.push(bed);
      expect(bed.report.enabled).toBe(false);
      expect(bed.report.reasons).toContain("runner_contract_violation");
      expect(bed.store.list().quarantine).toEqual([]);
      expect(existsSync(path.join(harness.runDir, "stray"))).toBe(true);
      expect(bed.logs.some((line) => line.includes("nothing was changed"))).toBe(true);
    });

    it("an unowned quarantine → cleaned from automatic recover: the record stays, nothing released, the executor stays off", async () => {
      const clock = new Clock();
      const harness = await makeFakeRunner({ clock: clock.now });
      mkdirSync(path.join(harness.runDir, "stray"), { mode: 0o700 });
      const first = await makeBed(harness, clock);
      const key = unownedQuarantineKey("stray");
      expect(first.store.readQuarantine(key)).toBeDefined();
      const bed = await makeBed(harness, clock, { wrap: () => invalidRunner(harness.fake) }, first);
      beds.push(bed);
      expect(bed.store.readQuarantine(key)).toMatchObject({ origin: "unowned", cleanup: "unconfirmed" });
      expect(existsSync(path.join(harness.runDir, "stray"))).toBe(true);
      expect(bed.report.enabled).toBe(false);
      expect(bed.report.reasons).toContain("runner_contract_violation");
      expect(bed.store.slotHolder()).toBeUndefined();
    });
  });
}


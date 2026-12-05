import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { signerFromPrivateKey, verifyAcceptance, verifyAnswer } from "../../packages/identity/src/sign.js";
import { sha256Hex, suppliedEntryOf, suppliedTextOf, type HireBinding, type SupplyResultInput, type TaskBody, type WorkerResult } from "../../packages/protocol/src/witness.js";
import { quoteFirstValues, scriptedBrain, type Brain } from "../../agents/worker/src/agent.js";
import { MEMORY_ONLY_LABEL, memoryOnlyBrain } from "../../agents/worker/src/brains.js";
import { brainFactory } from "../../agents/worker-service/src/brain.js";
import { DEFAULT_LIMITS, forbiddenEnvNames, workerConfigFromEnv, type WorkerLimits } from "../../agents/worker-service/src/config.js";
import { cleanResult, RESTART_ANSWER, WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";

// Fresh throwaway keys only.
const signer = signerFromPrivateKey(generatePrivateKey());
const requester = privateKeyToAccount(generatePrivateKey()).address;
const ENDPOINT = "https://worker.example.org/mcp";
const NAME = "worker.example.eth";
const own = { endpoint: ENDPOINT, ensNames: [NAME] };

function taskOf(id: string, apis = ["eth-price"], maxCalls = 2): TaskBody {
  return { taskId: id, instruction: "Report the ETH price.", apis: apis.map((api) => ({ id: api, description: `${api} API` })), maxCalls };
}
function hireOf(task: TaskBody, nowMs: number, nonce = "2".repeat(32)): HireBinding {
  return { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: NAME, ensBlock: "7000000", endpoint: ENDPOINT, requester, taskId: task.taskId, mandateSha256: "1".repeat(64), nonce, expiresAtMs: nowMs + 10 * 60_000 };
}
const secretOf = (id: string) => sha256Hex(`secret-${id}`);

function verified(taskId: string, seq: number, callNumber: number, response: string): SupplyResultInput {
  const text = suppliedTextOf(Buffer.from(response, "utf8"));
  return { taskId, taskSecret: secretOf(taskId), seq, outcome: "verified", callNumber, text, textSha256: sha256Hex(text) };
}

async function until<T>(read: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let dir: string;
let stores: TaskStore[] = [];
let services: WorkerService[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-worker-service-"));
});
afterEach(() => {
  for (const service of services) service.stop();
  for (const store of stores) store.close();
  services = [];
  stores = [];
  rmSync(dir, { recursive: true, force: true });
});

function makeService(brain: (task: TaskBody) => Brain, limits: Partial<WorkerLimits> = {}): { service: WorkerService; store: TaskStore } {
  const store = new TaskStore(dir);
  store.open();
  stores.push(store);
  const service = new WorkerService({ store, signer, own, brainFor: brain, brainName: "test", limits: { ...DEFAULT_LIMITS, ...limits } });
  services.push(service);
  return { service, store };
}

const quotingBrain = (task: TaskBody) => scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes));

async function accept(service: WorkerService, task: TaskBody, nonce?: string) {
  const hire = hireOf(task, Date.now(), nonce);
  const output = await service.acceptTask({ hire, task, taskSecret: secretOf(task.taskId) });
  return { hire, output };
}

describe("worker service: one hire end to end (K-1..K-6)", () => {
  it("accept → call request → supply → done → signed result that R verifies from its own records", async () => {
    const { service } = makeService(quotingBrain);
    const task = taskOf("t1");
    const { hire, output } = await accept(service, task);
    expect(output.accepted).toBe(true);
    if (!output.accepted) return;
    const acceptance = await verifyAcceptance(hire, task, output.signature, signer.address, Date.now());
    expect(acceptance.valid).toBe(true);

    const call = await until(() => {
      const next = service.nextAction("t1", secretOf("t1"));
      return next.ok && next.value.kind === "call" ? next.value : undefined;
    });
    expect(call).toEqual({ kind: "call", seq: 1, apiId: "eth-price" });
    // Re-returned until supplied.
    expect(service.nextAction("t1", secretOf("t1"))).toEqual({ ok: true, value: call });

    const supply = verified("t1", 1, 1, '{"price":"3120.55","note":"\u0007bell"}');
    expect(await service.supplyResult(supply)).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    await service.settled("t1");
    expect(service.nextAction("t1", secretOf("t1"))).toEqual({ ok: true, value: { kind: "done" } });
    const got = service.getResult("t1", secretOf("t1"));
    expect(got.ok).toBe(true);
    if (!got.ok || !("signature" in got.value)) throw new Error("no result");
    const result = got.value as WorkerResult;
    // The brain saw the supplied text (control character already a space) and quoted from it.
    expect(result.claims).toEqual([
      { text: "eth-price reports price = 3120.55", callNumber: 1, quote: "3120.55" },
      { text: "eth-price reports note =  bell", callNumber: 1, quote: " bell" },
    ]);
    expect(result.signer).toBe(signer.address);
    // R recomputes every digest from its own records: the acceptance it built and the payloads it supplied.
    const check = await verifyAnswer(acceptance.valid ? acceptance.text : "", result, [suppliedEntryOf(supply)], signer.address);
    expect(check.valid).toBe(true);
    // Unchanged on every later call; repeated supply identical → ok, conflicting → supply_conflict.
    expect(service.getResult("t1", secretOf("t1"))).toEqual(got);
    expect(await service.supplyResult(supply)).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    expect(await service.supplyResult({ ...supply, callNumber: 2 })).toEqual({ ok: false, error: "supply_conflict" });
  });

  it("idempotent accept_task: identical input → same stored acceptance; different input → task_conflict", async () => {
    const { service } = makeService(() => memoryOnlyBrain());
    const task = taskOf("t2");
    const hire = hireOf(task, Date.now());
    const first = await service.acceptTask({ hire, task, taskSecret: secretOf("t2") });
    const again = await service.acceptTask({ hire, task, taskSecret: secretOf("t2") });
    expect(again).toEqual(first);
    expect(await service.acceptTask({ hire: { ...hire, nonce: "9".repeat(32) }, task, taskSecret: secretOf("t2") })).toEqual({ accepted: false, reason: "task_conflict" });
    expect(await service.acceptTask({ hire, task, taskSecret: "4".repeat(64) })).toEqual({ accepted: false, reason: "task_conflict" });
    expect(await service.acceptTask({ hire, task: { ...task, maxCalls: 3 }, taskSecret: secretOf("t2") })).toEqual({ accepted: false, reason: "task_conflict" });
  });

  it("refuses foreign endpoints and names, expired hires and malformed input; signs nothing then", async () => {
    const { service, store } = makeService(() => memoryOnlyBrain());
    const task = taskOf("t3");
    const hire = hireOf(task, Date.now());
    expect(await service.acceptTask({ hire: { ...hire, endpoint: "https://other.example.org/mcp" }, task, taskSecret: secretOf("t3") })).toEqual({ accepted: false, reason: "endpoint_not_mine" });
    expect(await service.acceptTask({ hire: { ...hire, ensName: "other.example.eth" }, task, taskSecret: secretOf("t3") })).toEqual({ accepted: false, reason: "ens_name_not_mine" });
    expect(await service.acceptTask({ hire: { ...hire, expiresAtMs: Date.now() - 1 }, task, taskSecret: secretOf("t3") })).toEqual({ accepted: false, reason: "acceptance_expiry" });
    expect(await service.acceptTask({ hire, task, taskSecret: "nope" })).toEqual({ accepted: false, reason: "task_secret" });
    expect(await service.acceptTask({ hire, task: { ...task, extra: 1 }, taskSecret: secretOf("t3") })).toEqual({ accepted: false, reason: "task_body_shape" });
    expect(store.all()).toEqual([]);
  });

  it("every later call needs the task secret", async () => {
    const { service } = makeService(quotingBrain);
    await accept(service, taskOf("t4"));
    expect(service.nextAction("t4", "5".repeat(64))).toEqual({ ok: false, error: "unauthorized" });
    expect(service.nextAction("t4", undefined)).toEqual({ ok: false, error: "unauthorized" });
    expect(service.nextAction("unknown", secretOf("unknown"))).toEqual({ ok: false, error: "unauthorized" });
    expect(service.getResult("t4", "")).toEqual({ ok: false, error: "unauthorized" });
    expect(await service.supplyResult({ ...verified("t4", 1, 1, "{}"), taskSecret: "5".repeat(64) })).toEqual({ ok: false, error: "unauthorized" });
  });

  it("supply_result for an unknown or future seq is seq_unknown; malformed payloads are refused", async () => {
    const { service } = makeService(quotingBrain);
    await accept(service, taskOf("t5"));
    await until(() => {
      const next = service.nextAction("t5", secretOf("t5"));
      return next.ok && next.value.kind === "call" ? true : undefined;
    });
    expect(await service.supplyResult(verified("t5", 2, 1, "{}"))).toEqual({ ok: false, error: "seq_unknown" });
    expect(await service.supplyResult({ ...verified("t5", 1, 1, "{}"), textSha256: "0".repeat(64) })).toEqual({ ok: false, error: "text_sha256_mismatch" });
    expect(await service.supplyResult({ taskId: "t5", taskSecret: secretOf("t5"), seq: 1, outcome: "refused" })).toEqual({ ok: false, error: "reason_required" });
  });

  it("refusals and failures reach the brain as not-ok outcomes and are in the signed transcript", async () => {
    const { service } = makeService((task) => scriptedBrain([{ call: "eth-price" }, { call: "btc-price" }], (outcomes) => ({ answer: outcomes.map((o) => (o.ok ? "ok" : o.reason)).join(","), claims: [] })), {});
    const task = taskOf("t6", ["eth-price", "btc-price"], 3);
    const { hire, output } = await accept(service, task);
    const refused: SupplyResultInput = { taskId: "t6", taskSecret: secretOf("t6"), seq: 1, outcome: "refused", reason: "api_not_allowed" };
    await until(() => (service.nextAction("t6", secretOf("t6")).ok && (service.nextAction("t6", secretOf("t6")) as { value: { kind: string } }).value.kind === "call" ? true : undefined));
    await service.supplyResult(refused);
    await until(() => {
      const next = service.nextAction("t6", secretOf("t6"));
      return next.ok && next.value.kind === "call" && next.value.seq === 2 ? true : undefined;
    });
    const failed: SupplyResultInput = { taskId: "t6", taskSecret: secretOf("t6"), seq: 2, outcome: "not_verified", callNumber: 1, reason: "router_bundle_unbound" };
    await service.supplyResult(failed);
    await service.settled("t6");
    const got = service.getResult("t6", secretOf("t6"));
    if (!got.ok || !("signature" in got.value) || !output.accepted) throw new Error("no result");
    expect(got.value.answer).toBe("api_not_allowed,router_bundle_unbound");
    const acceptance = await verifyAcceptance(hire, task, output.signature, signer.address, Date.now());
    if (!acceptance.valid) throw new Error("acceptance");
    expect((await verifyAnswer(acceptance.text, got.value as WorkerResult, [refused, failed].map(suppliedEntryOf), signer.address)).valid).toBe(true);
    // A transcript R did not supply (one entry missing) does not verify.
    expect((await verifyAnswer(acceptance.text, got.value as WorkerResult, [suppliedEntryOf(refused)], signer.address)).valid).toBe(false);
  });

  it("an API id the task does not have never becomes a request; requests are bounded (maxCalls + 4)", async () => {
    const steps = [{ call: "not-in-task" }, ...Array.from({ length: 7 }, () => ({ call: "eth-price" }))];
    const { service, store } = makeService(() => scriptedBrain(steps, (outcomes) => ({ answer: outcomes.map((o) => (o.ok ? "ok" : o.reason)).join(","), claims: [] })));
    await accept(service, taskOf("t7", ["eth-price"], 1));
    for (let seq = 1; seq <= 5; seq += 1) {
      await until(() => {
        const next = service.nextAction("t7", secretOf("t7"));
        return next.ok && next.value.kind === "call" && next.value.seq === seq ? true : undefined;
      });
      await service.supplyResult({ taskId: "t7", taskSecret: secretOf("t7"), seq, outcome: "refused", reason: "total_cap_exceeded" });
    }
    await service.settled("t7");
    const stored = store.get("t7");
    expect(stored?.requests.map((r) => r.apiId)).toEqual(Array.from({ length: 5 }, () => "eth-price"));
    expect(stored?.result?.answer).toBe(["unknown_api_id", ...Array.from({ length: 5 }, () => "total_cap_exceeded"), "worker_request_limit", "worker_request_limit"].join(","));
  });

  it("a supply that never comes times out, closes the task and signs without it; a late supply is refused", async () => {
    const { service, store } = makeService(quotingBrain, { supplyTimeoutMs: 50 });
    await accept(service, taskOf("t8"));
    await until(() => (store.get("t8")?.requests.length === 1 ? true : undefined));
    await until(() => store.get("t8")?.result, 3000);
    expect(store.get("t8")?.closing).toBe("supply_timeout");
    expect(service.nextAction("t8", secretOf("t8"))).toEqual({ ok: true, value: { kind: "done" } });
    expect(await service.supplyResult(verified("t8", 1, 1, "{}"))).toEqual({ ok: false, error: "task_closed" });
  });

  it("at most maxOpenTasks open tasks", async () => {
    const { service } = makeService(quotingBrain, { maxOpenTasks: 2 });
    expect((await accept(service, taskOf("o1"))).output.accepted).toBe(true);
    expect((await accept(service, taskOf("o2"))).output.accepted).toBe(true);
    expect((await accept(service, taskOf("o3"))).output).toEqual({ accepted: false, reason: "too_many_tasks" });
  });

  it("global accept caps per hour and per day, counted from the store (a restart does not reset them)", async () => {
    let clock = Date.now();
    const fast = (task: TaskBody) => scriptedBrain([], () => ({ answer: `done ${task.taskId}`, claims: [] }));
    const store = new TaskStore(dir);
    store.open();
    stores.push(store);
    const make = (limits: Partial<WorkerLimits>, on: TaskStore) => {
      const service = new WorkerService({ store: on, signer, own, brainFor: fast, brainName: "test", limits: { ...DEFAULT_LIMITS, ...limits }, now: () => clock });
      services.push(service);
      return service;
    };
    const acceptAt = (service: WorkerService, id: string) => service.acceptTask({ hire: hireOf(taskOf(id), clock), task: taskOf(id), taskSecret: secretOf(id) });
    const service = make({ maxAcceptsPerHour: 2, maxAcceptsPerDay: 3 }, store);
    expect((await acceptAt(service, "c1")).accepted).toBe(true);
    await service.settled("c1");
    expect((await acceptAt(service, "c2")).accepted).toBe(true);
    await service.settled("c2");
    expect(await acceptAt(service, "c3")).toEqual({ accepted: false, reason: "accept_rate_limited" });
    // A repeated identical accept is answered from the store and is not a new acceptance.
    expect((await acceptAt(service, "c1")).accepted).toBe(true);
    // An hour later: the hourly window has room, the daily one allows one more.
    clock += 60 * 60_000 + 1;
    expect((await acceptAt(service, "c4")).accepted).toBe(true);
    await service.settled("c4");
    clock += 60 * 60_000 + 1;
    expect(await acceptAt(service, "c5")).toEqual({ accepted: false, reason: "accept_rate_limited" });
    // A restarted process reads the same acceptances.
    service.stop();
    store.close();
    const reopened = new TaskStore(dir);
    reopened.open();
    stores.push(reopened);
    const restarted = make({ maxAcceptsPerHour: 2, maxAcceptsPerDay: 3 }, reopened);
    await restarted.start();
    expect(await acceptAt(restarted, "c6")).toEqual({ accepted: false, reason: "accept_rate_limited" });
    // A day after the first ones, accepts resume.
    clock += 24 * 60 * 60_000;
    expect((await acceptAt(restarted, "c7")).accepted).toBe(true);
  });

  it("the store keeps only sha256(taskSecret), never the secret", async () => {
    const { service } = makeService(quotingBrain);
    await accept(service, taskOf("t9"));
    await until(() => {
      const next = service.nextAction("t9", secretOf("t9"));
      return next.ok && next.value.kind === "call" ? true : undefined;
    });
    await service.supplyResult(verified("t9", 1, 1, '{"price":"1"}'));
    await service.settled("t9");
    const files = readdirSync(path.join(dir, "tasks"));
    for (const file of files) expect(readFileSync(path.join(dir, "tasks", file), "utf8")).not.toContain(secretOf("t9"));
  });
});

describe("restart rule (design 9)", () => {
  it("an outstanding request is re-published after a restart; once supplied, the fixed restart answer is signed over the full transcript", async () => {
    const first = makeService(quotingBrain);
    const task = taskOf("r1");
    const { hire, output } = await accept(first.service, task);
    await until(() => (first.store.get("r1")?.requests.length === 1 ? true : undefined));
    // The process goes away mid-task (its brain is gone with it).
    first.service.stop();
    first.store.close();

    const second = makeService(quotingBrain);
    await second.service.start();
    expect(second.service.nextAction("r1", secretOf("r1"))).toEqual({ ok: true, value: { kind: "call", seq: 1, apiId: "eth-price" } });
    const supply = verified("r1", 1, 1, '{"price":"3120.55"}');
    expect(await second.service.supplyResult(supply)).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    expect(second.service.nextAction("r1", secretOf("r1"))).toEqual({ ok: true, value: { kind: "done" } });
    // R's resend is acknowledged as identical.
    expect(await second.service.supplyResult(supply)).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    const got = second.service.getResult("r1", secretOf("r1"));
    if (!got.ok || !("signature" in got.value) || !output.accepted) throw new Error("no result");
    expect(got.value.answer).toBe(RESTART_ANSWER);
    expect(got.value.claims).toEqual([]);
    const acceptance = await verifyAcceptance(hire, task, output.signature, signer.address, Date.now());
    if (!acceptance.valid) throw new Error("acceptance");
    expect((await verifyAnswer(acceptance.text, got.value as WorkerResult, [suppliedEntryOf(supply)], signer.address)).valid).toBe(true);
    // The repeated accept still returns the stored acceptance.
    expect(await second.service.acceptTask({ hire, task, taskSecret: secretOf("r1") })).toEqual(output);
  });

  it("a task with nothing pending gets the restart answer at once", async () => {
    const blocked = (): Brain => ({ name: "slow", run: () => new Promise(() => undefined) });
    const first = makeService(blocked);
    await accept(first.service, taskOf("r2"));
    first.service.stop();
    first.store.close();
    const second = makeService(quotingBrain);
    await second.service.start();
    expect(second.service.nextAction("r2", secretOf("r2"))).toEqual({ ok: true, value: { kind: "done" } });
    const got = second.service.getResult("r2", secretOf("r2"));
    expect(got.ok && "answer" in got.value && got.value.answer).toBe(RESTART_ANSWER);
  });

  it("a recovered outstanding request is bounded too: unsupplied, the task closes and signs the restart answer", async () => {
    const first = makeService(quotingBrain);
    await accept(first.service, taskOf("r3"));
    await until(() => (first.store.get("r3")?.requests.length === 1 ? true : undefined));
    first.service.stop();
    first.store.close();
    const second = makeService(quotingBrain, { supplyTimeoutMs: 60 });
    await second.service.start();
    const result = await until(() => second.store.get("r3")?.result, 3000);
    expect(result.answer).toBe(RESTART_ANSWER);
    expect(second.store.get("r3")?.closing).toBe("supply_timeout");
    expect(await second.service.supplyResult(verified("r3", 1, 1, "{}"))).toEqual({ ok: false, error: "task_closed" });
  });

  it("the store publishes with the shared writer: short writes completed, a failed write or directory sync is an error", async () => {
    const { fsHooks } = await import("../../packages/runtime/src/fsutil.js");
    const { service, store } = makeService(() => ({ name: "slow", run: () => new Promise(() => undefined) }));
    await accept(service, taskOf("d1"));
    const before = readFileSync(path.join(dir, "tasks", `${sha256Hex("d1")}.json`), "utf8");
    const original = { write: fsHooks.write, fsyncDir: fsHooks.fsyncDir };
    try {
      // One byte per write: the whole record still lands.
      fsHooks.write = (fd, bytes, offset, _length) => original.write(fd, bytes, offset, 1);
      store.put({ ...store.get("d1")!, closing: "short-writes" });
      expect(store.get("d1")?.closing).toBe("short-writes");
      // No progress: refused, the published record is unchanged and no temp file is left.
      fsHooks.write = () => 0;
      const published = readFileSync(path.join(dir, "tasks", `${sha256Hex("d1")}.json`), "utf8");
      expect(() => store.put({ ...store.get("d1")!, closing: "lost" })).toThrow("write made no progress");
      expect(readFileSync(path.join(dir, "tasks", `${sha256Hex("d1")}.json`), "utf8")).toBe(published);
      expect(readdirSync(path.join(dir, "tasks")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      // A directory sync that fails is not swallowed.
      fsHooks.write = original.write;
      fsHooks.fsyncDir = () => {
        throw new Error("EIO");
      };
      expect(() => store.put({ ...store.get("d1")!, closing: "uncertain" })).toThrow("EIO");
    } finally {
      fsHooks.write = original.write;
      fsHooks.fsyncDir = original.fsyncDir;
    }
    expect(before).toContain('"taskId":"d1"');
  });

  describe("a failed store write is fail-stop; a restart recovers", () => {
    const failDirSync = async <T>(run: () => Promise<T>): Promise<T> => {
      const { fsHooks } = await import("../../packages/runtime/src/fsutil.js");
      const original = fsHooks.fsyncDir;
      fsHooks.fsyncDir = () => {
        throw new Error("EIO");
      };
      try {
        return await run();
      } finally {
        fsHooks.fsyncDir = original;
      }
    };
    const restart = (brain: (task: TaskBody) => Brain) => {
      const reopened = new TaskStore(dir);
      reopened.open();
      stores.push(reopened);
      const service = new WorkerService({ store: reopened, signer, own, brainFor: brain, brainName: "test", limits: DEFAULT_LIMITS });
      services.push(service);
      return { service, store: reopened };
    };

    it("acceptance: the request fails, every later call is worker_unavailable, the restart answer is signed after a restart", async () => {
      const store = new TaskStore(dir);
      store.open();
      stores.push(store);
      let fatal = 0;
      const service = new WorkerService({ store, signer, own, brainFor: quotingBrain, brainName: "test", limits: DEFAULT_LIMITS, onFatal: () => (fatal += 1) });
      services.push(service);
      const task = taskOf("f1");
      const hire = hireOf(task, Date.now());
      await expect(failDirSync(() => service.acceptTask({ hire, task, taskSecret: secretOf("f1") }))).rejects.toThrow("EIO");
      expect(fatal).toBe(1);
      expect(service.unavailable).toBe(true);
      // The record is visible, but a retry is never answered from it (no brain was launched for it).
      expect(store.get("f1")).toBeDefined();
      expect(await service.acceptTask({ hire, task, taskSecret: secretOf("f1") })).toEqual({ accepted: false, reason: "worker_unavailable" });
      expect(service.nextAction("f1", secretOf("f1"))).toEqual({ ok: false, error: "worker_unavailable" });
      expect(service.getResult("f1", secretOf("f1"))).toEqual({ ok: false, error: "worker_unavailable" });
      expect(await service.acceptTask({ hire: hireOf(taskOf("f2"), Date.now()), task: taskOf("f2"), taskSecret: secretOf("f2") })).toEqual({ accepted: false, reason: "worker_unavailable" });
      store.close();
      const next = restart(quotingBrain);
      await next.service.start();
      expect(next.service.nextAction("f1", secretOf("f1"))).toEqual({ ok: true, value: { kind: "done" } });
      const got = next.service.getResult("f1", secretOf("f1"));
      expect(got.ok && "answer" in got.value && got.value.answer).toBe(RESTART_ANSWER);
      expect(fatal).toBe(1);
    });

    it("supply: the request fails and is not acknowledged on retry; after a restart the result covers the supplied transcript", async () => {
      const store = new TaskStore(dir);
      store.open();
      stores.push(store);
      let fatal = 0;
      const service = new WorkerService({ store, signer, own, brainFor: quotingBrain, brainName: "test", limits: DEFAULT_LIMITS, onFatal: () => (fatal += 1) });
      services.push(service);
      const task = taskOf("f3");
      const { hire, output } = await accept(service, task);
      await until(() => (store.get("f3")?.requests.length === 1 ? true : undefined));
      const supply = verified("f3", 1, 1, '{"price":"3120.55"}');
      await expect(failDirSync(() => service.supplyResult(supply))).rejects.toThrow("EIO");
      expect(fatal).toBe(1);
      expect(await service.supplyResult(supply)).toEqual({ ok: false, error: "worker_unavailable" });
      store.close();
      const next = restart(quotingBrain);
      await next.service.start();
      const got = next.service.getResult("f3", secretOf("f3"));
      if (!got.ok || !("signature" in got.value) || !output.accepted) throw new Error("no result");
      expect(got.value.answer).toBe(RESTART_ANSWER);
      const acceptance = await verifyAcceptance(hire, task, output.signature, signer.address, Date.now());
      if (!acceptance.valid) throw new Error("acceptance");
      // The supply that was published (visible) is part of the signed transcript; R's resend is acknowledged as identical.
      expect((await verifyAnswer(acceptance.text, got.value as WorkerResult, [suppliedEntryOf(supply)], signer.address)).valid).toBe(true);
      expect(await next.service.supplyResult(supply)).toEqual({ ok: true, value: { ok: true, seq: 1 } });
    });
  });

  it("a failed store read inside a timer (wall time) is fail-stop, not an uncaught exception; a restart recovers", async () => {
    const store = new TaskStore(dir);
    store.open();
    stores.push(store);
    let fatal = 0;
    const blocked = (): Brain => ({ name: "slow", run: () => new Promise(() => undefined) });
    const service = new WorkerService({ store, signer, own, brainFor: blocked, brainName: "test", limits: { ...DEFAULT_LIMITS, taskWallMs: 0 }, onFatal: () => (fatal += 1) });
    services.push(service);
    const task = taskOf("f4");
    const hire = { ...hireOf(task, Date.now()), expiresAtMs: Date.now() + 80 };
    expect((await service.acceptTask({ hire, task, taskSecret: secretOf("f4") })).accepted).toBe(true);
    const read = store.get.bind(store);
    store.get = () => {
      throw new Error("EIO");
    };
    await until(() => (fatal > 0 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 50));
    store.get = read;
    expect(fatal).toBe(1);
    expect(service.nextAction("f4", secretOf("f4"))).toEqual({ ok: false, error: "worker_unavailable" });
    expect(store.get("f4")?.result).toBeUndefined();
    store.close();
    const reopened = new TaskStore(dir);
    reopened.open();
    stores.push(reopened);
    const next = new WorkerService({ store: reopened, signer, own, brainFor: blocked, brainName: "test", limits: DEFAULT_LIMITS });
    services.push(next);
    await next.start();
    const got = next.getResult("f4", secretOf("f4"));
    expect(got.ok && "answer" in got.value && got.value.answer).toBe(RESTART_ANSWER);
  });

  it("the data directory has a single owner", () => {
    makeService(quotingBrain);
    const other = new TaskStore(dir);
    expect(() => other.open()).toThrow("worker_store_locked");
  });

  it("a stale lock of a dead process is taken over, but only by one starter at a time", async () => {
    const { spawnSync } = await import("node:child_process");
    const { writeFileSync } = await import("node:fs");
    const deadPid = spawnSync(process.execPath, ["-e", "0"]).pid!;
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(dir, "tasks"), { recursive: true });
    writeFileSync(path.join(dir, "owner.lock"), JSON.stringify({ pid: deadPid, host: os.hostname() }));
    // Another starter is in the middle of taking it over: refused.
    writeFileSync(path.join(dir, "owner.lock.takeover"), "{}");
    expect(() => new TaskStore(dir).open()).toThrow("worker_store_locked");
    rmSync(path.join(dir, "owner.lock.takeover"));
    const store = new TaskStore(dir);
    store.open();
    stores.push(store);
    expect(JSON.parse(readFileSync(path.join(dir, "owner.lock"), "utf8")).pid).toBe(process.pid);
    // Now owned by a live process: the next starter is refused.
    expect(() => new TaskStore(dir).open()).toThrow("worker_store_locked");
  });
});

describe("brains and limits", () => {
  it("the no-call worker never publishes a request and labels its answer (K-8)", async () => {
    const { service, store } = makeService(brainFactory({ brain: "memory-only", maxTokens: 1000 }));
    await accept(service, taskOf("n1"));
    await service.settled("n1");
    const stored = store.get("n1");
    expect(stored?.requests).toEqual([]);
    expect(stored?.result?.answer.startsWith(MEMORY_ONLY_LABEL)).toBe(true);
  });

  it("the model-loop brain is bounded in turns and gets the task without hosts", async () => {
    const prompts: string[] = [];
    let turns = 0;
    const { actionLoopBrain } = await import("../../agents/worker/src/brains.js");
    const brain = () =>
      actionLoopBrain(
        "fake-model",
        async ({ prompt }) => {
          turns += 1;
          prompts.push(prompt);
          return { action: "call", api: "not-listed" };
        },
        { maxTurns: 5 },
      );
    const { service } = makeService(brain);
    await accept(service, taskOf("m1"));
    await service.settled("m1");
    expect(turns).toBe(5);
    expect(prompts[0]).toContain('- id "eth-price": eth-price API\n');
    expect(prompts[0]).not.toContain("https://");
  });

  it("at wall time the task closes, the brain starts no further model turn, and the unit is held until it stops", async () => {
    let turns = 0;
    const { actionLoopBrain } = await import("../../agents/worker/src/brains.js");
    const brain = () =>
      actionLoopBrain(
        "slow-model",
        async () => {
          turns += 1;
          // Long enough that the turn in progress at wall time outlasts signing the timeout answer under parallel load.
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { action: "call", api: "not-listed" };
        },
        { maxTurns: 50 },
      );
    const { service, store } = makeService(brain, { taskWallMs: 0, maxOpenTasks: 1 });
    const task = taskOf("w1");
    const hire = { ...hireOf(task, Date.now()), expiresAtMs: Date.now() + 100 };
    expect((await service.acceptTask({ hire, task, taskSecret: secretOf("w1") })).accepted).toBe(true);
    const result = await until(() => store.get("w1")?.result, 3000);
    expect(result.answer).toBe("The worker ran out of time before finishing the task.");
    expect(store.get("w1")?.closing).toBe("wall_time");
    // Still running its current turn: the open-task unit is not yet free.
    const blocked = await service.acceptTask({ hire: { ...hireOf(taskOf("w2"), Date.now()) }, task: taskOf("w2"), taskSecret: secretOf("w2") });
    expect(blocked).toEqual({ accepted: false, reason: "too_many_tasks" });
    await service.settled("w1");
    const after = turns;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(turns).toBe(after);
    expect(after).toBeLessThan(6);
  });

  it("the no-call worker keeps its label when its model fails and on the service's fixed answers", async () => {
    const failing = memoryOnlyBrain(async () => Promise.reject(new Error("model down")));
    const { service, store } = makeService(() => failing);
    await accept(service, taskOf("n2"));
    await service.settled("n2");
    expect(store.get("n2")?.result?.answer.startsWith(MEMORY_ONLY_LABEL)).toBe(true);
    service.stop();
    stores[0]!.close();
    // Restart answers of a memory-only service are labelled too.
    const blockedStore = new TaskStore(dir);
    blockedStore.open();
    stores.push(blockedStore);
    const labelled = new WorkerService({ store: blockedStore, signer, own, brainFor: () => ({ name: "memory-only", run: () => new Promise(() => undefined) }), brainName: "memory-only", limits: DEFAULT_LIMITS });
    services.push(labelled);
    await labelled.acceptTask({ hire: hireOf(taskOf("n3"), Date.now()), task: taskOf("n3"), taskSecret: secretOf("n3") });
    labelled.stop();
    blockedStore.close();
    const reopened = new TaskStore(dir);
    reopened.open();
    stores.push(reopened);
    const memory = new WorkerService({ store: reopened, signer, own, brainFor: () => memoryOnlyBrain(), brainName: "memory-only", limits: DEFAULT_LIMITS });
    services.push(memory);
    await memory.start();
    expect(reopened.get("n3")?.result?.answer).toBe(`${MEMORY_ONLY_LABEL} ${RESTART_ANSWER}`);
  });

  it("cleans a brain's output into the signable shape", () => {
    const cleaned = cleanResult({ answer: `a\u0000b${"x".repeat(3000)}`, claims: [{ text: "t", callNumber: 0, quote: "q\nq" }, { text: "", callNumber: 1, quote: "q" }, "junk", ...Array.from({ length: 20 }, () => ({ text: "t", callNumber: 1, quote: "q" }))] });
    expect(cleaned.answer.length).toBe(2000);
    expect(cleaned.answer.startsWith("a b")).toBe(true);
    expect(cleaned.claims[0]).toEqual({ text: "t", callNumber: 1000, quote: "q q" });
    expect(cleaned.claims.length).toBeLessThanOrEqual(12);
  });
});

describe("configuration (K-7: the worker cannot spend)", () => {
  const base = { WORKER_DATA_DIR: "/data", WORKER_SIGNER_KEY_FILE: "/keys/worker.json", WORKER_ENDPOINT: ENDPOINT, WORKER_ENS_NAMES: NAME, WORKER_BRAIN: "anthropic-api" };
  it("refuses to start with any Router, payment or funding credential in its environment", () => {
    for (const name of ["ROUTER_TOKEN", "SUBETHA_ROUTER_URL", "PAYER_PRIVATE_KEY", "FUNDING_KEY_FILE", "REQUESTER_KEY", "X402_SECRET", "ROUTER_PRINCIPAL"]) {
      const loaded = workerConfigFromEnv({ ...base, [name]: "x" });
      expect(loaded.ok).toBe(false);
      expect(loaded.ok ? "" : loaded.reason).toContain(name);
      expect(loaded.ok ? "" : loaded.reason).not.toContain("=x");
    }
    expect(forbiddenEnvNames({ ANTHROPIC_API_KEY: "k", PATH: "/bin" })).toEqual([]);
  });

  it("reads a complete configuration and refuses bad values", () => {
    const loaded = workerConfigFromEnv(base);
    expect(loaded.ok && loaded.config).toMatchObject({ endpoint: ENDPOINT, ensNames: [NAME], brain: "anthropic-api", host: "127.0.0.1", port: 8790, maxTokens: 2000, limits: DEFAULT_LIMITS });
    expect(workerConfigFromEnv({ ...base, WORKER_ENDPOINT: "https://worker.example.org:8443/mcp" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_ENS_NAMES: "Worker.eth" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_BRAIN: "gpt" }).ok).toBe(false);
    // Not offered by the hosted service: its token use per turn is not bounded by WORKER_MAX_TOKENS.
    expect(workerConfigFromEnv({ ...base, WORKER_BRAIN: "claude-cli" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_MAX_OPEN_TASKS: "5" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_SIGNER_KEY_FILE: "" }).ok).toBe(false);
  });

  it("reads the accept caps and the shorter deployed timeouts", () => {
    const loaded = workerConfigFromEnv({ ...base, WORKER_MAX_ACCEPTS_PER_HOUR: "6", WORKER_MAX_ACCEPTS_PER_DAY: "24", WORKER_SUPPLY_TIMEOUT_MS: "300000", WORKER_TASK_WALL_MS: "900000" });
    expect(loaded.ok && loaded.config.limits).toEqual({ maxOpenTasks: 4, supplyTimeoutMs: 300_000, taskWallMs: 900_000, maxAcceptsPerHour: 6, maxAcceptsPerDay: 24 });
    expect(workerConfigFromEnv({ ...base, WORKER_MAX_ACCEPTS_PER_HOUR: "0" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_MAX_ACCEPTS_PER_HOUR: "x" }).ok).toBe(false);
    expect(workerConfigFromEnv({ ...base, WORKER_MAX_ACCEPTS_PER_HOUR: "20", WORKER_MAX_ACCEPTS_PER_DAY: "10" }).ok).toBe(false);
  });
});

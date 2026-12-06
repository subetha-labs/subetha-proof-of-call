/**
 * Task WR3 of specs/worker-executor-tasks.md: the requester's HIRE FLOW in worker-executor mode — the real `hireWorker`
 * (`hire.ts`), the real per-hire factory and MCP adapter (`hire-transport.ts`), the real `planCall`, `resumeCall`,
 * `verifyCall` and `WorkerExecutorTransport`, against an in-process scripted worker, the WR1 worker and witness
 * doubles, the lab and Router doubles and an injected clock. No socket, no real timer.
 *
 * Covers WET-13's hire part (no valid v2 acceptance -> `mode_unavailable` before any quote, nothing run in another
 * mode), WET-19 (a sub-hire refused before anything is resolved, quoted or paid), WET-11's report texts (the one line
 * per call, design 8.4), the per-seq reservation, supply and answer v2, and the resumed hire.
 *
 * Counters are OUTSIDE the code under test: the Router double's (`quote`, `sign`, `purchase`), the worker double's
 * (`reserve`, `execute`, `state`, `received`, `admitted`), the witness double's (`registers`, `views`), the scripted
 * worker's own lists of tool calls per client, the funding key's signed texts, the factory's call count and a
 * stand-in for the old transport that counts every use. Expected values are literals.
 *
 * What a "resume" is here: a second run of the hire with NEW client, factory and transport objects over the same
 * files. The interruption of the first run is an exception raised inside it, not a killed process (real kills: WE1).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { auditTask } from "../../agents/requester/src/audit.js";
import { hireWorker, readHire, type EnsWorker, type HireApi, type HireDelegation, type HireDeps, type HireResult, type WorkerClient } from "../../agents/requester/src/hire.js";
import { workerExecutorHireDeps, type HireTransportContext, type HireTransportFactory } from "../../agents/requester/src/hire-transport.js";
import { childHomeOf } from "../../agents/requester/src/budget-tree.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf } from "../../agents/requester/src/plan-call.js";
import { ATTRIBUTED_NOTE, attributionLineOf, renderReport, reportInputFromEvidence, reportInputFromHome, reportNonClaims, verdictAttributionLine } from "../../agents/requester/src/report.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { renderTaskReport } from "../../agents/requester/src/task-report.js";
import { decideTaskVerdict, recordedCalls, verifyTask, type TaskVerdictCallRow } from "../../agents/requester/src/task-verdict.js";
import type { RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { modeNonClaims, verdictNonClaims } from "../../agents/requester/src/verdict.js";
import { recordUnverified } from "../../agents/requester/src/verify.js";
import {
  BODY_PRIVACY_STATE,
  REQUESTER_EXECUTOR_NON_CLAIMS,
  acceptanceSha256V2,
  acceptanceText,
  acceptanceTextV2,
  AGENT_ANSWER_VERSION,
  answerSha256,
  answerTextFor,
  answerTextV2,
  claimsSha256,
  childTaskIdOf,
  ENS_SIGNATURE_NON_CLAIM,
  GRANT_TEXT_HEADER,
  hireActionSha256,
  parseMandate,
  suppliedRowsSha256V2,
  taskBodyV1Of,
  TASK_NON_CLAIMS,
  WITNESS_NON_CLAIMS,
  WORKER_EXECUTOR_FORBIDDEN_PHRASES,
  workerExecutorNonClaims,
  type AcceptTaskInput,
  type AcceptTaskInputV2,
  type Mandate,
  type SupplyResultInput,
  type TaskBodyV2,
  type TaskVerdict,
} from "../../packages/protocol/src/index.js";
import { fsHooks, readJson, sha256Hex, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { ownerEntryName } from "../../packages/runtime/src/owner-lock.js";
import { sessionRecorded } from "../fakes.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";
import { CHILD_NAME, Crash, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot } from "../integration/delegated-helpers.js";
import { granteeClaim, ORIGIN, witnessDouble, workerDouble, type Clock, type WitnessDouble, type WorkerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
/** The published binary pin of these tests, and a digest that is nobody's pin. */
const PIN = "de".repeat(32);
const UNPINNED = "ee".repeat(32);
const OTHER_WITNESS = "https://other-witness.example";
const BUNDLE = Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa" }));
/** What the lab double's `payer-decrypt` writes as the response. */
const RESPONSE = '{"data":{"priceUsdcPerWeth":"3120.55"}}';

type AcceptBehaviour = "v2" | "refuse" | "v1" | "throw" | "garbage" | "other_witness" | "unpinned" | "wrong_task" | "wrong_targets" | "other_key" | "late";
type Step = { readonly seq: number; readonly apiId: string } | { readonly raw: unknown } | "done";
type Ending = "bundle" | "bundle_without_claim" | "bundle_without_statement" | "bundle_malformed_statement" | "fail";

/**
 * A scripted worker: the four hire tools and, through `callRaw`, the three execution tools answered by the WR1 worker
 * double (design 3.5's table). It signs with the worker double's key, so the address pinned for the hire is the one
 * that signs acceptances, statements and answers. Every tool call is recorded with the client it came through.
 */
class ScriptedWorker {
  accept: AcceptBehaviour = "v2";
  script: Step[] = [];
  ending: Ending = "bundle";
  answer = "ETH is 3120.55 USDC.";
  claims: { text: string; callNumber: number; quote: string }[] = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
  /** Every `accept_task` input, as received. */
  readonly accepted: unknown[] = [];
  readonly supplied: SupplyResultInput[] = [];
  /** Every tool call: the client it came through, the tool, and its arguments as sent. */
  readonly calls: { readonly client: "standard" | "large"; readonly tool: string; readonly args?: Readonly<Record<string, unknown>> }[] = [];
  /** The digest of the acceptance text this worker signed (what its statements name). */
  acceptanceSha256: string | undefined;
  /** Runs when `execute_call` arrives, before the worker double acts. */
  onExecute: (() => void) | undefined;

  constructor(
    readonly double: WorkerDouble,
    readonly witness: WitnessDouble,
    readonly world: World,
  ) {}

  client(name: "standard" | "large"): WorkerClient {
    const note = (tool: string, args?: Readonly<Record<string, unknown>>): void => {
      this.calls.push({ client: name, tool, ...(args === undefined ? {} : { args }) });
    };
    return {
      acceptTask: async (input) => {
        note("accept_task");
        return this.#accept(input);
      },
      nextAction: async () => {
        note("next_action");
        return this.#next();
      },
      supplyResult: async (input) => {
        note("supply_result");
        const known = this.supplied.find((item) => item.seq === input.seq);
        if (known !== undefined) return JSON.stringify(known) === JSON.stringify(input) ? { ok: true } : { error: "supply_conflict" };
        this.supplied.push(input);
        return { ok: true };
      },
      getResult: async () => {
        note("get_result");
        return this.#result();
      },
      callRaw: async (tool, args) => {
        note(tool, args);
        return this.#execution(tool, args);
      },
    };
  }

  toolsThrough(name: "standard" | "large"): string[] {
    return this.calls.filter((call) => call.client === name).map((call) => call.tool);
  }

  async #accept(input: AcceptTaskInput): Promise<unknown> {
    this.accepted.push(input);
    if (this.accept === "throw") throw new Error("MCP error -32602: Input validation error");
    if (this.accept === "garbage") return { accepted: "yes" };
    if (this.accept === "refuse") return { accepted: false, reason: "mode_unavailable" };
    const v2 = input as unknown as AcceptTaskInputV2;
    const sign = async (text: string): Promise<unknown> => {
      this.acceptanceSha256 = text.startsWith("SubEtha Proof of Call - task acceptance v2\n") ? acceptanceSha256V2(text) : undefined;
      const signature = this.accept === "other_key" ? await privateKeyToAccount(generatePrivateKey()).signMessage({ message: text }) : await this.double.sign(text);
      // The answer delayed past the binding's expiry.
      if (this.accept === "late") this.world.clock = input.hire.expiresAtMs;
      return { accepted: true, signer: this.double.address, signature };
    };
    if ((v2 as { executor?: unknown }).executor === undefined) return sign(acceptanceText(input.hire, input.task));
    // An old worker that drops the member it does not know and signs what it understands: a v1 acceptance.
    if (this.accept === "v1") return sign(acceptanceText(v2.hire, taskBodyV1Of(v2.task)));
    const origin = this.accept === "other_witness" ? OTHER_WITNESS : v2.executor.witnessOrigin;
    const pin = this.accept === "unpinned" ? UNPINNED : PIN;
    let task: TaskBodyV2 = v2.task;
    if (this.accept === "wrong_task") task = { ...task, instruction: `${task.instruction} And nothing else.` };
    if (this.accept === "wrong_targets") task = { ...task, apis: task.apis.map((api) => ({ ...api, target: { ...api.target, path: "/v1/other" } })) };
    return sign(acceptanceTextV2(v2.hire, task, { deliverySha256: pin, witnessOrigin: origin }));
  }

  #next(): unknown {
    for (;;) {
      const head = this.script[0];
      if (head === undefined || head === "done") return { kind: "done" };
      const seq = "raw" in head ? (head.raw as { seq?: number }).seq : head.seq;
      if (this.supplied.some((item) => item.seq === seq)) {
        this.script.shift();
        continue;
      }
      return "raw" in head ? head.raw : { kind: "call", seq: head.seq, apiId: head.apiId };
    }
  }

  async #result(): Promise<unknown> {
    const first = this.accepted[0] as AcceptTaskInput & { readonly executor?: unknown };
    const body = { taskId: first.task.taskId, answer: this.answer, claims: this.claims };
    if (first.executor === undefined) {
      const text = answerTextFor(acceptanceText(first.hire, first.task), body, []);
      return { ...body, signer: this.double.address, signature: await this.double.sign(text) };
    }
    const rows = [...this.supplied].sort((a, b) => a.seq - b.seq).map((item) => [item.seq, item.outcome, item.callNumber ?? null, (item as { responseSha256?: string }).responseSha256 ?? null] as const);
    const acceptance = acceptanceTextV2(first.hire, first.task as unknown as TaskBodyV2, { deliverySha256: PIN, witnessOrigin: ORIGIN });
    const text = answerTextV2({ acceptanceSha256: acceptanceSha256V2(acceptance), taskId: body.taskId, answerSha256: answerSha256(body.answer), claimsSha256: claimsSha256(body.claims), suppliedSha256: suppliedRowsSha256V2(rows) });
    return { ...body, signer: this.double.address, signature: await this.double.sign(text) };
  }

  /** The worker's side of a finished call: the bundle with its statement, the witness's record of the grantee's claim, the Router's session. */
  async finish(seq: number, paymentId: string): Promise<void> {
    if (this.ending === "fail") {
      await this.double.fail(seq, "session", "provider_closed");
      return;
    }
    const statement = this.ending === "bundle_without_statement" ? { statement: "none" as const } : this.ending === "bundle_malformed_statement" ? { statement: { text: "not a statement", signer: "nobody", signature: "0x00" } } : {};
    await this.double.finish(seq, BUNDLE, { acceptanceSha256: this.acceptanceSha256!, ...statement });
    if (this.ending !== "bundle_without_claim") this.witness.claim(paymentId, granteeClaim(this.witness.viewOf(paymentId)!.grantSha256, this.double.address, this.world.now(), "closed"));
    sessionRecorded(this.world.router, paymentId);
  }

  /** Whether `execute_call` is followed at once by the end of the call (default), or the call stays running. */
  finishAtOnce = true;

  async #execution(tool: string, args: Readonly<Record<string, unknown>>): Promise<string> {
    const seq = args["seq"] as number;
    if (tool === "reserve_execution") return JSON.stringify(await this.double.port.reserve(seq));
    if (tool === "execution_state") return JSON.stringify(await this.double.port.state(seq));
    if (tool !== "execute_call") throw new Error(`unexpected tool ${tool}`);
    this.onExecute?.();
    const answer = await this.double.port.execute({ seq, reservationId: args["reservationId"], grant: args["grant"], finalOrderB64: args["finalOrderB64"], target: args["target"], deadlines: args["deadlines"] } as never);
    if (answer.ok && this.finishAtOnce) await this.finish(seq, (args["grant"] as { paymentId: string }).paymentId);
    return JSON.stringify(answer);
  }
}

interface Bench {
  readonly world: World;
  readonly clock: Clock;
  readonly double: WorkerDouble;
  readonly witness: WitnessDouble;
  readonly worker: ScriptedWorker;
  readonly mandate: Mandate;
  /** Every use of the transport given as `HireDeps.transport` (the old hand-off): must stay empty in this mode. */
  readonly oldTransportUses: string[];
  /** Every context the per-hire factory was called with. */
  readonly factoryCalls: HireTransportContext[];
  /** Every method called on a transport the per-hire factory built (`reserve`, `start`, `collect`), in order. */
  readonly transportCalls: string[];
  readonly log: string[];
  /** The pauses the transport's `collect` asked for; `onTransportSleep` runs at each, before the clock moves. */
  onTransportSleep?: () => void;
  snapshot(): EnsWorker;
  /** The dependencies of one run: NEW client objects and a NEW factory over the same files. */
  deps(overrides?: Partial<HireDeps>): HireDeps;
  hire(overrides?: Partial<HireDeps>, options?: { readonly delegation?: HireDelegation; readonly requester?: string }): Promise<HireResult>;
  ledger(): ReturnType<typeof readLedger>;
  grantTextsSigned(): string[];
}

const worlds: World[] = [];
/** Real separate processes of the lock tests (`tests/runtime/owner-lock-daemon.ts`); killed after each test, and by their own deadline. */
const lockOwners: LockOwner[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const owner of lockOwners.splice(0)) await owner.kill();
  for (const world of worlds.splice(0)) await world.cleanup();
});

function newBench(): Bench {
  const world = newWorld();
  worlds.push(world);
  const clock: Clock = {
    get ms() {
      return world.clock;
    },
    set ms(value: number) {
      world.clock = value;
    },
    now: world.now,
  };
  const mandate = parseMandate(readJson(path.join(world.home, "mandate.json")));
  if (!mandate.ok) throw new Error(mandate.reason);
  const double = workerDouble(clock, { taskId: mandate.value.taskId });
  const witness = witnessDouble(clock, world.payer);
  const worker = new ScriptedWorker(double, witness, world);
  // The Router's published floor, as today's Router states it.
  world.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const oldTransportUses: string[] = [];
  const oldTransport: RequesterTransport = {
    kind: "witness",
    witnessOrigin: "https://old-witness.example",
    reserve: async () => {
      oldTransportUses.push("reserve");
      return { ok: false, reason: "old_transport_used" };
    },
    start: async () => {
      oldTransportUses.push("start");
      return { outcome: "refused", reason: "old_transport_used" };
    },
    collect: async () => {
      oldTransportUses.push("collect");
      return { earlyReason: "no_bundle" };
    },
  } as unknown as RequesterTransport;
  const bench: Bench = {
    world,
    clock,
    double,
    witness,
    worker,
    mandate: mandate.value,
    oldTransportUses,
    factoryCalls: [],
    transportCalls: [],
    log: [],
    snapshot: () => ({ kind: "ens", ensName: "research.subetha-agents.eth", chainId: 11155111, address: double.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: "https://worker.example/mcp" }, pinnedAddress: "203.0.113.5" }),
    deps: (overrides = {}) => {
      const mode = workerExecutorHireDeps({
        witness: witness.access,
        payerAddress: world.payer,
        deliveryPins: [PIN],
        now: world.now,
        signText: async (text) => {
          world.signedTexts.push(text);
          return signPersonalWithKey(world.fundingKey, text);
        },
        sleep: async (ms) => {
          bench.onTransportSleep?.();
          world.clock += Math.max(ms, 1);
        },
      });
      const transportForHire: HireTransportFactory = (ctx) => {
        bench.factoryCalls.push(ctx);
        const inner = mode.transportForHire(ctx);
        // Every method call on the per-hire transport is counted here, outside the code under test.
        return new Proxy(inner, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== "function") return value;
            return (...args: unknown[]): unknown => {
              bench.transportCalls.push(String(property));
              return (value as (...inner: unknown[]) => unknown).apply(target, args);
            };
          },
        });
      };
      return { router: world.router, lab: world.lab, transport: oldTransport, worker: worker.client("standard"), workerLarge: worker.client("large"), transportForHire, workerExecutor: mode.workerExecutor, now: world.now, sleep: world.sleep, log: (line) => bench.log.push(line), ...overrides };
    },
    hire: (overrides = {}, options = {}) =>
      hireWorker(bench.deps(overrides), { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: options.requester ?? world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000, ...(options.delegation === undefined ? {} : { delegation: options.delegation }) }),
    ledger: () => readLedger(path.join(world.home, "ledger.jsonl")),
    grantTextsSigned: () => world.signedTexts.filter((text) => text.startsWith(`${GRANT_TEXT_HEADER}\n`)),
  };
  return bench;
}

/** Nothing was quoted, signed, bought, reserved at the worker, registered or handed over, and the old transport was not touched. */
function expectNothingSpent(bench: Bench): void {
  expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
  expect({ reserve: bench.double.counts.reserve, execute: bench.double.counts.execute, state: bench.double.counts.state }).toEqual({ reserve: 0, execute: 0, state: 0 });
  expect({ describes: bench.witness.counts.describes, registers: bench.witness.counts.registers, views: bench.witness.counts.views }).toEqual({ describes: 0, registers: 0, views: 0 });
  expect(bench.world.signedTexts).toEqual([]);
  expect(bench.ledger()).toEqual([]);
  expect(bench.oldTransportUses).toEqual([]);
  expect(existsSync(path.join(bench.world.home, "calls"))).toBe(false);
}

type SavedTaskVerdict = Omit<TaskVerdict, "calls"> & { readonly calls: readonly TaskVerdictCallRow[]; readonly worker: Record<string, unknown> };
function savedTaskVerdict(bench: Bench): SavedTaskVerdict {
  return JSON.parse(readFileSync(path.join(bench.world.home, "task-verdict.json"), "utf8")) as SavedTaskVerdict;
}

describe("worker-executor hire: the whole loop", () => {
  it("v2 body with the accepted targets, v2 acceptance checked before any quote, one reservation per seq, supply and answer v2, verified and attributed", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");

    // accept_task: exactly AcceptTaskInputV2, the v2 body with the target of the hire's own HireApi.
    expect(bench.worker.accepted).toHaveLength(1);
    const accepted = bench.worker.accepted[0] as AcceptTaskInputV2;
    expect(Object.keys(accepted).sort()).toEqual(["executor", "hire", "task", "taskSecret"]);
    expect(accepted.executor).toEqual({ mode: "worker-executor", witnessOrigin: ORIGIN });
    expect(accepted.task).toEqual({ version: "subetha-task-body-v2", taskId: "task-1", instruction: "Report the ETH reference price.", apis: [{ id: "eth-price", description: "Reference ETH price in USDC", target: { scheme: "https", host: "api.example.com", port: 443, path: "/v1/price", method: "GET" } }], maxCalls: bench.mandate.maxCalls });
    expect(accepted.hire.requester).toBe(bench.world.payer);
    // The acceptance R recorded is the v2 text for ITS witness and the published pin, signed by the pinned address.
    expect(result.record.acceptance).toEqual({ text: acceptanceTextV2(accepted.hire, accepted.task, { deliverySha256: PIN, witnessOrigin: ORIGIN }), signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) as unknown as string, valid: true });

    // Money and the worker: one quote, one inbound signature, one purchase; one reservation, one hand-over, one session.
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.counts.reserve).toBe(1);
    expect(bench.double.received).toHaveLength(1);
    expect(bench.double.admitted).toBe(1);
    expect(bench.witness.counts.registers).toBe(1);
    expect(bench.witness.registered).toHaveLength(1);
    expect(bench.grantTextsSigned()).toHaveLength(1);
    // The reservation was asked for THIS seq, and the hand-over's target is the accepted one.
    expect(bench.worker.calls.find((call) => call.tool === "reserve_execution")?.args).toEqual({ taskId: "task-1", taskSecret: accepted.taskSecret, seq: 1 });
    expect(bench.double.received[0]).toMatchObject({ seq: 1, target: { host: "api.example.com", port: 443, path: "/v1/price", method: "GET" } });
    // The acceptance came before anything else: the order of the worker's tools.
    const tools = bench.worker.calls.map((call) => call.tool);
    expect(tools[0]).toBe("accept_task");
    expect(tools.indexOf("accept_task")).toBeLessThan(tools.indexOf("reserve_execution"));
    expect(tools.indexOf("reserve_execution")).toBeLessThan(tools.indexOf("execute_call"));
    // The enlarged client carried the two bundle-returning tools and nothing else; every other tool the standard one.
    expect([...new Set(bench.worker.toolsThrough("large"))].sort()).toEqual(["execute_call", "execution_state"]);
    expect([...new Set(bench.worker.toolsThrough("standard"))].sort()).toEqual(["accept_task", "get_result", "next_action", "reserve_execution", "supply_result"]);
    // The old hand-off transport was never used, and the per-hire transport was built once, for the pinned address.
    expect(bench.oldTransportUses).toEqual([]);
    expect(bench.factoryCalls).toHaveLength(1);
    expect(bench.factoryCalls[0]).toMatchObject({ home: bench.world.home, taskId: "task-1", worker: { address: bench.double.address } });
    // planCall reserved and started through it, verifyCall collected through it.
    expect(bench.transportCalls.slice(0, 3)).toEqual(["reserve", "start", "collect"]);
    expect(bench.transportCalls.filter((name) => name !== "collect" && name !== "cleanupDecided")).toEqual(["reserve", "start"]);

    // The call: planned and executed in this mode, verified, and attributed.
    const call = readJson(path.join(callDirOf(bench.world.home, 1), "call.json")) as Record<string, unknown>;
    expect(call["planned"]).toEqual({ transport: "worker-executor", witnessOrigin: ORIGIN });
    expect(call["execution"]).toMatchObject({ transport: "worker-executor", witnessOrigin: ORIGIN });
    expect(call["api"]).toEqual({ method: "GET", host: "api.example.com", port: 443, path: "/v1/price" });
    const verdict = readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json")) as Record<string, unknown>;
    expect(verdict["verified"]).toBe(true);
    expect(verdict["attribution"]).toEqual({ attributed: true, grant: true, sessionRecord: true, statement: true });
    expect(bench.ledger().find((line) => line.type === "call_verdict")).toMatchObject({ verified: true, attributed: true });

    // supply_result v2: outcome, call number, the digest of the bytes R decrypted — no text, no reason.
    const responseBytes = readFileSync(path.join(callDirOf(bench.world.home, 1), "response.bin"));
    expect(responseBytes.toString("utf8")).toBe(RESPONSE);
    expect(bench.worker.supplied).toEqual([{ taskId: "task-1", taskSecret: accepted.taskSecret, seq: 1, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(responseBytes) }]);
    expect(result.record.supplied).toEqual([{ seq: 1, outcome: "verified", callNumber: 1, responseSha256: sha256Hex(responseBytes) }]);
    expect(result.record.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning", "call_ended", "supplying", "supplied"]);
    // The v2 answer verified against R's own rows.
    expect(result.record.result).toMatchObject({ valid: true });
    expect(result.verdict?.worker).toEqual({ ensName: "research.subetha-agents.eth", address: bench.double.address, block: "7000000", acceptanceValid: true, answerSignatureValid: true });

    // The task verdict: this mode's non-claims for the release's body-privacy state, and the per-call attribution.
    const saved = savedTaskVerdict(bench);
    expect(saved.nonClaims).toEqual([...TASK_NON_CLAIMS, ...workerExecutorNonClaims(), ENS_SIGNATURE_NON_CLAIM]);
    expect(saved.nonClaims).not.toContain(WITNESS_NON_CLAIMS[0]);
    expect(saved.summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1, quotes: "all_matched" });
    expect(saved.calls[0]!.attribution).toEqual({ attributed: true });

    // R's own hire inputs, as the audit rebuilds them: the v2 body as sent and the executor member.
    const input = readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>;
    expect(input["task"]).toEqual(accepted.task);
    expect(input["executor"]).toEqual({ mode: "worker-executor", witnessOrigin: ORIGIN });
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: true, suppliedDigestsMatch: true, disagreements: [] });
    expect(audited.report.calls[0]).toMatchObject({ derivedVerified: true, attribution: { attributed: true }, disagreements: [] });
    expect(audited.report.disagreements).toBe(0);
  });

  it("two calls: each seq gets its own reservation, purchase and grant, and its own call number", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    expect(bench.worker.calls.filter((call) => call.tool === "reserve_execution").map((call) => call.args?.["seq"])).toEqual([1, 2]);
    expect(bench.double.received.map((input) => input.seq)).toEqual([1, 2]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 2, sign: 2, purchase: 2 });
    expect(bench.grantTextsSigned()).toHaveLength(2);
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([
      [1, "verified", 1],
      [2, "verified", 2],
    ]);
    expect(savedTaskVerdict(bench).calls.map((call) => call.attribution)).toEqual([{ attributed: true }, { attributed: true }]);
    expect(bench.factoryCalls).toHaveLength(1);
  });

  it("an API that is not in the task is refused without a reservation or a quote; supplied as v2 `refused` with no text", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "btc-price" }, "done"];
    bench.worker.claims = [];
    const result = await bench.hire();
    expect(result.ok && result.ended).toBe("done");
    const secret = (bench.worker.accepted[0] as AcceptTaskInputV2).taskSecret;
    expect(bench.worker.supplied).toEqual([{ taskId: "task-1", taskSecret: secret, seq: 1, outcome: "refused" }]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(bench.double.counts.reserve).toBe(0);
    expect(result.ok && result.record.result).toMatchObject({ valid: true });
  });
});

describe("WET-13 (hire part): without a valid v2 acceptance the hire is refused before any quote, and nothing runs in another mode", () => {
  const cases: readonly [string, AcceptBehaviour][] = [
    ["a worker without the capability (it refuses `mode_unavailable`)", "refuse"],
    ["a v1 acceptance (an old worker that signs what it understands)", "v1"],
    ["a tool error", "throw"],
    ["an answer that is not an acceptance", "garbage"],
    ["an acceptance for another witness", "other_witness"],
    ["an acceptance for a binary that is not a published pin", "unpinned"],
    ["an acceptance whose task sha256 is not R's own", "wrong_task"],
    ["an acceptance whose targets sha256 is not R's own", "wrong_targets"],
    ["an acceptance signed by another key", "other_key"],
    ["an acceptance that arrives after the binding expired", "late"],
  ];
  for (const [name, behaviour] of cases) {
    it(`${name} -> mode_unavailable; no quote, signature, purchase, reservation or registration`, async () => {
      const bench = newBench();
      bench.worker.accept = behaviour;
      bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      const result = await bench.hire();
      if (!result.ok) throw new Error(result.reason);
      expect(result.ended).toBe("mode_unavailable");
      expect(result.record.acceptance?.valid).toBe(false);
      expect(result.verdict?.worker).toMatchObject({ acceptanceValid: false, answerSignatureValid: false, reason: "mode_unavailable" });
      // The worker was asked once, for the acceptance, and for nothing else through either client.
      expect(bench.worker.calls.map((call) => `${call.client}:${call.tool}`)).toEqual(["standard:accept_task"]);
      expectNothingSpent(bench);

      // The hire is over. A later run asks the worker nothing and spends nothing ...
      const again = await bench.hire();
      expect(again.ok && again.ended).toBe("mode_unavailable");
      expect(bench.worker.calls).toHaveLength(1);
      // ... and the same home is never continued in another mode: a run with another mode's dependencies only is refused.
      const witnessTransport = await withGateway(bench.world);
      const { transportForHire: _factory, workerExecutor: _mode, workerLarge: _large, ...others } = bench.deps();
      const downgraded = await hireWorker({ ...others, transport: witnessTransport }, { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API] });
      expect(downgraded).toEqual({ ok: false, reason: "mode_unavailable" });
      expect(bench.worker.calls).toHaveLength(1);
      // The witness-executor path was not entered: no slot asked, no execution posted or read.
      expect({ ...bench.world.gateway!.counts }).toEqual({ posts: 0, gets: 0, slots: 0, admitted: 0 });
      expectNothingSpent(bench);
    });
  }

  it("the dependencies of the mode are required before anything is written or sent; a home is never run through the old transport", async () => {
    const without = async (name: string, change: (deps: HireDeps) => HireDeps, modeFile?: unknown): Promise<void> => {
      const bench = newBench();
      if (modeFile !== undefined) writePrivateJson(path.join(bench.world.home, "mode.json"), modeFile);
      bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      const result = await hireWorker(change(bench.deps()), { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API] });
      expect(result, name).toEqual({ ok: false, reason: "mode_unavailable" });
      expect(bench.worker.calls, name).toEqual([]);
      expect(readHire(bench.world.home), name).toBeUndefined();
      expect(existsSync(path.join(bench.world.home, "hire-input.json")), name).toBe(false);
      expectNothingSpent(bench);
    };
    const strip = (deps: HireDeps, ...keys: (keyof HireDeps)[]): HireDeps => Object.fromEntries(Object.entries(deps).filter(([key]) => !keys.includes(key as keyof HireDeps))) as unknown as HireDeps;
    const modeRecord = (mode: string): unknown => ({ version: "subetha-task-mode-v1", mode });
    await without("a home recorded in this mode, given no factory and no mode", (deps) => strip(deps, "transportForHire", "workerExecutor", "workerLarge"), modeRecord("worker-executor"));
    await without("a home recorded in this mode, given the factory but not the mode", (deps) => strip(deps, "workerExecutor"), modeRecord("worker-executor"));
    await without("the mode without the factory", (deps) => strip(deps, "transportForHire"));
    await without("the mode without the 512 KiB client", (deps) => strip(deps, "workerLarge"));
    await without("the mode with a 512 KiB client that cannot give raw tool text", (deps) => ({ ...deps, workerLarge: { ...deps.workerLarge!, callRaw: undefined } as unknown as WorkerClient }));
    await without("the mode with a standard client that cannot give raw tool text", (deps) => ({ ...deps, worker: { ...deps.worker, callRaw: undefined } as unknown as WorkerClient }));
    await without("the mode in a home recorded in requester-executor mode", (deps) => deps, modeRecord("requester-executor"));
    await without("the mode in a home recorded in witness-executor mode", (deps) => deps, modeRecord("witness-executor"));
    await without("the mode in a home whose mode record cannot be read", (deps) => deps, ["not a mode record"]);
    await without("the mode with no published pin", (deps) => ({ ...deps, workerExecutor: { deliveryPins: [], witnessOrigin: ORIGIN } }));
    await without("the mode with a pin that is not a sha256 digest", (deps) => ({ ...deps, workerExecutor: { deliveryPins: ["not-a-digest"], witnessOrigin: ORIGIN } }));
  });

  it("a transport that does not fit the hire's mode is refused when it is built: the worker is not contacted and nothing is quoted", async () => {
    // These three are only known once the factory has been called, which needs the hire record: the record exists
    // afterwards, the worker was never contacted, and nothing was spent.
    const refused = async (name: string, change: (deps: HireDeps) => HireDeps): Promise<void> => {
      const bench = newBench();
      bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      const result = await hireWorker(change(bench.deps()), { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API] });
      expect(result, name).toEqual({ ok: false, reason: "mode_unavailable" });
      expect(bench.worker.calls, name).toEqual([]);
      expectNothingSpent(bench);
    };
    const strip = (deps: HireDeps, ...keys: (keyof HireDeps)[]): HireDeps => Object.fromEntries(Object.entries(deps).filter(([key]) => !keys.includes(key as keyof HireDeps))) as unknown as HireDeps;
    await refused("the mode with a witness origin the factory's transport is not of", (deps) => ({ ...deps, workerExecutor: { deliveryPins: [PIN], witnessOrigin: OTHER_WITNESS } }));
    await refused("the mode with a factory that gives a transport of another kind", (deps) => ({ ...deps, transportForHire: () => deps.transport }));
    await refused("a worker-executor factory without the mode (no v2 acceptance could be required)", (deps) => strip(deps, "workerExecutor", "workerLarge"));
  });

  it("a requester that is not the payer's own address cannot use the mode", async () => {
    const bench = newBench();
    const result = await bench.hire({}, { requester: "sponsored:https://live.example" });
    expect(result).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(bench.worker.calls).toEqual([]);
    expectNothingSpent(bench);
  });

  it("the witness's description withdrawn between hire and call: `mode_unavailable` from the reservation step, nothing asked of the worker's executor, nothing quoted", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    bench.witness.description = { ...(bench.witness.description as Record<string, unknown>), modes: ["witness-executor", "requester-executor"] };
    const result = await bench.hire();
    expect(result.ok && result.ended).toBe("done");
    expect(result.ok && result.record.seqs[0]!.history.find((entry) => entry.state === "refused")).toMatchObject({ reason: "failed:capacity:execution_capacity:mode_unavailable" });
    expect(bench.double.counts.reserve).toBe(0);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(bench.oldTransportUses).toEqual([]);
    expect(bench.worker.supplied.map((item) => item.outcome)).toEqual(["failed"]);
  });
});

describe("no reservation, no quote", () => {
  it("the worker refuses the reservation: the call is refused before any quote, and nothing is run another way", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    bench.double.refuse.reserve.push("executor_off");
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    expect(result.record.seqs[0]!.history.find((entry) => entry.state === "refused")).toMatchObject({ reason: "failed:capacity:execution_capacity:executor_off" });
    expect(bench.double.counts.reserve).toBe(1);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect({ registers: bench.witness.counts.registers, handovers: bench.double.received.length }).toEqual({ registers: 0, handovers: 0 });
    expect(bench.transportCalls).toEqual(["reserve"]);
    expect(bench.oldTransportUses).toEqual([]);
    expect(bench.ledger().map((line) => line.type)).toEqual(["call_refused"]);
    expect(bench.worker.supplied.map((item) => item.outcome)).toEqual(["failed"]);
  });

  it("after a refused reservation the hire goes on: the next seq is bought and verified, and the refused seq cost nothing", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    bench.double.refuse.reserve.push("executor_off");
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([
      [1, "failed", undefined],
      [2, "verified", 1],
    ]);
    // One quote, one signature, one purchase, one hand-over — all for seq 2; the ledger's only reservation is call 1.
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.received.map((input) => input.seq)).toEqual([2]);
    expect(bench.ledger().map((line) => line.type).slice(0, 2)).toEqual(["call_refused", "call_reserved"]);
    expect(bench.ledger().filter((line) => line.type === "call_reserved")).toHaveLength(1);
    expect(savedTaskVerdict(bench).summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1 });
  });
});

describe("an ending is claimed only once it is durable", () => {
  for (const holder of ["a live process (then killed: its lock is taken over)", "a lock file of an older build (then removed by hand)"] as const) {
    it(`another verification holds the call's decision lock — ${holder}: nothing is supplied, the hire stops resumable, and the next run decides`, async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const lock = path.join(callDirOf(bench.world.home, 1), "verify.lock");
    // A separate process that is running already; the hook, which cannot wait, puts the lock's baton under its name
    // (with the identity that process reported), so the lock is held by a live process for every reader.
    const other = startLockOwner();
    lockOwners.push(other);
    const ready = await other.ready();
    const entry = ownerEntryName({ pid: ready.pid, ...ready.identity, atMs: Date.now(), token: "0123456789abcdef0123456789abcdef" });
    const live = holder.startsWith("a live process");
    bench.worker.onExecute = () => {
      if (!live) writeFileSync(lock, "");
      else if (existsSync(lock)) renameSync(path.join(lock, "free"), path.join(lock, entry));
      else mkdirSync(path.join(lock, entry), { recursive: true });
    };
    const first = await bench.hire();
    expect(first).toEqual({ ok: false, reason: "call_ending_not_recorded:verification_in_progress" });
    expect(bench.worker.supplied).toEqual([]);
    expect(existsSync(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toBe(false);
    expect(bench.ledger().filter((line) => line.type === "call_verdict")).toEqual([]);
    expect(readHire(bench.world.home)!.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning"]);
    expect((readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>)["ended"]).toBeUndefined();
    expect(existsSync(path.join(bench.world.home, "task-verdict.json"))).toBe(false);
    // The holder's lock is exactly as it was.
    if (live) expect(readdirSync(lock)).toEqual([entry]);
    else expect({ file: statSync(lock).isFile(), bytes: readFileSync(lock).length }).toEqual({ file: true, bytes: 0 });

    // The other verification is gone; the hire resumes the same call and decides it once. A killed process's lock is
    // taken over by the resumed hire (nobody removes it); an older build's file is never taken over and is removed
    // by hand.
    if (live) await other.kill();
    else rmSync(lock);
    bench.worker.onExecute = undefined;
    const second = await bench.hire();
    if (!second.ok) throw new Error(second.reason);
    expect(second.ended).toBe("done");
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.admitted).toBe(1);
    expect(bench.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([[1, "verified", 1]]);
    if (live) expect(readdirSync(lock)).toEqual(["free"]);
    });
  }

  it("the call's records disagree about its mode: no ending is claimed, in this run or the next; the hire is not ended", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // The reservation line loses its `planned` member while the worker runs the call.
    const ledgerFile = path.join(bench.world.home, "ledger.jsonl");
    bench.worker.onExecute = () => writeFileSync(ledgerFile, readFileSync(ledgerFile, "utf8").replace(',"planned":"worker-executor"', ""));
    for (const run of [1, 2]) {
      const result = await bench.hire();
      expect(result, `run ${run}`).toEqual({ ok: false, reason: "call_ending_not_recorded:call_record_inconsistent" });
      expect(bench.worker.supplied, `run ${run}`).toEqual([]);
      expect(existsSync(path.join(callDirOf(bench.world.home, 1), "verdict.json")), `run ${run}`).toBe(false);
      expect(bench.ledger().filter((line) => line.type === "call_verdict"), `run ${run}`).toEqual([]);
      expect((readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>)["ended"], `run ${run}`).toBeUndefined();
    }
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.admitted).toBe(1);
  });

  it("the call was decided elsewhere before the hire could record its own ending: the hire takes the recorded result and writes no second one", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    // Run 1 stops after the purchase, before the hand-over.
    class Interrupted extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      const text = Buffer.from(bytes).toString("utf8");
      if (text.includes('"type":"call_execution"') && text.includes('"outcome":"requested"')) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.hire()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
    // Run 2 comes after the session deadline: `resumeCall` ends the call. While it is still inside `resumeCall`
    // (after its own look at the ledger), another recorder decides the call.
    const sessionBy = (readJson(path.join(callDirOf(bench.world.home, 1), "call.json")) as { deadlines: { sessionBy: number } }).deadlines.sessionBy;
    bench.world.clock = sessionBy + 1;
    let elsewhere: unknown;
    const now = (): number => {
      if (elsewhere === undefined && (new Error().stack ?? "").includes("resumeCall")) elsewhere = recordUnverified({ home: bench.world.home, callNumber: 1 }, "decided_elsewhere", bench.world.now);
      return bench.world.clock;
    };
    const result = await bench.hire({ now });
    if (!result.ok) throw new Error(result.reason);
    expect(elsewhere).toMatchObject({ ok: true });
    expect(result.ended).toBe("done");
    const verdicts = bench.ledger().filter((line) => line.type === "call_verdict");
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ verified: false, unverifiedReason: "decided_elsewhere" });
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([[1, "not_verified", 1]]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.received).toEqual([]);
  });
});

describe("an existing decision is taken only after validation, by one reader", () => {
  class Interrupted extends Error {}
  /** The run stops when the hire record is about to hold a seq state named `marker` (its write fails); the call's own files are complete. */
  async function interruptedAt(bench: Bench, marker: string): Promise<void> {
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      // `hire.json` is written pretty-printed.
      if (Buffer.from(bytes).includes(`"state": "${marker}"`)) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.hire()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
  }
  /** A verified, attributed call whose verdict and ledger line are durable while the seq is still `planning`. */
  async function decidedNotSupplied(): Promise<{ bench: Bench; verdictFile: string; responseFile: string; savedDigest: string }> {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await interruptedAt(bench, "call_ended");
    const verdictFile = path.join(callDirOf(bench.world.home, 1), "verdict.json");
    const saved = JSON.parse(readFileSync(verdictFile, "utf8")) as { verified: boolean; local: { responseSha256: string } };
    expect(saved.verified).toBe(true);
    expect(bench.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(readHire(bench.world.home)!.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning"]);
    expect(bench.worker.supplied).toEqual([]);
    return { bench, verdictFile, responseFile: path.join(callDirOf(bench.world.home, 1), "response.bin"), savedDigest: saved.local.responseSha256 };
  }
  const stoppedUnusable = (result: HireResult): string => {
    expect(result.ok).toBe(false);
    const reason = result.ok ? "" : result.reason;
    expect(reason.startsWith("call_decision_not_usable:")).toBe(true);
    return reason;
  };
  /** After the record is repaired the hire resumes and supplies once, with the validated verdict's digest. */
  async function resumesAndSuppliesOnce(bench: Bench, savedDigest: string): Promise<void> {
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    const secret = (bench.worker.accepted[0] as AcceptTaskInputV2).taskSecret;
    expect(bench.worker.supplied).toEqual([{ taskId: "task-1", taskSecret: secret, seq: 1, outcome: "verified", callNumber: 1, responseSha256: savedDigest }]);
    expect(bench.worker.calls.filter((call) => call.tool === "supply_result")).toHaveLength(1);
    expect(bench.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.admitted).toBe(1);
  }

  it("a valid verified decision (`resumeCall` says decided) is taken over: supplied `verified` once, with the validated verdict's digest", async () => {
    const { bench, savedDigest, responseFile } = await decidedNotSupplied();
    expect(sha256Hex(readFileSync(responseFile))).toBe(savedDigest);
    await resumesAndSuppliesOnce(bench, savedDigest);
  });

  const corruptions: readonly [string, (files: { verdictFile: string; responseFile: string }) => () => void][] = [
    [
      "the saved verdict is of another order while the ledger says verified",
      ({ verdictFile }) => {
        const original = readFileSync(verdictFile, "utf8");
        writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(original) as Record<string, unknown>), orderId: "f".repeat(64) }));
        return () => writeFileSync(verdictFile, original);
      },
    ],
    [
      "response.bin was changed after the verdict",
      ({ responseFile }) => {
        const original = readFileSync(responseFile);
        writeFileSync(responseFile, '{"data":{"priceUsdcPerWeth":"9999.99"}}');
        return () => writeFileSync(responseFile, original);
      },
    ],
    [
      "the verdict file is missing",
      ({ verdictFile }) => {
        const original = readFileSync(verdictFile, "utf8");
        rmSync(verdictFile);
        return () => writeFileSync(verdictFile, original);
      },
    ],
  ];
  for (const [name, corrupt] of corruptions) {
    it(`${name}: the run stops, nothing is supplied (not even \`not_verified\`); after the repair the hire supplies once`, async () => {
      const { bench, verdictFile, responseFile, savedDigest } = await decidedNotSupplied();
      const repair = corrupt({ verdictFile, responseFile });
      for (const run of [1, 2]) {
        stoppedUnusable(await bench.hire());
        expect(bench.worker.supplied, `run ${run}`).toEqual([]);
        expect(readHire(bench.world.home)!.seqs[0]!.history.map((entry) => entry.state), `run ${run}`).toEqual(["received", "planning"]);
        expect((readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>)["ended"], `run ${run}`).toBeUndefined();
      }
      expect(bench.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
      repair();
      await resumesAndSuppliesOnce(bench, savedDigest);
    });
  }

  it("the seq already says `call_ended` and the response is changed before the supply is built: nothing is supplied until it is repaired", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await interruptedAt(bench, "supplying");
    expect(readHire(bench.world.home)!.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning", "call_ended"]);
    const responseFile = path.join(callDirOf(bench.world.home, 1), "response.bin");
    const original = readFileSync(responseFile);
    const savedDigest = sha256Hex(original);
    writeFileSync(responseFile, '{"data":{"priceUsdcPerWeth":"9999.99"}}');
    stoppedUnusable(await bench.hire());
    expect(bench.worker.supplied).toEqual([]);
    writeFileSync(responseFile, original);
    await resumesAndSuppliesOnce(bench, savedDigest);
  });

  it("`already_decided` with a saved verdict that does not validate: the run stops and nothing is supplied", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      const text = Buffer.from(bytes).toString("utf8");
      if (text.includes('"type":"call_execution"') && text.includes('"outcome":"requested"')) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.hire()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
    const callFile = path.join(callDirOf(bench.world.home, 1), "call.json");
    bench.world.clock = (readJson(callFile) as { deadlines: { sessionBy: number } }).deadlines.sessionBy + 1;
    const verdictFile = path.join(callDirOf(bench.world.home, 1), "verdict.json");
    let elsewhere = false;
    // Another recorder decides the call while `resumeCall` is running, and the verdict file it wrote is then damaged.
    const now = (): number => {
      if (!elsewhere && (new Error().stack ?? "").includes("resumeCall")) {
        elsewhere = true;
        expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "decided_elsewhere", bench.world.now)).toMatchObject({ ok: true });
        writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(readFileSync(verdictFile, "utf8")) as Record<string, unknown>), orderId: "f".repeat(64) }));
      }
      return bench.world.clock;
    };
    stoppedUnusable(await bench.hire({ now }));
    expect(elsewhere).toBe(true);
    expect(bench.worker.supplied).toEqual([]);
    expect(bench.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
  });
});

describe("the interrupted-reservation repair (delegated mode, witness transport) takes an existing verdict only after validation", () => {
  const action = hireActionOf({ seq: 1 });
  const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));
  /** A nested hire stopped after the tree's reservation line and before the child home's own (DB-7 b). */
  async function reservedInTreeOnly() {
    const d = await newDelegatedWorld();
    worlds.push(d.world);
    const root = new DelegatingWorker(ROOT_NAME);
    const child = new DelegatingWorker(CHILD_NAME);
    const ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
    root.script = [{ hire: action }, "done"];
    root.claims = [];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    child.claims = [];
    await expect(
      runRoot(d, root, ports, {
        patchTree: (tree) => {
          const reserve = tree.reserve.bind(tree);
          (tree as unknown as { reserve: unknown }).reserve = (...args: Parameters<typeof reserve>) => {
            const out = reserve(...args);
            if (!out.ok) return out;
            throw new Crash("reserve");
          };
        },
      }),
    ).rejects.toBeInstanceOf(Crash);
    const home = childHomeOf(d.world.home, childTaskId);
    return { d, root, child, ports, home, restart: () => runRoot(d, root, ports) };
  }
  /** The repair runs up to its verdict (file and ledger line durable) and stops before the seq says so. */
  async function repairedUpToTheVerdict() {
    const state = await reservedInTreeOnly();
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"reason": "failed:reservation_interrupted"')) throw new Crash("seq");
      return realWrite(fd, bytes, offset, length);
    });
    await expect(state.restart()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    const verdicts = readLedger(path.join(state.home, "ledger.jsonl")).filter((line) => line.type === "call_verdict");
    expect(verdicts).toMatchObject([{ verified: false, unverifiedReason: "reservation_interrupted" }]);
    expect(state.child.supplied).toEqual([]);
    return state;
  }

  it("an existing valid verdict of the repair is taken over: `failed` supplied once, no second verdict line, nothing signed", async () => {
    const state = await repairedUpToTheVerdict();
    const { result } = await state.restart();
    expect(result.ok && result.ended).toBe("done");
    expect(state.child.supplied).toMatchObject([{ seq: 1, outcome: "failed", reason: "reservation_interrupted" }]);
    expect(readLedger(path.join(state.home, "ledger.jsonl")).filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(state.d.world.router.counts.sign).toBe(0);
  });

  it("an existing verdict that does not validate (another order; file missing): nothing is supplied for the seq", async () => {
    for (const damage of ["other_order", "missing"] as const) {
      const state = await repairedUpToTheVerdict();
      const verdictFile = path.join(callDirOf(state.home, 1), "verdict.json");
      const original = readFileSync(verdictFile, "utf8");
      if (damage === "missing") rmSync(verdictFile);
      else writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(original) as Record<string, unknown>), orderId: "f".repeat(64) }));
      await state.restart().catch(() => undefined);
      expect(state.child.supplied, damage).toEqual([]);
      expect(readHire(state.home)!.seqs[0]!.history.map((entry) => entry.state), damage).toEqual(["received", "planning"]);
      expect(readLedger(path.join(state.home, "ledger.jsonl")).filter((line) => line.type === "call_verdict"), damage).toHaveLength(1);
      expect(state.d.world.router.counts.sign, damage).toBe(0);
    }
  });
});

describe("a resumed hire re-verifies the saved acceptance before any new spending", () => {
  it("the saved signature was replaced (text and `valid` kept): no new call is reserved, quoted, signed, bought or registered", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    let stop = false;
    expect(await bench.hire({ shouldStop: () => stop, onAccepted: () => (stop = true) })).toEqual({ ok: false, reason: "requester_stopping" });
    const hireFile = path.join(bench.world.home, "hire.json");
    const record = JSON.parse(readFileSync(hireFile, "utf8")) as { acceptance: { text: string; signature: string; valid: boolean } };
    expect(record.acceptance.valid).toBe(true);
    // A well-formed signature over the same text by a key that is not the worker's.
    record.acceptance.signature = await privateKeyToAccount(generatePrivateKey()).signMessage({ message: record.acceptance.text });
    writeFileSync(hireFile, JSON.stringify(record));

    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.record.seqs[0]!.history.find((entry) => entry.state === "refused")).toMatchObject({ reason: "failed:mode_unavailable" });
    expect(bench.worker.supplied.map((item) => item.outcome)).toEqual(["failed"]);
    expect(bench.worker.calls.filter((call) => call.tool === "accept_task")).toHaveLength(1);
    expectNothingSpent(bench);
    expect(bench.transportCalls).toEqual([]);
  });
});

describe("the three other modes are unchanged: no target, no executor member, no second client", () => {
  it("a witness-mode hire sends the v1 body without targets and never calls a raw tool", async () => {
    const bench = newBench();
    const transport = await withGateway(bench.world);
    bench.worker.script = ["done"];
    bench.worker.claims = [];
    const large = bench.worker.client("large");
    const result = await hireWorker(
      { router: bench.world.router, lab: bench.world.lab, transport, worker: bench.worker.client("standard"), workerLarge: large, now: bench.world.now, sleep: bench.world.sleep },
      { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    const accepted = bench.worker.accepted[0] as Record<string, unknown>;
    expect(Object.keys(accepted).sort()).toEqual(["hire", "task", "taskSecret"]);
    expect(accepted["task"]).toEqual({ taskId: "task-1", instruction: "Report the ETH reference price.", apis: [{ id: "eth-price", description: "Reference ETH price in USDC" }], maxCalls: bench.mandate.maxCalls });
    expect(JSON.stringify(bench.worker.accepted)).not.toContain("api.example.com");
    expect(bench.worker.toolsThrough("large")).toEqual([]);
    expect(bench.worker.calls.map((call) => call.tool).filter((tool) => tool.includes("execut"))).toEqual([]);
    expect(result.verdict?.nonClaims).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM]);
    const input = readJson(path.join(bench.world.home, "hire-input.json")) as Record<string, unknown>;
    expect(Object.keys(input).sort()).toEqual(["apis", "ended", "hire", "requests", "task", "taskSecret", "version"]);
  });

  it("a hire created in another mode is never continued in worker-executor mode", async () => {
    const bench = newBench();
    const transport = await withGateway(bench.world);
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // The first run stops right after the (v1) acceptance.
    let stop = false;
    const first = await hireWorker(
      { router: bench.world.router, lab: bench.world.lab, transport, worker: bench.worker.client("standard"), now: bench.world.now, sleep: bench.world.sleep, shouldStop: () => stop, onAccepted: () => (stop = true) },
      { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API] },
    );
    expect(first).toEqual({ ok: false, reason: "requester_stopping" });
    const calls = bench.worker.calls.length;
    expect(await bench.hire()).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(bench.worker.calls).toHaveLength(calls);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(bench.double.counts.reserve).toBe(0);
  });
});

describe("WET-19: a sub-hire is refused in this mode before anything is resolved, quoted or paid", () => {
  it("the worker's `hire` action is answered at its seq with a refusal recorded as hire_not_allowed; no resolution, quote, payment or ledger line", async () => {
    const bench = newBench();
    bench.worker.script = [{ raw: hireActionOf({ seq: 1 }) }, "done"];
    bench.worker.claims = [];
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    expect(result.record.seqs).toHaveLength(1);
    expect(result.record.seqs[0]).toMatchObject({ seq: 1, apiId: "(hire)" });
    expect(result.record.seqs[0]!.history.map((entry) => (entry.state === "refused" ? `refused:${entry.reason}` : entry.state))).toEqual(["received", "refused:hire_not_allowed", "supplying", "supplied"]);
    const secret = (bench.worker.accepted[0] as AcceptTaskInputV2).taskSecret;
    expect(bench.worker.supplied).toEqual([{ taskId: "task-1", taskSecret: secret, seq: 1, outcome: "refused" }]);
    expect(bench.log.filter((line) => line.includes("hire_not_allowed"))).toHaveLength(1);
    // Resolver, Router and ledger: nothing. No child home, no budget tree, no hire seqs.
    expectNothingSpent(bench);
    for (const name of ["children", "tree.jsonl", "hire-seqs.json"]) expect(existsSync(path.join(bench.world.home, name)), name).toBe(false);
    expect(bench.worker.toolsThrough("large")).toEqual([]);
  });

  it("the hire goes on after the refusal: the worker's own call at the next seq is bought and verified; a call at the refused seq is a seq conflict", async () => {
    const bench = newBench();
    bench.worker.script = [{ raw: hireActionOf({ seq: 1 }) }, { seq: 2, apiId: "eth-price" }, "done"];
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    expect(result.ended).toBe("done");
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome])).toEqual([
      [1, "refused"],
      [2, "verified"],
    ]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.received.map((input) => input.seq)).toEqual([2]);

    const conflict = newBench();
    // The worker asks to hire at seq 1 and then, without taking the answer, asks for a call at the same seq.
    let asked = 0;
    const standard = conflict.worker.client("standard");
    const worker: WorkerClient = { ...standard, nextAction: async () => ((asked += 1) === 1 ? hireActionOf({ seq: 1 }) : { kind: "call", seq: 1, apiId: "eth-price" }), supplyResult: async () => ({ ok: true }) };
    const ended = await conflict.hire({ worker });
    expect(ended.ok && ended.ended).toBe("seq_conflict");
    expect({ ...conflict.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(conflict.double.counts.reserve).toBe(0);
  });

  it("a hire created with the delegated option is refused hire_not_allowed before anything is written, resolved or sent", async () => {
    const bench = newBench();
    const resolved: string[] = [];
    // A tree and child ports that fail the test if anything touches them.
    const delegation = {
      terms: { version: "subetha-delegated-terms-v1", rootTaskId: "task-1", depth: 0, maxDepth: 1, maxChildren: 1, budget: { total: bench.mandate.totalMax, perCall: bench.mandate.perCallMaxTotal, maxCalls: bench.mandate.maxCalls, expiresAtMs: bench.mandate.expiresAtMs }, childNames: ["worker-01.subetha-agents.eth"] },
      tree: new Proxy({}, { get: () => { throw new Error("the budget tree was touched"); } }),
      allowedNames: ["worker-01.subetha-agents.eth"],
      children: { resolve: async (name: string) => { resolved.push(name); return { ok: false as const, reason: "never" }; }, run: async () => { resolved.push("run"); return { ok: false as const, reason: "never" }; } },
    } as unknown as HireDelegation;
    const result = await bench.hire({}, { delegation });
    expect(result).toEqual({ ok: false, reason: "hire_not_allowed" });
    expect(resolved).toEqual([]);
    expect(bench.worker.calls).toEqual([]);
    expect(readHire(bench.world.home)).toBeUndefined();
    expectNothingSpent(bench);
  });
});

describe("a resumed hire builds the same transport from the recorded snapshot and never runs on the old one", () => {
  it("stopped after the acceptance: the next run asks for no second acceptance, builds the per-hire transport again and runs the call through it", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    let stop = false;
    const first = await bench.hire({ shouldStop: () => stop, onAccepted: () => (stop = true) });
    expect(first).toEqual({ ok: false, reason: "requester_stopping" });
    expect(bench.worker.calls.map((call) => call.tool)).toEqual(["accept_task"]);
    expectNothingSpent(bench);

    const second = await bench.hire();
    if (!second.ok) throw new Error(second.reason);
    expect(second.ended).toBe("done");
    expect(bench.worker.calls.filter((call) => call.tool === "accept_task")).toHaveLength(1);
    // One factory call per run, each for the address recorded in the hire record.
    expect(bench.factoryCalls.map((ctx) => ctx.worker.address)).toEqual([bench.double.address, bench.double.address]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(savedTaskVerdict(bench).calls[0]!.attribution).toEqual({ attributed: true });
    expect(bench.oldTransportUses).toEqual([]);
  });

  it("interrupted after the hand-over: the next run resumes that call through a new per-hire transport — no second purchase, grant or session", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // The worker admits the hand-over and is still running when this requester's run stops: the answer of the
    // hand-over has arrived, and the ledger line that records it (`call_execution` `started`) is never written.
    bench.worker.finishAtOnce = false;
    class Interrupted extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      const text = Buffer.from(bytes).toString("utf8");
      if (text.includes('"type":"call_execution"') && text.includes('"outcome":"started"')) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.hire()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.admitted).toBe(1);
    expect(bench.ledger().filter((line) => line.type === "call_execution").map((line) => (line as { outcome?: string }).outcome)).toEqual(["requested"]);
    expect(existsSync(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toBe(false);
    expect(readHire(bench.world.home)!.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning"]);
    const paymentId = bench.witness.registered[0]!.paymentId;

    // The worker finishes while no requester process runs.
    await bench.worker.finish(1, paymentId);
    const resumed = await bench.hire();
    if (!resumed.ok) throw new Error(resumed.reason);
    expect(resumed.ended).toBe("done");
    // Never a second quote, inbound signature or purchase; one grant signed; one session at the worker.
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.grantTextsSigned()).toHaveLength(1);
    expect(bench.double.admitted).toBe(1);
    expect(bench.double.received).toHaveLength(1);
    expect(new Set(bench.witness.registered.map((grant) => JSON.stringify(grant))).size).toBe(1);
    expect(bench.worker.calls.filter((call) => call.tool === "accept_task")).toHaveLength(1);
    expect(bench.worker.calls.filter((call) => call.tool === "reserve_execution")).toHaveLength(1);
    expect(bench.factoryCalls).toHaveLength(2);
    expect(bench.oldTransportUses).toEqual([]);
    expect([...new Set(bench.worker.toolsThrough("large"))].sort()).toEqual(["execute_call", "execution_state"]);
    expect(readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: true } });
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([[1, "verified", 1]]);
  });

  it("interrupted after the purchase and before the hand-over: the next run registers and hands over through the new per-hire transport, once", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // The run stops when it is about to record that the execution is requested: paid and finalized, nothing
    // registered at the witness, nothing handed to the worker.
    class Interrupted extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      const text = Buffer.from(bytes).toString("utf8");
      if (text.includes('"type":"call_execution"') && text.includes('"outcome":"requested"')) throw new Interrupted();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.hire()).rejects.toBeInstanceOf(Interrupted);
    vi.restoreAllMocks();
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect({ registers: bench.witness.counts.registers, handovers: bench.double.received.length, admitted: bench.double.admitted }).toEqual({ registers: 0, handovers: 0, admitted: 0 });
    expect(bench.grantTextsSigned()).toEqual([]);
    expect(bench.transportCalls).toEqual(["reserve"]);

    // The next run: the call is resumed (`resumeCall`) and verified (`verifyCall`) through the per-hire transport
    // built in THIS run — its `start` is asked once and then its `collect`.
    const resumed = await bench.hire();
    if (!resumed.ok) throw new Error(resumed.reason);
    expect(resumed.ended).toBe("done");
    expect(bench.transportCalls.filter((name) => name === "start")).toEqual(["start"]);
    expect(bench.transportCalls.slice(1, 3)).toEqual(["start", "collect"]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect({ registers: bench.witness.counts.registers, handovers: bench.double.received.length, admitted: bench.double.admitted }).toEqual({ registers: 1, handovers: 1, admitted: 1 });
    expect(bench.grantTextsSigned()).toHaveLength(1);
    expect(bench.worker.calls.filter((call) => call.tool === "reserve_execution")).toHaveLength(1);
    expect(bench.factoryCalls).toHaveLength(2);
    expect(bench.oldTransportUses).toEqual([]);
    expect(readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: true } });
    expect(bench.worker.supplied.map((item) => [item.seq, item.outcome, item.callNumber])).toEqual([[1, "verified", 1]]);
  });

  it("a hire created in this mode, run again without the mode's dependencies, is refused and stays resumable", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    let stop = false;
    expect(await bench.hire({ shouldStop: () => stop, onAccepted: () => (stop = true) })).toEqual({ ok: false, reason: "requester_stopping" });
    const witnessTransport = await withGateway(bench.world);
    const { transportForHire: _factory, workerExecutor: _mode, workerLarge: _large, ...others } = bench.deps();
    const refused = await hireWorker({ ...others, transport: witnessTransport }, { home: bench.world.home, handoffDir: bench.world.handoff, trust: "lab-fixture-ca", worker: bench.snapshot(), requester: bench.world.payer, instruction: "Report the ETH reference price.", apis: [API] });
    expect(refused).toEqual({ ok: false, reason: "mode_unavailable" });
    expect({ ...bench.world.gateway!.counts }).toEqual({ posts: 0, gets: 0, slots: 0, admitted: 0 });
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    // Not marked ended: the right dependencies finish it.
    const done = await bench.hire();
    expect(done.ok && done.ended).toBe("done");
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
  });

  it("resumed with a pin list that no longer holds the accepted binary: no new call is quoted", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    bench.worker.claims = [];
    let stop = false;
    expect(await bench.hire({ shouldStop: () => stop, onAccepted: () => (stop = true) })).toEqual({ ok: false, reason: "requester_stopping" });
    const result = await bench.hire({ workerExecutor: { deliveryPins: [UNPINNED], witnessOrigin: ORIGIN } });
    if (!result.ok) throw new Error(result.reason);
    expect(result.record.seqs[0]!.history.find((entry) => entry.state === "refused")).toMatchObject({ reason: "failed:mode_unavailable" });
    expect(bench.worker.supplied.map((item) => item.outcome)).toEqual(["failed"]);
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    expect(bench.double.counts.reserve).toBe(0);
  });
});

describe("WET-11 (report texts): one line per call, by predicate; no sentence about who ran a call that is not attributed", () => {
  /** The sentences of the attributed note (the mode's non-claims, printed on every page, use other words). */
  const WHO_RAN = ["The witness recorded that it authenticated", "connected it to the purchase", "signed a statement naming this proof", ATTRIBUTED_NOTE];

  async function finished(ending: Ending): Promise<{ bench: Bench; report: string; taskReport: string; verdict: SavedTaskVerdict }> {
    const bench = newBench();
    bench.worker.ending = ending;
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    if (ending !== "bundle") bench.worker.claims = [];
    const result = await bench.hire();
    if (!result.ok) throw new Error(result.reason);
    const ledger = bench.ledger();
    const report = renderReport(reportInputFromHome(bench.world.home, readJson(path.join(bench.world.home, "mandate.json")), ledger, { consumed: 0n, calls: 1, verifiedCalls: ending === "fail" ? 0 : 1 }));
    const verdict = savedTaskVerdict(bench);
    const taskReport = renderTaskReport({ mandate: bench.mandate, verdict, instruction: "Report the ETH reference price.", trace: [] });
    return { bench, report, taskReport, verdict };
  }

  it("verified and attributed: `verified; worker attributed` in the task verdict's row and on both pages, with the authenticated-and-connected note", async () => {
    const { report, taskReport, verdict } = await finished("bundle");
    expect(verdict.calls[0]!.attribution).toEqual({ attributed: true });
    for (const page of [report, taskReport]) {
      expect(page).toContain("Worker attribution: <code>verified; worker attributed</code>");
      expect(page).toContain("authenticated a request signed by the worker&#39;s key under the requester&#39;s grant and connected it to the purchase&#39;s Verifier");
      expect(page).not.toMatch(/opened the session|received the response|ran the session on/);
      for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(page.toLowerCase()).not.toContain(phrase);
    }
    // Both pages print this mode's non-claims for the release's body-privacy state, and never the witness list.
    for (const line of workerExecutorNonClaims()) expect(report).toContain(line.replace(/'/g, "&#39;"));
    expect(report).not.toContain(WITNESS_NON_CLAIMS[0]!.replace(/'/g, "&#39;"));
    for (const line of workerExecutorNonClaims()) expect(taskReport).toContain(line.replace(/'/g, "&#39;"));
  });

  it("verified, the witness recorded no grantee claim: `verified; worker not attributed (missing: session record)` and nothing about who ran it", async () => {
    const { bench, report, taskReport, verdict } = await finished("bundle_without_claim");
    expect(readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: false, grant: true, sessionRecord: false, statement: true } });
    expect(verdict.calls[0]!.attribution).toEqual({ attributed: false, missing: ["session_record"] });
    expect(verdict.summary.verifiedCalls).toBe(1);
    for (const page of [report, taskReport]) {
      expect(page).toContain("Worker attribution: <code>verified; worker not attributed (missing: session record)</code>");
      for (const phrase of WHO_RAN) expect(page).not.toContain(phrase);
    }
  });

  for (const ending of ["bundle_without_statement", "bundle_malformed_statement"] as const) {
    it(`${ending}: the bundle reaches the transport through the adapter; verified; worker not attributed (missing: statement)`, async () => {
      const { bench, report, taskReport, verdict } = await finished(ending);
      expect(readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json"))).toMatchObject({ verified: true, attribution: { attributed: false, grant: true, sessionRecord: true, statement: false } });
      expect(verdict.calls[0]!.attribution).toEqual({ attributed: false, missing: ["statement"] });
      expect(bench.worker.supplied.map((item) => item.outcome)).toEqual(["verified"]);
      for (const page of [report, taskReport]) {
        expect(page).toContain("Worker attribution: <code>verified; worker not attributed (missing: statement)</code>");
        for (const phrase of WHO_RAN) expect(page).not.toContain(phrase);
      }
    });
  }

  it("not verified: `not verified (<reason>)`, never attributed, nothing about who ran it", async () => {
    const { bench, report, taskReport, verdict } = await finished("fail");
    const saved = readJson(path.join(callDirOf(bench.world.home, 1), "verdict.json")) as { verified: boolean; unverifiedReason: string; attribution: unknown };
    expect(saved.verified).toBe(false);
    expect(saved.attribution).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" });
    expect(verdict.calls[0]!.attribution).toEqual({ attributed: false });
    const secret = (bench.worker.accepted[0] as AcceptTaskInputV2).taskSecret;
    expect(bench.worker.supplied).toEqual([{ taskId: "task-1", taskSecret: secret, seq: 1, outcome: "not_verified", callNumber: 1 }]);
    for (const page of [report, taskReport]) {
      expect(page).toContain(`Worker attribution: <code>not verified (${saved.unverifiedReason})</code>`);
      expect(page).not.toContain("worker attributed");
      for (const phrase of WHO_RAN) expect(page).not.toContain(phrase);
    }
    // Paid once, charged once, never repeated.
    expect({ ...bench.world.router.counts }).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(bench.double.admitted).toBe(1);
  });

  it("the line's rules, case by case", () => {
    expect(attributionLineOf({ verified: true, attributed: true, grant: true, sessionRecord: true, statement: true })).toBe("verified; worker attributed");
    expect(attributionLineOf({ verified: true, attributed: false, grant: true, sessionRecord: true, statement: false })).toBe("verified; worker not attributed (missing: statement)");
    expect(attributionLineOf({ verified: true, attributed: false, grant: false, sessionRecord: false, statement: true })).toBe("verified; worker not attributed (missing: grant, session record)");
    // A statement that contradicts itself is never read as attributed.
    expect(attributionLineOf({ verified: true, attributed: true, grant: true, sessionRecord: false, statement: true })).toBe("verified; worker not attributed (missing: session record)");
    expect(attributionLineOf({ verified: true, attributed: false, grant: true, sessionRecord: true, statement: true })).toBe("verified; worker not attributed (missing: grant, session record, statement)");
    // A call that is not verified is never attributed, whatever the member says.
    expect(attributionLineOf({ verified: false, reason: "no_bundle", attributed: true, grant: true, sessionRecord: true, statement: true })).toBe("not verified (no_bundle)");
    expect(attributionLineOf({ verified: false, reason: null })).toBe("not verified (not_verified)");
    // A task verdict's row lists the missing pieces.
    expect(attributionLineOf({ verified: true, attributed: false, missing: ["statement", "grant"] })).toBe("verified; worker not attributed (missing: grant, statement)");
    expect(attributionLineOf({ verified: true, attributed: true, missing: [] })).toBe("verified; worker attributed");
    expect(attributionLineOf({ verified: true, attributed: true, missing: ["grant"] })).toBe("verified; worker not attributed (missing: grant)");
    // A verdict of another mode has no line at all.
    expect(verdictAttributionLine({ verified: true, unverifiedReason: null })).toBeUndefined();
    expect(verdictAttributionLine({ verified: true, unverifiedReason: "x", attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } })).toBe("not verified (x)");
  });

  it("verdicts and rows of the other modes are printed exactly as before", () => {
    const witnessVerdict = { callNumber: 1, verified: true, unverifiedReason: null, nonClaims: [WITNESS_NON_CLAIMS[0]], amounts: {} };
    const page = renderReport({ mandate: { allow: [] }, verdicts: [witnessVerdict], ledger: { consumed: "0", calls: 1, verifiedCalls: 1, events: [] } });
    expect(page).not.toContain("Worker attribution");
    expect(reportNonClaims([witnessVerdict])).not.toEqual(verdictNonClaims("worker-executor"));
    expect(reportNonClaims([{ ...witnessVerdict, attribution: { attributed: false } }])).toBe(verdictNonClaims("worker-executor"));
  });
});

describe("the task verdict's per-call attribution comes from the call's own verdict and the ledger, and never exceeds `verified`", () => {
  it("a row is attributed only with the saved member and the ledger line agreeing; calls of other modes carry no attribution", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await bench.hire();
    const home = bench.world.home;
    const rows = (): unknown[] => recordedCalls(home, bench.ledger()).map((call) => call.attribution);
    expect(rows()).toEqual([{ attributed: true }]);

    // The ledger's verdict line without `attributed`: nothing of the saved member is relied on.
    const ledgerFile = path.join(home, "ledger.jsonl");
    const original = readFileSync(ledgerFile, "utf8");
    writeFileSync(ledgerFile, original.replace('"attributed":true', '"attributed":false'));
    expect(rows()).toEqual([{ attributed: false, missing: ["grant", "session_record", "statement"] }]);
    writeFileSync(ledgerFile, original);

    // The saved member without one piece of evidence.
    const verdictFile = path.join(callDirOf(home, 1), "verdict.json");
    const verdict = JSON.parse(readFileSync(verdictFile, "utf8")) as Record<string, any>;
    writeFileSync(verdictFile, JSON.stringify({ ...verdict, attribution: { attributed: true, grant: true, sessionRecord: true, statement: false } }));
    expect(rows()).toEqual([{ attributed: false, missing: ["statement"] }]);
    writeFileSync(verdictFile, JSON.stringify(verdict));

    // The response R decrypted is gone: the row is not verified, so it is not attributed either.
    const responseFile = path.join(callDirOf(home, 1), "response.bin");
    const response = readFileSync(responseFile);
    writeFileSync(responseFile, Buffer.alloc(70 * 1024));
    const without = recordedCalls(home, bench.ledger());
    expect(without[0]).toMatchObject({ verified: false, attribution: { attributed: false } });
    // Even a caller that hands `decideTaskVerdict` an attributed row for a call that is not verified gets no attribution.
    const forced = decideTaskVerdict({ mandate: bench.mandate, ledger: bench.ledger(), calls: [{ ...without[0]!, attribution: { attributed: true } }], witness: { ensWorker: true, mode: "worker-executor" } }) as SavedTaskVerdict;
    expect(forced.calls[0]!.attribution).toEqual({ attributed: false });
    writeFileSync(responseFile, response);

    // The local-worker path over the same home: this mode's lines (no ENS line), never another mode's list.
    writePrivateJson(path.join(bench.world.handoff, "answer.json"), { version: AGENT_ANSWER_VERSION, taskId: "task-1", answer: "ETH is 3120.55 USDC.", claims: [] });
    const local = verifyTask({ home, handoffDir: bench.world.handoff });
    if (!local.ok) throw new Error(local.reason);
    expect(local.verdict.nonClaims).toEqual([...TASK_NON_CLAIMS, ...workerExecutorNonClaims()]);
    expect((local.verdict.calls[0] as { attribution?: unknown }).attribution).toEqual({ attributed: true });
  });

  it("neither report claims attribution, or verification, that the ledger does not bear out", async () => {
    const bench = newBench();
    bench.worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await bench.hire();
    const home = bench.world.home;
    const ledgerFile = path.join(home, "ledger.jsonl");
    const verdictFile = path.join(callDirOf(home, 1), "verdict.json");
    const original = readFileSync(ledgerFile, "utf8");
    const savedVerdict = readFileSync(verdictFile, "utf8");
    const mandate = readJson(path.join(home, "mandate.json"));
    const callReport = (): string => renderReport(reportInputFromHome(home, mandate, bench.ledger(), { consumed: 0n, calls: 1, verifiedCalls: 1 }));
    // The same call as an evidence file states it (`{ api, call1, ledger: { …, events } }`): the other input builder.
    const evidenceReport = (): string => {
      const input = reportInputFromEvidence({ api: "GET https://api.example.com/v1/price", call1: JSON.parse(readFileSync(verdictFile, "utf8")) as unknown, ledger: { taskId: "task-1", consumed: "0", calls: 1, verifiedCalls: 1, events: bench.ledger() } });
      if (input === undefined) throw new Error("evidence input");
      return renderReport(input);
    };
    // The task report as the requester decides it NOW from its records (the saved task verdict is one such decision).
    const taskReport = (): string => {
      const answer = readJson(path.join(home, "worker-answer.json")) as never;
      const verdict = decideTaskVerdict({ mandate: bench.mandate, ledger: bench.ledger(), calls: recordedCalls(home, bench.ledger()), answer, witness: { ensWorker: true, mode: "worker-executor" } });
      return renderTaskReport({ mandate: bench.mandate, verdict, instruction: "", trace: [] });
    };
    const NOTE = "The witness recorded that it authenticated";
    const ATTRIBUTED = "<code>verified; worker attributed</code>";
    for (const page of [callReport(), evidenceReport(), taskReport()]) {
      expect(page).toContain(ATTRIBUTED);
      expect(page).toContain(NOTE);
    }
    const cases: readonly [string, () => void, string][] = [
      ["the ledger's verdict line says not attributed", () => writeFileSync(ledgerFile, original.replace('"attributed":true', '"attributed":false')), "<code>verified; worker not attributed (missing: grant, session record, statement)</code>"],
      ["the ledger has no verdict line of the call", () => writeFileSync(ledgerFile, original.split("\n").filter((line) => !line.includes('"type":"call_verdict"')).join("\n")), "<code>not verified ("],
      ["the ledger's verdict line says not verified", () => writeFileSync(ledgerFile, original.replace('"verified":true', '"verified":false')), "<code>not verified ("],
      ["the saved verdict is of another order", () => writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(savedVerdict) as Record<string, unknown>), orderId: "f".repeat(64) })), "<code>not verified ("],
      ["the saved member says not attributed while its three flags and the ledger say attributed", () => writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(savedVerdict) as Record<string, unknown>), attribution: { attributed: false, grant: true, sessionRecord: true, statement: true } })), "<code>verified; worker not attributed (missing: grant, session record, statement)</code>"],
    ];
    for (const [name, change, line] of cases) {
      change();
      for (const [which, page] of [["call report", callReport()], ["call report from an evidence file", evidenceReport()], ["task report", taskReport()]] as const) {
        expect(page, `${name}: ${which}`).toContain(`Worker attribution: ${line}`);
        expect(page, `${name}: ${which}`).not.toContain(ATTRIBUTED);
        expect(page, `${name}: ${which}`).not.toContain(NOTE);
      }
      writeFileSync(ledgerFile, original);
      writeFileSync(verdictFile, savedVerdict);
    }
    // The task verdict's row for the contradictory saved member, directly.
    writeFileSync(verdictFile, JSON.stringify({ ...(JSON.parse(savedVerdict) as Record<string, unknown>), attribution: { attributed: false, grant: true, sessionRecord: true, statement: true } }));
    expect(recordedCalls(home, bench.ledger())[0]!.attribution).toEqual({ attributed: false, missing: ["grant", "session_record", "statement"] });
  });

  it("a task verdict of requester-executor mode states that mode's lines for the release's body-privacy state, never an unconditional sentence", () => {
    const bench = newBench();
    const verdict = decideTaskVerdict({ mandate: bench.mandate, ledger: [], calls: [], witness: { ensWorker: false, mode: "requester-executor" } });
    const lines = verdict.nonClaims.slice(TASK_NON_CLAIMS.length);
    // The lines of the mode for the release's state, through the one function that words them (`modeNonClaims`).
    expect(lines).toEqual(modeNonClaims("requester-executor"));
    expect(lines).toHaveLength(5);
    // Each state explicitly, through the function's state parameter (this holds whatever the release's constant is).
    const worded = (state: "demonstrated" | "inconclusive" | "contrary"): string => modeNonClaims("requester-executor", state)!.join("\n");
    expect(modeNonClaims("requester-executor", "demonstrated")).toEqual(REQUESTER_EXECUTOR_NON_CLAIMS);
    expect(worded("demonstrated")).toContain("does not disclose the response body");
    expect(worded("inconclusive")).toContain("has not been demonstrated");
    expect(worded("inconclusive")).not.toContain("does not disclose the response body");
    expect(worded("contrary")).toContain("can obtain the response body");
    expect(worded("contrary")).not.toContain("does not disclose the response body");
    expect(worded("contrary")).not.toContain("has not been demonstrated");
    // And the verdict states exactly the release's one.
    expect(lines.join("\n")).toBe(worded(BODY_PRIVACY_STATE));
    // The witness-executor and local lists are the fixed ones, as before.
    expect(decideTaskVerdict({ mandate: bench.mandate, ledger: [], calls: [], witness: { ensWorker: false } }).nonClaims).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS]);
    expect(decideTaskVerdict({ mandate: bench.mandate, ledger: [], calls: [] }).nonClaims).toBe(TASK_NON_CLAIMS);
  });
});

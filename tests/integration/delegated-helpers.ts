/**
 * Lane R1 doubles for the delegated (variant D) tests: a requester world whose gateway double knows the root home and
 * every child home, and an in-process worker double that can emit `hire` actions and signs the delegated 7.2 text
 * over its own supplied transcript (what lane W's service will do).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { BudgetTree, CHILDREN_DIR } from "../../agents/requester/src/budget-tree.js";
import type { ChildPorts } from "../../agents/requester/src/child-runner.js";
import { hireWorker, rootTermsOf, type EnsWorker, type HireApi, type HireDelegation, type HireResult, type WorkerClient } from "../../agents/requester/src/hire.js";
import { loadMandate } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import {
  acceptanceSha256,
  acceptanceText,
  answerSha256,
  answerText,
  canonicalFinalOrder,
  delegatedClaimsSha256,
  delegatedSuppliedEntryOf,
  delegatedSuppliedSha256,
  type AcceptTaskInput,
  type DelegatedClaim,
  type DelegatedSupplyInput,
  type DelegatedTerms,
  type HireAction,
} from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { startGatewayDouble } from "../requester-remote/gateway-double.js";
import { newWorld, TARGET, type World } from "../requester-remote/world.js";

export const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
export const ROOT_NAME = "research.subetha-agents.eth";
export const CHILD_NAME = "worker-01.subetha-agents.eth";
export const CHILD_NAME_2 = "worker-02.subetha-agents.eth";

/** Every requester home under the root home (the root itself and `children/<id>/`). */
function homesOf(root: string): string[] {
  const out = [root];
  const dir = path.join(root, CHILDREN_DIR);
  if (existsSync(dir)) for (const name of readdirSync(dir)) out.push(path.join(dir, name));
  return out;
}

function factsFrom(world: World, paymentId: string) {
  for (const home of homesOf(world.home)) {
    const calls = path.join(home, "calls");
    if (!existsSync(calls)) continue;
    for (const entry of readdirSync(calls)) {
      const call = readJson(path.join(calls, entry, "call.json")) as Record<string, unknown> | undefined;
      if (call?.["paymentId"] !== paymentId) continue;
      const orderFile = path.join(calls, entry, "order_final.json");
      if (!existsSync(orderFile)) return undefined;
      const canonical = canonicalFinalOrder(readFileSync(orderFile), "lab");
      if (!canonical.ok) return undefined;
      return { ownerKey: CANARY.ownerKey, orderId: String(call["orderId"]), intentSha256: String(call["intentSha256"]), payer: world.payer, finalOrderSha256: canonical.value.sha256 };
    }
  }
  return undefined;
}

export interface DelegatedWorld {
  readonly world: World;
  transportFor(home: string): WitnessTransport;
}

/**
 * A lane R world (root home with the `task-1` mandate: 12000 per call, 30000 total, 3 calls) whose Router hands out
 * unique payment ids across homes and whose gateway double serves every home's calls.
 */
export async function newDelegatedWorld(): Promise<DelegatedWorld> {
  const world = newWorld();
  const gateway = await startGatewayDouble({ facts: (id) => factsFrom(world, id), now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  world.gateway = gateway;
  const transportFor = (home: string): WitnessTransport =>
    new WitnessTransport({
      home,
      witnessOrigin: gateway.origin,
      access: { principalId: "witness-judge", token: "witness-token" },
      signText: async (text) => {
        world.signedTexts.push(text);
        return signPersonalWithKey(world.fundingKey, text);
      },
      now: world.now,
      sleep: world.sleep,
      pollMs: 1_000,
    });
  world.transport = transportFor(world.home);
  return { world, transportFor };
}

export type Step = { readonly seq: number; readonly apiId: string } | { readonly hire: HireAction } | { readonly raw: unknown } | "done";

/** An ENS worker double (its own identity key) that speaks the delegated protocol. */
export class DelegatingWorker implements WorkerClient {
  readonly key = generatePrivateKey();
  readonly address = privateKeyToAccount(this.key).address;
  accepted?: AcceptTaskInput & { readonly delegated?: DelegatedTerms };
  readonly acceptInputs: Record<string, unknown>[] = [];
  readonly supplied: DelegatedSupplyInput[] = [];
  readonly calls: string[] = [];
  script: Step[] = [];
  answer = "ETH is 3120.55 USDC.";
  claims: DelegatedClaim[] = [];
  /** Throws this error once from the named tool (a crash or a lost answer). */
  throwAt: { tool: string; error: Error } | undefined;
  /** Answers `waiting` this many times from next_action before the script (advances the fake clock via R's sleep). */
  waitingActions = 0;

  constructor(readonly ensName: string) {}

  snapshot(): EnsWorker {
    return { kind: "ens", ensName: this.ensName, chainId: 11155111, address: this.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "worker double", endpoints: { mcp: `https://${this.ensName.split(".")[0]}.example/mcp` }, pinnedAddress: "203.0.113.5" };
  }

  #tool(name: string): void {
    this.calls.push(name);
    if (this.throwAt?.tool === name) {
      const { error } = this.throwAt;
      this.throwAt = undefined;
      throw error;
    }
  }

  async acceptTask(input: AcceptTaskInput): Promise<unknown> {
    this.#tool("accept_task");
    this.acceptInputs.push(input as unknown as Record<string, unknown>);
    this.accepted = input;
    const signature = await privateKeyToAccount(this.key).signMessage({ message: acceptanceText(input.hire, input.task) });
    return { accepted: true, signer: this.address, signature };
  }

  async nextAction(): Promise<unknown> {
    this.#tool("next_action");
    if (this.waitingActions > 0) {
      this.waitingActions -= 1;
      return { kind: "waiting", retryAfterMs: 20_000 };
    }
    for (;;) {
      const head = this.script[0];
      if (head === undefined || head === "done") return { kind: "done" };
      if ("raw" in head) {
        this.script.shift();
        return head.raw;
      }
      const seq = "hire" in head ? head.hire.seq : head.seq;
      if (this.supplied.some((item) => item.seq === seq)) {
        this.script.shift();
        continue;
      }
      return "hire" in head ? head.hire : { kind: "call", seq: head.seq, apiId: head.apiId };
    }
  }

  async supplyResult(input: unknown): Promise<unknown> {
    this.#tool("supply_result");
    const payload = input as DelegatedSupplyInput;
    const known = this.supplied.find((item) => item.seq === payload.seq);
    if (known !== undefined) return JSON.stringify(known) === JSON.stringify(payload) ? { ok: true } : { error: "supply_conflict" };
    this.supplied.push(payload);
    return { ok: true };
  }

  async getResult(): Promise<unknown> {
    this.#tool("get_result");
    const accepted = this.accepted!;
    const supplied = [...this.supplied].sort((a, b) => a.seq - b.seq).map(delegatedSuppliedEntryOf);
    const text = answerText({
      acceptanceSha256: acceptanceSha256(acceptanceText(accepted.hire, accepted.task)),
      taskId: accepted.task.taskId,
      answerSha256: answerSha256(this.answer),
      claimsSha256: delegatedClaimsSha256(this.claims),
      suppliedSha256: delegatedSuppliedSha256(supplied),
    });
    const signature = await privateKeyToAccount(this.key).signMessage({ message: text });
    return { taskId: accepted.task.taskId, answer: this.answer, claims: this.claims, signer: this.address, signature };
  }
}

export function hireActionOf(fields: Partial<HireAction> & { readonly seq: number }): HireAction {
  return {
    kind: "hire",
    ensName: CHILD_NAME,
    instruction: "Fetch the ETH reference price and report it.",
    apiIds: ["eth-price"],
    budget: { total: "22000", perCall: "12000", maxCalls: 2, expiresAtMs: 5_000_000 },
    maxDepth: 0,
    ...fields,
  };
}

/** Child ports over in-process doubles (by ENS name); counts resolutions and child runs. */
export class DoublePorts implements ChildPorts {
  readonly resolved: string[] = [];
  readonly runs: string[] = [];
  unresolvable = new Set<string>();
  constructor(
    readonly d: DelegatedWorld,
    readonly workers: Map<string, DelegatingWorker>,
    readonly extra: { shouldStop?: () => boolean } = {},
  ) {}
  async resolve(name: string): Promise<{ ok: true; worker: EnsWorker } | { ok: false; reason: string }> {
    this.resolved.push(name);
    const worker = this.workers.get(name);
    if (worker === undefined || this.unresolvable.has(name)) return { ok: false, reason: "ens_no_address" };
    return { ok: true, worker: worker.snapshot() };
  }
  async run(run: Parameters<ChildPorts["run"]>[0]): Promise<HireResult> {
    this.runs.push(run.home);
    const worker = this.workers.get(run.worker.ensName)!;
    const { world } = this.d;
    return hireWorker(
      { router: world.router, lab: world.lab, transport: this.d.transportFor(run.home), worker, now: world.now, sleep: world.sleep, ...(run.shouldStop === undefined ? {} : { shouldStop: run.shouldStop }), ...(run.onAccepted === undefined ? {} : { onAccepted: run.onAccepted }) },
      { home: run.home, handoffDir: run.handoffDir, trust: "lab-fixture-ca", worker: run.worker, requester: world.payer, instruction: run.instruction, apis: run.apis, idleTimeoutMs: 120_000, delegation: run.delegation },
    );
  }
}

export interface RootRun {
  readonly tree: BudgetTree;
  readonly result: HireResult;
}

/** Runs (or resumes) the root hire in delegated mode, opening the journal from disk as a restarted daemon would. */
export async function runRoot(d: DelegatedWorld, root: DelegatingWorker, ports: ChildPorts | undefined, option: { maxChildren?: number; childNames?: string[]; allowedNames?: string[]; idleTimeoutMs?: number; shouldStop?: () => boolean; patchTree?: (tree: BudgetTree) => void } = {}): Promise<RootRun> {
  const { world } = d;
  const mandate = loadMandate(world.home)!;
  const tree = BudgetTree.open(world.home, world.now);
  option.patchTree?.(tree);
  const childNames = option.childNames ?? [CHILD_NAME];
  const delegation: HireDelegation = { terms: rootTermsOf(mandate, { maxChildren: option.maxChildren ?? 2, childNames }), tree, allowedNames: option.allowedNames ?? childNames, ...(ports === undefined ? {} : { children: ports }) };
  const result = await hireWorker(
    { router: world.router, lab: world.lab, transport: d.transportFor(world.home), worker: root, now: world.now, sleep: world.sleep, ...(option.shouldStop === undefined ? {} : { shouldStop: option.shouldStop }) },
    { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: root.snapshot(), requester: world.payer, instruction: "Report the ETH reference price, using a sub-worker.", apis: [API], idleTimeoutMs: option.idleTimeoutMs ?? 120_000, delegation },
  );
  return { tree: BudgetTree.open(world.home, world.now), result };
}

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A crash: an error the requester code does not catch as a protocol outcome. */
export class Crash extends Error {
  constructor(where: string) {
    super(`crash: ${where}`);
  }
}

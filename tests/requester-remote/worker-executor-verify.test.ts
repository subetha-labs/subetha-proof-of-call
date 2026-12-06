/**
 * Task WR2 of specs/worker-executor-tasks.md, verification and the verdict: `verify.ts` and `verdict.ts` with the
 * fourth transport kind, through the real `planCall`, `WorkerExecutorTransport` (WR1) and `verifyCall` against the
 * scripted worker and witness doubles, the lab and Router doubles, and an injected clock. No socket, no real timer.
 *
 * Covers WET-11's verdict part (design 8.2, 8.3, 8.4: the case table of the two predicates), the waiting rules and
 * the one-verdict-per-call rule carried over from the requester-executor increment, the resume at verification
 * (WET-12), and the non-claims of both body-privacy-dependent modes in the three states (WET-14).
 *
 * Counters are the doubles' own and the ledger file; expected values are literals, not recomputations.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf, loadCall, planCall, resumeCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { executionFile, type RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { HANDOVER_LOCK_FILE, WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import { attributionMember, modeNonClaims, NOT_VERIFIED_ATTRIBUTION, verdictNonClaims, withAttribution } from "../../agents/requester/src/verdict.js";
import { auditCall, auditTask } from "../../agents/requester/src/audit.js";
import { childHomeOf, readTreeEvents, treeFile, type BudgetTree } from "../../agents/requester/src/budget-tree.js";
import { CHILD_NAME, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot } from "../integration/delegated-helpers.js";
import { recordUnverified, recordUnverifiedThenCleanUp, verifyCall, type VerifyResult } from "../../agents/requester/src/verify.js";
import {
  acceptanceSha256V2,
  acceptanceTextV2,
  BODY_PRIVACY_STATE,
  callNonClaims,
  childTaskIdOf,
  hireActionSha256,
  ENS_SIGNATURE_NON_CLAIM,
  executionStatementText,
  grantViewBody,
  HIRE_RECORD_VERSION,
  NON_CLAIMS,
  REQUESTER_EXECUTOR_CALL_NON_CLAIMS,
  REQUESTER_EXECUTOR_NON_CLAIMS,
  sha256Hex,
  TASK_NON_CLAIMS,
  taskNonClaims,
  WITNESS_CALL_NON_CLAIMS,
  WITNESS_NON_CLAIMS,
  workerExecutorNonClaims,
  ZUSDC_NON_CLAIMS,
  type BodyPrivacyState,
  type GrantView,
  type HireBinding,
  type TaskBodyV2,
  type Verdict,
} from "../../packages/protocol/src/index.js";
import { fsHooks, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { ownerEntryName } from "../../packages/runtime/src/owner-lock.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";
import { granteeClaim, ORIGIN, witnessDouble, workerDouble, type Clock, type WitnessDouble, type WorkerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const STATES: readonly BodyPrivacyState[] = ["demonstrated", "inconclusive", "contrary"];
/** The EIP-55 specification's first example address: nobody's key in these tests. */
const OTHER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const BUNDLE = Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa" }));
const ATTRIBUTED = { attributed: true, grant: true, sessionRecord: true, statement: true };
const NOT_VERIFIED = { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" };

interface Bench {
  readonly world: World;
  readonly clock: Clock;
  readonly worker: WorkerDouble;
  readonly witness: WitnessDouble;
  /** The digest of the hire's v2 acceptance text (what the hire flow gives the transport). */
  readonly acceptanceSha256: string;
  readonly log: string[];
  /** The pauses `verifyCall` asked for; `onSleep` runs at each, before the clock moves. */
  readonly sleeps: number[];
  onSleep?: (count: number) => void;
  /** A new transport over the same home: a restarted process keeps only the files. */
  transport(): WorkerExecutorTransport;
  /** Plans call 1 (seq 1): bought, registered and handed over. */
  buy(): Promise<{ readonly paymentId: string; readonly grantSha256: string }>;
  verify(): Promise<VerifyResult>;
  callDir(): string;
  verdictLines(): Record<string, unknown>[];
}

let worlds: World[] = [];

/** The hire's records in R's home: the pinned worker, the v2 acceptance it signed, and R's own hire inputs. */
async function writeHire(world: World, worker: WorkerDouble, options: { readonly pinned?: string } = {}): Promise<string> {
  const hire: HireBinding = { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: "worker.subetha.eth", ensBlock: "7000000", endpoint: "https://worker.example/mcp", requester: world.payer, taskId: "task-1", mandateSha256: "ab".repeat(32), nonce: "cd".repeat(16), expiresAtMs: 5_000_000 };
  const task: TaskBodyV2 = { version: "subetha-task-body-v2", taskId: "task-1", instruction: "Report the ETH reference price", apis: [{ id: "price", description: "ETH reference price", target: { scheme: "https", host: "api.example.com", port: 443, path: "/v1/price", method: "GET" } }], maxCalls: 3 };
  const text = acceptanceTextV2(hire, task, { deliverySha256: "de".repeat(32), witnessOrigin: ORIGIN });
  writePrivateJson(path.join(world.home, "hire.json"), {
    version: HIRE_RECORD_VERSION,
    taskId: "task-1",
    worker: { kind: "ens", ensName: "worker.subetha.eth", chainId: 11155111, address: options.pinned ?? worker.address, blockNumber: "7000000", blockHash: `0x${"11".repeat(32)}`, agentContext: "", endpoints: { mcp: "https://worker.example/mcp" }, pinnedAddress: "203.0.113.5" },
    acceptance: { text, signature: await worker.sign(text), valid: true },
    seqs: [],
    supplied: [],
  });
  writePrivateJson(path.join(world.home, "hire-input.json"), {
    version: "subetha-hire-input-v1",
    hire,
    task: { taskId: "task-1", instruction: task.instruction, apis: [{ id: "price", description: "ETH reference price" }], maxCalls: 3 },
    taskSecret: "5e".repeat(32),
    apis: [{ id: "price", description: "ETH reference price", target: { method: "GET", host: "api.example.com", path: "/v1/price" } }],
    requests: 0,
  });
  return acceptanceSha256V2(text);
}

async function newBench(options: { readonly pinned?: string } = {}): Promise<Bench> {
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
  const worker = workerDouble(clock, { taskId: "task-1" });
  const witness = witnessDouble(clock, world.payer);
  const acceptanceSha256 = await writeHire(world, worker, options);
  // The Router's published floor, as today's Router states it.
  world.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const bench: Bench = {
    world,
    clock,
    worker,
    witness,
    acceptanceSha256,
    log: [],
    sleeps: [],
    transport: () =>
      new WorkerExecutorTransport({
        port: worker.port,
        witness: witness.access,
        workerAddress: worker.address,
        payerAddress: world.payer,
        signText: async (text) => {
          world.signedTexts.push(text);
          return signPersonalWithKey(world.fundingKey, text);
        },
        home: world.home,
        now: world.now,
        sleep: world.sleep,
        lockWaitMs: 0,
        acceptanceSha256,
      }),
    buy: async () => {
      const planned = await planCall({ router: world.router, lab: world.lab, transport: bench.transport(), now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca", workerSeq: 1 });
      if (!planned.ok) throw new Error(`plan: ${planned.reason}`);
      return { paymentId: planned.paymentId, grantSha256: witness.viewOf(planned.paymentId)!.grantSha256 };
    },
    verify: () =>
      verifyCall(
        {
          router: world.router,
          lab: world.lab,
          transport: bench.transport(),
          now: world.now,
          sleep: async (ms) => {
            bench.sleeps.push(ms);
            bench.onSleep?.(bench.sleeps.length);
            world.clock += Math.max(ms, 1);
          },
          log: (line) => bench.log.push(line),
        },
        { home: world.home, handoffDir: world.handoff, callNumber: 1 },
      ),
    callDir: () => callDirOf(world.home, 1),
    verdictLines: () => readLedger(path.join(world.home, "ledger.jsonl")).filter((line) => line.type === "call_verdict") as unknown as Record<string, unknown>[],
  };
  return bench;
}

/** The honest path up to the verdict: the worker returns the bundle with its statement, the witness records the grantee's claim. */
async function settled(bench: Bench, options: { readonly claim?: (bought: { paymentId: string; grantSha256: string }) => NonNullable<GrantView["claim"]> | undefined; readonly finish?: Parameters<WorkerDouble["finish"]>[2] } = {}): Promise<{ readonly paymentId: string; readonly grantSha256: string }> {
  const bought = await bench.buy();
  await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256, ...options.finish });
  const claim = options.claim === undefined ? granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now(), "closed") : options.claim(bought);
  if (claim !== undefined) bench.witness.claim(bought.paymentId, claim);
  sessionRecorded(bench.world.router, bought.paymentId);
  return bought;
}

function savedVerdict(bench: Bench): Record<string, any> {
  return JSON.parse(readFileSync(path.join(bench.callDir(), "verdict.json"), "utf8")) as Record<string, any>;
}
function editJson(file: string, edit: (value: Record<string, any>) => void): void {
  const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  edit(value);
  writeFileSync(file, JSON.stringify(value));
}

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "killed" owner is such a process ended with SIGKILL while it holds the lock; a "live" one still runs. Every one
 * is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  const answer = await owner.acquire(lock);
  if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  return owner;
}
async function killedOwner(lock: string): Promise<{ pid: number; entry: string }> {
  const owner = await liveOwner(lock);
  const entry = readdirSync(lock)[0]!;
  await owner.kill();
  expect(readdirSync(lock)).toEqual([entry]);
  return { pid: owner.pid, entry };
}
/**
 * For a hook that cannot wait: a separate process that is running already, and a function that — synchronously —
 * puts the lock's baton under that process's name, with the identity the process itself reported. To every reader
 * the lock is then held by a live process.
 */
async function liveProcess(): Promise<{ owner: LockOwner; hold: (lock: string) => string }> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  const ready = await owner.ready();
  const entry = ownerEntryName({ pid: ready.pid, ...ready.identity, atMs: Date.now(), token: "0123456789abcdef0123456789abcdef" });
  return {
    owner,
    hold: (lock) => {
      if (existsSync(lock)) renameSync(path.join(lock, "free"), path.join(lock, entry));
      else mkdirSync(path.join(lock, entry), { recursive: true });
      return entry;
    },
  };
}

beforeEach(() => {
  worlds = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const owner of lockOwners.splice(0)) await owner.kill();
  for (const world of worlds) await world.cleanup();
});

describe("call verified and worker attributed (design 8.2, 8.3)", () => {
  it("verified by R's own checks; attributed on all three pieces of evidence; recorded in the verdict and the ledger", async () => {
    const bench = await newBench();
    await settled(bench);
    const result = await bench.verify();
    if (!result.ok) throw new Error(result.reason);
    const verdict = result.verdict;
    expect(verdict.verified).toBe(true);
    expect(verdict.unverifiedReason).toBeNull();
    expect(verdict.proofCheck).toEqual({ by: "requester", verifiedBundleBeforeDecrypt: true });
    // The response is the one R decrypted itself, not anything the worker said.
    expect(verdict.local).toMatchObject({ decryptOk: true, responseSha256: sha256Hex(CANARY.response) });
    expect(verdict.attribution).toEqual(ATTRIBUTED);
    expect(verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
    expect(savedVerdict(bench)["attribution"]).toEqual(ATTRIBUTED);

    // One verdict line, carrying both predicates.
    expect(bench.verdictLines()).toHaveLength(1);
    expect(bench.verdictLines()[0]).toMatchObject({ callNumber: 1, verified: true, attributed: true, routerStatus: "delivered_private" });
    // WD-3: the one line, and no other sentence about who ran the call.
    expect(bench.log.filter((line) => line.includes("worker"))).toEqual(["requester: call 1: verified; worker attributed"]);

    // Bought once, registered once, handed over once, attested once; R attached nothing and asked for no execution.
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1, attest: 1, record: 1 });
    expect(bench.witness.counts).toMatchObject({ registers: 1, attaches: 0, executions: 0 });
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.worker.admitted).toBe(1);
    // The Router attested exactly the bytes the worker returned.
    expect(bench.world.router.attested.get("pay-1")).toBe(sha256Hex(BUNDLE));
  });

  const attachedAnyway: readonly ("attached" | "interrupted_after_dial" | "peer_closed")[] = ["attached", "interrupted_after_dial", "peer_closed"];
  for (const shape of attachedAnyway) {
    it(`a grantee claim with attachedAtMs and the end "${shape}" satisfies the attachment predicate`, async () => {
      const bench = await newBench();
      await settled(bench, { claim: (bought) => granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now(), shape) });
      const result = await bench.verify();
      expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: ATTRIBUTED });
      expect(bench.log).toContain("requester: call 1: verified; worker attributed");
    });
  }
});

describe("verified; worker not attributed — each case with its reason (design 8.3, the case table of WA-2)", () => {
  const payerClaim = (at: number): NonNullable<GrantView["claim"]> => ({ path: "payer", state: "closed", attachedAtMs: at, endedAtMs: at + 5_000, bytes: { toVerifier: 1_000, fromVerifier: 2_000 }, end: { reason: "verifier_closed" } });
  interface Case {
    readonly name: string;
    readonly claim?: (bench: Bench, bought: { paymentId: string; grantSha256: string }) => NonNullable<GrantView["claim"]> | undefined;
    readonly finish?: (bench: Bench) => Promise<Parameters<WorkerDouble["finish"]>[2]>;
    /** Runs after the claim is recorded and before verification. */
    readonly before?: (bench: Bench, bought: { paymentId: string; grantSha256: string }) => void;
    readonly attribution: Record<string, unknown>;
    readonly line: string;
  }
  const sessionRecordMissing = (reason: string): Pick<Case, "attribution" | "line"> => ({ attribution: { attributed: false, grant: true, sessionRecord: false, statement: true, reason }, line: "requester: call 1: verified; worker not attributed (missing: session record)" });
  const statementMissing = (reason: string): Pick<Case, "attribution" | "line"> => ({ attribution: { attributed: false, grant: true, sessionRecord: true, statement: false, reason }, line: "requester: call 1: verified; worker not attributed (missing: statement)" });
  const cases: readonly Case[] = [
    { name: "the claim was taken on the payer path", claim: (bench) => payerClaim(bench.clock.now()), ...sessionRecordMissing("claim_path_payer") },
    { name: "the claim was taken by a witness execution", claim: () => ({ path: "witness-executor" }), ...sessionRecordMissing("claim_path_witness_executor") },
    { name: "a grantee claim under another grant digest", claim: (bench) => granteeClaim("9f".repeat(32), bench.worker.address, bench.clock.now()), ...sessionRecordMissing("claim_grant_digest") },
    { name: "a grantee claim attached by another key", claim: (bench, bought) => granteeClaim(bought.grantSha256, OTHER, bench.clock.now()), ...sessionRecordMissing("attached_by_other") },
    { name: "a grantee claim that failed before the dial (no attachedAtMs)", claim: (bench, bought) => granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now(), "failed_before_dial"), ...sessionRecordMissing("not_attached") },
    { name: "no claim at all in the witness's view", claim: () => undefined, ...sessionRecordMissing("not_claimed") },
    {
      name: "the view read after the bundle comes from another origin",
      before: (bench, bought) => {
        const view = bench.witness.viewOf(bought.paymentId)!;
        bench.witness.override.view.push({ status: 200, body: grantViewBody({ ...view, witness: { ...view.witness, origin: "https://other-witness.example" } }) });
      },
      ...sessionRecordMissing("not_claimed"),
    },
    { name: "the view cannot be read after the bundle", before: (bench) => void bench.witness.lose.view.push("before"), ...sessionRecordMissing("not_claimed") },
    {
      name: "the statement is the worker's own, for another seq of the task",
      finish: async (bench) => {
        const grantSha256 = bench.witness.viewOf("pay-1")!.grantSha256;
        const text = executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 2, paymentId: "pay-1", grantSha256, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) });
        return { statement: { text, signer: bench.worker.address, signature: await bench.worker.sign(text) } };
      },
      ...statementMissing("statement_other_call"),
    },
    {
      name: "the statement names another bundle",
      finish: async (bench) => {
        const grantSha256 = bench.witness.viewOf("pay-1")!.grantSha256;
        const text = executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: "pay-1", grantSha256, outcome: "bundle", bundleSha256: "7a".repeat(32) });
        return { statement: { text, signer: bench.worker.address, signature: await bench.worker.sign(text) } };
      },
      ...statementMissing("statement_digest"),
    },
    {
      name: "the statement is the right text signed by another key",
      finish: async (bench) => {
        const grantSha256 = bench.witness.viewOf("pay-1")!.grantSha256;
        const text = executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: "pay-1", grantSha256, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) });
        return { statement: { text, signer: bench.worker.address, signature: await signPersonalWithKey(bench.world.fundingKey, text) } };
      },
      ...statementMissing("statement_signature"),
    },
    {
      name: "the statement is for another acceptance",
      finish: async () => ({ acceptanceSha256: "3c".repeat(32) }),
      ...statementMissing("statement_acceptance"),
    },
  ];
  for (const entry of cases) {
    it(entry.name, async () => {
      const bench = await newBench();
      const bought = await bench.buy();
      await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256, ...(entry.finish === undefined ? {} : await entry.finish(bench)) });
      const claim = entry.claim === undefined ? granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now(), "closed") : entry.claim(bench, bought);
      if (claim !== undefined) bench.witness.claim(bought.paymentId, claim);
      entry.before?.(bench, bought);
      sessionRecorded(bench.world.router, bought.paymentId);
      const result = await bench.verify();
      if (!result.ok) throw new Error(result.reason);
      // The first predicate is untouched by the second.
      expect(result.verdict.verified).toBe(true);
      expect(result.verdict.unverifiedReason).toBeNull();
      expect(result.verdict.attribution).toEqual(entry.attribution);
      expect(bench.verdictLines()).toHaveLength(1);
      expect(bench.verdictLines()[0]).toMatchObject({ verified: true, attributed: false });
      expect(bench.log.filter((line) => line.includes("worker"))).toEqual([entry.line]);
    });
  }

  it("a grant naming a key that is not the one pinned for the hire: no piece of evidence holds", async () => {
    const bench = await newBench({ pinned: OTHER });
    await settled(bench);
    const result = await bench.verify();
    if (!result.ok) throw new Error(result.reason);
    expect(result.verdict.verified).toBe(true);
    expect(result.verdict.attribution).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_grantee,attached_by_other,acceptance_signer" });
    expect(bench.log).toContain("requester: call 1: verified; worker not attributed (missing: grant, session record, statement)");
  });

  it("the statement is missing from R's record when the verdict is decided: the statement evidence fails", async () => {
    const bench = await newBench();
    await settled(bench);
    // Collected (bundle, statement and view saved), then the statement is lost from the record before verification.
    const loaded = loadCall(bench.world.home, 1)!;
    await bench.transport().collect(loaded.call, { ownerKey: loaded.ownerKey });
    editJson(executionFile(bench.callDir()), (record) => delete record["statement"]);
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: { attributed: false, grant: true, sessionRecord: true, statement: false, reason: "statement_missing" } });
    expect(bench.log).toContain("requester: call 1: verified; worker not attributed (missing: statement)");
  });

  // Design 10, "bundle valid, statement missing -> verified; not attributed" (the item WR2 left open, closed by the
  // fix task: this test documented the earlier outcome — not verified, no bundle taken — and was flipped with it).
  // The requester's reader (`parseExecutionStateAnswer`) keeps a valid bundle whatever its statement is; the whole
  // matrix, the twins that still refuse, and the records are in worker-executor-statement.test.ts.
  it("a worker answer with a valid bundle and no statement: the bundle is taken and verified; the worker is not attributed", async () => {
    const bench = await newBench();
    await settled(bench, { finish: { statement: "none" } });
    const result = await bench.verify();
    if (!result.ok) throw new Error(result.reason);
    expect(result.verdict.verified).toBe(true);
    expect(result.verdict.unverifiedReason).toBeNull();
    expect(result.verdict.attribution).toEqual({ attributed: false, grant: true, sessionRecord: true, statement: false, reason: "statement_missing" });
    expect(bench.log.filter((line) => line.includes("worker"))).toEqual(["requester: call 1: verified; worker not attributed (missing: statement)"]);
    expect(readFileSync(path.join(bench.callDir(), "bundle.json")).equals(BUNDLE)).toBe(true);
    expect(bench.world.router.counts).toMatchObject({ purchase: 1, attest: 1 });
    expect(bench.world.router.attested.get("pay-1")).toBe(sha256Hex(BUNDLE));
    expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: true, attributed: false })]);
    // R's record says that no statement came; it holds none.
    const record = readJson(executionFile(bench.callDir())) as Record<string, unknown>;
    expect(Object.hasOwn(record, "statement")).toBe(false);
    expect(record["statementRejected"]).toBe("statement_missing");
  });

  it("without the hire's records nothing is attributed, and the call stays verified", async () => {
    const bench = await newBench();
    await settled(bench);
    rmSync(path.join(bench.world.home, "hire.json"));
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "hire_record_missing" } });
  });

  it("the grant must carry the payer's signature: one signed by another key fails the grant evidence only", async () => {
    const bench = await newBench();
    await settled(bench);
    // The saved grant text, signed by the worker's key instead of the funding key.
    const text = (readJson(executionFile(bench.callDir())) as { grant: { text: string } }).grant.text;
    const forged = await bench.worker.sign(text);
    editJson(executionFile(bench.callDir()), (record) => (record["grant"]["signature"] = forged));
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: { attributed: false, grant: false, sessionRecord: true, statement: true, reason: "grant_signature" } });
  });
});

describe("a call that is not verified is never attributed, whatever evidence exists (design 8.3)", () => {
  interface Case {
    readonly name: string;
    readonly arrange: (bench: Bench) => void;
    readonly reason: string;
  }
  const cases: readonly Case[] = [
    { name: "the Router attests another digest than the bytes R holds", arrange: (bench) => void (bench.world.router.attestBundleOverride = "ee".repeat(32)), reason: "router_bundle_unbound" },
    { name: "the Router's attestation ends unknown (a failed proof)", arrange: (bench) => void (bench.world.router.attestResult = "unknown"), reason: "not_delivered:unknown:private_attest_invalid" },
    { name: "the Router refuses the bundle (a foreign or modified one)", arrange: (bench) => void (bench.world.router.attestResult = "refuse"), reason: "not_delivered:attesting" },
    { name: "R's own decryption fails", arrange: (bench) => void (bench.world.lab.failOn = "payer-decrypt"), reason: "decrypt_failed" },
  ];
  for (const entry of cases) {
    it(entry.name, async () => {
      const bench = await newBench();
      // All three pieces of evidence are in place: the grant, the grantee's claim, the worker's valid statement.
      await settled(bench);
      entry.arrange(bench);
      const result = await bench.verify();
      if (!result.ok) throw new Error(result.reason);
      expect(result.verdict.verified).toBe(false);
      expect(result.verdict.unverifiedReason).toBe(entry.reason);
      expect(result.verdict.attribution).toEqual(NOT_VERIFIED);
      expect(bench.verdictLines()).toHaveLength(1);
      expect(bench.verdictLines()[0]).toMatchObject({ verified: false, attributed: false });
      // Nothing is said about the worker for such a call.
      expect(bench.log.filter((line) => line.includes("worker"))).toEqual([]);
      expect(result.verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
    });
  }

  it("the worker withholds the bundle: not verified, the reason from the witness's view, never attributed", async () => {
    const bench = await newBench();
    await settled(bench, { finish: { withoutBundle: true } });
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle:no_bundle", attribution: NOT_VERIFIED });
    expect(bench.world.router.counts.attest).toBe(0);
    expect(bench.world.router.counts.purchase).toBe(1);
  });

  it("the rules are enforced where the verdict is built, whatever was computed", () => {
    const base = { version: "subetha-verdict-v1", taskId: "t", callNumber: 1, orderId: "o", paymentId: "p", deliverable: { present: false, referencesResponse: false }, amounts: { upstream: "1", routerFee: "1", workerReward: "0", asset: "a", network: "n" }, nonClaims: [] } as const;
    const unverified: Verdict = { ...base, verified: false, unverifiedReason: "decrypt_failed" };
    const verified: Verdict = { ...base, verified: true, unverifiedReason: null };
    // Not verified: nothing a caller passes makes it attributed, and the evidence flags are not carried.
    expect(withAttribution(unverified, { attributed: true, grant: true, sessionRecord: true, statement: true }).attribution).toEqual(NOT_VERIFIED);
    expect(attributionMember(false, { attributed: true, grant: true, sessionRecord: true, statement: true })).toBe(NOT_VERIFIED_ATTRIBUTION);
    // Verified: `attributed` is the three pieces together, never a flag the caller sets.
    for (const missing of ["grant", "sessionRecord", "statement"] as const) {
      const evidence = { attributed: true, grant: true, sessionRecord: true, statement: true, [missing]: false };
      expect(withAttribution(verified, evidence).attribution).toEqual({ ...evidence, attributed: false, reason: "evidence_missing" });
    }
    expect(withAttribution(verified, { attributed: false, grant: true, sessionRecord: false, statement: true, reason: "not_attached" }).attribution).toEqual({ attributed: false, grant: true, sessionRecord: false, statement: true, reason: "not_attached" });
    expect(withAttribution(verified, { attributed: true, grant: true, sessionRecord: true, statement: true }).attribution).toEqual(ATTRIBUTED);
    // Attribution never changes the first predicate or anything else of the verdict.
    const { attribution: _attribution, ...rest } = withAttribution(verified, { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "x" });
    expect(rest).toEqual(verified);
  });
});

describe("answers that are not an ending are asked again; one verdict is recorded (design 8.1, section 10)", () => {
  it("an unknown attach outcome stays unrecorded as a verdict until a view resolves it", async () => {
    const bench = await newBench();
    const bought = await bench.buy();
    await bench.worker.fail(1, "attach", "refused");
    // The witness cannot be read twice; then its view says the grant was never claimed.
    bench.witness.lose.view.push("before", "before");
    const seen: { verdict: boolean; lastState: unknown }[] = [];
    bench.onSleep = () => seen.push({ verdict: existsSync(path.join(bench.callDir(), "verdict.json")) || bench.verdictLines().length > 0, lastState: (readJson(executionFile(bench.callDir())) as { lastState: unknown }).lastState });
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle:no_session", attribution: NOT_VERIFIED });
    // Two pauses, each with no verdict yet and the transport's own note of the unknown outcome.
    expect(seen).toEqual([
      { verdict: false, lastState: "not_verified:attach_outcome_unknown" },
      { verdict: false, lastState: "not_verified:attach_outcome_unknown" },
    ]);
    expect(bench.sleeps).toEqual([2_000, 4_000]);
    expect(bench.verdictLines()).toHaveLength(1);
    // Nothing was repeated while waiting: no second purchase, grant, registration or hand-over, and no attach by R.
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1, attest: 0 });
    expect(bench.world.signedTexts).toHaveLength(1);
    expect(bench.witness.counts).toMatchObject({ registers: 1, attaches: 0, executions: 0 });
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.witness.viewOf(bought.paymentId)!.status).toBe("registered");
  });

  it("a view that never becomes readable: the unknown outcome is recorded once the collection deadline has passed", async () => {
    const bench = await newBench();
    await bench.buy();
    await bench.worker.fail(1, "attach", "refused");
    for (let index = 0; index < 500; index += 1) bench.witness.lose.view.push("before");
    const returnBundleBy = loadCall(bench.world.home, 1)!.call.deadlines!.returnBundleBy;
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle:attach_outcome_unknown", attribution: NOT_VERIFIED });
    expect(bench.clock.now()).toBeGreaterThanOrEqual(returnBundleBy);
    // The waiting is bounded by that deadline: 720 s of pauses that double from 2 s to 15 s.
    expect(bench.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(returnBundleBy - 100_000);
    expect(Math.max(...bench.sleeps)).toBe(15_000);
    expect(bench.verdictLines()).toHaveLength(1);
    expect(bench.world.router.counts.purchase).toBe(1);
    expect(bench.worker.counts.execute).toBe(1);
  });

  it("another process owns the call: nothing is concluded or recorded until it is free", async () => {
    const bench = await newBench();
    await settled(bench);
    // A lock a live process holds (this one: never taken over).
    const lock = path.join(bench.callDir(), HANDOVER_LOCK_FILE);
    writeFileSync(lock, `${JSON.stringify({ version: "subetha-requester-handover-lock-v1", pid: process.pid, token: "another-owner" })}\n`, { mode: 0o600 });
    const seen: boolean[] = [];
    bench.onSleep = (count) => {
      seen.push(existsSync(path.join(bench.callDir(), "verdict.json")));
      if (count === 2) rmSync(lock);
    };
    const result = await bench.verify();
    expect(seen).toEqual([false, false]);
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: ATTRIBUTED });
    expect(bench.verdictLines()).toHaveLength(1);
  });
});

describe("one verdict per call, validated before it is returned (requester-executor tasks, From C2)", () => {
  it("verifying a decided call again returns the recorded verdict and asks nobody", async () => {
    const bench = await newBench();
    await settled(bench);
    const first = await bench.verify();
    const before = { router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts }, witness: { ...bench.witness.counts } };
    const again = await bench.verify();
    expect(again).toMatchObject({ ok: true, recorded: "earlier" });
    expect(again.ok && first.ok && again.verdict).toEqual(first.ok && first.verdict);
    expect({ router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts }, witness: { ...bench.witness.counts } }).toEqual(before);
    expect(bench.verdictLines()).toHaveLength(1);
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "late", bench.world.now)).toEqual({ ok: false, reason: "already_decided" });
  });

  it("a call recorded as not verified never becomes verified later, although the worker then returns a bundle", async () => {
    const bench = await newBench();
    const bought = await bench.buy();
    const recorded = recordUnverified({ home: bench.world.home, callNumber: 1 }, "supply_interrupted", bench.world.now);
    expect(recorded.ok && recorded.verdict).toMatchObject({ verified: false, unverifiedReason: "supply_interrupted", attribution: NOT_VERIFIED });
    if (recorded.ok) expect(recorded.verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
    expect(bench.verdictLines()[0]).toMatchObject({ verified: false, attributed: false });
    await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256 });
    bench.witness.claim(bought.paymentId, granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now()));
    sessionRecorded(bench.world.router, bought.paymentId);
    const asked = bench.worker.counts.state;
    const result = await bench.verify();
    expect(result).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "supply_interrupted" } });
    expect(bench.worker.counts.state).toBe(asked);
    expect(bench.world.router.counts.attest).toBe(0);
    expect(bench.verdictLines()).toHaveLength(1);
  });

  const BROKEN = { ok: false, reason: "verdict_record_missing_or_modified" };
  const tampered: readonly { readonly name: string; readonly notAttributed?: boolean; readonly edit: (bench: Bench) => void }[] = [
    { name: "the attribution member removed", edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => delete verdict["attribution"]) },
    {
      name: "a verdict that was not attributed edited to say attributed",
      notAttributed: true,
      edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["attribution"] = { attributed: true, grant: true, sessionRecord: true, statement: true })),
    },
    {
      name: "the reason of a not-attributed verdict replaced by another",
      notAttributed: true,
      edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["attribution"]["reason"] = "statement_missing")),
    },
    { name: "attributed claimed with a piece of evidence false", edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["attribution"]["statement"] = false)) },
    { name: "the non-claims of another mode", edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["nonClaims"] = [...REQUESTER_EXECUTOR_CALL_NON_CLAIMS])) },
    { name: "a non-claim dropped", edit: (bench) => editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["nonClaims"] as string[]).pop()) },
    { name: "the saved grant view deleted after an attributed verdict", edit: (bench) => rmSync(path.join(bench.callDir(), "grant-view.json")) },
    { name: "the worker's statement deleted from R's record", edit: (bench) => editJson(executionFile(bench.callDir()), (record) => delete record["statement"]) },
    { name: "a byte of the saved bundle changed", edit: (bench) => writeFileSync(path.join(bench.callDir(), "bundle.json"), Buffer.concat([BUNDLE.subarray(0, BUNDLE.length - 1), Buffer.from("]")])) },
    { name: "the record's digest of the received bundle changed", edit: (bench) => editJson(executionFile(bench.callDir()), (record) => (record["workerState"]["bundle"]["sha256"] = "5b".repeat(32))) },
    { name: "the hire's pinned worker replaced", edit: (bench) => editJson(path.join(bench.world.home, "hire.json"), (record) => (record["worker"]["address"] = OTHER)) },
  ];
  for (const entry of tampered) {
    it(`a saved verdict is not returned with ${entry.name}`, async () => {
      const bench = await newBench();
      await settled(bench, entry.notAttributed === true ? { claim: () => undefined } : {});
      const first = await bench.verify();
      expect(first.ok && first.verdict.verified).toBe(true);
      expect(first.ok && first.verdict.attribution?.attributed).toBe(entry.notAttributed !== true);
      const before = { router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts } };
      entry.edit(bench);
      expect(await bench.verify()).toEqual(BROKEN);
      // Reported, not decided again: nobody was asked and no second line was written.
      expect({ router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts } }).toEqual(before);
      expect(bench.verdictLines()).toHaveLength(1);
      // The ledger's line stands: the call is decided, and nothing writes over the record.
      expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "late", bench.world.now)).toEqual({ ok: false, reason: "already_decided" });
      expect(bench.verdictLines()).toHaveLength(1);
    });
  }

  it("a not-verified verdict must say only that about attribution", async () => {
    const bench = await newBench();
    await bench.buy();
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "supply_interrupted", bench.world.now).ok).toBe(true);
    editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["attribution"] = { attributed: false, grant: true, sessionRecord: true, statement: true, reason: "x" }));
    expect(await bench.verify()).toEqual(BROKEN);
  });

  it("R stops between the verdict file and its ledger line: the line is completed from the saved evidence, once", async () => {
    const bench = await newBench();
    await settled(bench);
    class Crash extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"type":"call_verdict"')) throw new Crash();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.verify()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    expect(bench.verdictLines()).toHaveLength(0);
    expect(savedVerdict(bench)["attribution"]).toEqual(ATTRIBUTED);
    const attests = bench.world.router.counts.attest;
    // What a REAL death at that point leaves besides the two files: the call's decision lock, naming a process that
    // no longer exists. Nobody removes it: the next verification takes it over and then does what it always did
    // behind this lock — validate the saved verdict against the saved evidence. Nothing is decided anew.
    const lock = path.join(bench.callDir(), "verify.lock");
    await killedOwner(lock);
    const result = await bench.verify();
    expect(readdirSync(lock)).toEqual(["free"]);
    expect(result).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true, attribution: ATTRIBUTED } });
    expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: true, attributed: true })]);
    expect(bench.world.router.counts.attest).toBe(attests);
    // ... and not on a verdict file whose attribution the evidence does not support.
    const other = await newBench();
    await settled(other, { claim: () => undefined });
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"type":"call_verdict"')) throw new Crash();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(other.verify()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    editJson(path.join(other.callDir(), "verdict.json"), (verdict) => (verdict["attribution"] = { attributed: true, grant: true, sessionRecord: true, statement: true }));
    // Behind a taken-over lock too: a takeover is no reason to believe the file.
    await killedOwner(path.join(other.callDir(), "verify.lock"));
    expect(await other.verify()).toEqual(BROKEN);
    expect(other.verdictLines()).toHaveLength(0);
  });
});

describe("R stops at a boundary of a call and resumes from its files (design 10; WET-12)", () => {
  class Dead extends Error {}
  /** The durable write that contains `marker` completes; the process is dead from then on (every later write fails). */
  function dieAfterWrite(marker: string): void {
    const realWrite = fsHooks.write.bind(fsHooks);
    let dead = false;
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (dead) throw new Dead(marker);
      const written = realWrite(fd, bytes, offset, length);
      if (Buffer.from(bytes).includes(marker)) dead = true;
      return written;
    });
  }
  const boundaries: readonly { readonly name: string; readonly marker: string; readonly registersAtDeath: number; readonly handedOverAtDeath: number }[] = [
    { name: "before the grant (the execution request is on the ledger)", marker: '"outcome":"requested"', registersAtDeath: 0, handedOverAtDeath: 0 },
    { name: "after the grant is persisted, before it is registered", marker: '"grant": {', registersAtDeath: 0, handedOverAtDeath: 0 },
    { name: "after the registration answer is noted, before the hand-over latch", marker: '"lastState": "registered"', registersAtDeath: 1, handedOverAtDeath: 0 },
    // The latch is durable and the hand-over reached the worker; R died before it could note the worker's answer.
    { name: "after the hand-over latch, the worker's answer never noted", marker: '"handoverSha256": ', registersAtDeath: 1, handedOverAtDeath: 1 },
  ];
  for (const boundary of boundaries) {
    it(`${boundary.name}: one purchase, one grant, one hand-over content, no attach by R; the call is then verified and attributed`, async () => {
      const bench = await newBench();
      dieAfterWrite(boundary.marker);
      await expect(bench.buy()).rejects.toBeInstanceOf(Dead);
      vi.restoreAllMocks();
      expect(bench.witness.counts.registers).toBe(boundary.registersAtDeath);
      expect(bench.worker.counts.execute).toBe(boundary.handedOverAtDeath);
      expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });

      const resumed = await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport(), now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
      expect(resumed).toMatchObject({ action: "verify" });
      // Never a second purchase or a second grant; every registration and hand-over that arrived is the same one.
      expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
      expect(bench.world.signedTexts).toHaveLength(1);
      expect(new Set(bench.witness.registered.map((grant) => JSON.stringify(grant))).size).toBe(1);
      expect(bench.worker.admitted).toBe(1);
      expect(new Set(bench.worker.received.map((input) => JSON.stringify(input))).size).toBe(1);
      expect(bench.witness.counts).toMatchObject({ attaches: 0, executions: 0 });

      const paymentId = "pay-1";
      await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256 });
      bench.witness.claim(paymentId, granteeClaim(bench.witness.viewOf(paymentId)!.grantSha256, bench.worker.address, bench.clock.now()));
      sessionRecorded(bench.world.router, paymentId);
      const result = await bench.verify();
      expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: ATTRIBUTED });
      expect(bench.world.router.counts.purchase).toBe(1);
      expect(bench.worker.admitted).toBe(1);
    });
  }
});

describe("money with the mode on: a worker that fails every call (WET-12; WM-4, WT-7)", () => {
  it("each call is charged once and never repeated; the charges stop at the mandate's budget; nothing is refunded", async () => {
    const bench = await newBench();
    const world = bench.world;
    const outcomes: string[] = [];
    for (let seq = 1; seq <= 4; seq += 1) {
      const planned = await planCall({ router: world.router, lab: world.lab, transport: bench.transport(), now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca", workerSeq: seq });
      if (!planned.ok) {
        outcomes.push(`refused:${planned.stage}:signed=${String(planned.signed)}`);
        continue;
      }
      // The worker takes the credential and fails the session.
      await bench.worker.fail(seq, "session", "gave_up");
      const result = await verifyCall({ router: world.router, lab: world.lab, transport: bench.transport(), now: world.now, sleep: world.sleep }, { home: world.home, handoffDir: world.handoff, callNumber: planned.callNumber });
      if (!result.ok) throw new Error(result.reason);
      expect(result.verdict.attribution).toEqual(NOT_VERIFIED);
      outcomes.push(`call ${planned.callNumber}: verified=${String(result.verdict.verified)} (${result.verdict.unverifiedReason ?? ""})`);
    }
    // The mandate: 30,000 in total, 11,000 a call. Two calls fit; the third and the fourth are refused unsigned.
    expect(outcomes).toEqual(["call 1: verified=false (no_bundle:no_session)", "call 2: verified=false (no_bundle:no_session)", "refused:policy:signed=false", "refused:policy:signed=false"]);
    const ledger = readLedger(path.join(world.home, "ledger.jsonl"));
    const reserved = ledger.filter((line) => line.type === "call_reserved");
    expect(reserved.map((line) => (line as { total: string }).total)).toEqual(["11000", "11000"]);
    expect(ledger.filter((line) => line.type === "call_signed")).toHaveLength(2);
    expect(ledger.filter((line) => line.type === "call_verdict").map((line) => (line as { callNumber: number }).callNumber)).toEqual([1, 2]);
    // What was paid: two purchases, 22,000 of the 30,000 — and nothing came back.
    expect(world.router.counts).toMatchObject({ sign: 2, purchase: 2 });
    expect(reserved.reduce((sum, line) => sum + BigInt((line as { total: string }).total), 0n)).toBe(22_000n);
    // No call was run twice: one hand-over per seq.
    expect(bench.worker.received.map((input) => input.seq)).toEqual([1, 2]);
    expect(bench.worker.admitted).toBe(2);
    expect(bench.witness.counts).toMatchObject({ registers: 2, attaches: 0, executions: 0 });
  });
});

describe("a paid call that ended before its execution was requested is still this mode's call (CallRecord.planned)", () => {
  /** The purchase answer arrives with 10 s of credential left: R stops before finalize; no `execution.json` exists. */
  async function stoppedEarly(): Promise<Bench> {
    const bench = await newBench();
    const purchase = bench.world.router.privatePurchase.bind(bench.world.router);
    bench.world.router.privatePurchase = async (input) => {
      const result = await purchase(input);
      if (result.outcome !== "awaiting_session" || !("handover" in result)) return result;
      return { outcome: "awaiting_session", handover: { ...result.handover, deadlines: { credentialExpiresAt: bench.world.clock + 10_000, sessionBy: bench.world.clock + 180_000 } } };
    };
    const planned = await planCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport(), now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, target: TARGET, trust: "lab-fixture-ca", workerSeq: 1 });
    expect(planned).toMatchObject({ ok: false, stage: "finalize", reason: "credential_lifetime_too_short", signed: true });
    expect(existsSync(executionFile(bench.callDir()))).toBe(false);
    const call = readJson(path.join(bench.callDir(), "call.json")) as Record<string, unknown>;
    expect(call["planned"]).toEqual({ transport: "worker-executor", witnessOrigin: ORIGIN });
    expect(Object.hasOwn(call, "execution")).toBe(false);
    return bench;
  }
  const asked = (bench: Bench): unknown => ({ worker: { ...bench.worker.counts }, witness: { ...bench.witness.counts }, router: { ...bench.world.router.counts } });
  const auditOf = async (bench: Bench) => {
    const ledger = readLedger(path.join(bench.world.home, "ledger.jsonl"));
    const reservation = ledger.find((line): line is Extract<(typeof ledger)[number], { type: "call_reserved" }> => line.type === "call_reserved")!;
    return (await auditCall(bench.world.lab, bench.world.home, reservation, ledger)).audit;
  };

  it("its verdict is recorded once and reread as recorded; verification waits for nothing and asks nobody", async () => {
    const bench = await stoppedEarly();
    const before = asked(bench);
    // Before any verdict: there is nothing to collect, and nothing waits.
    expect(await bench.verify()).toEqual({ ok: false, reason: "execution_not_requested" });
    expect(bench.sleeps).toEqual([]);
    const recorded = await recordUnverifiedThenCleanUp(bench.transport(), { home: bench.world.home, callNumber: 1 }, "finalize:credential_lifetime_too_short", bench.world.now);
    expect(recorded.ok && recorded.verdict).toMatchObject({ verified: false, unverifiedReason: "finalize:credential_lifetime_too_short", attribution: NOT_VERIFIED });
    if (recorded.ok) expect(recorded.verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
    // Reread through the worker-executor transport: the recorded verdict, not a transport mismatch.
    const again = await bench.verify();
    expect(again).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: false, unverifiedReason: "finalize:credential_lifetime_too_short", attribution: NOT_VERIFIED } });
    expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: false, attributed: false })]);
    expect(asked(bench)).toEqual(before);
    // Deciding it again is refused; and whoever asks, with whatever transport, gets the recorded verdict.
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "late", bench.world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(await verifyCall({ router: bench.world.router, lab: bench.world.lab, now: bench.world.now, sleep: bench.world.sleep }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 })).toMatchObject({ ok: true, recorded: "earlier" });
    // The audit states the mode's second predicate for it, and agrees with the record.
    expect(await auditOf(bench)).toMatchObject({ derivedVerified: false, savedVerified: false, attribution: NOT_VERIFIED, disagreements: [] });
  });

  it("R stops between the verdict file and its ledger line: the saved verdict is validated and completed, never written over", async () => {
    const bench = await stoppedEarly();
    class Crash extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"type":"call_verdict"')) throw new Crash();
      return realWrite(fd, bytes, offset, length);
    });
    expect(() => recordUnverified({ home: bench.world.home, callNumber: 1 }, "finalize:credential_lifetime_too_short", bench.world.now)).toThrow(Crash);
    vi.restoreAllMocks();
    expect(bench.verdictLines()).toHaveLength(0);
    const file = path.join(bench.callDir(), "verdict.json");
    const saved = readFileSync(file, "utf8");
    // A REAL death there also leaves the call's decision lock, naming a process that no longer exists; the next
    // recorder takes it over (nobody removes it) and finds the saved verdict as before.
    await killedOwner(path.join(bench.callDir(), "verify.lock"));
    // A later attempt with ANOTHER reason does not replace the verdict that was already written.
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "worker_gone", bench.world.now)).toEqual({ ok: false, reason: "already_decided" });
    expect(readFileSync(file, "utf8")).toBe(saved);
    expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: false, unverifiedReason: "finalize:credential_lifetime_too_short", attributed: false })]);
    expect(await bench.verify()).toMatchObject({ ok: true, recorded: "earlier", verdict: { unverifiedReason: "finalize:credential_lifetime_too_short" } });
    expect(bench.verdictLines()).toHaveLength(1);
  });

  it("a forged attribution on its verdict is refused by verification and reported by the audit", async () => {
    const bench = await stoppedEarly();
    expect((await recordUnverifiedThenCleanUp(bench.transport(), { home: bench.world.home, callNumber: 1 }, "finalize:credential_lifetime_too_short", bench.world.now)).ok).toBe(true);
    editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => (verdict["attribution"] = { attributed: true, grant: true, sessionRecord: true, statement: true }));
    expect(await bench.verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    const audit = await auditOf(bench);
    expect(audit.attribution).toEqual(NOT_VERIFIED);
    expect(audit.disagreements).toEqual(["saved_verdict_attributed_but_evidence_does_not_support"]);
    // ... and one with the member removed.
    editJson(path.join(bench.callDir(), "verdict.json"), (verdict) => delete verdict["attribution"]);
    expect(await bench.verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect((await auditOf(bench)).disagreements).toEqual(["saved_attribution_missing"]);
  });
});

describe("the planned mode is believed only when the records agree about it (callModeConsistent)", () => {
  const INCONSISTENT = { ok: false, reason: "call_record_inconsistent" };
  const callFile = (bench: Bench): string => path.join(bench.callDir(), "call.json");
  const auditOf = async (bench: Bench) => {
    const ledger = readLedger(path.join(bench.world.home, "ledger.jsonl"));
    const reservation = ledger.find((line): line is Extract<(typeof ledger)[number], { type: "call_reserved" }> => line.type === "call_reserved")!;
    return (await auditCall(bench.world.lab, bench.world.home, reservation, ledger)).audit;
  };
  /** A paid call of ANOTHER kind that ended before its execution was requested (finalize failed). */
  async function otherKindStoppedEarly(kind: "local" | "witness"): Promise<Bench> {
    const bench = await newBench();
    bench.world.lab.failOn = "payer-finalize-order";
    const stub: RequesterTransport = { kind: "witness", witnessOrigin: ORIGIN, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "started" }), collect: async () => ({ earlyReason: "no_bundle" }) };
    const planned = await planCall({ router: bench.world.router, lab: bench.world.lab, now: bench.world.now, ...(kind === "witness" ? { transport: stub } : {}) }, { home: bench.world.home, handoffDir: bench.world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    expect(planned).toMatchObject({ ok: false, stage: "finalize", signed: true });
    const call = readJson(callFile(bench)) as Record<string, unknown>;
    expect(Object.hasOwn(call, "planned") || Object.hasOwn(call, "execution")).toBe(false);
    return bench;
  }

  for (const kind of ["local", "witness"] as const) {
    it(`a planned member added by hand to a pre-execution ${kind} call does not switch it to this mode's rules`, async () => {
      const bench = await otherKindStoppedEarly(kind);
      editJson(callFile(bench), (call) => (call["planned"] = { transport: "worker-executor", witnessOrigin: ORIGIN }));
      // Nothing is recorded, returned or collected under the injected mode.
      expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "finalize:payer_finalize_order_failed", bench.world.now)).toEqual(INCONSISTENT);
      expect(await recordUnverifiedThenCleanUp(bench.transport(), { home: bench.world.home, callNumber: 1 }, "finalize:payer_finalize_order_failed", bench.world.now)).toEqual(INCONSISTENT);
      expect(await bench.verify()).toEqual(INCONSISTENT);
      expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
      expect(bench.verdictLines()).toEqual([]);
      expect(bench.worker.counts.asked + bench.witness.counts.asked).toBe(0);
      const audit = await auditOf(bench);
      expect(audit.derivedVerified).toBe(false);
      expect(audit.checks["callModeConsistent"]).toBe(false);
      expect(audit.disagreements).toContain("call_record_inconsistent");

      // With the member removed again the call is what it was: its kind's own verdict, without this mode's member.
      editJson(callFile(bench), (call) => delete call["planned"]);
      const recorded = recordUnverified({ home: bench.world.home, callNumber: 1 }, "finalize:payer_finalize_order_failed", bench.world.now);
      expect(recorded.ok && Object.hasOwn(recorded.verdict, "attribution")).toBe(false);
      if (recorded.ok) expect(recorded.verdict.nonClaims).toBe(NON_CLAIMS);
      const clean = await auditOf(bench);
      expect(clean.disagreements).toEqual([]);
      expect(Object.hasOwn(clean.checks, "callModeConsistent")).toBe(false);
      expect(Object.hasOwn(clean, "attribution")).toBe(false);
    });
  }

  const conflicts: readonly { readonly name: string; readonly edit: (call: Record<string, any>) => void }[] = [
    { name: "the execution request names another kind than the planned one", edit: (call) => (call["execution"]["transport"] = "witness") },
    { name: "the execution request names another witness origin than the planned one", edit: (call) => (call["planned"]["witnessOrigin"] = "https://other-witness.example") },
    { name: "the planned member is removed although the ledger's reservation has it", edit: (call) => delete call["planned"] },
    { name: "the planned member carries another transport", edit: (call) => (call["planned"]["transport"] = "requester-executor") },
    { name: "the planned member carries an extra key", edit: (call) => (call["planned"]["note"] = "x") },
    { name: "the planned member is not a record", edit: (call) => (call["planned"] = "worker-executor") },
  ];
  for (const entry of conflicts) {
    it(`a genuine call of this mode whose record is edited — ${entry.name} — is refused, and the audit reports it`, async () => {
      const bench = await newBench();
      await settled(bench);
      editJson(callFile(bench), entry.edit);
      const before = { router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts } };
      expect(await bench.verify()).toEqual(INCONSISTENT);
      expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "late", bench.world.now)).toEqual(INCONSISTENT);
      expect({ router: { ...bench.world.router.counts }, worker: { ...bench.worker.counts } }).toEqual(before);
      expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
      expect((await auditOf(bench)).disagreements).toContain("call_record_inconsistent");
    });
  }

  it("a genuine call of this mode: the record and the ledger's reservation both name the planned mode, and it verifies as before", async () => {
    const bench = await newBench();
    await settled(bench);
    expect((readJson(callFile(bench)) as { planned: unknown }).planned).toEqual({ transport: "worker-executor", witnessOrigin: ORIGIN });
    const reserved = readLedger(path.join(bench.world.home, "ledger.jsonl")).find((line) => line.type === "call_reserved") as { planned?: unknown };
    expect(reserved.planned).toBe("worker-executor");
    expect((await bench.verify()).ok).toBe(true);
    expect((await auditOf(bench)).disagreements).toEqual([]);
  });
});

describe("the planner stops between writing call.json and the ledger's reservation line", () => {
  it("a genuine record without its reservation line is an unreserved call for every entry point, never an inconsistent one", async () => {
    const bench = await newBench();
    class Crash extends Error {}
    const realWrite = fsHooks.write.bind(fsHooks);
    // The process stops exactly there: `call.json` (with `planned`) is durable, the reservation line is not written.
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      if (Buffer.from(bytes).includes('"type":"call_reserved"')) throw new Crash();
      return realWrite(fd, bytes, offset, length);
    });
    await expect(bench.buy()).rejects.toBeInstanceOf(Crash);
    vi.restoreAllMocks();
    const call = readJson(path.join(bench.callDir(), "call.json")) as Record<string, unknown>;
    expect(call["planned"]).toEqual({ transport: "worker-executor", witnessOrigin: ORIGIN });
    const ledgerFile = path.join(bench.world.home, "ledger.jsonl");
    expect(readLedger(ledgerFile).filter((line) => line.type === "call_reserved")).toEqual([]);
    // Nothing was signed or bought.
    expect(bench.world.router.counts).toMatchObject({ sign: 0, purchase: 0 });

    // A fresh process (new transport instances over the same files), each entry point with its own existing answer.
    expect(await bench.verify()).toEqual({ ok: false, reason: "call_was_not_handed_over" });
    expect(await resumeCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport(), now: bench.world.now }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 })).toEqual({ action: "error", reason: "call_not_reserved" });
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    // The audit goes by reservations: this call has none, so it is not among the audited calls and yields no finding.
    expect(audited.report.calls).toEqual([]);
    expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);

    // `recordUnverified` records nothing for a call without its reservation line.
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "reservation_interrupted", bench.world.now)).toEqual({ ok: false, reason: "call_not_reserved" });
    expect(await recordUnverifiedThenCleanUp(bench.transport(), { home: bench.world.home, callNumber: 1 }, "reservation_interrupted", bench.world.now)).toEqual({ ok: false, reason: "call_not_reserved" });
    expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
    expect(readLedger(ledgerFile)).toEqual([]);
    // The decision lock was given back: its directory holds the free baton, nobody's entry.
    expect(readdirSync(path.join(bench.callDir(), "verify.lock"))).toEqual(["free"]);
    expect(bench.world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
    expect(bench.worker.counts.execute + bench.witness.counts.registers).toBe(0);
  });

  it("a planned call that has deadlines but no reservation line is answered `call_not_reserved` by verification", async () => {
    const bench = await newBench();
    await settled(bench);
    // The ledger without this call's reservation line (a damaged or foreign ledger): not a conflict of two answers.
    const ledgerFile = path.join(bench.world.home, "ledger.jsonl");
    writeFileSync(ledgerFile, readFileSync(ledgerFile, "utf8").split("\n").filter((line) => !line.includes('"type":"call_reserved"')).join("\n"));
    const before = { ...bench.worker.counts };
    expect(await bench.verify()).toEqual({ ok: false, reason: "call_not_reserved" });
    expect({ ...bench.worker.counts }).toEqual(before);
    expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
  });
});

describe("the reservation line is the boundary for recording a verdict: before it nothing is recorded, after it the call's own form", () => {
  type Kind = "worker-executor" | "local";
  /** Plans call 1 of the kind; `between` runs after `call.json` is written and before the reservation; `afterReserved` after the reservation line, before the funding key signs. */
  async function planWith(bench: Bench, kind: Kind, hooks: { readonly between?: () => void; readonly afterReserved?: () => void }) {
    const sign = bench.world.router.signInbound.bind(bench.world.router);
    bench.world.router.signInbound = async (offer) => {
      hooks.afterReserved?.();
      return sign(offer);
    };
    return planCall(
      { router: bench.world.router, lab: bench.world.lab, now: bench.world.now, ...(kind === "worker-executor" ? { transport: bench.transport() } : {}) },
      {
        home: bench.world.home,
        handoffDir: bench.world.handoff,
        target: TARGET,
        trust: "lab-fixture-ca",
        ...(kind === "worker-executor" ? { workerSeq: 1 } : {}),
        // The moment between the two writes, reached through the planner's own step that sits there.
        treeReserve: () => {
          hooks.between?.();
          return { ok: true };
        },
      },
    );
  }
  const ledgerTypes = (bench: Bench): string[] => readLedger(path.join(bench.world.home, "ledger.jsonl")).map((line) => line.type);

  for (const kind of ["worker-executor", "local"] as const) {
    it(`${kind}: a recorder that comes before the reservation line records nothing, and the planner goes on as if nobody had asked`, async () => {
      const bench = await newBench();
      let answer: ReturnType<typeof recordUnverified> | undefined;
      let seen: { verdict: boolean; ledger: string[] } | undefined;
      const planned = await planWith(bench, kind, {
        between: () => {
          answer = recordUnverified({ home: bench.world.home, callNumber: 1 }, "reservation_interrupted", bench.world.now);
          seen = { verdict: existsSync(path.join(bench.callDir(), "verdict.json")), ledger: ledgerTypes(bench) };
        },
      });
      // The recorder was refused and left nothing behind — no verdict file, no ledger line, no lock.
      expect(answer).toEqual({ ok: false, reason: "call_not_reserved" });
      expect(seen).toEqual({ verdict: false, ledger: [] });
      // The planner was never stopped or delayed by it: reserved, signed and bought once, exactly as without it.
      expect(planned.ok).toBe(true);
      expect(ledgerTypes(bench).slice(0, 3)).toEqual(["call_reserved", "call_signed", "call_purchase"]);
      expect(ledgerTypes(bench)).not.toContain("call_verdict");
      expect(bench.world.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
      // The same recorder, asking again after the line exists, records in the call's own form.
      const later = recordUnverified({ home: bench.world.home, callNumber: 1 }, "ended_by_another_actor", bench.world.now);
      expect(later).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "ended_by_another_actor" } });
      if (later.ok) expect(Object.hasOwn(later.verdict, "attribution")).toBe(kind === "worker-executor");
    });

    it(`${kind}: a recorder that comes while the planner is between the reservation and the purchase's outcome is refused; the call is bought once and has no ending before it is paid`, async () => {
      const bench = await newBench();
      const answers: unknown[] = [];
      const seenAt: string[][] = [];
      const record = (): void => {
        seenAt.push(ledgerTypes(bench));
        answers.push(recordUnverified({ home: bench.world.home, callNumber: 1 }, "ended_by_another_actor", bench.world.now));
      };
      // Once after the reservation and before the signature, once while the purchase request is at the Router.
      const purchase = bench.world.router.privatePurchase.bind(bench.world.router);
      bench.world.router.privatePurchase = async (input) => {
        record();
        return purchase(input);
      };
      const planned = await planWith(bench, kind, { afterReserved: record });
      expect(seenAt).toEqual([["call_reserved"], ["call_reserved", "call_signed"]]);
      expect(answers).toEqual([
        { ok: false, reason: "call_still_being_planned" },
        { ok: false, reason: "call_still_being_planned" },
      ]);
      // Nothing was written by the refused recorder, and the planner went on: one signature, one purchase.
      expect(planned.ok).toBe(true);
      expect(ledgerTypes(bench)).not.toContain("call_verdict");
      expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
      expect(ledgerTypes(bench).slice(0, 3)).toEqual(["call_reserved", "call_signed", "call_purchase"]);
      expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
      if (kind === "worker-executor") {
        // ... and the call is then verified in the normal way.
        const paymentId = "pay-1";
        await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256 });
        bench.witness.claim(paymentId, granteeClaim(bench.witness.viewOf(paymentId)!.grantSha256, bench.worker.address, bench.clock.now()));
        sessionRecorded(bench.world.router, paymentId);
        expect(await bench.verify()).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, attribution: ATTRIBUTED } });
        expect(bench.verdictLines()).toHaveLength(1);
      }
    });

    it(`${kind}: with no planner active (it died after reserving) a verdict is recorded only once the restart has put the call's \`not_signed\` on the ledger; nothing is signed or bought, then or later`, async () => {
      const bench = await newBench();
      class Crash extends Error {}
      const realWrite = fsHooks.write.bind(fsHooks);
      // The planner dies right after its reservation line is durable.
      vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
        const written = realWrite(fd, bytes, offset, length);
        if (Buffer.from(bytes).includes('"type":"call_reserved"')) throw new Crash();
        return written;
      });
      await expect(planWith(bench, kind, {})).rejects.toBeInstanceOf(Crash);
      vi.restoreAllMocks();
      expect(ledgerTypes(bench)).toEqual(["call_reserved"]);
      // Nobody can tell a dead planner from a slow one by the ledger: no verdict yet.
      expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "worker_gone", bench.world.now)).toEqual({ ok: false, reason: "call_still_being_planned" });
      expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
      // The restart settles the call first: reserved, never signed.
      const resume = () => resumeCall({ router: bench.world.router, lab: bench.world.lab, now: bench.world.now, ...(kind === "worker-executor" ? { transport: bench.transport() } : {}) }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
      expect(await resume()).toEqual({ action: "ended", reason: "not_signed", recordVerdict: false });
      expect(ledgerTypes(bench)).toEqual(["call_reserved", "call_purchase"]);
      // Now the ending is recorded, in the call's own form ...
      const recorded = recordUnverified({ home: bench.world.home, callNumber: 1 }, "not_signed", bench.world.now);
      expect(recorded).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "not_signed" } });
      if (recorded.ok && kind === "worker-executor") {
        expect(recorded.verdict.attribution).toEqual(NOT_VERIFIED);
        expect(recorded.verdict.nonClaims).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims()]);
        expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: false, attributed: false })]);
      }
      if (recorded.ok && kind === "local") {
        expect(Object.hasOwn(recorded.verdict, "attribution")).toBe(false);
        expect(recorded.verdict.nonClaims).toBe(NON_CLAIMS);
      }
      // ... and a later planner for this call finds it decided: no signature and no purchase, ever.
      expect(await resume()).toEqual({ action: "decided" });
      expect(bench.world.router.counts).toMatchObject({ sign: 0, purchase: 0 });
      expect(bench.world.router.signedOffers).toEqual([]);
      expect(ledgerTypes(bench)).toEqual(["call_reserved", "call_purchase", "call_verdict"]);
    });
  }

  it("a decision lock held by a LIVE process at the reservation does not stop the planner: it takes no such lock", async () => {
    const bench = await newBench();
    const lock = path.join(bench.callDir(), "verify.lock");
    const other = await liveProcess();
    let entry = "";
    const planned = await planWith(bench, "worker-executor", { between: () => (entry = other.hold(lock)) });
    expect(planned.ok).toBe(true);
    expect(ledgerTypes(bench).slice(0, 2)).toEqual(["call_reserved", "call_signed"]);
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    // The other owner's lock is left alone, and while it is held a recorder is told so and records nothing.
    expect(readdirSync(lock)).toEqual([entry]);
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "x", bench.world.now)).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(ledgerTypes(bench)).not.toContain("call_verdict");
    expect(readdirSync(lock)).toEqual([entry]);
    // Twin: that process is killed. The same entry now names a dead owner, and the recorder takes the lock over.
    await other.owner.kill();
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "x", bench.world.now).ok).toBe(true);
    expect(readdirSync(lock)).toEqual(["free"]);
  });

  it("a decision lock FILE of an older build at the reservation does not stop the planner either, and is left as it is", async () => {
    const bench = await newBench();
    const lock = path.join(bench.callDir(), "verify.lock");
    const planned = await planWith(bench, "worker-executor", { between: () => writeFileSync(lock, "") });
    expect(planned.ok).toBe(true);
    expect(ledgerTypes(bench).slice(0, 2)).toEqual(["call_reserved", "call_signed"]);
    expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    // The file is left alone, and while it is there a recorder is told so and records nothing.
    expect(statSync(lock).isFile()).toBe(true);
    expect(recordUnverified({ home: bench.world.home, callNumber: 1 }, "x", bench.world.now)).toEqual({ ok: false, reason: "verification_in_progress" });
    expect(ledgerTypes(bench)).not.toContain("call_verdict");
    expect(statSync(lock).isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    rmSync(lock);
  });
});

describe("a REAL delegated hire (root and child, the tree's budget charged): a recorder between the tree charge and the home's reservation", () => {
  it("is refused with nothing written; the charge is the one charge of that call, the seq goes on, and reopening the tree does not throw", async () => {
    const d = await newDelegatedWorld();
    worlds.push(d.world);
    const action = hireActionOf({ seq: 1 });
    const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));
    const root = new DelegatingWorker(ROOT_NAME);
    const child = new DelegatingWorker(CHILD_NAME);
    const ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
    root.script = [{ hire: action }, "done"];
    root.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55", childTaskId }];
    child.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    child.claims = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
    const childHome = childHomeOf(d.world.home, childTaskId);
    const answers: unknown[] = [];
    const seen: { reservedInHome: boolean; treeReserved: number }[] = [];
    // The recorder acts inside the planner's tree step, AFTER the journal has really charged the call.
    const patchTree = (tree: BudgetTree): void => {
      const reserve = tree.reserve.bind(tree);
      tree.reserve = ((...args: Parameters<BudgetTree["reserve"]>) => {
        const out = reserve(...args);
        if (out.ok) {
          seen.push({ reservedInHome: readLedger(path.join(childHome, "ledger.jsonl")).some((line) => line.type === "call_reserved"), treeReserved: readTreeEvents(treeFile(d.world.home)).filter((event) => event.type === "tree_reserved").length });
          answers.push(recordUnverified({ home: childHome, callNumber: 1 }, "reservation_interrupted", d.world.now));
        }
        return out;
      }) as BudgetTree["reserve"];
    };
    const { result, tree } = await runRoot(d, root, ports, { patchTree });
    // At that moment: the tree was charged, the home had no reservation line yet, and the recorder was refused.
    expect(seen).toEqual([{ reservedInHome: false, treeReserved: 1 }]);
    expect(answers).toEqual([{ ok: false, reason: "call_not_reserved" }]);
    // The hire ran to its end: the call was reserved in the home, signed and bought once, verified and supplied.
    expect(result.ok && result.ended).toBe("done");
    const ledger = readLedger(path.join(childHome, "ledger.jsonl"));
    expect(ledger.filter((line) => line.type === "call_reserved")).toHaveLength(1);
    expect(ledger.filter((line) => line.type === "call_signed")).toHaveLength(1);
    expect(ledger.filter((line) => line.type === "call_verdict")).toMatchObject([{ verified: true }]);
    expect(d.world.router.counts).toMatchObject({ sign: 1, purchase: 1 });
    expect(child.supplied).toMatchObject([{ seq: 1, outcome: "verified" }]);
    // One charge for one call along the path; the root's remaining capacity is what one call leaves.
    expect(readTreeEvents(treeFile(d.world.home)).map((event) => event.type)).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    expect(tree.state.usage.get("task-1")).toEqual({ consumed: 11000n, calls: 1, children: 1 });
    expect(tree.state.usage.get(childTaskId)).toEqual({ consumed: 11000n, calls: 1, children: 0 });
    // Reopening: the journal and the homes reconcile; nothing is planned, signed or bought again.
    const counts = { ...d.world.router.counts };
    const again = await runRoot(d, root, ports);
    expect(again.result.ok && again.result.ended).toBe("done");
    expect(d.world.router.counts).toEqual(counts);
  });
});

describe("verification judges the record as it is under the lock, not the snapshot it loaded before waiting", () => {
  it("execution and another actor's verification complete while this one waits for the lock: it returns the recorded verdict", async () => {
    const bench = await newBench();
    // The planner is held in finalize: the call is paid and has no execution request yet.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached: () => void = () => undefined;
    const finalizing = new Promise<void>((resolve) => (reached = resolve));
    const run = bench.world.lab.run.bind(bench.world.lab);
    bench.world.lab.run = async (args, timeoutMs, logFile) => {
      if (args[0] === "payer-finalize-order") {
        reached();
        await held;
      }
      return run(args, timeoutMs, logFile);
    };
    const planning = bench.buy();
    await finalizing;
    expect(Object.hasOwn(readJson(path.join(bench.callDir(), "call.json")) as object, "execution")).toBe(false);

    // Another verification (a live, separate process) holds the call's lock; this one loads its snapshot now and waits.
    const lock = path.join(bench.callDir(), "verify.lock");
    const holder = await liveOwner(lock);
    let waits = 0;
    const waiting = verifyCall(
      {
        router: bench.world.router,
        lab: bench.world.lab,
        transport: bench.transport(),
        now: bench.world.now,
        sleep: async () => {
          waits += 1;
          if (waits !== 1) return;
          // While it waits: the planner finishes, the worker executes, and the other actor verifies and records.
          release();
          const bought = await planning;
          await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256 });
          bench.witness.claim(bought.paymentId, granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now()));
          sessionRecorded(bench.world.router, bought.paymentId);
          expect((await holder.release(lock)).result).toBe("released");
          // The other actor is another process: it reaches the same files by another path (a link to the home), so
          // this process's own queue of verifications per call does not make it wait for the one that is waiting.
          const link = path.join(bench.world.root, "requester-other-process");
          symlinkSync(bench.world.home, link);
          const other = await verifyCall({ router: bench.world.router, lab: bench.world.lab, transport: bench.transport(), now: bench.world.now, sleep: bench.world.sleep }, { home: link, handoffDir: bench.world.handoff, callNumber: 1 });
          expect(other).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, attribution: ATTRIBUTED } });
        },
      },
      { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 },
    );
    const result = await waiting;
    expect(waits).toBe(1);
    expect(result).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true, attribution: ATTRIBUTED } });
    expect(bench.verdictLines()).toHaveLength(1);
    expect(bench.world.router.counts).toMatchObject({ purchase: 1, attest: 1 });
  });
});

describe("`execution_not_requested` is not an ending", () => {
  it("while the planner is still finalizing the call, verification records nothing; once the execution is requested the call verifies", async () => {
    const bench = await newBench();
    // The lab's finalize is held until the test releases it: the planner is in the middle of the call.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached: () => void = () => undefined;
    const finalizing = new Promise<void>((resolve) => (reached = resolve));
    const run = bench.world.lab.run.bind(bench.world.lab);
    bench.world.lab.run = async (args, timeoutMs, logFile) => {
      if (args[0] === "payer-finalize-order") {
        reached();
        await held;
      }
      return run(args, timeoutMs, logFile);
    };
    const planning = bench.buy();
    await finalizing;
    // Paid, not finalized, no execution request yet — and another caller asks for the verdict.
    expect(await bench.verify()).toEqual({ ok: false, reason: "execution_not_requested" });
    expect(existsSync(path.join(bench.callDir(), "verdict.json"))).toBe(false);
    expect(bench.verdictLines()).toEqual([]);
    expect(bench.sleeps).toEqual([]);
    expect(bench.worker.counts.execute).toBe(0);

    release();
    const bought = await planning;
    await bench.worker.finish(1, BUNDLE, { acceptanceSha256: bench.acceptanceSha256 });
    bench.witness.claim(bought.paymentId, granteeClaim(bought.grantSha256, bench.worker.address, bench.clock.now()));
    sessionRecorded(bench.world.router, bought.paymentId);
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: ATTRIBUTED });
    expect(bench.verdictLines()).toHaveLength(1);
    expect(bench.world.router.counts.purchase).toBe(1);
  });
});

describe("resume at verification (design 10, rows 10-11; WET-12)", () => {
  it("R stops after collecting: a new process verifies the stored bundle without asking the worker again", async () => {
    const bench = await newBench();
    await settled(bench);
    const loaded = loadCall(bench.world.home, 1)!;
    const collected = await bench.transport().collect(loaded.call, { ownerKey: loaded.ownerKey });
    expect("bundle" in collected && collected.bundleSha256).toBe(sha256Hex(BUNDLE));
    const asked = { ...bench.worker.counts };
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: ATTRIBUTED });
    expect({ ...bench.worker.counts }).toEqual(asked);
    expect(bench.world.router.counts).toMatchObject({ purchase: 1, attest: 1 });
    expect(bench.witness.counts).toMatchObject({ registers: 1, attaches: 0, executions: 0 });
  });

  it("a call of this mode is not verified through another transport", async () => {
    const bench = await newBench();
    await settled(bench);
    const result = await verifyCall({ router: bench.world.router, lab: bench.world.lab, now: bench.world.now, sleep: bench.world.sleep }, { home: bench.world.home, handoffDir: bench.world.handoff, callNumber: 1 });
    expect(result).toEqual({ ok: false, reason: "execution_transport_mismatch" });
    expect(bench.verdictLines()).toHaveLength(0);
  });
});

describe("non-claims of the verdicts, both modes, three states (WET-14)", () => {
  const REQUEST_LINE: Readonly<Record<BodyPrivacyState, string>> = {
    demonstrated: "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; the execution protocol does not disclose the response body to the Verifier or the front",
    inconclusive: "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; whether SubEtha's Verifier or front can obtain the response body has not been demonstrated",
    contrary: "that the request stayed private from SubEtha: SubEtha's Verifier sees the full request, including its payment header, and the status line and receipt header, and the request with that header remains on the witness host; SubEtha's Verifier or front can obtain the response body",
  };

  it("requester-executor: the first of its five lines follows the state; the other four never change", () => {
    for (const state of STATES) {
      const lines = modeNonClaims("requester-executor", state)!;
      expect(lines).toHaveLength(5);
      expect(lines[0]).toBe(REQUEST_LINE[state]);
      expect(lines.slice(1)).toEqual(REQUESTER_EXECUTOR_NON_CLAIMS.slice(1));
      expect(Object.isFrozen(lines)).toBe(true);
      expect(lines.join("\n").includes("does not disclose")).toBe(state === "demonstrated");
      expect(verdictNonClaims("requester-executor", undefined, state)).toEqual([...NON_CLAIMS, ...lines]);
      expect(taskNonClaims({ ensWorker: true, mode: "requester-executor", modeLines: lines })).toEqual([...TASK_NON_CLAIMS, ...lines, ENS_SIGNATURE_NON_CLAIM]);
      // The same frozen list every time.
      expect(verdictNonClaims("requester-executor", undefined, state)).toBe(verdictNonClaims("requester-executor", undefined, state));
      expect(modeNonClaims("requester-executor", state)).toBe(lines);
    }
    // Demonstrated is the design's own list, the very arrays committed before this increment.
    expect(modeNonClaims("requester-executor", "demonstrated")).toBe(REQUESTER_EXECUTOR_NON_CLAIMS);
    expect(verdictNonClaims("requester-executor", undefined, "demonstrated")).toBe(REQUESTER_EXECUTOR_CALL_NON_CLAIMS);
  });

  it("worker-executor: the local list, then the seven lines of 11.2 for the state", () => {
    for (const state of STATES) {
      const lines = verdictNonClaims("worker-executor", undefined, state);
      expect(modeNonClaims("worker-executor", state)).toEqual([...workerExecutorNonClaims(state)]);
      expect(lines).toEqual([...NON_CLAIMS, ...workerExecutorNonClaims(state)]);
      expect(lines).toHaveLength(NON_CLAIMS.length + 7);
      expect(lines[NON_CLAIMS.length + 5]).toBe(state === "demonstrated" ? REQUEST_LINE.demonstrated.replace("the Verifier or the front", "SubEtha's Verifier or front") : REQUEST_LINE[state]);
      expect(lines.at(-1)).toBe(WITNESS_NON_CLAIMS[2]);
      expect(lines.join("\n").includes("does not disclose")).toBe(state === "demonstrated");
      expect(Object.isFrozen(lines)).toBe(true);
      expect(verdictNonClaims("worker-executor", undefined, state)).toBe(lines);
      // A zUSDC payment adds its two lines after the mode's, as in every mode.
      expect(verdictNonClaims("worker-executor", { asset: "zusdc", recipientCheck: "not_configured" }, state)).toEqual([...lines, ...ZUSDC_NON_CLAIMS]);
      expect(taskNonClaims({ ensWorker: true, mode: "worker-executor", modeLines: modeNonClaims("worker-executor", state)! })).toEqual([...TASK_NON_CLAIMS, ...workerExecutorNonClaims(state), ENS_SIGNATURE_NON_CLAIM]);
    }
    // No witness-executor line that is false in this mode is carried over.
    expect(verdictNonClaims("worker-executor")).not.toContain(WITNESS_NON_CLAIMS[0]);
    expect(verdictNonClaims("worker-executor")).not.toContain(WITNESS_NON_CLAIMS[3]);
  });

  it("in the inconclusive and contrary states both modes word the response body the same way", () => {
    for (const state of ["inconclusive", "contrary"] as const) expect(modeNonClaims("requester-executor", state)![0]).toBe(workerExecutorNonClaims(state)[5]);
  });

  it("the default is the release's state — inconclusive — and no verdict of either mode states body privacy", () => {
    expect(BODY_PRIVACY_STATE).toBe("inconclusive");
    for (const kind of ["requester-executor", "worker-executor"] as const) {
      expect(verdictNonClaims(kind)).toBe(verdictNonClaims(kind, undefined, "inconclusive"));
      expect(verdictNonClaims(kind).join("\n")).toContain("has not been demonstrated");
      expect(verdictNonClaims(kind).join("\n")).not.toContain("does not disclose");
    }
  });

  it("local and witness-executor lists do not depend on the state; an unknown state is refused", () => {
    for (const state of STATES) {
      expect(modeNonClaims("local", state)).toBeUndefined();
      expect(modeNonClaims("witness", state)).toBeUndefined();
      expect(verdictNonClaims("local", undefined, state)).toBe(NON_CLAIMS);
      expect(verdictNonClaims("witness", undefined, state)).toBe(WITNESS_CALL_NON_CLAIMS);
    }
    expect(() => verdictNonClaims("requester-executor", undefined, "proven" as BodyPrivacyState)).toThrow();
    expect(() => verdictNonClaims("worker-executor", undefined, "proven" as BodyPrivacyState)).toThrow();
  });

  it("the protocol module builds no list of this mode by itself, and takes lines only for the two modes that have them", () => {
    // The fourth kind has no fallback: without its lines nothing is returned (never another mode's list).
    expect(() => callNonClaims("worker-executor")).toThrow(TypeError);
    expect(() => taskNonClaims({ ensWorker: true, mode: "worker-executor" })).toThrow(TypeError);
    // Lines for a kind with a fixed list, or lines that are not a list of lines, are refused.
    const lines = modeNonClaims("worker-executor")!;
    expect(() => callNonClaims("local", undefined, lines)).toThrow(TypeError);
    expect(() => callNonClaims("witness", undefined, lines)).toThrow(TypeError);
    expect(() => taskNonClaims({ ensWorker: true, modeLines: lines })).toThrow(TypeError);
    expect(() => callNonClaims("worker-executor", undefined, [])).toThrow(TypeError);
    expect(() => callNonClaims("worker-executor", undefined, ["", "x"])).toThrow(TypeError);
    // Requester-executor without lines is the list as it was before this parameter existed, the same array.
    expect(callNonClaims("requester-executor")).toBe(REQUESTER_EXECUTOR_CALL_NON_CLAIMS);
    expect(taskNonClaims({ ensWorker: false, mode: "requester-executor" })).toEqual([...TASK_NON_CLAIMS, ...REQUESTER_EXECUTOR_NON_CLAIMS]);
    expect(callNonClaims("local")).toBe(NON_CLAIMS);
    expect(callNonClaims("witness")).toBe(WITNESS_CALL_NON_CLAIMS);
  });
});

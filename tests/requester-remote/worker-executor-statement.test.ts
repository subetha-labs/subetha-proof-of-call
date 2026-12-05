/**
 * The fix task named in specs/worker-executor-tasks.md section 10, "From WR2": a call whose bundle is valid and whose
 * worker statement is missing, is not a statement, or fails R's checks ends VERIFIED and NOT ATTRIBUTED (design 10,
 * the row "bundle valid, statement missing / invalid"; requirement WM-6, "verification never requires attribution";
 * the case table of WA-2). Before the fix the answer reader refused such an answer as a whole, so the valid bundle
 * never reached verification.
 *
 * Through the real `planCall`, `WorkerExecutorTransport`, `verifyCall` and `auditCall`, against the lab, Router,
 * witness and worker doubles and an injected clock. The worker's `execution_state` answer is scripted per case, and
 * runs twice: as the RAW JSON TEXT of the tool result read by the production reader (`workerExecutionPortFrom`), and
 * as a typed port object, which the transport reads again itself.
 *
 * What each part shows:
 *  - the matrix: each statement defect -> verified, not attributed, with its reason, the WD-3 line, R's record, the
 *    audit's agreement and the re-validation of the saved verdict;
 *  - the twins: every check on the bundle and on the envelope still refuses the answer (no bundle is taken, the call
 *    is not verified and never attributed), with the statement missing and with a perfect one;
 *  - records and replays: what is stored, and that an answer after the bundle was stored changes nothing.
 *
 * Counters are the doubles' own and the script's; expected values are literals. Keys are generated per run, and no
 * assertion depends on their bytes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditCall, type CallAudit } from "../../agents/requester/src/audit.js";
import { computeAttribution } from "../../agents/requester/src/attribution.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { callDirOf, loadCall, planCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { executionFile, type TransportCall } from "../../agents/requester/src/transport-local.js";
import { WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import { verifyCall, type VerifyResult } from "../../agents/requester/src/verify.js";
import { readExecutionAnswer, readWorkerExecution, statementEvidenceOf, STATEMENT_REJECTIONS, UNREADABLE_STATEMENT, workerExecutionPortFrom, type WorkerExecutionPort, type WorkerExecutionRecord } from "../../agents/requester/src/worker-execution-port.js";
import {
  acceptanceSha256V2,
  acceptanceTextV2,
  canonicalFinalOrder,
  EXECUTION_STATEMENT_TEXT_HEADER,
  executionStatementText,
  grantSha256,
  grantTextOf,
  HIRE_RECORD_VERSION,
  MAX_BUNDLE_BYTES,
  MAX_WORKER_EXECUTION_RESPONSE_BYTES,
  parseExecutionStateAnswer,
  parseExecutionStateOutput,
  sha256Hex,
  type ExecutionStateOutput,
  type HireBinding,
  type TaskBodyV2,
} from "../../packages/protocol/src/index.js";
import { writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { sessionRecorded } from "../fakes.js";
import { filesContaining, granteeClaim, newBench as newTransportBench, ORIGIN, TASK_ID, witnessDouble, workerDouble, type Clock, type WitnessDouble, type WorkerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const BUNDLE_TEXT = '{"public":{"order_id":"x"},"proof":"aa"}';
const BUNDLE = Buffer.from(BUNDLE_TEXT);
const BUNDLE_SHA256 = sha256Hex(BUNDLE);
const NOT_VERIFIED = { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" };
/** Marks what a hostile statement carries, in every search of R's home. */
const MARKER = "STATEMENT-MARKER-91c2";
/** The EIP-55 specification's first example address: nobody's key in these tests. */
const OTHER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const ABSENT = Symbol("no statement member");
type Mode = "wire" | "typed";
const MODES: readonly Mode[] = ["wire", "typed"];

/** What a case needs to script the worker's answer for call 1. */
interface Bought {
  readonly paymentId: string;
  readonly grantSha256: string;
  /** The digest of the hand-over R latched: an answer for another digest is not an answer to it. */
  readonly latch: string;
  /** The 7.7 text R itself builds for this call and this bundle. */
  readonly good: string;
}

interface Bench {
  readonly world: World;
  readonly clock: Clock;
  readonly worker: WorkerDouble;
  readonly witness: WitnessDouble;
  readonly acceptanceSha256: string;
  readonly log: string[];
  /** The worker's `execution_state`: once `answer` is set, every poll gets it (and is counted); else the double's own. */
  readonly script: {
    answer?: () => unknown;
    asked: number;
    /** Replaces the answer of an ADMITTED `execute_call` (the hand-over's own answer), built from the hand-over R sent. */
    execute?: (bought: Bought) => Promise<unknown>;
  };
  transport(): WorkerExecutorTransport;
  /** Plans call 1 (seq 1): bought, registered and handed over. */
  buy(): Promise<Bought>;
  /** The witness records the grantee's claim and the Router the session: what an honest run leaves behind. */
  sessionRan(bought: Bought): void;
  verify(): Promise<VerifyResult>;
  audit(): Promise<CallAudit>;
  callDir(): string;
  record(): WorkerExecutionRecord;
  verdictLines(): Record<string, unknown>[];
  /** Every request any double has seen, and every scripted poll. */
  asked(): unknown;
}

let worlds: World[] = [];
beforeEach(() => {
  worlds = [];
});
afterEach(async () => {
  for (const world of worlds) await world.cleanup();
});

function isLost(answer: unknown): boolean {
  return typeof answer === "object" && answer !== null && (answer as { ok?: unknown }).ok === false && (answer as { reason?: unknown }).reason === "transport";
}

async function newBench(mode: Mode): Promise<Bench> {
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
  // The hire's records in R's home: the pinned worker, the v2 acceptance it signed, and R's own hire inputs.
  const hire: HireBinding = { protocol: "subetha-hire-v1", ensChainId: 11155111, ensName: "worker.subetha.eth", ensBlock: "7000000", endpoint: "https://worker.example/mcp", requester: world.payer, taskId: "task-1", mandateSha256: "ab".repeat(32), nonce: "cd".repeat(16), expiresAtMs: 5_000_000 };
  const task: TaskBodyV2 = { version: "subetha-task-body-v2", taskId: "task-1", instruction: "Report the ETH reference price", apis: [{ id: "price", description: "ETH reference price", target: { scheme: "https", host: "api.example.com", port: 443, path: "/v1/price", method: "GET" } }], maxCalls: 3 };
  const acceptanceText = acceptanceTextV2(hire, task, { deliverySha256: "de".repeat(32), witnessOrigin: ORIGIN });
  writePrivateJson(path.join(world.home, "hire.json"), {
    version: HIRE_RECORD_VERSION,
    taskId: "task-1",
    worker: { kind: "ens", ensName: "worker.subetha.eth", chainId: 11155111, address: worker.address, blockNumber: "7000000", blockHash: `0x${"11".repeat(32)}`, agentContext: "", endpoints: { mcp: "https://worker.example/mcp" }, pinnedAddress: "203.0.113.5" },
    acceptance: { text: acceptanceText, signature: await worker.sign(acceptanceText), valid: true },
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
  const acceptanceSha256 = acceptanceSha256V2(acceptanceText);
  world.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const script: Bench["script"] = { asked: 0 };
  const scripted: WorkerExecutionPort = {
    reserve: (seq) => worker.port.reserve(seq),
    execute: async (input) => {
      const admitted = await worker.port.execute(input);
      if (script.execute === undefined || !("state" in admitted)) return admitted;
      const grantDigest = grantSha256(grantTextOf(input.grant, ORIGIN));
      const paymentId = input.grant.paymentId;
      return (await script.execute({ paymentId, grantSha256: grantDigest, latch: admitted.handoverSha256, good: executionStatementText({ acceptanceSha256, taskId: "task-1", seq: 1, paymentId, grantSha256: grantDigest, outcome: "bundle", bundleSha256: BUNDLE_SHA256 }) })) as ExecutionStateOutput;
    },
    state: async (seq) => {
      if (script.answer === undefined) return worker.port.state(seq);
      script.asked += 1;
      return script.answer() as ExecutionStateOutput;
    },
  };
  // "wire": each answer travels as the text of a tool result and is read by the production reader.
  const port: WorkerExecutionPort =
    mode === "typed"
      ? scripted
      : workerExecutionPortFrom(
          async (tool, args) => {
            const { taskId: _taskId, taskSecret: _taskSecret, ...rest } = args as Record<string, unknown>;
            const answer: unknown = tool === "reserve_execution" ? await scripted.reserve(rest["seq"] as number) : tool === "execute_call" ? await scripted.execute(rest as unknown as Parameters<WorkerExecutionPort["execute"]>[0]) : await scripted.state(rest["seq"] as number);
            if (isLost(answer)) throw new Error("connection lost");
            return typeof answer === "string" ? answer : JSON.stringify(answer);
          },
          { taskId: "task-1", taskSecret: "5e".repeat(32) },
        );
  const bench: Bench = {
    world,
    clock,
    worker,
    witness,
    acceptanceSha256,
    log: [],
    script,
    transport: () =>
      new WorkerExecutorTransport({
        port,
        witness: witness.access,
        workerAddress: worker.address,
        payerAddress: world.payer,
        signText: (text) => signPersonalWithKey(world.fundingKey, text),
        home: world.home,
        now: world.now,
        sleep: world.sleep,
        lockWaitMs: 0,
        acceptanceSha256,
      }),
    buy: async () => {
      const planned = await planCall({ router: world.router, lab: world.lab, transport: bench.transport(), now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca", workerSeq: 1 });
      if (!planned.ok) throw new Error(`plan: ${planned.reason}`);
      const record = bench.record();
      const grantSha256 = record.grant!.sha256;
      return { paymentId: planned.paymentId, grantSha256, latch: record.handover!.handoverSha256!, good: executionStatementText({ acceptanceSha256, taskId: "task-1", seq: 1, paymentId: planned.paymentId, grantSha256, outcome: "bundle", bundleSha256: BUNDLE_SHA256 }) };
    },
    sessionRan: (bought) => {
      witness.claim(bought.paymentId, granteeClaim(bought.grantSha256, worker.address, clock.now(), "closed"));
      sessionRecorded(world.router, bought.paymentId);
    },
    verify: () => verifyCall({ router: world.router, lab: world.lab, transport: bench.transport(), now: world.now, sleep: world.sleep, log: (line) => bench.log.push(line) }, { home: world.home, handoffDir: world.handoff, callNumber: 1 }),
    audit: async () => {
      const ledger = readLedger(path.join(world.home, "ledger.jsonl"));
      const reservation = ledger.find((line): line is Extract<(typeof ledger)[number], { type: "call_reserved" }> => line.type === "call_reserved")!;
      return (await auditCall(world.lab, world.home, reservation, ledger)).audit;
    },
    callDir: () => callDirOf(world.home, 1),
    record: () => {
      const found = readWorkerExecution(bench.callDir());
      if (found === undefined) throw new Error("execution record unreadable");
      return found;
    },
    verdictLines: () => readLedger(path.join(world.home, "ledger.jsonl")).filter((line) => line.type === "call_verdict") as unknown as Record<string, unknown>[],
    asked: () => ({ router: { ...world.router.counts }, worker: { ...worker.counts }, witness: { ...witness.counts }, scripted: script.asked }),
  };
  return bench;
}

/** A `bundle_ready` answer for R's hand-over, with these bundle bytes and this `statement` member (or none). */
function ready(bought: Bought, statement: unknown, bundle: Buffer = BUNDLE): Record<string, unknown> {
  return { ok: true, state: "bundle_ready", handoverSha256: bought.latch, recordRetainUntilMs: 9_000_000, bundle: { sha256: sha256Hex(bundle), bytes: bundle.length, b64: bundle.toString("base64") }, ...(statement === ABSENT ? {} : { statement }) };
}
async function signedByWorker(bench: Bench, text: string): Promise<{ text: string; signer: string; signature: string }> {
  return { text, signer: bench.worker.address, signature: await bench.worker.sign(text) };
}
function editJson(file: string, edit: (value: Record<string, any>) => void): void {
  const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  edit(value);
  writeFileSync(file, JSON.stringify(value));
}

// ---------------------------------------------------------------------------------------------------------------
// The matrix: bundle valid, statement defective -> verified; not attributed
// ---------------------------------------------------------------------------------------------------------------

interface Defect {
  readonly name: string;
  /** The not-attributed reason of the verdict, and the code R's record keeps for it. */
  readonly code: string;
  /** The `statement` member of the answer, or `ABSENT`. */
  readonly statement: (bench: Bench, bought: Bought) => Promise<unknown>;
}

const DEFECTS: readonly Defect[] = [
  // No statement at all.
  { name: "the answer has no statement member", code: "statement_missing", statement: async () => ABSENT },
  // A member that is not a statement by shape.
  { name: "the statement is null", code: "statement_malformed", statement: async () => null },
  { name: "the statement is a string of broken JSON", code: "statement_malformed", statement: async () => `{"text":"${EXECUTION_STATEMENT_TEXT_HEADER} ${MARKER}` },
  { name: "the statement is an array", code: "statement_malformed", statement: async (bench, bought) => [await signedByWorker(bench, bought.good)] },
  { name: "the statement has no signature", code: "statement_malformed", statement: async (bench, bought) => ({ text: bought.good, signer: bench.worker.address }) },
  { name: "the statement has a member too many", code: "statement_malformed", statement: async (bench, bought) => ({ ...(await signedByWorker(bench, bought.good)), note: MARKER }) },
  { name: "the statement's text is not a 7.7 text", code: "statement_malformed", statement: async (bench) => signedByWorker(bench, `the worker says: ${MARKER}`) },
  { name: "the statement's text has the 7.7 first line and nothing of its form after it", code: "statement_malformed", statement: async (bench) => signedByWorker(bench, `${EXECUTION_STATEMENT_TEXT_HEADER}\nnote: ${MARKER}`) },
  // Oversized, with a valid bundle beside it: 100,000 characters where at most 1,024 are a statement.
  { name: "the statement's text is 100,000 characters over the limit", code: "statement_malformed", statement: async (bench) => signedByWorker(bench, `${EXECUTION_STATEMENT_TEXT_HEADER}\n${MARKER}${"x".repeat(100_000)}`) },
  { name: "the statement's signer is not an EIP-55 address", code: "statement_malformed", statement: async (bench, bought) => ({ ...(await signedByWorker(bench, bought.good)), signer: bench.worker.address.toLowerCase() }) },
  { name: "the statement's signature is not a signature", code: "statement_malformed", statement: async (bench, bought) => ({ ...(await signedByWorker(bench, bought.good)), signature: "0x00" }) },
  // A statement by shape, bound to something else than this call.
  {
    name: "the statement is the worker's own, for another seq of the task",
    code: "statement_other_call",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 2, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: BUNDLE_SHA256 })),
  },
  {
    name: "the statement is the worker's own, for another payment",
    code: "statement_other_call",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: "pay-2", grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: BUNDLE_SHA256 })),
  },
  {
    name: "the statement is the worker's own, under another grant",
    code: "statement_other_call",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: "9f".repeat(32), outcome: "bundle", bundleSha256: BUNDLE_SHA256 })),
  },
  {
    name: "the statement is the worker's own and says the call failed",
    code: "statement_other_call",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "failed", reason: "prove:not_started" })),
  },
  {
    name: "the statement names another bundle",
    code: "statement_digest",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: "7a".repeat(32) })),
  },
  {
    name: "the statement is for another acceptance",
    code: "statement_acceptance",
    statement: async (bench, bought) => signedByWorker(bench, executionStatementText({ acceptanceSha256: "3c".repeat(32), taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: BUNDLE_SHA256 })),
  },
  // The right text, wrongly signed.
  { name: "the right text, signed by another key that names itself", code: "statement_signer", statement: async (bench, bought) => ({ text: bought.good, signer: bench.world.payer, signature: await signPersonalWithKey(bench.world.fundingKey, bought.good) }) },
  { name: "the right text, the worker named as signer, signed by another key", code: "statement_signature", statement: async (bench, bought) => ({ text: bought.good, signer: bench.worker.address, signature: await signPersonalWithKey(bench.world.fundingKey, bought.good) }) },
  { name: "the right text, the worker named as signer, the worker's signature of another text", code: "statement_signature", statement: async (bench, bought) => ({ text: bought.good, signer: bench.worker.address, signature: await bench.worker.sign(`${bought.good}\n`) }) },
];

describe("bundle valid, statement missing or invalid: verified; worker not attributed (design 10; WM-6; WA-2)", () => {
  it("the matrix has its rows, and every code is one R's record can hold", () => {
    expect(DEFECTS).toHaveLength(20);
    expect([...new Set(DEFECTS.map((defect) => defect.code))].sort()).toEqual(["statement_acceptance", "statement_digest", "statement_malformed", "statement_missing", "statement_other_call", "statement_signature", "statement_signer"]);
    for (const defect of DEFECTS) expect(STATEMENT_REJECTIONS as readonly string[]).toContain(defect.code);
  });

  for (const mode of MODES) {
    for (const defect of DEFECTS) {
      it(`[${mode}] ${defect.name}: verified, not attributed (${defect.code}); the audit agrees and the saved verdict stands`, async () => {
        const bench = await newBench(mode);
        const bought = await bench.buy();
        const answer = ready(bought, await defect.statement(bench, bought));
        bench.script.answer = () => answer;
        bench.sessionRan(bought);

        const result = await bench.verify();
        if (!result.ok) throw new Error(result.reason);
        const attribution = { attributed: false, grant: true, sessionRecord: true, statement: false, reason: defect.code };
        // The first predicate: R's own checks of the bundle it now holds.
        expect(result.verdict.verified).toBe(true);
        expect(result.verdict.unverifiedReason).toBeNull();
        expect(result.verdict.proofCheck).toEqual({ by: "requester", verifiedBundleBeforeDecrypt: true });
        // The second: never attributed, the statement the one missing piece, with this defect's reason.
        expect(result.verdict.attribution).toEqual(attribution);
        expect(bench.verdictLines()).toHaveLength(1);
        expect(bench.verdictLines()[0]).toMatchObject({ callNumber: 1, verified: true, attributed: false });
        // WD-3: the one line, and no other sentence about who ran the call.
        expect(bench.log.filter((line) => line.includes("worker"))).toEqual(["requester: call 1: verified; worker not attributed (missing: statement)"]);

        // The bundle was taken from the FIRST answer: one poll, the exact bytes stored, attested once for this purchase.
        expect(bench.script.asked).toBe(1);
        expect(readFileSync(path.join(bench.callDir(), "bundle.json")).equals(BUNDLE)).toBe(true);
        expect(bench.world.router.counts).toMatchObject({ sign: 1, purchase: 1, attest: 1, record: 1 });
        expect(bench.world.router.attested.get(bought.paymentId)).toBe(BUNDLE_SHA256);
        expect(bench.witness.counts).toMatchObject({ registers: 1, attaches: 0, executions: 0 });

        // R's record: the bundle's digest by R's own hash, NO statement, and the fixed code of why.
        const record = bench.record();
        expect(record.workerState).toEqual({ state: "bundle_ready", atMs: expect.any(Number), bundle: { sha256: BUNDLE_SHA256, bytes: BUNDLE.length } });
        expect(Object.hasOwn(record, "statement")).toBe(false);
        expect(record.statementRejected).toBe(defect.code);
        // Nothing the defective statement carried is anywhere under R's home.
        expect(filesContaining(bench.world.home, MARKER)).toEqual([]);

        // The audit recomputes both predicates from the files, asks nobody, and agrees with the saved verdict.
        const before = bench.asked();
        expect(await bench.audit()).toMatchObject({ callNumber: 1, derivedVerified: true, savedVerified: true, ledgerVerified: true, attribution, disagreements: [] });
        // The saved verdict is validated against the same files before it is returned: it stands, and nobody is asked.
        const again = await bench.verify();
        expect(again).toMatchObject({ ok: true, recorded: "earlier" });
        expect(again.ok && again.verdict).toEqual(result.verdict);
        expect(bench.asked()).toEqual(before);
        expect(bench.verdictLines()).toHaveLength(1);
      });
    }
  }

  it("the same call with the worker's valid statement is attributed: the cases above differ from it in the statement alone", async () => {
    for (const mode of MODES) {
      const bench = await newBench(mode);
      const bought = await bench.buy();
      const answer = ready(bought, await signedByWorker(bench, bought.good));
      bench.script.answer = () => answer;
      bench.sessionRan(bought);
      const result = await bench.verify();
      expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
      expect(bench.record().statementRejected).toBeUndefined();
      expect((await bench.audit()).disagreements).toEqual([]);
    }
  });

  it("verification never waits for the statement: a missing statement with a failed attribution elsewhere is still verified", async () => {
    const bench = await newBench("wire");
    const bought = await bench.buy();
    bench.script.answer = () => ready(bought, ABSENT);
    // The Router records the session; the witness's view shows no claim at all.
    sessionRecorded(bench.world.router, bought.paymentId);
    const result = await bench.verify();
    expect(result.ok && result.verdict).toMatchObject({ verified: true, attribution: { attributed: false, grant: true, sessionRecord: false, statement: false, reason: "not_claimed,statement_missing" } });
    expect(bench.log.filter((line) => line.includes("worker"))).toEqual(["requester: call 1: verified; worker not attributed (missing: session record, statement)"]);
    expect((await bench.audit()).disagreements).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The twins: every check on the bundle and on the envelope still refuses the answer
// ---------------------------------------------------------------------------------------------------------------

interface Refused {
  readonly name: string;
  readonly modes?: readonly Mode[];
  /** The answer every poll gets. `statement`: the member to put beside the bundle (`ABSENT`, or the worker's valid one). */
  readonly answer: (bought: Bought, statement: unknown) => unknown;
}

const OVERSIZED = Buffer.alloc(MAX_BUNDLE_BYTES + 1, 0x62);
const REFUSED: readonly Refused[] = [
  { name: "the bundle's bytes do not hash to the digest beside them", answer: (bought, statement) => ({ ...ready(bought, statement), bundle: { sha256: "00".repeat(32), bytes: BUNDLE.length, b64: BUNDLE.toString("base64") } }) },
  { name: "the bundle's length is not the length beside it", answer: (bought, statement) => ({ ...ready(bought, statement), bundle: { sha256: BUNDLE_SHA256, bytes: BUNDLE.length + 1, b64: BUNDLE.toString("base64") } }) },
  { name: "the bundle is not canonical base64", answer: (bought, statement) => ({ ...ready(bought, statement), bundle: { sha256: BUNDLE_SHA256, bytes: BUNDLE.length, b64: ` ${BUNDLE.toString("base64")}` } }) },
  { name: "the bundle is one byte over 256 KiB", answer: (bought, statement) => ready(bought, statement, OVERSIZED) },
  { name: "the bundle member has a key too many", answer: (bought, statement) => ({ ...ready(bought, statement), bundle: { sha256: BUNDLE_SHA256, bytes: BUNDLE.length, b64: BUNDLE.toString("base64"), note: "x" } }) },
  { name: "the answer is for another hand-over than the one R latched", answer: (bought, statement) => ({ ...ready(bought, statement), handoverSha256: "5d".repeat(32) }) },
  { name: "a bundle beside a state that is not bundle_ready", answer: (bought, statement) => ({ ...ready(bought, statement), state: "proving" }) },
  { name: "the envelope has a member too many", answer: (bought, statement) => ({ ...ready(bought, statement), note: "x" }) },
  { name: "the envelope has no retention time", answer: (bought, statement) => ({ ok: true, state: "bundle_ready", handoverSha256: bought.latch, bundle: ready(bought, ABSENT)["bundle"], ...(statement === ABSENT ? {} : { statement }) }) },
  { name: "a failure beside the bundle", answer: (bought, statement) => ({ ...ready(bought, statement), failure: { stage: "prove", reason: "x" } }) },
  // The body as a whole, before it is an object (the raw reader's rules: wire only).
  { name: "the body is not JSON", modes: ["wire"], answer: (bought, statement) => JSON.stringify(ready(bought, statement)).slice(0, -1) },
  { name: "the body has a key twice at the top", modes: ["wire"], answer: (bought, statement) => `${JSON.stringify(ready(bought, statement)).slice(0, -1)},"state":"bundle_ready"}` },
  { name: "the body is one byte over 512 KiB", modes: ["wire"], answer: (bought, statement) => `${JSON.stringify(ready(bought, statement))}${" ".repeat(MAX_WORKER_EXECUTION_RESPONSE_BYTES)}`.slice(0, MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1) },
];

/** Bodies whose defect sits INSIDE the statement and still refuses the whole answer: the body is not one bounded, unambiguous document. */
const REFUSED_BODIES: readonly { readonly name: string; readonly body: (bought: Bought) => string }[] = [
  { name: "a key twice inside the statement", body: (bought) => `${JSON.stringify(ready(bought, ABSENT)).slice(0, -1)},"statement":{"text":"a","text":"b","signer":"c","signature":"d"}}` },
  { name: "a statement nested past the JSON depth bound", body: (bought) => `${JSON.stringify(ready(bought, ABSENT)).slice(0, -1)},"statement":${"[".repeat(12)}${"]".repeat(12)}}` },
  { name: "a statement with a forbidden key", body: (bought) => `${JSON.stringify(ready(bought, ABSENT)).slice(0, -1)},"statement":{"__proto__":{"text":"a"}}}` },
  // A valid bundle of the largest size and a statement text that takes the body over the limit.
  {
    name: "a statement so large that the body exceeds 512 KiB",
    body: (bought) => JSON.stringify(ready(bought, { text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${"x".repeat(MAX_WORKER_EXECUTION_RESPONSE_BYTES)}`, signer: OTHER, signature: "0x00" })),
  },
];

describe("the checks on the bundle and the envelope still refuse the answer: no bundle is taken, not verified, never attributed", () => {
  async function refusedRun(mode: Mode, answerOf: (bench: Bench, bought: Bought) => Promise<unknown>): Promise<void> {
    const bench = await newBench(mode);
    const bought = await bench.buy();
    const answer = await answerOf(bench, bought);
    bench.script.answer = () => answer;
    bench.sessionRan(bought);
    const result = await bench.verify();
    if (!result.ok) throw new Error(result.reason);
    // R asked until the collection deadline and never took a bundle from these answers.
    expect(result.verdict.verified).toBe(false);
    expect(result.verdict.unverifiedReason).toBe("no_bundle:no_bundle");
    expect(result.verdict.attribution).toEqual(NOT_VERIFIED);
    expect(bench.script.asked).toBeGreaterThan(10);
    expect(existsSync(path.join(bench.callDir(), "bundle.json"))).toBe(false);
    expect(filesContaining(bench.world.home, BUNDLE_TEXT)).toEqual([]);
    const record = bench.record();
    expect(record.workerState?.bundle).toBeUndefined();
    expect(Object.hasOwn(record, "statement")).toBe(false);
    expect(Object.hasOwn(record, "statementRejected")).toBe(false);
    // Paid once, nothing attested, one verdict line, and no sentence about the worker.
    expect(bench.world.router.counts).toMatchObject({ purchase: 1, attest: 0 });
    expect(bench.verdictLines()).toHaveLength(1);
    expect(bench.verdictLines()[0]).toMatchObject({ verified: false, attributed: false });
    expect(bench.log.filter((line) => line.includes("worker"))).toEqual([]);
    expect(await bench.audit()).toMatchObject({ derivedVerified: false, savedVerified: false, attribution: NOT_VERIFIED, disagreements: [] });
  }

  it("the twins have their rows", () => {
    expect(REFUSED).toHaveLength(13);
    expect(REFUSED_BODIES).toHaveLength(4);
    // The bytes every "no bundle was stored" search looks for are the bundle's.
    expect(BUNDLE.toString("utf8")).toBe(BUNDLE_TEXT);
    expect(OVERSIZED.length).toBe(262_145);
  });

  for (const entry of REFUSED) {
    for (const mode of entry.modes ?? MODES) {
      it(`[${mode}] ${entry.name}, with no statement`, async () => {
        await refusedRun(mode, async (_bench, bought) => entry.answer(bought, ABSENT));
      });
      it(`[${mode}] ${entry.name}, with the worker's valid statement (as before the fix)`, async () => {
        await refusedRun(mode, async (bench, bought) => entry.answer(bought, await signedByWorker(bench, bought.good)));
      });
    }
  }

  for (const entry of REFUSED_BODIES) {
    it(`[wire] ${entry.name}: the body as a whole is refused, although its bundle is valid`, async () => {
      await refusedRun("wire", async (_bench, bought) => {
        const body = entry.body(bought);
        // Live: the same body WITHOUT its statement is an answer R takes the bundle from.
        expect(readExecutionAnswer(JSON.stringify(ready(bought, ABSENT)))).toMatchObject({ ok: true, state: "bundle_ready" });
        expect(readExecutionAnswer(body)).toEqual({ ok: false, reason: "transport" });
        return body;
      });
    });
  }

  for (const mode of MODES) {
    it(`[${mode}] an answer without a bundle keeps the contract's statement rule: failed or bundle_ready with no statement is not an answer`, async () => {
      for (const answerOf of [
        (bought: Bought): unknown => ({ ok: true, state: "failed", handoverSha256: bought.latch, recordRetainUntilMs: 9_000_000, failure: { stage: "prove", reason: "x" } }),
        (bought: Bought): unknown => ({ ok: true, state: "bundle_ready", handoverSha256: bought.latch, recordRetainUntilMs: 9_000_000 }),
        (bought: Bought): unknown => ({ ok: true, state: "bundle_ready", handoverSha256: bought.latch, recordRetainUntilMs: 9_000_000, statement: null }),
      ]) {
        const bench = await newBench(mode);
        const bought = await bench.buy();
        bench.script.answer = () => answerOf(bought);
        bench.sessionRan(bought);
        const result = await bench.verify();
        expect(result.ok && result.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle:no_bundle", attribution: NOT_VERIFIED });
        // Not an answer: R went on asking, and its record never left the state the hand-over's own answer gave.
        expect(bench.script.asked).toBeGreaterThan(10);
        expect(bench.record().workerState?.state).toBe("admitted");
        expect(bench.world.router.counts.attest).toBe(0);
      }
    });
  }

  const unbound: readonly { readonly name: string; readonly arrange: (bench: Bench) => void; readonly reason: string }[] = [
    { name: "the Router attests another digest than the bytes R holds", arrange: (bench) => void (bench.world.router.attestBundleOverride = "ee".repeat(32)), reason: "router_bundle_unbound" },
    { name: "the Router refuses the bundle (a foreign or modified one)", arrange: (bench) => void (bench.world.router.attestResult = "refuse"), reason: "not_delivered:attesting" },
    { name: "the Router's attestation ends unknown (a failed proof)", arrange: (bench) => void (bench.world.router.attestResult = "unknown"), reason: "not_delivered:unknown:private_attest_invalid" },
    { name: "R's own decryption fails", arrange: (bench) => void (bench.world.lab.failOn = "payer-decrypt"), reason: "decrypt_failed" },
  ];
  for (const entry of unbound) {
    it(`a bundle taken without a statement is judged as any other: ${entry.name} -> not verified, never attributed`, async () => {
      const bench = await newBench("wire");
      const bought = await bench.buy();
      bench.script.answer = () => ready(bought, ABSENT);
      bench.sessionRan(bought);
      entry.arrange(bench);
      const result = await bench.verify();
      if (!result.ok) throw new Error(result.reason);
      expect(result.verdict.verified).toBe(false);
      expect(result.verdict.unverifiedReason).toBe(entry.reason);
      expect(result.verdict.attribution).toEqual(NOT_VERIFIED);
      expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: false, attributed: false })]);
      expect(bench.log.filter((line) => line.includes("worker"))).toEqual([]);
      expect(bench.world.router.counts.purchase).toBe(1);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Records and replays
// ---------------------------------------------------------------------------------------------------------------

describe("one verdict per call: an answer after the bundle was stored changes nothing R decided from", () => {
  /** What `start` needs of a planned call (as `plan-call` passes it). */
  function startContext(bench: Bench): { call: TransportCall; ownerKey: string; finalOrder: Buffer; idempotencyKey: string } {
    const loaded = loadCall(bench.world.home, 1)!;
    const order = canonicalFinalOrder(readFileSync(path.join(bench.callDir(), "order_final.json")), "lab");
    if (!order.ok) throw new Error(order.reason);
    return { call: loaded.call as unknown as TransportCall, ownerKey: loaded.ownerKey, finalOrder: order.value.bytes, idempotencyKey: bench.record().idempotencyKey };
  }
  const statementMembers = (bench: Bench): unknown => {
    const raw = JSON.parse(readFileSync(executionFile(bench.callDir()), "utf8")) as Record<string, unknown>;
    return { statement: raw["statement"], statementRejected: raw["statementRejected"] };
  };

  for (const mode of MODES) {
    it(`[${mode}] verified without a statement; the worker then answers WITH a valid one: the verdict is not upgraded, and nothing reports a disagreement`, async () => {
      const bench = await newBench(mode);
      const bought = await bench.buy();
      const context = startContext(bench);
      bench.script.answer = () => ready(bought, ABSENT);
      bench.sessionRan(bought);
      const first = await bench.verify();
      const attribution = { attributed: false, grant: true, sessionRecord: true, statement: false, reason: "statement_missing" };
      expect(first.ok && first.verdict).toMatchObject({ verified: true, attribution });
      expect(statementMembers(bench)).toEqual({ statement: undefined, statementRejected: "statement_missing" });
      expect(bench.script.asked).toBe(1);

      // From now on the worker's answer carries the statement R would have accepted.
      const late = ready(bought, await signedByWorker(bench, bought.good));
      expect(parseExecutionStateOutput(late).ok).toBe(true);
      bench.script.answer = () => late;

      // The ordinary replays ask the worker nothing: the bundle is stored and the hand-over is answered.
      expect(await bench.transport().collect(context.call, { ownerKey: context.ownerKey })).toEqual({ bundle: BUNDLE, bundleSha256: BUNDLE_SHA256 });
      expect(await bench.transport().start(context.call, context)).toEqual({ outcome: "exists" });
      expect(bench.script.asked).toBe(1);
      expect(statementMembers(bench)).toEqual({ statement: undefined, statementRejected: "statement_missing" });

      // Forced: the record is put back to "the hand-over's answer was lost", so the transport DOES ask and is given
      // the late answer. The stored bundle settles the statement members: nothing is added.
      editJson(executionFile(bench.callDir()), (record) => (record["handover"]["lastState"] = "unknown"));
      expect(await bench.transport().start(context.call, context)).toEqual({ outcome: "exists" });
      expect(bench.script.asked).toBe(2);
      expect(bench.record().handover?.lastState).toBe("bundle_ready");
      expect(statementMembers(bench)).toEqual({ statement: undefined, statementRejected: "statement_missing" });

      // The recorded verdict is returned as recorded; the audit agrees; one verdict line.
      const again = await bench.verify();
      expect(again).toMatchObject({ ok: true, recorded: "earlier" });
      expect(again.ok && first.ok && again.verdict).toEqual(first.ok && first.verdict);
      expect(await bench.audit()).toMatchObject({ derivedVerified: true, savedVerified: true, attribution, disagreements: [] });
      expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: true, attributed: false })]);
      expect(bench.world.router.counts).toMatchObject({ purchase: 1, attest: 1 });
    });

    it(`[${mode}] verified and attributed; the worker then answers without the statement, or with another: the kept evidence is not replaced or removed`, async () => {
      const bench = await newBench(mode);
      const bought = await bench.buy();
      const context = startContext(bench);
      const honest = ready(bought, await signedByWorker(bench, bought.good));
      bench.script.answer = () => honest;
      bench.sessionRan(bought);
      const first = await bench.verify();
      expect(first.ok && first.verdict).toMatchObject({ verified: true, attribution: { attributed: true } });
      const kept = statementMembers(bench);
      expect(kept).toEqual({ statement: { signer: bench.worker.address, signature: expect.any(String), acceptanceSha256: bench.acceptanceSha256, bundleSha256: BUNDLE_SHA256 }, statementRejected: undefined });
      const later: unknown[] = [ready(bought, ABSENT), ready(bought, null), ready(bought, { text: bought.good, signer: bench.world.payer, signature: await signPersonalWithKey(bench.world.fundingKey, bought.good) })];
      for (const [index, answer] of later.entries()) {
        bench.script.answer = () => answer;
        editJson(executionFile(bench.callDir()), (record) => (record["handover"]["lastState"] = "unknown"));
        expect(await bench.transport().start(context.call, context)).toEqual({ outcome: "exists" });
        expect(bench.script.asked).toBe(index + 2);
        expect(statementMembers(bench)).toEqual(kept);
      }
      const again = await bench.verify();
      expect(again).toMatchObject({ ok: true, recorded: "earlier", verdict: { verified: true, attribution: { attributed: true } } });
      expect((await bench.audit()).disagreements).toEqual([]);
    });
  }

  it("a statement written into R's record by hand after a not-attributed verdict is not believed: the saved verdict is refused, the audit reports it", async () => {
    const bench = await newBench("wire");
    const bought = await bench.buy();
    bench.script.answer = () => ready(bought, ABSENT);
    bench.sessionRan(bought);
    expect((await bench.verify()).ok).toBe(true);
    const signature = await bench.worker.sign(bought.good);
    editJson(executionFile(bench.callDir()), (record) => (record["statement"] = { signer: bench.worker.address, signature, acceptanceSha256: bench.acceptanceSha256, bundleSha256: BUNDLE_SHA256 }));
    expect(await bench.verify()).toEqual({ ok: false, reason: "verdict_record_missing_or_modified" });
    expect((await bench.audit()).disagreements).toEqual(["saved_attribution_differs", "ledger_attribution_differs"]);
    expect(bench.verdictLines()).toHaveLength(1);
  });
});

// The one rule (review of the fix, MUST): the answer whose bundle R stores settles BOTH statement members. The
// hand-over's own answer (`execute_call`) may already be `bundle_ready`; what it said about the statement does not
// survive a collected answer that says otherwise, in either direction, and no stale member stays beside the new one.
describe("the answer whose bundle R stores settles both statement members; nothing of an earlier answer survives", () => {
  /** Another valid bundle than the one R collects. */
  const EARLIER_BUNDLE = Buffer.from('{"public":{"order_id":"x"},"proof":"bb"}');
  interface Sequence {
    readonly name: string;
    /** The hand-over's own answer: `bundle_ready`, before anything is stored. */
    readonly first: (bench: Bench, bought: Bought) => Promise<unknown>;
    /** The answer R collects the bundle (`BUNDLE`) from. */
    readonly collected: (bench: Bench, bought: Bought) => Promise<unknown>;
    readonly attribution: Record<string, unknown>;
    readonly line: string;
    /** The two members of R's record afterwards (`undefined`: the member does not exist). */
    readonly rejected: string | undefined;
    readonly kept: boolean;
  }
  const notAttributed = (reason: string): Pick<Sequence, "attribution" | "line" | "rejected" | "kept"> => ({ attribution: { attributed: false, grant: true, sessionRecord: true, statement: false, reason }, line: "requester: call 1: verified; worker not attributed (missing: statement)", rejected: reason, kept: false });
  const sequences: readonly Sequence[] = [
    {
      name: "valid statement, then the same bundle with NO statement",
      first: async (bench, bought) => ready(bought, await signedByWorker(bench, bought.good)),
      collected: async (_bench, bought) => ready(bought, ABSENT),
      ...notAttributed("statement_missing"),
    },
    {
      name: "valid statement, then the same bundle with a malformed statement",
      first: async (bench, bought) => ready(bought, await signedByWorker(bench, bought.good)),
      collected: async (bench, bought) => ready(bought, { ...(await signedByWorker(bench, bought.good)), note: MARKER }),
      ...notAttributed("statement_malformed"),
    },
    {
      name: "valid statement, then the same bundle with the right text signed by another key",
      first: async (bench, bought) => ready(bought, await signedByWorker(bench, bought.good)),
      collected: async (bench, bought) => ready(bought, { text: bought.good, signer: bench.worker.address, signature: await signPersonalWithKey(bench.world.fundingKey, bought.good) }),
      ...notAttributed("statement_signature"),
    },
    {
      // The stale statement would otherwise read `statement_digest`, hiding that the collected answer had none.
      name: "a valid statement for ANOTHER bundle, then the collected bundle with no statement",
      first: async (bench, bought) => ready(bought, await signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: sha256Hex(EARLIER_BUNDLE) })), EARLIER_BUNDLE),
      collected: async (_bench, bought) => ready(bought, ABSENT),
      ...notAttributed("statement_missing"),
    },
    {
      name: "a valid statement for ANOTHER bundle, then the collected bundle with a malformed statement",
      first: async (bench, bought) => ready(bought, await signedByWorker(bench, executionStatementText({ acceptanceSha256: bench.acceptanceSha256, taskId: "task-1", seq: 1, paymentId: bought.paymentId, grantSha256: bought.grantSha256, outcome: "bundle", bundleSha256: sha256Hex(EARLIER_BUNDLE) })), EARLIER_BUNDLE),
      collected: async (_bench, bought) => ready(bought, null),
      ...notAttributed("statement_malformed"),
    },
    {
      name: "NO statement, then the same bundle with the worker's valid statement: attributed, no residual code",
      first: async (_bench, bought) => ready(bought, ABSENT),
      collected: async (bench, bought) => ready(bought, await signedByWorker(bench, bought.good)),
      attribution: { attributed: true, grant: true, sessionRecord: true, statement: true },
      line: "requester: call 1: verified; worker attributed",
      rejected: undefined,
      kept: true,
    },
    {
      name: "a malformed statement, then the same bundle with the worker's valid statement: attributed, no residual code",
      first: async (_bench, bought) => ready(bought, "not a statement"),
      collected: async (bench, bought) => ready(bought, await signedByWorker(bench, bought.good)),
      attribution: { attributed: true, grant: true, sessionRecord: true, statement: true },
      line: "requester: call 1: verified; worker attributed",
      rejected: undefined,
      kept: true,
    },
  ];

  it("the sequences have their rows", () => {
    expect(sequences).toHaveLength(7);
    expect(sha256Hex(EARLIER_BUNDLE)).not.toBe(BUNDLE_SHA256);
  });

  for (const mode of MODES) {
    for (const sequence of sequences) {
      it(`[${mode}] ${sequence.name}`, async () => {
        const bench = await newBench(mode);
        let firstAnswer: Record<string, any> | undefined;
        bench.script.execute = async (bought) => {
          firstAnswer = (await sequence.first(bench, bought)) as Record<string, any>;
          return firstAnswer;
        };
        const bought = await bench.buy();
        // Live: the hand-over's own answer was read as an answer, and its statement finding is on record.
        if (firstAnswer === undefined) throw new Error("the scripted hand-over answer was not used");
        const firstDigest = firstAnswer["bundle"]["sha256"] as string;
        const before = bench.record();
        expect(before.handover?.lastState).toBe("bundle_ready");
        expect(before.workerState?.bundle?.sha256).toBe(firstDigest);
        const firstHadStatement = isStatementByShape(firstAnswer["statement"]);
        expect(Object.hasOwn(before, "statement")).toBe(firstHadStatement);
        expect(before.statement?.bundleSha256).toBe(firstHadStatement ? firstDigest : undefined);
        expect(before.statementRejected).toBe(firstHadStatement ? undefined : Object.hasOwn(firstAnswer, "statement") ? "statement_malformed" : "statement_missing");
        expect(existsSync(path.join(bench.callDir(), "bundle.json"))).toBe(false);

        const collected = await sequence.collected(bench, bought);
        bench.script.answer = () => collected;
        bench.sessionRan(bought);
        const result = await bench.verify();
        if (!result.ok) throw new Error(result.reason);
        expect(result.verdict.verified).toBe(true);
        expect(result.verdict.attribution).toEqual(sequence.attribution);
        expect(bench.log.filter((line) => line.includes("worker"))).toEqual([sequence.line]);
        expect(bench.verdictLines()).toEqual([expect.objectContaining({ verified: true, attributed: sequence.kept })]);
        // The bundle R stored and had attested is the collected one.
        expect(bench.script.asked).toBe(1);
        expect(readFileSync(path.join(bench.callDir(), "bundle.json")).equals(BUNDLE)).toBe(true);
        expect(bench.world.router.attested.get(bought.paymentId)).toBe(BUNDLE_SHA256);

        // R's record: exactly one of the two members, and it is the collected answer's.
        const raw = JSON.parse(readFileSync(executionFile(bench.callDir()), "utf8")) as Record<string, unknown>;
        expect(Object.hasOwn(raw, "statement")).toBe(sequence.kept);
        expect(Object.hasOwn(raw, "statementRejected")).toBe(!sequence.kept);
        expect(raw["statementRejected"]).toBe(sequence.rejected);
        if (sequence.kept) expect(raw["statement"]).toEqual({ signer: bench.worker.address, signature: expect.any(String), acceptanceSha256: bench.acceptanceSha256, bundleSha256: BUNDLE_SHA256 });
        expect(bench.record().workerState?.bundle).toEqual({ sha256: BUNDLE_SHA256, bytes: BUNDLE.length });
        expect(filesContaining(bench.world.home, MARKER)).toEqual([]);

        // The audit agrees; the saved verdict is re-validated against the same files and stands; nobody is asked.
        const asked = bench.asked();
        expect(await bench.audit()).toMatchObject({ derivedVerified: true, savedVerified: true, ledgerVerified: true, attribution: sequence.attribution, disagreements: [] });
        const again = await bench.verify();
        expect(again).toMatchObject({ ok: true, recorded: "earlier" });
        expect(again.ok && again.verdict).toEqual(result.verdict);
        expect(bench.asked()).toEqual(asked);
        expect(bench.worker.admitted).toBe(1);
      });
    }
  }
});

/** The three checked fields of a statement by type (what the hand-over answers of the sequences above use). */
function isStatementByShape(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).sort().join() === "signature,signer,text";
}

describe("the transport's record, before the bundle is stored (the statement is settled by the answer whose bundle R stores)", () => {
  const TRANSPORT_BUNDLE = Buffer.from('{"proof":"bundle-bytes-of-call-1"}');

  /** Reserve, prepare and hand over one call on the transport-level bench; `execute_call`'s own answer is replaced. */
  async function handedOver(executeAnswer: (admitted: Extract<ExecutionStateOutput, { ok: true }>) => Promise<unknown>) {
    const bench = newTransportBench();
    const real = bench.worker.port.execute;
    const transport = (): WorkerExecutorTransport =>
      bench.transport({
        port: {
          ...bench.worker.port,
          execute: async (input) => {
            const admitted = await real(input);
            return ("state" in admitted ? await executeAnswer(admitted) : admitted) as ExecutionStateOutput;
          },
        },
      });
    const first = transport();
    const reserved = await first.reserve({ profileId: "profile-1", requestId: "request-1", worker: { seq: 1 } });
    if (!reserved.ok || reserved.slotId === undefined) throw new Error("reserve failed");
    const prepared = bench.prepare({ slotId: reserved.slotId });
    const started = await first.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: prepared.idempotencyKey, slotId: reserved.slotId });
    const record = (): WorkerExecutionRecord => readWorkerExecution(prepared.callDir)!;
    return { bench, prepared, started, record, transport };
  }
  const bundleOf = (bytes: Buffer): { sha256: string; bytes: number; b64: string } => ({ sha256: sha256Hex(bytes), bytes: bytes.length, b64: bytes.toString("base64") });

  it("the hand-over's own answer already carries the bundle and no statement: it is an answer, noted with `statement_missing`; nothing is stored as a bundle yet", async () => {
    const { bench, prepared, started, record } = await handedOver(async (admitted) => ({ ok: true, state: "bundle_ready", handoverSha256: admitted.handoverSha256, recordRetainUntilMs: admitted.recordRetainUntilMs, bundle: bundleOf(TRANSPORT_BUNDLE) }));
    try {
      expect(started).toEqual({ outcome: "started" });
      expect(record().handover?.lastState).toBe("bundle_ready");
      expect(record().workerState).toEqual({ state: "bundle_ready", atMs: expect.any(Number), bundle: { sha256: sha256Hex(TRANSPORT_BUNDLE), bytes: TRANSPORT_BUNDLE.length } });
      expect(record().statement).toBeUndefined();
      expect(record().statementRejected).toBe("statement_missing");
      expect(filesContaining(bench.home, "bundle-bytes-of-call-1")).toEqual([]);
      // The call was handed over once.
      expect(bench.worker.admitted).toBe(1);
      expect(computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, bundleSha256: sha256Hex(TRANSPORT_BUNDLE) })).toMatchObject({ attributed: false, statement: false, reason: expect.stringMatching(/(^|,)statement_missing$/) });
    } finally {
      bench.cleanup();
    }
  });

  it("... and the answer R then collects the bundle from carries the worker's valid statement: that answer settles it, and the statement is kept", async () => {
    const { bench, prepared, record, transport } = await handedOver(async (admitted) => ({ ok: true, state: "bundle_ready", handoverSha256: admitted.handoverSha256, recordRetainUntilMs: admitted.recordRetainUntilMs, bundle: bundleOf(TRANSPORT_BUNDLE) }));
    try {
      expect(record().statementRejected).toBe("statement_missing");
      await bench.worker.finish(1, TRANSPORT_BUNDLE);
      bench.witness.claim(prepared.call.paymentId, granteeClaim(record().grant!.sha256, bench.worker.address, bench.clock.ms));
      expect(await transport().collect(prepared.call, { ownerKey: prepared.ownerKey })).toEqual({ bundle: TRANSPORT_BUNDLE, bundleSha256: sha256Hex(TRANSPORT_BUNDLE) });
      expect(record().statement).toEqual({ signer: bench.worker.address, signature: expect.any(String), acceptanceSha256: "ac".repeat(32), bundleSha256: sha256Hex(TRANSPORT_BUNDLE) });
      // ... and the code the earlier answer left is gone with it: the two members are alternatives.
      expect(Object.hasOwn(record(), "statementRejected")).toBe(false);
      expect(computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, bundleSha256: sha256Hex(TRANSPORT_BUNDLE) })).toEqual({ attributed: true, grant: true, sessionRecord: true, statement: true });
    } finally {
      bench.cleanup();
    }
  });

  it("the latest answer before the bundle is stored names the defect: a malformed statement, then none", async () => {
    const { bench, prepared, record, transport } = await handedOver(async (admitted) => ({ ok: true, state: "bundle_ready", handoverSha256: admitted.handoverSha256, recordRetainUntilMs: admitted.recordRetainUntilMs, bundle: bundleOf(TRANSPORT_BUNDLE), statement: { text: "x", signer: "y", signature: "z" } }));
    try {
      expect(record().statementRejected).toBe("statement_malformed");
      const latch = record().handover!.handoverSha256!;
      bench.worker.override.state.push({ ok: true, state: "bundle_ready", handoverSha256: latch, recordRetainUntilMs: 9_000_000, bundle: bundleOf(TRANSPORT_BUNDLE) });
      expect(await transport().collect(prepared.call, { ownerKey: prepared.ownerKey })).toEqual({ bundle: TRANSPORT_BUNDLE, bundleSha256: sha256Hex(TRANSPORT_BUNDLE) });
      expect(record().statement).toBeUndefined();
      expect(record().statementRejected).toBe("statement_missing");
      expect(bench.worker.counts.state).toBe(1);
    } finally {
      bench.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The raw reader of the two bundle-returning tools
// ---------------------------------------------------------------------------------------------------------------

describe("readExecutionAnswer: the requester's reading of a tool result", () => {
  const bundle = { sha256: BUNDLE_SHA256, bytes: BUNDLE.length, b64: BUNDLE.toString("base64") };
  const base = { ok: true, state: "bundle_ready", handoverSha256: "5d".repeat(32), recordRetainUntilMs: 9_000_000, bundle };
  const failure = { ok: false, reason: "transport" };

  it("a valid bundle with no statement is an answer without one; with a malformed one, the fixed placeholder and nothing of the worker's", () => {
    expect(readExecutionAnswer(JSON.stringify(base))).toEqual(base);
    expect(Object.hasOwn(readExecutionAnswer(JSON.stringify(base)), "statement")).toBe(false);
    for (const statement of [null, "x", 1, [], {}, { text: `${EXECUTION_STATEMENT_TEXT_HEADER}\n${MARKER}`, signer: OTHER }, { text: MARKER, signer: OTHER, signature: `0x${"1".repeat(64)}${"0".repeat(63)}11b` }]) {
      const read = readExecutionAnswer(JSON.stringify({ ...base, statement }));
      expect(read, JSON.stringify(statement)).toEqual({ ...base, statement: { text: "", signer: "", signature: "" } });
      expect(JSON.stringify(read)).not.toContain(MARKER);
    }
    expect(UNREADABLE_STATEMENT).toEqual({ text: "", signer: "", signature: "" });
    expect(Object.isFrozen(UNREADABLE_STATEMENT)).toBe(true);
  });

  it("the placeholder is no statement to any reader: the transport's reading names it malformed, and no evidence comes of it", () => {
    const handed = { ...base, statement: UNREADABLE_STATEMENT };
    expect(parseExecutionStateAnswer(handed)).toEqual({ ok: true, value: base, statementDefect: "statement_malformed" });
    expect(parseExecutionStateOutput(handed)).toEqual({ ok: false, reason: "statement_text" });
    expect(statementEvidenceOf(UNREADABLE_STATEMENT, { taskId: "task-1", seq: 1, paymentId: "pay-1", grantSha256: "11".repeat(32), acceptanceSha256: "ac".repeat(32), bundleSha256: BUNDLE_SHA256, workerAddress: OTHER })).toEqual({ ok: false, code: "statement_malformed" });
    // Where the contract's statement rule still holds, the placeholder is never produced: the answer is refused.
    expect(readExecutionAnswer(JSON.stringify({ ok: true, state: "bundle_ready", handoverSha256: "5d".repeat(32), recordRetainUntilMs: 9_000_000, statement: null }))).toEqual(failure);
    expect(readExecutionAnswer(JSON.stringify({ ok: true, state: "failed", handoverSha256: "5d".repeat(32), recordRetainUntilMs: 9_000_000, failure: { stage: "prove", reason: "x" } }))).toEqual(failure);
  });

  it("a statement that is one by shape passes as it is; the body's own limits are unchanged", () => {
    // Well formed and nobody's: r = 0x11…11, s = 1, v = 27.
    const statement = { text: `${EXECUTION_STATEMENT_TEXT_HEADER}\nanything`, signer: OTHER, signature: `0x${"1".repeat(64)}${"0".repeat(63)}11b` };
    expect(readExecutionAnswer(JSON.stringify({ ...base, statement }))).toEqual({ ...base, statement });
    const body = JSON.stringify(base);
    const padded = (bytes: number): string => `${body.slice(0, -1)}${" ".repeat(bytes - body.length)}}`;
    expect(padded(MAX_WORKER_EXECUTION_RESPONSE_BYTES).length).toBe(524_288);
    expect(readExecutionAnswer(padded(MAX_WORKER_EXECUTION_RESPONSE_BYTES))).toEqual(base);
    expect(readExecutionAnswer(padded(MAX_WORKER_EXECUTION_RESPONSE_BYTES + 1))).toEqual(failure);
    expect(readExecutionAnswer(`${body.slice(0, -1)},"statement":{"text":"a","text":"b"}}`)).toEqual(failure);
    expect(readExecutionAnswer(base)).toEqual(failure);
  });
});

/**
 * Task WR2 of specs/worker-executor-tasks.md, the audit (design 8.4; WET-11, "Audit"): both predicates of a
 * worker-executor call recomputed from R's saved files, without the network, and revalidated rather than trusted.
 * One call is bought, executed by the worker double, verified and attributed through the real code; then each saved
 * file is removed or altered in turn, and the audit must fail the predicate that file belongs to — and only it — and
 * report its disagreement with the saved verdict.
 *
 * "Without the network": the Router, witness and worker doubles count every request; none may be asked by an audit.
 */
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { auditCall, auditTask, rebuiltAcceptanceV2, type CallAudit } from "../../agents/requester/src/audit.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { callDirOf, planCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { executionFile } from "../../agents/requester/src/transport-local.js";
import { WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import { verifyCall } from "../../agents/requester/src/verify.js";
import {
  acceptanceSha256V2,
  acceptanceTextV2,
  AGENT_ANSWER_VERSION,
  answerSha256,
  answerTextV2,
  claimsSha256,
  HIRE_RECORD_VERSION,
  sha256Hex,
  suppliedRowsSha256V2,
  type HireBinding,
  type TaskBodyV2,
} from "../../packages/protocol/src/index.js";
import { writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { granteeClaim, ORIGIN, witnessDouble, workerDouble, type Clock, type WitnessDouble, type WorkerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

/** The EIP-55 specification's first example address: nobody's key in these tests. */
const OTHER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const BUNDLE = Buffer.from(JSON.stringify({ public: { order_id: "x" }, proof: "aa" }));
const ATTRIBUTED = { attributed: true, grant: true, sessionRecord: true, statement: true };
const NOT_VERIFIED = { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" };

interface Bench {
  readonly world: World;
  readonly worker: WorkerDouble;
  readonly witness: WitnessDouble;
  readonly acceptanceText: string;
  readonly callDir: string;
  /** A copy of the home as the verified call left it. */
  readonly pristine: string;
  audit(): Promise<CallAudit>;
  /** Every request any double has seen so far. */
  asked(): unknown;
}

let worlds: World[] = [];

/** One call of a worker-executor hire, bought, executed, verified and attributed; the hire's records beside it. */
async function verifiedCall(): Promise<Bench> {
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
  // R's own hire inputs: the binding, the task body as the model sees it, and the hire's own API targets.
  writePrivateJson(path.join(world.home, "hire-input.json"), {
    version: "subetha-hire-input-v1",
    hire,
    task: { taskId: "task-1", instruction: task.instruction, apis: [{ id: "price", description: "ETH reference price" }], maxCalls: 3 },
    taskSecret: "5e".repeat(32),
    apis: [{ id: "price", description: "ETH reference price", target: { method: "GET", host: "api.example.com", path: "/v1/price" } }],
    requests: 0,
  });
  world.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const transport = new WorkerExecutorTransport({
    port: worker.port,
    witness: witness.access,
    workerAddress: worker.address,
    payerAddress: world.payer,
    signText: (text) => signPersonalWithKey(world.fundingKey, text),
    home: world.home,
    now: world.now,
    sleep: world.sleep,
    lockWaitMs: 0,
    acceptanceSha256: acceptanceSha256V2(acceptanceText),
  });
  const planned = await planCall({ router: world.router, lab: world.lab, transport, now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca", workerSeq: 1 });
  if (!planned.ok) throw new Error(`plan: ${planned.reason}`);
  await worker.finish(1, BUNDLE, { acceptanceSha256: acceptanceSha256V2(acceptanceText) });
  witness.claim(planned.paymentId, granteeClaim(witness.viewOf(planned.paymentId)!.grantSha256, worker.address, world.now(), "closed"));
  sessionRecorded(world.router, planned.paymentId);
  const verified = await verifyCall({ router: world.router, lab: world.lab, transport, now: world.now, sleep: world.sleep }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
  if (!verified.ok || !verified.verdict.verified || verified.verdict.attribution?.attributed !== true) throw new Error("the call under audit was not verified and attributed");
  const pristine = path.join(world.root, "pristine");
  cpSync(world.home, pristine, { recursive: true });
  const ledger = (): LedgerLine[] => readLedger(path.join(world.home, "ledger.jsonl"));
  return {
    world,
    worker,
    witness,
    acceptanceText,
    callDir: callDirOf(world.home, 1),
    pristine,
    audit: async () => {
      const lines = ledger();
      const reservation = lines.find((line): line is Extract<LedgerLine, { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === 1)!;
      return (await auditCall(world.lab, world.home, reservation, lines)).audit;
    },
    asked: () => ({ router: { ...world.router.counts }, worker: { ...worker.counts }, witness: { ...witness.counts } }),
  };
}

function editJson(file: string, edit: (value: Record<string, any>) => void): void {
  const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  edit(value);
  writeFileSync(file, JSON.stringify(value));
}
/** The same hex string with its last digit changed: still well formed, no longer the same value. */
function lastDigitChanged(hex: string): string {
  return `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
}
/**
 * A signature with one digit of its `r` changed: still a well-formed 65-byte signature (same `s`, same `v`), no
 * longer one of the text it was made for — it recovers another address, or none.
 */
function signatureChanged(signature: string): string {
  return `${signature.slice(0, 10)}${signature[10] === "0" ? "1" : "0"}${signature.slice(11)}`;
}

beforeEach(() => {
  worlds = [];
});
afterEach(async () => {
  for (const world of worlds) await world.cleanup();
});

describe("the audit of a worker-executor call (design 8.4)", () => {
  it("recomputes both predicates from the saved files, asks nobody, and agrees with the saved verdict", async () => {
    const bench = await verifiedCall();
    const before = bench.asked();
    const audit = await bench.audit();
    expect(audit).toMatchObject({ callNumber: 1, derivedVerified: true, savedVerified: true, ledgerVerified: true, attribution: ATTRIBUTED, disagreements: [] });
    expect(audit.checks).toEqual({
      callMatchesReservation: true,
      intentMatchesCall: true,
      statusIsThisPurchase: true,
      routerPredicateHolds: true,
      bundleMatchesWorkerRecord: true,
      bundleBoundToRouterAttest: true,
      executionRecordIsThisCall: true,
      releaseIsThisPurchase: true,
      freshDecryptOk: true,
      proofVerifiedByBinary: true,
    });
    // Without the network: no double was asked anything by the audit.
    expect(bench.asked()).toEqual(before);
    // The acceptance the statement is bound to is REBUILT from R's own hire inputs, and equals the one the worker signed.
    expect(rebuiltAcceptanceV2(bench.world.home, ORIGIN)).toBe(bench.acceptanceText);
  });

  interface Case {
    readonly name: string;
    readonly edit: (bench: Bench) => void | Promise<void>;
    readonly attribution: Record<string, unknown>;
  }
  const execution = (bench: Bench): string => executionFile(bench.callDir);
  const grantFails = (reason: string): Record<string, unknown> => ({ attributed: false, grant: false, sessionRecord: true, statement: true, reason });
  const viewFails = (reason: string): Record<string, unknown> => ({ attributed: false, grant: true, sessionRecord: false, statement: true, reason });
  const statementFails = (reason: string): Record<string, unknown> => ({ attributed: false, grant: true, sessionRecord: true, statement: false, reason });
  const evidenceCases: readonly Case[] = [
    // (a) the grant. The session record and the statement are bound to the grant's digest: with a grant whose text
    // and digest no longer agree there is no digest to bind them to, and they fail with it.
    { name: "the grant's text altered", edit: (bench) => editJson(execution(bench), (record) => (record["grant"]["text"] = (record["grant"]["text"] as string).replace("grantee: ", "grantee:  "))), attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_mismatch,claim_grant_digest,statement_mismatch" } },
    { name: "the grant's digest altered", edit: (bench) => editJson(execution(bench), (record) => (record["grant"]["sha256"] = lastDigitChanged(record["grant"]["sha256"] as string))), attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_mismatch,claim_grant_digest,statement_mismatch" } },
    { name: "the grant's signature altered", edit: (bench) => editJson(execution(bench), (record) => (record["grant"]["signature"] = signatureChanged(record["grant"]["signature"] as string))), attribution: grantFails("grant_signature") },
    // A signature that is no longer a signature at all: the grant member is then unreadable, and with it its digest.
    { name: "the grant's signature made malformed", edit: (bench) => editJson(execution(bench), (record) => (record["grant"]["signature"] = lastDigitChanged(record["grant"]["signature"] as string))), attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_missing,claim_grant_digest,statement_mismatch" } },
    {
      name: "the grant signed by a key that is not the payer's",
      edit: async (bench) => {
        const text = (JSON.parse(readFileSync(execution(bench), "utf8")) as { grant: { text: string } }).grant.text;
        const signature = await bench.worker.sign(text);
        editJson(execution(bench), (record) => (record["grant"]["signature"] = signature));
      },
      attribution: grantFails("grant_signature"),
    },
    { name: "the grant removed", edit: (bench) => editJson(execution(bench), (record) => delete record["grant"]), attribution: { attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_missing,claim_grant_digest,statement_mismatch" } },
    // (b) the witness's session record, as R saved the view
    { name: "the saved grant view removed", edit: (bench) => rmSync(path.join(bench.callDir, "grant-view.json")), attribution: viewFails("grant_view_unavailable") },
    { name: "the saved grant view altered: attached by another key", edit: (bench) => editJson(path.join(bench.callDir, "grant-view.json"), (view) => (view["claim"]["attachedBy"] = OTHER)), attribution: viewFails("attached_by_other") },
    { name: "the saved grant view altered: the payer path", edit: (bench) => editJson(path.join(bench.callDir, "grant-view.json"), (view) => (view["claim"] = { path: "payer", state: view["claim"]["state"], attachedAtMs: view["claim"]["attachedAtMs"], endedAtMs: view["claim"]["endedAtMs"], bytes: view["claim"]["bytes"], end: view["claim"]["end"] })), attribution: viewFails("claim_path_payer") },
    { name: "the saved grant view altered: another witness origin", edit: (bench) => editJson(path.join(bench.callDir, "grant-view.json"), (view) => (view["witness"]["origin"] = "https://other-witness.example")), attribution: viewFails("grant_view_origin") },
    { name: "the saved grant view altered: no attachedAtMs", edit: (bench) => editJson(path.join(bench.callDir, "grant-view.json"), (view) => (view["claim"] = { path: "grantee", grantSha256: view["claim"]["grantSha256"], attachedBy: view["claim"]["attachedBy"], nonce: view["claim"]["nonce"], state: "failed", endedAtMs: view["claim"]["endedAtMs"], end: { reason: "verifier_unreachable" } })), attribution: viewFails("not_attached") },
    { name: "the saved grant view replaced by bytes that are not a view", edit: (bench) => writeFileSync(path.join(bench.callDir, "grant-view.json"), "{}"), attribution: viewFails("grant_view_unavailable") },
    // (c) the worker's statement
    { name: "the statement removed", edit: (bench) => editJson(execution(bench), (record) => delete record["statement"]), attribution: statementFails("statement_missing") },
    { name: "the statement's signature altered", edit: (bench) => editJson(execution(bench), (record) => (record["statement"]["signature"] = signatureChanged(record["statement"]["signature"] as string))), attribution: statementFails("statement_signer") },
    { name: "the statement's bundle digest altered", edit: (bench) => editJson(execution(bench), (record) => (record["statement"]["bundleSha256"] = lastDigitChanged(record["statement"]["bundleSha256"] as string))), attribution: statementFails("statement_digest") },
    { name: "the statement's acceptance digest altered", edit: (bench) => editJson(execution(bench), (record) => (record["statement"]["acceptanceSha256"] = lastDigitChanged(record["statement"]["acceptanceSha256"] as string))), attribution: statementFails("statement_mismatch") },
    // The acceptance the statement is bound to
    { name: "the acceptance's signature altered", edit: (bench) => editJson(path.join(bench.world.home, "hire.json"), (record) => (record["acceptance"]["signature"] = signatureChanged(record["acceptance"]["signature"] as string))), attribution: statementFails("acceptance_signer") },
    { name: "R's own hire inputs no longer yield the saved acceptance", edit: (bench) => editJson(path.join(bench.world.home, "hire-input.json"), (input) => (input["apis"][0]["target"]["path"] = "/v1/other")), attribution: statementFails("acceptance_text_differs") },
    { name: "R's own hire inputs removed", edit: (bench) => rmSync(path.join(bench.world.home, "hire-input.json")), attribution: statementFails("acceptance_text_differs") },
  ];
  for (const entry of evidenceCases) {
    it(`${entry.name}: the predicate it belongs to fails, the call stays verified, and the disagreement is reported`, async () => {
      const bench = await verifiedCall();
      await entry.edit(bench);
      const before = bench.asked();
      const audit = await bench.audit();
      expect(audit.derivedVerified).toBe(true);
      expect(audit.attribution).toEqual(entry.attribution);
      // The saved verdict says attributed; the evidence no longer supports it.
      expect(audit.disagreements).toEqual(["saved_verdict_attributed_but_evidence_does_not_support", "ledger_verdict_attributed_but_evidence_does_not_support"]);
      expect(bench.asked()).toEqual(before);
    });
  }

  it("the hire's pinned worker replaced: no piece of evidence holds for that key", async () => {
    const bench = await verifiedCall();
    editJson(path.join(bench.world.home, "hire.json"), (record) => (record["worker"]["address"] = OTHER));
    const audit = await bench.audit();
    expect(audit.derivedVerified).toBe(true);
    expect(audit.attribution).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_grantee,attached_by_other,acceptance_signer" });
  });

  const verifiedCases: readonly { readonly name: string; readonly edit: (bench: Bench) => void; readonly failed: readonly string[] }[] = [
    { name: "a byte of the saved bundle changed", edit: (bench) => writeFileSync(path.join(bench.callDir, "bundle.json"), Buffer.concat([BUNDLE.subarray(0, BUNDLE.length - 1), Buffer.from("]")])), failed: ["failed:bundleMatchesWorkerRecord", "failed:bundleBoundToRouterAttest"] },
    { name: "the saved bundle removed", edit: (bench) => rmSync(path.join(bench.callDir, "bundle.json")), failed: ["failed:bundleMatchesWorkerRecord", "failed:bundleBoundToRouterAttest", "failed:freshDecryptOk", "failed:proofVerifiedByBinary"] },
    { name: "the record's digest of the received bundle changed", edit: (bench) => editJson(executionFile(bench.callDir), (record) => (record["workerState"]["bundle"]["sha256"] = lastDigitChanged(record["workerState"]["bundle"]["sha256"] as string))), failed: ["failed:bundleMatchesWorkerRecord", "failed:bundleBoundToRouterAttest"] },
    { name: "the Router's saved status attests another digest", edit: (bench) => editJson(path.join(bench.callDir, "status.json"), (status) => (status["private"]["attest"]["bundleSha256"] = "ee".repeat(32))), failed: ["failed:bundleBoundToRouterAttest"] },
    { name: "the record is another call's (another idempotency key)", edit: (bench) => editJson(executionFile(bench.callDir), (record) => (record["idempotencyKey"] = "0f".repeat(16))), failed: ["failed:executionRecordIsThisCall"] },
  ];
  for (const entry of verifiedCases) {
    it(`${entry.name}: the call is not derived as verified, and so is never attributed`, async () => {
      const bench = await verifiedCall();
      entry.edit(bench);
      const audit = await bench.audit();
      expect(audit.derivedVerified).toBe(false);
      expect(audit.attribution).toEqual(NOT_VERIFIED);
      expect(audit.disagreements).toEqual(expect.arrayContaining(["saved_verdict_verified_but_evidence_does_not_support", "ledger_verdict_verified_but_evidence_does_not_support", ...entry.failed, "saved_verdict_attributed_but_evidence_does_not_support"]));
    });
  }

  it("a saved verdict that states less, or nothing, about attribution than the evidence yields is reported too", async () => {
    const bench = await verifiedCall();
    editJson(path.join(bench.callDir, "verdict.json"), (verdict) => (verdict["attribution"] = { attributed: false, grant: true, sessionRecord: false, statement: true, reason: "not_attached" }));
    expect((await bench.audit()).disagreements).toEqual(["saved_attribution_differs"]);
    editJson(path.join(bench.callDir, "verdict.json"), (verdict) => delete verdict["attribution"]);
    expect((await bench.audit()).disagreements).toEqual(["saved_attribution_missing"]);
  });

  it("each edit above started from the same files: restoring them makes the audit clean again", async () => {
    const bench = await verifiedCall();
    rmSync(path.join(bench.callDir, "grant-view.json"));
    expect((await bench.audit()).attribution).toMatchObject({ attributed: false });
    rmSync(bench.world.home, { recursive: true });
    cpSync(bench.pristine, bench.world.home, { recursive: true });
    expect(await bench.audit()).toMatchObject({ derivedVerified: true, attribution: ATTRIBUTED, disagreements: [] });
  });
});

describe("the hire section of the audit for a worker-executor hire (acceptance and answer v2)", () => {
  /** Completes the hire's records as a finished hire leaves them: the supplied row of call 1 and the signed answer. */
  async function finishHire(bench: Bench, options: { readonly suppliedOutcome?: string } = {}): Promise<void> {
    const answer = "The ETH reference price is 3120.55 USDC.";
    const claims = [{ text: "ETH is priced at 3120.55", callNumber: 1, quote: "3120.55" }];
    const text = answerTextV2({
      acceptanceSha256: acceptanceSha256V2(bench.acceptanceText),
      taskId: "task-1",
      answerSha256: answerSha256(answer),
      claimsSha256: claimsSha256(claims),
      // What the worker signs: the row of the verified call names the sha256 of the response R decrypted.
      suppliedSha256: suppliedRowsSha256V2([[1, "verified", 1, sha256Hex(CANARY.response)]]),
    });
    const signature = await bench.worker.sign(text);
    editJson(path.join(bench.world.home, "hire.json"), (record) => {
      record["supplied"] = [{ seq: 1, outcome: options.suppliedOutcome ?? "verified", callNumber: 1 }];
      record["result"] = { answerSha256: answerSha256(answer), claimsSha256: claimsSha256(claims), signature, valid: true };
    });
    writePrivateJson(path.join(bench.world.home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: "task-1", answer, claims });
  }

  it("rebuilds the acceptance and the answer text from R's own records and checks the worker's signatures", async () => {
    const bench = await verifiedCall();
    await finishHire(bench);
    const before = bench.asked();
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: true, suppliedDigestsMatch: true, disagreements: [] });
    expect(audited.report.calls[0]).toMatchObject({ derivedVerified: true, attribution: ATTRIBUTED, disagreements: [] });
    expect(bench.asked()).toEqual(before);
  });

  it("a supplied row that differs from what the worker signed makes the answer's signature fail", async () => {
    const bench = await verifiedCall();
    await finishHire(bench, { suppliedOutcome: "not_verified" });
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: false, suppliedDigestsMatch: true, disagreements: ["answer_validity_differs"] });
  });

  it("a verified row whose call the audit does not derive as verified cannot be rebuilt", async () => {
    const bench = await verifiedCall();
    await finishHire(bench);
    rmSync(path.join(bench.callDir, "bundle.json"));
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: false, suppliedDigestsMatch: false, disagreements: ["supplied_response_not_reconstructible", "answer_validity_differs"] });
  });

  const malformedRows: readonly { readonly name: string; readonly rows: unknown[] }[] = [
    { name: "a null row", rows: [null] },
    { name: "a row that is a string", rows: ["verified"] },
    { name: "a row without an outcome", rows: [{ seq: 1, callNumber: 1 }] },
    { name: "a row whose seq is not a number", rows: [{ seq: "1", outcome: "verified", callNumber: 1 }] },
    { name: "a row whose call number is not a number", rows: [{ seq: 1, outcome: "verified", callNumber: "1" }] },
    { name: "a good row beside a null one", rows: [{ seq: 1, outcome: "verified", callNumber: 1 }, null] },
  ];
  for (const entry of malformedRows) {
    it(`malformed supplied evidence (${entry.name}) is reported, with a saved result and without one; the audit still returns its report`, async () => {
      const bench = await verifiedCall();
      // Without a saved result (the hire has not ended).
      editJson(path.join(bench.world.home, "hire.json"), (record) => (record["supplied"] = entry.rows));
      const open = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
      if (!open.ok) throw new Error(open.reason);
      expect(open.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: false, suppliedDigestsMatch: false, disagreements: ["supplied_rows_malformed", "supplied_response_not_reconstructible"] });
      // The calls are audited all the same.
      expect(open.report.calls[0]).toMatchObject({ derivedVerified: true, attribution: ATTRIBUTED });

      // With a saved result that says the answer was valid.
      await finishHire(bench);
      editJson(path.join(bench.world.home, "hire.json"), (record) => (record["supplied"] = entry.rows));
      const ended = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
      if (!ended.ok) throw new Error(ended.reason);
      expect(ended.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: false, suppliedDigestsMatch: false, disagreements: ["supplied_rows_malformed", "supplied_response_not_reconstructible", "answer_validity_differs"] });
      expect(ended.report.disagreements).toBeGreaterThanOrEqual(3);
    });
  }

  it("a saved result that is not a record is reported, not dereferenced", async () => {
    const bench = await verifiedCall();
    editJson(path.join(bench.world.home, "hire.json"), (record) => (record["result"] = null));
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: true, answerSignatureValid: false, suppliedDigestsMatch: true, disagreements: ["hire_result_malformed"] });
  });

  it("hire inputs that do not yield the saved acceptance: the acceptance is not valid for the audit", async () => {
    const bench = await verifiedCall();
    await finishHire(bench);
    editJson(path.join(bench.world.home, "hire-input.json"), (input) => (input["task"]["instruction"] = "Report something else"));
    const audited = await auditTask({ lab: bench.world.lab }, { home: bench.world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.hire).toEqual({ acceptanceValid: false, answerSignatureValid: false, suppliedDigestsMatch: true, disagreements: ["acceptance_text_differs", "acceptance_validity_differs", "answer_validity_differs"] });
  });
});

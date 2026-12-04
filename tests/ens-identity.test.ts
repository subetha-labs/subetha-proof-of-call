/**
 * Worker identity through ENS (specs/ens-identity.md): resolution refusals with a mocked client, the signature that
 * binds a result to the name's address, the verdict reasons, the report and the public record. No network.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { readLedger, summarize } from "../agents/requester/src/ledger.js";
import { loadMandate, planCall } from "../agents/requester/src/plan-call.js";
import { buildPublicRecord, publishRecord } from "../agents/requester/src/public-record.js";
import { renderReport, reportInputFromHome } from "../agents/requester/src/report.js";
import { verifyCall } from "../agents/requester/src/verify.js";
import { work } from "../agents/worker/src/work.js";
import { normalizeEnsName, recordsIndexUrl, resolveWorker, type EnsClient } from "../packages/identity/src/ens.js";
import { checkPublicRecord, checkWorkerSignature, signWorkerResult, workerSignerFromKey } from "../packages/identity/src/sign.js";
import { parseMandate, parsePublicIndex, parsePublicRecord, parseWorkResult, TASK_VERSION, workerResultMessage, type WorkerResultClaim } from "../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../packages/runtime/src/fsutil.js";
import { CANARY, fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "./fakes.js";
import { mandateDoc } from "./helpers.js";

const NAME = "worker.proofofcall.eth";
const ENDPOINT = "https://agents.example.org/worker/";
const workerKey = generatePrivateKey();
const workerAccount = privateKeyToAccount(workerKey);
const otherKey = generatePrivateKey();
const signer = workerSignerFromKey(workerKey)!;
const otherSigner = workerSignerFromKey(otherKey)!;

function client(records: { address?: string | null; context?: string | null; web?: string | null; a2a?: string | null; mcp?: string | null; fail?: boolean } = {}): EnsClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getBlockNumber: async () => {
      if (records.fail === true) throw new Error("rpc down");
      return 9_000_001n;
    },
    getEnsAddress: async (name) => {
      calls.push(`addr:${name}`);
      return records.address === undefined ? workerAccount.address : records.address;
    },
    getEnsText: async (name, key) => {
      calls.push(`text:${name}:${key}`);
      if (key === "agent-context") return records.context === undefined ? "I run paid API calls under a Proof of Call mandate." : records.context;
      if (key === "agent-endpoint[web]") return records.web === undefined ? ENDPOINT : records.web;
      if (key === "agent-endpoint[a2a]") return records.a2a ?? null;
      if (key === "agent-endpoint[mcp]") return records.mcp ?? null;
      return null;
    },
  };
}

describe("resolving the worker's ENS name", () => {
  it("returns the address, the ENSIP-26 records and the block of the read", async () => {
    const mock = client({ a2a: "https://agents.example.org/a2a" });
    const resolved = await resolveWorker(mock, "Worker.ProofOfCall.eth", 11155111);
    expect(resolved).toEqual({
      ok: true,
      worker: { ensName: NAME, chainId: 11155111, address: workerAccount.address, agentContext: "I run paid API calls under a Proof of Call mandate.", endpoints: { web: ENDPOINT, a2a: "https://agents.example.org/a2a" }, resolvedAtBlock: "9000001" },
    });
    // The normalized name is what is looked up; the keys are the ENSIP-26 keys.
    expect(mock.calls).toEqual([`addr:${NAME}`, `text:${NAME}:agent-context`, `text:${NAME}:agent-endpoint[web]`, `text:${NAME}:agent-endpoint[a2a]`, `text:${NAME}:agent-endpoint[mcp]`]);
  });

  it.each([
    ["not a name", "ens_name_invalid"],
    ["eth", "ens_name_invalid"],
    ["", "ens_name_invalid"],
    ["bad name.eth", "ens_name_invalid"],
  ])("refuses %j without asking the resolver", async (input, reason) => {
    const mock = client();
    expect(await resolveWorker(mock, input, 11155111)).toMatchObject({ ok: false, reason });
    expect(mock.calls).toEqual([]);
  });

  it("refuses a name with no address, and the zero address", async () => {
    expect(await resolveWorker(client({ address: null }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_name_not_found" });
    expect(await resolveWorker(client({ address: `0x${"0".repeat(40)}` }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_name_not_found" });
  });

  it("refuses a name without agent-context", async () => {
    expect(await resolveWorker(client({ context: null }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_no_agent_context" });
    expect(await resolveWorker(client({ context: "   " }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_no_agent_context" });
  });

  it.each([[null], ["http://agents.example.org/"], ["javascript:alert(1)"], ["https://user:pw@agents.example.org/"], ["not a url"], [`https://a.example/${"x".repeat(300)}`]])("refuses when agent-endpoint[web] is %j", async (web) => {
    expect(await resolveWorker(client({ web }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_no_web_endpoint" });
  });

  it("refuses when the resolver cannot be reached (no fallback)", async () => {
    expect(await resolveWorker(client({ fail: true }), NAME, 11155111)).toMatchObject({ ok: false, reason: "ens_unreachable" });
  });

  it("drops optional endpoints that are not https URLs instead of storing them", async () => {
    const resolved = await resolveWorker(client({ a2a: "ftp://x", mcp: "https://mcp.example.org/" }), NAME, 11155111);
    expect(resolved.ok && resolved.worker.endpoints).toEqual({ web: ENDPOINT, mcp: "https://mcp.example.org/" });
  });

  it("normalizes names and builds the records URL under the endpoint", () => {
    expect(normalizeEnsName(" Worker.ProofOfCall.ETH ")).toBe(NAME);
    expect(normalizeEnsName("nodots")).toBeUndefined();
    expect(recordsIndexUrl("https://a.example/agent")).toBe("https://a.example/agent/proof-of-call/index.json");
    expect(recordsIndexUrl("https://a.example/agent/")).toBe("https://a.example/agent/proof-of-call/index.json");
  });
});

const claim: WorkerResultClaim = { taskId: "task-1", callNumber: 1, bundleSha256: "ab".repeat(32), deliverableSha256: "cd".repeat(32), responseSha256: "ef".repeat(32) };

describe("the worker's signature", () => {
  it("is accepted only for the signing key's address", async () => {
    const identity = await signWorkerResult(signer, claim);
    expect(identity).toMatchObject({ scheme: "eip191-v1", signer: workerAccount.address });
    expect(await checkWorkerSignature(identity, claim, workerAccount.address)).toEqual({ present: true, wellFormed: true, signer: workerAccount.address, matches: true });
    expect(await checkWorkerSignature(identity, claim, privateKeyToAccount(otherKey).address)).toMatchObject({ present: true, wellFormed: true, matches: false });
  });

  it("does not trust the signer field: a signature by another key claiming the worker's address fails", async () => {
    const forged = { ...(await signWorkerResult(otherSigner, claim))!, signer: workerAccount.address };
    expect(await checkWorkerSignature(forged, claim, workerAccount.address)).toMatchObject({ matches: false, signer: privateKeyToAccount(otherKey).address });
  });

  it.each([
    ["another task", { taskId: "task-2" }],
    ["another call", { callNumber: 2 }],
    ["another bundle", { bundleSha256: "00".repeat(32) }],
    ["another report", { deliverableSha256: "00".repeat(32) }],
    ["another response", { responseSha256: "00".repeat(32) }],
  ])("a signature does not carry over to %s", async (_label, change) => {
    const identity = await signWorkerResult(signer, claim);
    expect(await checkWorkerSignature(identity, { ...claim, ...change }, workerAccount.address)).toMatchObject({ matches: false });
  });

  it("a claim without a bundle signs a different text than one with a bundle", () => {
    const { bundleSha256: _dropped, ...withoutBundle } = claim;
    expect(workerResultMessage(withoutBundle)).not.toBe(workerResultMessage(claim));
    expect(workerResultMessage(withoutBundle)).toContain("bundle sha256: none");
  });

  it("refuses claims and signatures that are not in their form", async () => {
    expect(workerResultMessage({ ...claim, taskId: "a\nb" })).toBeUndefined();
    expect(workerResultMessage({ ...claim, deliverableSha256: "xyz" })).toBeUndefined();
    expect(await signWorkerResult(signer, { ...claim, callNumber: 0 })).toBeUndefined();
    expect(await checkWorkerSignature(undefined, claim, workerAccount.address)).toEqual({ present: false });
    expect(await checkWorkerSignature({ scheme: "eip191-v1", signer: workerAccount.address, signature: "0x1234" }, claim, workerAccount.address)).toEqual({ present: true, wellFormed: false });
    expect(await checkWorkerSignature({ scheme: "eip191-v1", signer: workerAccount.address, signature: `0x${"11".repeat(65)}` }, claim, workerAccount.address)).toMatchObject({ present: true });
    expect(workerSignerFromKey("not a key")).toBeUndefined();
  });
});

describe("formats", () => {
  const identity = { ensName: NAME, chainId: 11155111, address: workerAccount.address, agentContext: "ctx", endpoints: { web: ENDPOINT }, resolvedAtBlock: "9000001", resolvedAtMs: 5_000 };

  it("a mandate without workerIdentity parses exactly as before", () => {
    const parsed = parseMandate(mandateDoc());
    expect(parsed.ok && "workerIdentity" in parsed.value).toBe(false);
  });

  it("a mandate carries a well-formed workerIdentity and rejects a malformed one", () => {
    expect(parseMandate(mandateDoc({ workerIdentity: identity }))).toMatchObject({ ok: true, value: { workerIdentity: identity } });
    for (const bad of [{ ...identity, chainId: 8453 }, { ...identity, address: "0x12" }, { ...identity, address: `0x${"0".repeat(40)}` }, { ...identity, ensName: "Worker.eth" }, { ...identity, ensName: "nodots" }, { ...identity, endpoints: {} }, { ...identity, endpoints: { web: "http://x.example/" } }, { ...identity, agentContext: "" }, { ...identity, extra: 1 }]) {
      expect(parseMandate(mandateDoc({ workerIdentity: bad })).ok).toBe(false);
    }
  });

  it("a work result may carry an identity block and nothing else new", () => {
    const base = { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, deliverable: { text: "x" } };
    expect(parseWorkResult({ ...base, identity: { scheme: "eip191-v1", signer: workerAccount.address, signature: `0x${"11".repeat(65)}` } }).ok).toBe(true);
    expect(parseWorkResult({ ...base, identity: { scheme: "eip191-v1", signer: workerAccount.address, signature: "0x11" } }).ok).toBe(false);
    expect(parseWorkResult({ ...base, identity: { scheme: "other", signer: workerAccount.address, signature: `0x${"11".repeat(65)}` } }).ok).toBe(false);
    expect(parseWorkResult({ ...base, status: "verified" }).ok).toBe(false);
  });
});

describe("a worker hired by ENS name: requester -> worker -> requester", () => {
  let root: string;
  let home: string;
  let handoff: string;
  let workerHome: string;
  let clock: number;
  let lab: FakeLab;
  let router: FakeRouter;
  const now = (): number => clock;
  const target = { method: "GET", host: "api.example.com", path: "/v1/price" };

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-ens-"));
    home = privateDir(path.join(root, "requester"));
    handoff = privateDir(path.join(root, "handoff"));
    workerHome = privateDir(path.join(root, "worker"));
    clock = 100_000;
    lab = fakeLab();
    router = fakeRouter(now);
    const resolved = await resolveWorker(client(), NAME, 11155111);
    if (!resolved.ok) throw new Error(resolved.reason);
    const mandate = parseMandate(mandateDoc({ worker: NAME, workerIdentity: { ...resolved.worker, resolvedAtMs: 5_000 }, createdAtMs: 1_000, expiresAtMs: 10_000_000 }));
    if (!mandate.ok) throw new Error(mandate.reason);
    writePrivateJson(path.join(home, "mandate.json"), mandate.value);
    writePrivateJson(path.join(handoff, "task.json"), { version: TASK_VERSION, taskId: "task-1", instruction: "Report the ETH reference price", api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const plan = () => planCall({ router, lab, now }, { home, handoffDir: handoff, target, trust: "lab-fixture-ca" });
  const doWork = (call: number, identity?: typeof signer, skipApi = false) => work({ lab, now, ...(identity === undefined ? {} : { identity }) }, { taskFile: path.join(handoff, "task.json"), handoffCallDir: path.join(handoff, `call-${call}`), workDir: workerHome, skipApi });
  const verify = (call: number) => verifyCall({ router, lab, now, sleep: async () => { clock += 500; } }, { home, handoffDir: handoff, callNumber: call });

  async function run(identity?: typeof signer): Promise<Awaited<ReturnType<typeof verify>>> {
    const planned = await plan();
    if (!planned.ok) throw new Error(planned.reason);
    const worked = await doWork(1, identity);
    if (!worked.ok) throw new Error(worked.reason);
    sessionRecorded(router, planned.paymentId);
    return verify(1);
  }

  it("verifies when the result is signed by the address the name resolved to, and names the worker in the verdict", async () => {
    const verified = await run(signer);
    expect(verified.ok && verified.verdict.verified).toBe(true);
    expect(verified.ok && verified.verdict.worker).toEqual({ ensName: NAME, address: workerAccount.address, signatureValid: true, signer: workerAccount.address });
  });

  it("is not verified when the worker did not sign, even though the Router and the decryption hold", async () => {
    const verified = await run(undefined);
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "worker_signature_missing", worker: { ensName: NAME, signatureValid: false } });
    // The Router's part held: the only thing missing is the name's signature.
    expect(verified.ok && verified.verdict.router?.status).toBe("delivered_private");
    expect(summarize(readLedger(path.join(home, "ledger.jsonl"))).verifiedOrderIds.size).toBe(0);
  });

  it("is not verified when another key signed (someone else answering in the worker's place)", async () => {
    const verified = await run(otherSigner);
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "worker_signature_invalid", worker: { signatureValid: false, signer: privateKeyToAccount(otherKey).address } });
  });

  it("is not verified when the signed result is edited afterwards (report text or bundle)", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error(planned.reason);
    await doWork(1, signer);
    const resultFile = path.join(handoff, "call-1", "result.json");
    const result = readJson(resultFile) as { deliverable: { text: string } };
    writePrivateJson(resultFile, { ...result, deliverable: { ...result.deliverable, text: `${result.deliverable.text} (edited)` } });
    sessionRecorded(router, planned.paymentId);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "worker_signature_invalid" });
  });

  it("a worker that skips the API is still unverified for the missing bundle, signed or not", async () => {
    const planned = await plan();
    if (!planned.ok) throw new Error(planned.reason);
    await doWork(1, signer, true);
    const verified = await verify(1);
    expect(verified.ok && verified.verdict).toMatchObject({ verified: false, unverifiedReason: "no_bundle" });
  });

  it("the report names the worker, shows its records and the signature check, and escapes the records", async () => {
    const mandate = loadMandate(home)!;
    writePrivateJson(path.join(home, "mandate.json"), { ...mandate, workerIdentity: { ...mandate.workerIdentity!, agentContext: '<img src=x onerror="alert(1)"> I am an agent' } });
    await run(signer);
    const lines = readLedger(path.join(home, "ledger.jsonl"));
    const summary = summarize(lines);
    const html = renderReport(reportInputFromHome(home, loadMandate(home), lines, { consumed: summary.consumed, calls: summary.calls, verifiedCalls: summary.verifiedOrderIds.size }));
    expect(html).toContain("The worker, by ENS name");
    expect(html).toContain(`<code>${NAME}</code>`);
    expect(html).toContain("returned proof that the API you named was called");
    expect(html).toContain("agent-endpoint[web]");
    expect(html).toContain(workerAccount.address);
    expect(html).toContain("Checked against the worker's ENS name");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("publishes a public record that the name's address signed, with no private field in it", async () => {
    const verified = await run(signer);
    expect(verified.ok && verified.verdict.verified).toBe(true);
    const outDir = path.join(root, "public");
    const published = publishRecord({ home, handoffDir: handoff, callNumber: 1, outDir });
    expect(published).toMatchObject({ ok: true, recordPath: "task-1/call-1.json", records: ["task-1/call-1.json"] });
    const recordText = readFileSync(path.join(outDir, "task-1", "call-1.json"), "utf8");
    const index = parsePublicIndex(JSON.parse(readFileSync(path.join(outDir, "index.json"), "utf8")));
    expect(index).toEqual({ version: "subetha-proof-of-call-index-v1", ensName: NAME, records: ["task-1/call-1.json"] });
    // No secret and no local path: canaries of the fakes, and the temp directory.
    for (const secret of Object.values(CANARY)) expect(recordText).not.toContain(secret);
    expect(recordText).not.toContain(root);
    expect(recordText).not.toContain("ownerKey");
    // The page's check: the record is for this name and the resolved address signed its claim.
    expect(await checkPublicRecord(JSON.parse(recordText), NAME, workerAccount.address)).toMatchObject({ state: "signed_by_name", signer: workerAccount.address });
    expect(await checkPublicRecord(JSON.parse(recordText), NAME, privateKeyToAccount(otherKey).address)).toMatchObject({ state: "signature_mismatch" });
    expect(await checkPublicRecord(JSON.parse(recordText), "other.eth", workerAccount.address)).toMatchObject({ state: "other_name" });
    // Publishing again keeps one entry; a directory that holds another name's index is refused.
    expect(publishRecord({ home, handoffDir: handoff, callNumber: 1, outDir })).toMatchObject({ ok: true, records: ["task-1/call-1.json"] });
  });

  it("the page's check rejects a record whose claim was changed after signing", async () => {
    await run(signer);
    const built = buildPublicRecord({ home, handoffDir: handoff, callNumber: 1 });
    if (!built.ok) throw new Error(built.reason);
    const tampered = { ...built.record, claim: { ...built.record.claim, callNumber: 2 } };
    expect(await checkPublicRecord(tampered, NAME, workerAccount.address)).toMatchObject({ state: "signature_mismatch" });
    expect(await checkPublicRecord({ ...built.record, version: "x" }, NAME, workerAccount.address)).toEqual({ state: "malformed" });
    expect(parsePublicRecord({ ...built.record, deliverableText: "x".repeat(9000) })).toBeUndefined();
    expect(parsePublicIndex({ version: "subetha-proof-of-call-index-v1", ensName: NAME, records: ["../x/call-1.json"] })).toBeUndefined();
    expect(parsePublicIndex({ version: "subetha-proof-of-call-index-v1", ensName: NAME, records: ["https://evil.example/call-1.json"] })).toBeUndefined();
  });

  it("does not publish an unsigned or wrongly signed result under the name", async () => {
    await run(otherSigner);
    expect(publishRecord({ home, handoffDir: handoff, callNumber: 1, outDir: path.join(root, "public") })).toEqual({ ok: false, reason: "worker_signature_not_valid" });
  });
});

describe("without an ENS name nothing changes", () => {
  it("a mandate with a plain worker label needs no signature and its verdict has no worker block", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-ens-off-"));
    try {
      const home = privateDir(path.join(root, "requester"));
      const handoff = privateDir(path.join(root, "handoff"));
      const workerHome = privateDir(path.join(root, "worker"));
      let clock = 100_000;
      const now = (): number => clock;
      const lab = fakeLab();
      const router = fakeRouter(now);
      const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000 }));
      if (!mandate.ok) throw new Error(mandate.reason);
      writePrivateJson(path.join(home, "mandate.json"), mandate.value);
      writePrivateJson(path.join(handoff, "task.json"), { version: TASK_VERSION, taskId: "task-1", instruction: "x", api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } });
      const planned = await planCall({ router, lab, now }, { home, handoffDir: handoff, target: { method: "GET", host: "api.example.com", path: "/v1/price" }, trust: "lab-fixture-ca" });
      if (!planned.ok) throw new Error(planned.reason);
      const worked = await work({ lab, now }, { taskFile: path.join(handoff, "task.json"), handoffCallDir: path.join(handoff, "call-1"), workDir: workerHome });
      expect(worked.ok && "identity" in worked.result).toBe(false);
      sessionRecorded(router, planned.paymentId);
      const verified = await verifyCall({ router, lab, now, sleep: async () => { clock += 500; } }, { home, handoffDir: handoff, callNumber: 1 });
      expect(verified.ok && verified.verdict.verified).toBe(true);
      expect(verified.ok && "worker" in verified.verdict).toBe(false);
      expect(publishRecord({ home, handoffDir: handoff, callNumber: 1, outDir: path.join(root, "public") })).toEqual({ ok: false, reason: "mandate_names_no_ens_worker" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
